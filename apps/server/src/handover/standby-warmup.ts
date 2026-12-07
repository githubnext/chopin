import {
	destroyStandby,
	prepareStandby,
	refreshStandby,
	type StandbyPreRead,
} from "../plan/service";

import type { StorageAdapter } from "../storage/port";

export type StandbyWarmupOptions = {
	/** Maximum number of active documents held in the standby cache. */
	maxDocuments?: number;
	/** Maximum concurrent read-only document loads during a standby pass. */
	concurrency?: number;
	/** Wait between background refreshes while standby continues waiting for the lease. */
	refreshIntervalMs?: number;
	/** Only documents updated within this window are selected by `recentActive`. */
	activeWindowMs?: number;
	/** How long unconsumed entries stay alive after takeover before their Yjs docs are destroyed. */
	takeoverTtlMs?: number;
	clock?: () => number;
	log?: { info(message: string): void; warn(message: string, err?: unknown): void };
};

const DEFAULT_MAX_DOCUMENTS = 64;
const DEFAULT_CONCURRENCY = 4;
const DEFAULT_REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_ACTIVE_WINDOW_MS = 10 * 60_000;
const DEFAULT_TAKEOVER_TTL_MS = 60_000;

type Phase = "idle" | "standby" | "takeover" | "closed";

/**
 * Gently pre-reads and restores active documents read-only while a server waits in standby for the
 * writer lease, keeping a bounded single-use cache that `Service.open` catches up after takeover.
 *
 * Standby never writes storage, never serves clients, and never hands out entries until `takeover`
 * runs after the writer lease is held. During refresh an entry is checked out of the map so at most
 * one owner ever touches its Yjs document at a time.
 */
export class StandbyWarmup {
	readonly #storage: Pick<
		StorageAdapter,
		"channels" | "collaboration" | "chatQueue" | "plannerHolds"
	>;
	readonly #maxDocuments: number;
	readonly #concurrency: number;
	readonly #refreshIntervalMs: number;
	readonly #activeWindowMs: number;
	readonly #takeoverTtlMs: number;
	readonly #clock: () => number;
	readonly #log: { info(message: string): void; warn(message: string, err?: unknown): void };
	readonly #entries = new Map<string, StandbyPreRead>();
	readonly #inFlight = new Set<Promise<void>>();
	#phase: Phase = "idle";
	#passing: Promise<number> | undefined;
	#refreshTimer: ReturnType<typeof setTimeout> | undefined;
	#ttlTimer: ReturnType<typeof setTimeout> | undefined;
	#loggedInitial = false;

