import { mkdtemp, rm } from "node:fs/promises";
import { lstatSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { readOwn, writeOwn } from "./ai-agent";
import { every } from "./background";
import { baseBuildRequest } from "./machine";
import { type HostSnapshotPaths, runHostSnapshots } from "./snapshot-engine";
import { snapshotObject } from "./snapshot-json";

/** How often an idle pool machine asks Chopin which repository bases to keep ready. */
export const PREFETCH_EVERY_MS = 10 * 60_000;
/** The most bases Chopin names at once, as `/api/connector/base-prefetch` answers. */
const PREFETCH_MAX = 3;
/**
 * The most bases a pool machine keeps in its base cache: the ones Chopin named last and, after
 * them, the ones its wakes and prefetches used most recently. Each is the size of its repository's
 * disk image, so the cache stays a few of them, whatever repositories the machine served before.
 */
export const BASE_CACHE_LIMIT = 6;
/** How often a prefetch checks that the machine is still idle, so a Planner or build stops it. */
const IDLE_CHECK_MS = 250;

const HELPER_ID = /^[a-z0-9][a-z0-9-]{0,62}$/;
const CONTENT_ID = /^base-[a-f0-9]{32}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const STORAGE_ID = /^[A-Za-z0-9_-]{1,128}$/;
const BLOB_HOST = /^[a-z0-9]{3,24}\.blob\.core\.windows\.net$/;
/** Atomic's base cache: a folder per store (16 hex) holding `<raw SHA-256>.<ext>` and its stamp. */
const STORE_SCOPE = /^[0-9a-f]{16}$/;
const STAMP = /^([0-9a-f]{64})\.stamp\.json$/;

/** A base Chopin named for this machine to keep ready, with a credential that reads it alone. */
export type BasePrefetch = {
	id: string;
	contentId: string;
	rawSha256: string;
	compactSha256: string;
	url: string;
	credential: { type: "azure-sas"; sas: string; expiresAt: string };
};

/**
 * The bases Chopin's answer names, or none when it isn't one: at most `PREFETCH_MAX`, each read
 * from its own base prefix (`<container>/<repository>/_bases/<id>`) of one blob store, with a
 * credential that hasn't ended.
 */
export function prefetchesOf(value: unknown): BasePrefetch[] | undefined {
	let bases = snapshotObject(value)?.bases;
	if (!Array.isArray(bases) || bases.length > PREFETCH_MAX) return undefined;
	let named: BasePrefetch[] = [];
	for (let entry of bases) {
		let base = snapshotObject(entry);
		let key = snapshotObject(base?.credential);
		if (!base || !key) return undefined;
		let { id, contentId, rawSha256, compactSha256, url, host } = base;
		if (
			typeof id !== "string" || !HELPER_ID.test(id)
			|| typeof contentId !== "string" || !CONTENT_ID.test(contentId)
			|| typeof rawSha256 !== "string" || !DIGEST.test(rawSha256)
			|| typeof compactSha256 !== "string" || !DIGEST.test(compactSha256)
			|| typeof host !== "string" || !BLOB_HOST.test(host) || typeof url !== "string"
			|| key.type !== "azure-sas" || typeof key.sas !== "string" || !key.sas
			|| typeof key.expiresAt !== "string" || !(Date.parse(key.expiresAt) > Date.now())
		) return undefined;
		let prefix = `https://${host}/`;
		let parts = url.startsWith(prefix) ? url.slice(prefix.length).split("/") : [];
		if (
			parts.length !== 4 || !parts.every(part => STORAGE_ID.test(part)) || parts[2] !== "_bases"
			|| parts[3] !== id
		) return undefined;
		named.push({
			id,
			contentId,
			rawSha256,
			compactSha256,
			url,
			credential: { type: "azure-sas", sas: key.sas, expiresAt: key.expiresAt },
		});
	}
	return named;
}

/** How many of this process's wakes and saves read each base cache now, and an eviction under way. */
const readers = new Map<string, number>();
const evicting = new Map<string, Promise<void>>();

/**
 * Holds the base cache at `folder` for a read (a wake's fetch and mount, or a save's diff against
 * its base) until the returned call: no eviction of this process runs meanwhile, and one under way
 * is waited for first.
 */
export async function enterBaseCache(folder: string) {
	while (evicting.has(folder)) await evicting.get(folder);
	readers.set(folder, (readers.get(folder) ?? 0) + 1);
	let left = false;
	return () => {
		if (left) return;
		left = true;
		let others = readers.get(folder)! - 1;
		if (others) readers.set(folder, others);
		else readers.delete(folder);
	};
}

/** Runs `read` while it holds the base cache at `folder` (`enterBaseCache`). */
export async function readingBaseCache<T>(folder: string, read: () => Promise<T>): Promise<T> {
	let leave = await enterBaseCache(folder);
	try {
		return await read();
	} finally {
		leave();
	}
}

/** Runs `evict` while nothing reads the base cache at `folder`; says whether it ran. */
function evictingBaseCache(folder: string, evict: () => void) {
	if (readers.has(folder) || evicting.has(folder)) return false;
	let done = Promise.withResolvers<void>();
	evicting.set(folder, done.promise);
	try {
		evict();
		return true;
	} finally {
		evicting.delete(folder);
		done.resolve();
	}
}

/** Where this machine notes when it last used each cached base, by its raw SHA-256. */
function usesPath(paths: Pick<HostSnapshotPaths, "staging">) {
	return join(paths.staging, "base-cache-uses.json");
}

function readUses(paths: Pick<HostSnapshotPaths, "staging">): Record<string, number> {
	try {
		let value = snapshotObject(JSON.parse(readOwn(usesPath(paths)) ?? "{}"));
		let uses: Record<string, number> = {};
		for (let [raw, at] of Object.entries(value ?? {})) {
			if (DIGEST.test(raw) && typeof at === "number" && Number.isFinite(at)) uses[raw] = at;
		}
		return uses;
	} catch {
		return {};
	}
}

/**
 * Notes that this machine used the base whose raw SHA-256 is `raw` now: a wake fetched it, or a
 * prefetch made sure of it. What an eviction keeps first (`evictBases`). A note that can't be
 * written only orders a later eviction less well, so it never stops the wake or prefetch: says
 * whether it was written.
 */
export function noteBaseUse(
	paths: Pick<HostSnapshotPaths, "staging">,
	raw: string,
	at = Date.now(),
) {
	if (!DIGEST.test(raw)) return false;
	let uses = readUses(paths);
	uses[raw] = at;
	try {
		writeOwn(usesPath(paths), JSON.stringify(uses));
		return true;
	} catch {
		return false;
	}
}

/** The bases in Atomic's base cache at `folder`: each one's raw SHA-256 and the folder it is in. */
function cachedBases(folder: string) {
	let folders = [folder];
	for (let entry of readdirSync(folder, { withFileTypes: true })) {
		if (entry.isDirectory() && STORE_SCOPE.test(entry.name)) folders.push(join(folder, entry.name));
	}
	let found: Array<{ raw: string; folder: string }> = [];
	for (let scope of folders) {
		for (let name of readdirSync(scope)) {
			let raw = STAMP.exec(name)?.[1];
			if (raw) found.push({ raw, folder: scope });
		}
	}
	return found;
}

/**
 * Removes the cached bases past `BASE_CACHE_LIMIT`: those used least recently go first, and the ones
 * in `keep` never. A base's stamp goes before its image, so Atomic never finds a stamp without its
 * image; a base removed is fetched again by the next wake that needs it. Runs only while no wake or
 * save of this process reads the cache, and only while `idle` still says so. Says how many it removed.
 */
export function evictBases(
	paths: Pick<HostSnapshotPaths, "baseCache" | "staging">,
	keep: ReadonlySet<string>,
	idle: () => boolean,
	limit = BASE_CACHE_LIMIT,
) {
	let removed = 0;
	evictingBaseCache(paths.baseCache, () => {
		let uses = readUses(paths);
		let cached = cachedBases(paths.baseCache);
		let order = cached.toSorted((a, b) =>
			Number(keep.has(b.raw)) - Number(keep.has(a.raw)) || (uses[b.raw] ?? 0) - (uses[a.raw] ?? 0)
		);
		for (let { raw, folder } of order.slice(Math.max(limit, keep.size))) {
			if (keep.has(raw) || !idle()) break;
			rmSync(join(folder, `${raw}.stamp.json`), { force: true });
			for (let name of readdirSync(folder)) {
				if (name.startsWith(`${raw}.`) && !lstatSync(join(folder, name)).isDirectory()) {
					rmSync(join(folder, name), { force: true });
				}
			}
			delete uses[raw];
			removed++;
		}
		writeOwn(usesPath(paths), JSON.stringify(uses));
	});
	return removed;
}

/** A signal that aborts with `signal`, or as soon as `idle` stops saying the machine is idle. */
function whileIdle(idle: () => boolean, signal: AbortSignal) {
	let stop = new AbortController();
	let check = every("check that the machine is still idle", IDLE_CHECK_MS, () => {
		if (!idle()) stop.abort();
	});
	if (!idle()) stop.abort();
	return {
		signal: AbortSignal.any([signal, stop.signal]),
		[Symbol.dispose]: () => clearInterval(check),
	};
}

/**
 * Downloads `base` into Atomic's base cache (`host ensure`) with its credential alone, in a private
 * folder of its own; says whether Atomic made sure of exactly that base.
 */
async function ensureBase(tools: HostSnapshotPaths, base: BasePrefetch, signal: AbortSignal) {
	let cwd = await mkdtemp(join(tools.staging, "prefetch-"));
	try {
		let credentialFile = join(cwd, "base-store.json");
		writeOwn(credentialFile, JSON.stringify(base.credential));
		let answer = await runHostSnapshots({
			engine: tools.engine,
			cwd,
			args: ["host", "ensure", base.contentId, "--json"],
			env: {
				baseStoreUrl: base.url,
				baseCredentialFile: credentialFile,
				baseCacheDir: tools.baseCache,
			},
			signal,
		});
		let ensured = snapshotObject(snapshotObject(answer.value)?.base);
		return answer.code === 0 && ensured?.baseId === base.contentId
			&& ensured.rawSha256 === base.rawSha256 && ensured.compactSha256 === base.compactSha256;
	} finally {
		await rm(cwd, { recursive: true, force: true });
	}
}

export type PrefetchOptions = {
	url: string;
	machine: string;
	tools: HostSnapshotPaths;
	/** Whether the machine runs nothing now: no Planner, no run and no build. */
	idle: () => boolean;
	/** This process's monotonic clock, in milliseconds. */
	now?: () => number;
};

/**
 * What an idle pool machine does between asks for a base build: at most every `PREFETCH_EVERY_MS`,
 * it asks Chopin which bases to keep ready (the current bases of the repositories its Planners asked
 * for most recently, for this machine's OS and pool image) and downloads each one not cached yet, so
 * a Planner woken here later downloads only its saved files. It stops as soon as the machine takes a
 * Planner, a run or a build, and then keeps the cache to `BASE_CACHE_LIMIT` bases.
 */
export function basePrefetcher(options: PrefetchOptions) {
	let now = options.now ?? (() => performance.now());
	let next = 0;
	return async (signal: AbortSignal) => {
		if (now() < next || !options.idle() || signal.aborted) return;
		next = now() + PREFETCH_EVERY_MS;
		using watch = whileIdle(options.idle, signal);
		let named = prefetchesOf(
			await baseBuildRequest(options.url, options.machine, "base-prefetch", {}, watch.signal)
				.catch(() => undefined),
		);
		if (!named) return;
		let keep = new Set<string>();
		for (let base of named) {
			if (watch.signal.aborted) return;
			let ensured = await readingBaseCache(
				options.tools.baseCache,
				() => ensureBase(options.tools, base, watch.signal),
			).catch(() => false);
			if (!ensured) continue;
			keep.add(base.rawSha256);
			noteBaseUse(options.tools, base.rawSha256);
		}
		if (!watch.signal.aborted) evictBases(options.tools, keep, options.idle);
	};
}
