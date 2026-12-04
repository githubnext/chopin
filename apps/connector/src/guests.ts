import { randomBytes } from "node:crypto";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import type { SandboxReport } from "@chopin/protocol/connector";
import { plannerDisk, segment } from "./workspace";
import { removePlannerSlot } from "./planner-disks";

/**
 * Where guest launches keep what they leave on the host, `<base>/guests`. A guest launch is one
 * whose requester isn't the machine's owner: a teammate's on a Shared machine, or anyone's on a
 * pool machine, which the server owns. Nothing of one is shared with another launch, nor read from
 * the owner: each has a folder here of its own, removed when it ends, and the connector removes
 * every one left at its start, as a connector that crashed or was killed leaves them (see
 * `sweepGuests`).
 */
export const GUESTS = "guests";

/**
 * What one guest launch keeps on the host, all in one private folder (0700) of its own,
 * `<base>/guests/<launch>`:
 * - `repo`: its repository, cloned with its own GitHub token (see `Checkouts.guest`), whose git
 *   directory its microVM clones from, read-only;
 * - `slot`: the name its token folder (`<slot>.tokens`) and agent state (`<slot>.agent`) are made
 *   from (see `tokenFolder` and `agentFolder`);
 * - `journal`: a run's journal (see `prepareWorkspace`).
 *
 * Its microVM's `nvx` keeps OpenVMM's log and report where every launch's does, in a folder of its
 * own in the temporary directory, which no microVM is given (see `sweepRunFolders`): a folder here
 * would make the path of the VM's control socket in it longer than a unix socket's may be.
 */
export type GuestFolder = {
	folder: string;
	repo: string;
	slot: string;
	journal: string;
};

/**
 * A new guest launch's places in `<base>/guests/<name>-<random>`: unique to it, so a launch that
 * starts while another of the same work is still ending never shares a folder with it. Nothing is
 * made until `makeGuestFolder`.
 */
export function guestFolder(directory: string, name: string): GuestFolder {
	let folder = join(directory, GUESTS, `${segment(name)}-${randomBytes(6).toString("hex")}`);
	return {
		folder,
		repo: join(folder, "repo"),
		slot: join(folder, "launch"),
		journal: join(folder, "journal.json"),
	};
}

/** Makes a guest launch's folder, and `<base>/guests` above it, private to the connector (0700). */
export async function makeGuestFolder(guest: GuestFolder) {
	await mkdir(guest.folder, { recursive: true, mode: 0o700 });
}

/**
 * Removes everything a guest launch left on the host: its clone, its tokens, its agent state and its
 * journal. Links in it are removed, never followed.
 */
export async function endGuestLaunch(guest: GuestFolder) {
	await rm(guest.folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/**
 * Where a guest Planner of `document` keeps its disk while it runs on this machine:
 * `<base>/guests/planners/<document>`, named as a Planner's slot is (`<slot>.disk`, its `.image`
 * record, `<slot>.server` and `<slot>.reset`; see `plannerDisk`). Its tokens and agent state are its
 * launches' own (see `guestFolder`).
 */
export function guestPlannerSlot(directory: string, document: string) {
	return join(directory, GUESTS, "planners", segment(document));
}

/** Makes the folder of guest Planners' disks, private to the connector (0700). */
export async function makeGuestPlannerFolder(directory: string) {
	await mkdir(join(directory, GUESTS, "planners"), { recursive: true, mode: 0o700 });
}

/**
 * Removes a guest Planner's disk, once it no longer runs on this machine, and lets the sandbox go of
 * what it keeps of it beside the disk (see `Sandbox.forgetDisk`). Call it holding the disk (see
 * `holdDisk`). Its unpushed commits go with it; its sessions are in its repository's database.
 */
export async function forgetGuestPlanner(
	slot: string,
	forgetDisk?: (disk: string) => Promise<void>,
) {
	await removePlannerSlot(slot);
	await forgetDisk?.(plannerDisk(slot));
}

/**
 * Removes every guest launch's folder and every guest Planner's disk in `<base>/guests`, letting the
 * sandbox go of what it keeps of each disk (`forgetDisk`). Run as the connector starts, holding the
 * state directory's lock, once its sandbox has ended what a connector that died left running and
 * before it takes any work, and again once a revoked machine's launches have stopped: what is there
 * is what nothing runs now, which no later launch may read. What can't be removed now (a file
 * Windows still holds open) is left for the next sweep; nothing reads it meanwhile.
 */
export async function sweepGuests(
	directory: string,
	forgetDisk?: (disk: string) => Promise<void>,
) {
	let planners = join(directory, GUESTS, "planners");
	for (let name of await readdir(planners).catch(() => [] as string[])) {
		if (name.endsWith(".disk")) await forgetDisk?.(join(planners, name)).catch(() => {});
	}
	await rm(join(directory, GUESTS), {
		recursive: true,
		force: true,
		maxRetries: 5,
		retryDelay: 200,
	}).catch(() => {});
}

/**
 * Whether this machine's sandbox runs guest launches apart, so its connector says so to Chopin
 * (`CONNECTOR_GUESTS_HEADER`) and Chopin may place them here.
 *
 * A pool machine (`pool`) serves one document's launches, each in a sandbox of its own (an MXC
 * sandbox, a Windows session or an NVX microVM), on a machine that holds nothing of any person's.
 * A person's machine runs a teammate's launch only in an NVX microVM. Never in a Windows session
 * there: its account reaches whatever the machine lets every signed-in account reach, the owner's
 * folders such as C:\src among them (`WINDOWS_GUESTS`).
 */
export function runsGuestLaunches(report: SandboxReport, options: { pool: boolean }) {
	return options.pool
		? report.engine === "mxc" || report.engine === "windows" || report.engine === "nvx"
		: report.engine === "nvx";
}