	constructor(
		storage: Pick<StorageAdapter, "channels" | "collaboration" | "chatQueue" | "plannerHolds">,
		options: StandbyWarmupOptions = {},
	) {
		this.#storage = storage;
		this.#maxDocuments = Math.max(1, options.maxDocuments ?? DEFAULT_MAX_DOCUMENTS);
		this.#concurrency = Math.max(1, options.concurrency ?? DEFAULT_CONCURRENCY);
		this.#refreshIntervalMs = Math.max(
			1_000,
			options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
		);
		this.#activeWindowMs = Math.max(1_000, options.activeWindowMs ?? DEFAULT_ACTIVE_WINDOW_MS);
		this.#takeoverTtlMs = Math.max(100, options.takeoverTtlMs ?? DEFAULT_TAKEOVER_TTL_MS);
		this.#clock = options.clock ?? (() => Date.now());
		this.#log = options.log ?? { info: console.info, warn: console.warn };
	}

	/** Number of pre-read entries currently ready for single-use takeover. */
	get size(): number {
		return this.#entries.size;
	}

	/** Begins read-only pre-reading in standby; returns immediately. */
	start(): void {
		if (this.#phase !== "idle") return;
		this.#phase = "standby";
		void this.#runPass();
	}

	/**
	 * Run one read-only warmup pass while in standby. Exposed for deterministic tests alongside
	 * `start()`. Does nothing once standby has ended.
	 */
	async warmOnce(): Promise<number> {
		if (this.#passing) return this.#passing;
		let run = this.#warmPass().finally(() => {
			if (this.#passing === run) this.#passing = undefined;
		});
		this.#passing = run;
		return run;
	}

	async #warmPass(): Promise<number> {
		if (this.#phase === "idle") this.#phase = "standby";
		if (this.#phase !== "standby") return 0;
		let started = performance.now();
		let candidates = await this.#discoverCandidates();
		if (this.#phase !== "standby") return 0;
		let keep = new Set(candidates);
		for (let [id, entry] of this.#entries) {
			if (!keep.has(id)) {
				this.#entries.delete(id);
				destroyStandby(entry);
			}
		}
		let index = 0;
		let worker = async () => {
			while (this.#phase === "standby" && index < candidates.length) {
				let id = candidates[index++]!;
				await this.#warmOne(id);
			}
		};
		let workers = Array.from(
			{ length: Math.min(this.#concurrency, candidates.length) },
			() => worker(),
		);
		await Promise.all(workers);
		if (!this.#loggedInitial && this.#phase === "standby") {
			this.#loggedInitial = true;
			this.#log.info(
				`chopin: pre-read ${this.#entries.size} active document(s) in standby (${
					Math.round(performance.now() - started)
				} ms)`,
			);
		}
		return this.#entries.size;
	}

	/** Drop and destroy one cached document (for example, one cleared during takeover startup). */
	evict(channelId: string): void {
		let entry = this.#entries.get(channelId);
		if (!entry) return;
		this.#entries.delete(channelId);
		destroyStandby(entry);
	}

	/**
	 * The process has acquired the writer lease: stop background standby reads immediately and arm
	 * cleanup for any pre-read documents that clients never reopen.
	 */
	takeover(): void {
		if (this.#phase === "closed" || this.#phase === "takeover") return;
		this.#phase = "takeover";
		if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = undefined;
		this.#ttlTimer = setTimeout(() => {
			this.stop();
		}, this.#takeoverTtlMs);
		this.#ttlTimer.unref?.();
	}

	/**
	 * Claim a pre-read entry for `channelId` after takeover (single-use). Returns undefined while
	 * still in standby, after close, or when `channelId` is absent or still checked out.
	 */
	take(channelId: string): StandbyPreRead | undefined {
		if (this.#phase !== "takeover") return undefined;
		let entry = this.#entries.get(channelId);
		if (!entry) return undefined;
		this.#entries.delete(channelId);
		return entry;
	}

	/**
	 * Synchronously seal the standby cache, clear timers, and destroy every cached Yjs document
	 * without waiting for any in-flight storage read (which discards and destroys its result if it
	 * later settles). Safe on drain and startup-failure critical paths.
	 */
	stop(): void {
		this.#phase = "closed";
		if (this.#refreshTimer) clearTimeout(this.#refreshTimer);
		this.#refreshTimer = undefined;
		if (this.#ttlTimer) clearTimeout(this.#ttlTimer);
		this.#ttlTimer = undefined;
		for (let entry of this.#entries.values()) destroyStandby(entry);
		this.#entries.clear();
	}

	/** Stop all work, destroy every unconsumed Yjs document, and wait for in-flight reads to settle. */
	async close(): Promise<void> {
		this.stop();
		await Promise.allSettled(this.#inFlight);
	}

	async #runPass(): Promise<void> {
		try {
			await this.warmOnce();
		} catch (err) {
			if (this.#phase === "standby") {
				this.#log.warn(
					"chopin: could not pre-read active documents in standby -",
					err instanceof Error ? err.message : err,
				);
			}
		} finally {
			if (this.#phase === "standby") {
				this.#refreshTimer = setTimeout(() => {
					this.#refreshTimer = undefined;
					void this.#runPass();
				}, this.#refreshIntervalMs);
				this.#refreshTimer.unref?.();
			}
		}
	}

	async #discoverCandidates(): Promise<string[]> {
		let since = new Date(this.#clock() - this.#activeWindowMs);
		// Let a storage error fail the pass instead of turning into an empty list that evicts warm entries.
		let [holds, queued, recent] = await Promise.all([
			this.#storage.plannerHolds.list(),
			this.#storage.chatQueue.channels(),
			this.#storage.channels.recentActive(this.#maxDocuments, since),
		]);
		let ordered: string[] = [];
		let seen = new Set<string>();
		let add = (id: string) => {
			if (seen.has(id) || ordered.length >= this.#maxDocuments) return;
			seen.add(id);
			ordered.push(id);
		};
		for (let hold of holds) add(hold.channelId);
		for (let id of queued) add(id);
		for (let id of recent) add(id);
		return ordered;
	}

	async #warmOne(id: string): Promise<void> {
		if (this.#phase !== "standby") return;
		// Check out any existing entry so no other caller can touch its Yjs doc concurrently.
		let existing = this.#entries.get(id);
		if (existing) this.#entries.delete(id);
		let now = new Date(this.#clock());
		let task = (async () => {
			let result: StandbyPreRead | undefined;
			try {
				result = existing
					? await refreshStandby(existing, this.#storage, now)
					: await prepareStandby(id, this.#storage, now);
			} catch (err) {
				// refreshStandby already destroys `existing` on throw; log gently and continue.
				if (this.#phase === "standby") {
					this.#log.warn(
						`chopin: could not pre-read document ${id.slice(0, 8)} in standby -`,
						err instanceof Error ? err.message : err,
					);
				}
				return;
			}
			if (!result) return;
			if (this.#phase === "standby") {
				let replaced = this.#entries.get(id);
				if (replaced && replaced !== result) destroyStandby(replaced);
				this.#entries.set(id, result);
			} else {
				destroyStandby(result);
			}
		})();
		this.#inFlight.add(task);
		try {
			await task;
		} finally {
			this.#inFlight.delete(task);
		}
	}
}
