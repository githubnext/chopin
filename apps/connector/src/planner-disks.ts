import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { link, readFile, rm, writeFile } from "node:fs/promises";
import type { Output } from "./output";
import { agentFolder, plannerDisk, plannerReset, readPlannerReset, tokenFolder } from "./workspace";
import { removeQuietly } from "./background";
import { shownText } from "./terminal-text";

/** Why a disk Chopin said its document's Planner was reset since goes. */
const RESET = "its Planner was reset in Chopin";

/** The holds this process has on disks, by lock file, each counted once per holder. */
const held = new Map<string, number>();
/** The lock files this process's sweeps hold while they look at a disk and remove it. */
const sweeping = new Set<string>();

function alive(pid: number) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * Takes `<disk>.held`, a file naming this process, unless a live process other than this one holds
 * it; one whose process is gone is taken over. True once it is this process's.
 */
async function lock(path: string): Promise<boolean> {
	for (;;) {
		// Made whole beside it, then linked into place, which fails where it is there: no other
		// process ever reads a lock half written.
		let temporary = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
		await writeFile(temporary, String(process.pid), { mode: 0o600 });
		try {
			await link(temporary, path);
			return true;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		} finally {
			await rm(temporary, { force: true });
		}
		let owner = Number((await readFile(path, "utf8").catch(() => "")).trim());
		if (owner > 0 && owner !== process.pid && alive(owner)) return false;
		// This process's own: a sweep of it, or a launch, has it.
		if (owner === process.pid && (sweeping.has(path) || held.has(path))) return false;
		// Left by a process that is gone, or one this process no longer holds: taken over.
		await rm(path, { force: true });
	}
}

/**
 * Holds a Planner's disk for one launch, so no sweep removes it while its sandbox may use it: from
 * before the disk is made or touched until the backend exits. Holds of one process count. Throws, naming the holder, when
 * another process still holds it after `waitMs` (a sweep finishing, say).
 */
export async function holdDisk(disk: string, waitMs = 10_000): Promise<() => Promise<void>> {
	let path = `${disk}.held`;
	let count = held.get(path) ?? 0;
	if (!count) {
		let until = Date.now() + waitMs;
		while (!await lock(path)) {
			if (Date.now() >= until) {
				let owner = (await readFile(path, "utf8").catch(() => "")).trim();
				throw new Error(`Its disk is in use by another chopin (process ${owner}).`);
			}
			await Bun.sleep(200);
		}
	}
	held.set(path, count + 1);
	let released = false;
	return async () => {
		if (released) return;
		released = true;
		let left = (held.get(path) ?? 1) - 1;
		if (left > 0) {
			held.set(path, left);
			return;
		}
		held.delete(path);
		await removeQuietly(path);
	};
}

/** Removes a Planner's slot: its disk, its token folder and its agents' state. */
export async function removePlannerSlot(slot: string) {
	// An MXC sandbox's disk is a folder; a Windows one's is a file naming its folder.
	await rm(`${slot}.disk`, { recursive: true, force: true });
	await rm(plannerReset(slot), { force: true });
	await rm(tokenFolder(slot), { recursive: true, force: true });
	await rm(agentFolder(slot), { recursive: true, force: true });
}

function sayRemoved(
	output: Output | undefined,
	item: { document: string; repository: string },
	why: string,
) {
	output?.say(
		output.style.dim(
			`… Removed the disk of ${shownText(item.document)}'s Planner (${
				shownText(item.repository)
			}): ${why}. `
				+ "Any commits on it that were never pushed went with it.",
		),
	);
}

/**
 * Before a launch of a document's Planner in `slot`: removes its disk where it was made before the
 * reset Chopin names with the Planner's credential (`reset`, or none), so the Planner starts afresh
 * as Chopin's did. Taken as a launch takes it, so no other launch or sweep has it meanwhile. True
 * once it went.
 */
export async function forgetResetDisk(
	slot: string,
	reset: number | undefined,
	item: { document: string; repository: string; output?: Output },
): Promise<boolean> {
	let disk = plannerDisk(slot);
	if (!existsSync(disk) || await readPlannerReset(slot) === reset) return false;
	// One this process's launch still has is left for it.
	if ((held.get(`${disk}.held`) ?? 0) > 0) return false;
	let release = await holdDisk(disk);
	try {
		await removePlannerSlot(slot);
	} finally {
		await release();
	}
	sayRemoved(item.output, item, RESET);
	return true;
}

/** Records that the disk in `slot` was made after the reset Chopin named, or none. */
export async function stampPlannerReset(slot: string, reset: number | undefined) {
	if (reset === undefined) await rm(plannerReset(slot), { force: true });
	else await writeFile(plannerReset(slot), `${reset}\n`, { mode: 0o600 });
}
