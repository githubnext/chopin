import { createHash, randomBytes } from "node:crypto";
import {
	closeSync,
	fsyncSync,
	linkSync,
	mkdirSync,
	openSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { holds, type StartProbe } from "./workspace";

/**
 * A lock file the chopins of a machine take one at a time: an image's build, a Windows session's
 * provision. A lock is a file written whole, onto the disk, and then linked into place, so no chopin
 * reads one half made, even after the machine stopped; it names its holder (its pid, when its process
 * started, when it was taken) and a nonce, so what one holds never recurs. A lock whose holder died
 * (its process is gone, or its number is another process's) is taken over through guards of that
 * lock's own, `<file>.takeover-<lock>-1`, `-2`, …: each is made once, by linking, and removed only by
 * the chopin that made it, or by anyone once that lock is gone for good. So two chopins never both
 * take a lock over, nor does one remove a lock another took meanwhile, and one that died taking it
 * over stops nobody. While it takes a lock over, a chopin also holds the one guard chopins from
 * before took a lock over under, `<file>.takeover`, so none of them takes it over at the same time.
 * A lock whose content doesn't name a holder was never written whole, so it is taken over too. A holder whose start can't be read is held. Letting go removes the lock only while
 * it is this one's. In this process, one caller holds or waits for a lock at a time.
 */

/** How often a lock found held is checked again while it is waited for. */
const CHECK_MS = 5_000;

/** How long a holder file whose content doesn't parse may still be being written. */
const WRITING_MS = 60_000;

/** How many times in a row a lock's name may be refused before the refusal is taken as final. */
const REFUSALS = 50;

export type LockOptions = {
	/** Reads when a process started: a holder is told apart from a process given its number later. */
	probe: StartProbe;
	/** Told once, the first time another chopin is found holding the lock. */
	waiting?: () => void;
	/** How long another chopin may hold the lock before `tooLong` is thrown; for ever without it. */
	waitMs?: number;
	tooLong?: () => Error;
};

/** Each lock file's last caller in this process, which the next waits for. */
const turns = new Map<string, Promise<void>>();

/** What this process's locks and takeovers under way hold: any other naming it was left behind. */
const live = new Set<string>();

/** When this process started, by probe, once read. */
const ownStarts = new WeakMap<StartProbe, string>();

/** Writes `text` to `path` and onto the disk, so a machine stopped later still reads it whole. */
export function writeWhole(path: string, text: string) {
	let handle = openSync(path, "w", 0o600);
	try {
		writeSync(handle, text);
		fsyncSync(handle);
	} finally {
		closeSync(handle);
	}
}

/**
 * Whether `error` is Windows refusing a name for a moment: a file removed while another process
 * reads it keeps its name until that process lets go (`STATUS_DELETE_PENDING`).
 */
function refused(error: unknown) {
	let code = (error as NodeJS.ErrnoException).code;
	return code === "EACCES" || code === "EPERM" || code === "EBUSY";
}

/** What `folder` holds, or nothing when it can't be listed now. */
function names(folder: string) {
	try {
		return readdirSync(folder);
	} catch {
		return [];
	}
}

/** What `path` holds: undefined when it's gone, null when it can't be read now. */
function contents(path: string): string | null | undefined {
	try {
		return readFileSync(path, "utf8");
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null;
	}
}

/**
 * Removes `path`, trying again for a moment while Windows won't let it go (as while another chopin
 * reads it). Says whether it is gone. A lock, or the older guard, this process still couldn't remove
 * is held for as long as the process runs, and taken back by it the next time it takes the lock.
 */
async function remove(path: string) {
	for (let tries = 0;; tries++) {
		try {
			rmSync(path, { force: true });
			return true;
		} catch {
			if (tries === 10) return false;
			await Bun.sleep(50);
		}
	}
}

async function ownStart(probe: StartProbe) {
	let known = ownStarts.get(probe);
	if (known === undefined) {
		known = (await probe(process.pid).catch(() => undefined))?.id;
		if (known !== undefined) ownStarts.set(probe, known);
	}
	return known;
}

/**
 * Whether the holder `text` names has died: its process is gone, or its number is another's. One
 * naming this process is held only while this process holds or takes it. Content that names no
 * holder was never written whole.
 */
async function abandoned(text: string, probe: StartProbe) {
	let held: Record<string, unknown>;
	try {
		held = JSON.parse(text);
	} catch {
		return true;
	}
	if (!Number.isSafeInteger(held?.pid) || (held.pid as number) <= 0) return true;
	if (held.pid === process.pid) return !live.has(text);
	return !await holds(held, pid => probe(pid).catch(() => undefined));
}

function parses(text: string) {
	try {
		JSON.parse(text);
		return true;
	} catch {
		return false;
	}
}

/** Waits for this process's earlier callers of `file`; the returned call lets the next one go. */
async function turn(file: string) {
	let before = turns.get(file);
	let leave!: () => void;
	let mine = new Promise<void>(resolve => {
		leave = resolve;
	});
	turns.set(file, mine);
	await before;
	return () => {
		if (turns.get(file) === mine) turns.delete(file);
		leave();
	};
}

function guardsOf(file: string, lock: string) {
	return `${basename(file)}.takeover-${
		createHash("sha256").update(lock).digest("hex").slice(0, 16)
	}-`;
}

/**
 * Takes over the lock `seen` at `file` for the holder file `holder` (whose content is `mine`): says
 * whether `seen` is gone, taken over by this chopin or another, and false while another takes it over.
 */
async function takeOver(
	file: string,
	seen: string,
	holder: string,
	mine: string,
	probe: StartProbe,
) {
	let folder = dirname(file);
	let guards = guardsOf(file, seen);
	for (let k = 1;; k++) {
		let guard = join(folder, `${guards}${k}`);
		try {
			linkSync(holder, guard);
		} catch (error) {
			if (refused(error)) return false;
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let taker = contents(guard);
			// Its guards go only once `seen` has.
			if (taker === undefined) return true;
			// Another's, unless this chopin made it and couldn't remove it.
			if (taker !== mine) {
				if (taker !== null && await abandoned(taker, probe)) continue;
				return false;
			}
		}
		// Chopins from before take a lock over under one guard, `<file>.takeover`: this one holds it too
		// while it takes the lock over, so none of them takes it over at the same time.
		let older = `${file}.takeover`;
		if (!await holdOlder(older, holder, mine, probe)) {
			await remove(guard);
			return false;
		}
		try {
			if (contents(file) === seen) await remove(file);
			let now = contents(file);
			if (now === seen || now === null) {
				// It couldn't go yet, or can't be told: another may take it over meanwhile, and this one later.
				await remove(guard);
				return false;
			}
			// Guards of a lock gone for good, which nobody takes over again: left if they can't be listed.
			for (let name of names(folder)) {
				if (name.startsWith(guards)) await remove(join(folder, name));
			}
			return true;
		} finally {
			if (contents(older) === mine) await remove(older);
		}
	}
}

/**
 * Links the holder file `holder` (whose content is `mine`) as the one guard chopins from before take
 * a lock over under: says whether it did. False while one of them holds it; one whose taker died is
 * removed first, as they do.
 */
async function holdOlder(older: string, holder: string, mine: string, probe: StartProbe) {
	for (let tries = 0; tries < 2; tries++) {
		try {
			linkSync(holder, older);
			return true;
		} catch (error) {
			if (refused(error)) return false;
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		let taker = contents(older);
		if (taker === mine) return true;
		if (taker === null || (taker !== undefined && !await abandoned(taker, probe))) return false;
		if (taker !== undefined && contents(older) === taker) await remove(older);
	}
	return false;
}

/**
 * Takes the lock at `file`: says whether it did. Waits while another chopin holds it, unless `once`,
 * when it only takes a lock no live chopin holds or takes over.
 */
async function take(
	file: string,
	holder: string,
	mine: string,
	options: LockOptions,
	once: boolean,
) {
	let deadline = Date.now() + (options.waitMs ?? Infinity);
	let held: { seen: string; at: number } | undefined;
	let said = false;
	let refusals = 0;
	for (let wait = 50;; wait = Math.min(wait * 2, 1000)) {
		try {
			linkSync(holder, file);
			return true;
		} catch (error) {
			if (refused(error) && ++refusals <= REFUSALS) {
				if (once) return false;
				await Bun.sleep(Math.min(20 * refusals, 200));
				continue;
			}
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			refusals = 0;
		}
		let seen = contents(file);
		let checked = held !== undefined && held.seen === seen && Date.now() - held.at < CHECK_MS;
		if (typeof seen === "string" && !checked) {
			if (!await abandoned(seen, options.probe)) {
				held = { seen, at: Date.now() };
			} else if (await takeOver(file, seen, holder, mine, options.probe)) {
				continue;
			}
		}
		if (once) return false;
		if (Date.now() > deadline) {
			throw options.tooLong?.() ?? new Error(`Another chopin has held ${file} for too long.`);
		}
		if (!said) {
			said = true;
			options.waiting?.();
		}
		await Bun.sleep(wait);
	}
}

async function acquire(file: string, options: LockOptions, once: boolean) {
	mkdirSync(dirname(file), { recursive: true });
	let start = await ownStart(options.probe);
	let mine = JSON.stringify({
		pid: process.pid,
		...start === undefined ? {} : { processStart: start },
		started: Date.now(),
		nonce: randomBytes(8).toString("hex"),
	});
	let holder = `${file}-${process.pid}-${randomBytes(4).toString("hex")}`;
	live.add(mine);
	let taken = false;
	try {
		writeWhole(holder, mine);
		taken = await take(file, holder, mine, options, once);
	} finally {
		await remove(holder);
		if (!taken) {
			await letOlderGo(file, mine);
			live.delete(mine);
		}
	}
	if (!taken) return undefined;
	return async () => {
		if (contents(file) === mine) await remove(file);
		await letOlderGo(file, mine);
		live.delete(mine);
	};
}

/**
 * Removes the older guard of `file` if it still holds `mine`, as when a takeover couldn't remove it:
 * once this process's lock is let go, every other chopin would otherwise wait on it.
 */
async function letOlderGo(file: string, mine: string) {
	let older = `${file}.takeover`;
	if (contents(older) === mine) await remove(older);
}

/**
 * Takes the lock at `file`, waiting while another chopin holds it (`waiting` hears that once) and
 * taking it over from one that died. Resolves with the call that lets it go.
 */
export async function takeLock(file: string, options: LockOptions) {
	// Another caller in this process holds it, or waits for it first.
	let behind = turns.has(file);
	if (behind) options.waiting?.();
	let leave = await turn(file);
	try {
		let release =
			(await acquire(file, behind ? { ...options, waiting: undefined } : options, false))!;
		return async () => {
			try {
				await release();
			} finally {
				leave();
			}
		};
	} catch (error) {
		leave();
		throw error;
	}
}

/** Holds the lock at `file` while `f` runs (see `takeLock`). */
export async function holdLock<T>(file: string, options: LockOptions, f: () => Promise<T>) {
	let release = await takeLock(file, options);
	try {
		return await f();
	} finally {
		await release();
	}
}

/**
 * The lock at `file`, if no chopin holds it or is taking it over, none in this process included:
 * taken, or taken over from one that died. Undefined, at once, when one does.
 */
export async function tryLock(file: string, probe: StartProbe) {
	if (turns.has(file)) return undefined;
	let leave = await turn(file);
	try {
		let release = await acquire(file, { probe }, true);
		if (!release) {
			leave();
			return undefined;
		}
		return async () => {
			try {
				await release();
			} finally {
				leave();
			}
		};
	} catch (error) {
		leave();
		throw error;
	}
}

/**
 * Removes what chopins that died left of the lock at `file`, other than the lock: guards of locks no
 * longer there, an earlier chopin's one guard (`<file>.takeover`) once its taker is gone, and the
 * files a holder is linked from, once their process is gone (or, when they don't parse, once they
 * are old enough that none is still being written). Called while holding the lock.
 */
export async function clearLeftovers(file: string, probe: StartProbe) {
	let folder = dirname(file);
	let lock = contents(file);
	if (typeof lock !== "string") return;
	let current = guardsOf(file, lock);
	let name = basename(file);
	for (let entry of names(folder)) {
		let path = join(folder, entry);
		if (entry === `${name}.takeover`) {
			let text = contents(path);
			if (typeof text === "string" && await abandoned(text, probe)) await remove(path);
		} else if (entry.startsWith(`${name}.takeover`) && !entry.startsWith(current)) {
			await remove(path);
		} else if (entry.startsWith(`${name}-`)) {
			let text = contents(path);
			if (typeof text !== "string") continue;
			let made = statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0;
			if (parses(text) || Date.now() - made > WRITING_MS) {
				if (await abandoned(text, probe)) await remove(path);
			}
		}
	}
}
