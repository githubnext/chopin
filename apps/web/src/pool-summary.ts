import { useEffect, useSyncExternalStore } from "react";
import { sameJson } from "./same-json";

/**
 * What the pool runs and has waiting now on one OS: its runners (each serving one document), the
 * spares ready to take the next document, and the documents waiting for a runner.
 */
export type PoolCount = {
	os: "linux" | "windows";
	runners: number;
	spares: number;
	waiting: number;
	/** The sizes its connected VMs were made at, in cores, each with how many, largest first. */
	made?: { cores: number; machines: number }[];
};

/**
 * The server's pool, as the Machines page shows it: the size each OS's runners are made at, whether
 * the person may change them (an operator), and what runs and waits there now per OS.
 */
export type PoolGroup = {
	/** The cores each OS's new runners are made at. */
	sizes: { linux: number; windows: number };
	operator?: true;
	counts: PoolCount[];
	/**
	 * Whether the pool starts sessions now (`closed`), or waits after they kept failing to start on
	 * its machines (`open`) until it tries one again (`half-open`, from `retryAt`).
	 */
	startBreaker?: {
		state: "closed" | "open" | "half-open";
		openedAt?: string;
		retryAt?: string;
		probing?: true;
	};
};

/** The server's pool, as `GET /api/connector/machines` gives it; none where the server runs none. */
export async function listPool(signal?: AbortSignal): Promise<PoolGroup | undefined> {
	let response = await fetch("/api/connector/machines", { signal });
	let result = await response.json();
	if (!response.ok) throw new Error(result.error ?? "Could not load the pool");
	return result.pool;
}

/** How often the pool is asked again while the Machines page is in view. */
export const LIVE_MS = 3000;

export type LivePool = {
	/** An answer came. */
	loaded: boolean;
	/** The server's pool, where it has one. */
	pool?: PoolGroup;
	/** The server's code for the last failed answer; empty after a good one. */
	error: string;
};

/**
 * One copy of the server's pool for the whole page. `watch` hears each answer that says something
 * new: one that repeats what the page holds is dropped, so a poll every few seconds renders nothing
 * until the pool changes. While anything `poll`s, it is asked again every `interval` ms the page is
 * visible; otherwise it is asked on `load` alone.
 */
export function poolFeed(
	list: (signal: AbortSignal) => Promise<PoolGroup | undefined>,
	{ interval = LIVE_MS, visible = () => true }: { interval?: number; visible?: () => boolean } = {},
) {
	let current: LivePool = { loaded: false, error: "" };
	let listeners = new Set<() => void>();
	let pollers = 0;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let abort: AbortController | undefined;
	let set = (next: LivePool) => {
		current = next;
		for (let listener of listeners) listener();
	};
	let schedule = () => {
		clearTimeout(timer);
		timer = pollers ? setTimeout(() => void load(), interval) : undefined;
	};
	let load = async () => {
		clearTimeout(timer);
		if (visible()) {
			abort?.abort();
			let mine = abort = new AbortController();
			try {
				let pool = await list(mine.signal);
				if (mine.signal.aborted) return;
				let answer: LivePool = { loaded: true, ...(pool ? { pool } : {}), error: "" };
				if (!sameJson(current, answer)) set(answer);
			} catch (error) {
				if (mine.signal.aborted) return;
				let message = error instanceof Error ? error.message : "unavailable";
				if (current.error !== message) set({ ...current, error: message });
			}
		}
		schedule();
	};
	return {
		snapshot: () => current,
		/** Hear each answer; the returned function stops. */
		watch(listener: () => void) {
			listeners.add(listener);
			return () => void listeners.delete(listener);
		},
		/** Ask now, then again every few seconds until the returned function stops. */
		poll() {
			pollers++;
			void load();
			return () => {
				if (--pollers) return;
				clearTimeout(timer);
				timer = undefined;
			};
		},
		load,
	};
}

export const pool = poolFeed(listPool, {
	visible: () => typeof document === "undefined" || document.visibilityState !== "hidden",
});

/**
 * The server's pool as the page last heard it. With `poll`, it is asked again every few seconds
 * while the page is visible; it is also asked on mount and whenever the window regains focus or
 * becomes visible.
 */
export function useLivePool(poll = false): LivePool {
	let value = useSyncExternalStore(pool.watch, pool.snapshot, pool.snapshot);
	useEffect(() => {
		let load = () => void pool.load();
		let stop = poll ? pool.poll() : (load(), undefined);
		window.addEventListener("focus", load);
		document.addEventListener("visibilitychange", load);
		return () => {
			stop?.();
			window.removeEventListener("focus", load);
			document.removeEventListener("visibilitychange", load);
		};
	}, [poll]);
	return value;
}
