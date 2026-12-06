import { join } from "node:path";
import { errorCode } from "./machine";
import { imageHelperReply } from "./pool-image-helper";
import { type GuestMachines, openGuestMachines, vmCleanups, type VmLaunches } from "./vm-session";

/**
 * Whether a Linux pool machine runs work in guest virtual machines: only where its image sets
 * `CHOPIN_GUEST_VMS=<cpus>:<memoryMiB>`, each guest's size, within the machine's own budget and the
 * bounds the image helper starts guests with, and the helper's VM check passes. No image sets it
 * until guest machines are ready for its work; until then nothing changes.
 */

/** The pool image's setting for guest virtual machines. */
export const GUEST_VMS = "CHOPIN_GUEST_VMS";

/** One guest machine's size. */
export type GuestVmSize = { cpus: number; memoryMiB: number };

/**
 * The guest machine size `value` asks for: none where it isn't set, and an error naming the setting
 * and its form where it is anything but `<cpus>:<memoryMiB>` in whole numbers.
 */
export function guestVmsSetting(value: string | undefined): GuestVmSize | undefined {
	if (value === undefined) return undefined;
	let match = /^([1-9]\d{0,3}):([1-9]\d{0,7})$/.exec(value);
	if (!match) {
		throw new Error(`${GUEST_VMS} must be <cpus>:<memoryMiB> in whole numbers, such as 4:8192.`);
	}
	return { cpus: Number(match[1]), memoryMiB: Number(match[2]) };
}

/**
 * What the image helper's VM check said: the guests it can start, how many at once and how large
 * each may be, or the code of why it can't start any.
 */
export type VmCheck =
	| { ok: true; slots: number; cpus: number; memoryMiB: number; os: string[] }
	| { ok: false; code: string };

/** A positive whole number, as the helper's bounds are. */
function whole(value: unknown) {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** A helper's refusal code: a short word, never words to show as they came. */
const CODE = /^[a-z][a-z0-9-]{0,63}$/;

/** Asks the image helper at `helper` whether this machine can start guest virtual machines. */
export async function vmCheck(helper: string, signal: AbortSignal): Promise<VmCheck> {
	let reply: Record<string, unknown> | undefined;
	try {
		reply = await imageHelperReply(helper, { op: "vm-check" }, signal);
	} catch (error) {
		// It answered, but with nothing that reads as an answer; or it didn't answer at all.
		if (errorCode(error) === "pool-image-helper-malformed") return { ok: false, code: "malformed" };
		return { ok: false, code: "helper-unreachable" };
	}
	if (
		reply?.ok === true && reply.op === "vm-check" && whole(reply.slots) && whole(reply.cpus)
		&& whole(reply.memoryMiB) && Array.isArray(reply.os)
		&& reply.os.every(os => typeof os === "string") && reply.os.includes("linux")
	) {
		return {
			ok: true,
			slots: reply.slots as number,
			cpus: reply.cpus as number,
			memoryMiB: reply.memoryMiB as number,
			os: reply.os as string[],
		};
	}
	// A helper older than the check refuses it as an operation it doesn't know.
	if (
		reply?.ok === false && (reply.op === "vm-check" || reply.op === undefined)
		&& typeof reply.code === "string" && CODE.test(reply.code)
	) {
		return { ok: false, code: reply.code };
	}
	return { ok: false, code: "malformed" };
}

/** How often what an earlier connector left owed is settled again while it is. */
const RECOVERY_RETRY_MS = 60_000;

/**
 * Settles the guest machines `launches` says an earlier connector, or this one, may have left running,
 * through `helper`, and says whether any still is: a record that still owes its machine's stop, or that
 * can't be read. It says so when that first happens, and when it is over.
 */
function guestRecovery(
	launches: VmLaunches,
	helper: string | undefined,
	log: { say(line: string): void; error(line: string): void },
	now = () => performance.now(),
) {
	let settled = -Infinity;
	let told = "";
	/** What may still run, in words; empty where nothing does. */
	let left = () => {
		try {
			let outstanding = launches.outstanding();
			if (!outstanding.length) return "";
			let unreadable = outstanding.filter(entry => entry.unreadable).length;
			return `${outstanding.length} guest machine${
				outstanding.length === 1 ? "" : "s"
			} an earlier start left ${outstanding.length === 1 ? "isn't" : "aren't"} confirmed down${
				unreadable ? ` (${unreadable} with a record that can't be read)` : ""
			}`;
		} catch {
			return "record";
		}
	};
	let tell = (words: string) => {
		if (words === told) return;
		if (words === "record") {
			log.error(
				"Guest VMs: the guest machine record (vm-launches in the connector's folder) isn't a private folder of its own it can read, so this machine builds no repository bases until it is.",
			);
		} else if (words) {
			log.error(
				`Guest VMs: ${words}, so this machine builds no repository bases until ${
					helper
						? "the image helper confirms them down"
						: "an image helper (CHOPIN_IMAGE_HELPER) can stop them"
				}.`,
			);
		} else log.say("Guest VMs: every guest machine an earlier start left is confirmed down.");
		told = words;
	};
	let settle = async () => {
		settled = now();
		if (helper) await launches.settle(helper).catch(() => {});
	};
	return {
		/** Settles what is owed now, at the connector's start. */
		async start() {
			await settle();
			tell(left());
		},
		/**
		 * Whether base builds may run now: nothing is still owed. While something is, it is settled again
		 * at most once a minute.
		 */
		async ready() {
			let words = left();
			if (words && now() - settled >= RECOVERY_RETRY_MS) {
				await settle();
				words = left();
			}
			tell(words);
			return !words;
		},
	};
}

/** What a pool machine does with guest machines. */
export type PoolGuests = {
	/** Its guest machines, where it builds bases in them. */
	guests?: GuestMachines;
	/**
	 * Whether it may build repository bases on the host instead: only where its image didn't ask for
	 * guest machines at all, never where it asked and can't have them.
	 */
	buildsOnHost: boolean;
	/**
	 * Whether a base build may start now: no guest machine an earlier start left still owes its stop.
	 * Until each is confirmed down, the machine builds no bases, in guests or on the host.
	 */
	ready(): Promise<boolean>;
};

/**
 * A pool machine's guest machines, at its start and before it takes any work. First, whatever its
 * image says now, every guest machine its record (`<directory>/vm-launches`) says an earlier start
 * left running is stopped through the helper (see `openGuestMachines`). Then it opens guest machines
 * only where the image sets `CHOPIN_GUEST_VMS` and this machine can give it: a guest larger than the
 * machine's size (`size`) or its runners' budget (`limits`), or than the helper starts, is refused,
 * never made smaller. It says one line of whether guest machines are on, and why not, and an error
 * for a setting it can't use.
 */
export async function poolGuests(options: {
	env: Record<string, string | undefined>;
	directory: string;
	helper: string | undefined;
	/** The machine's size in cores, from its `size:<cores>` label. */
	size: number;
	/** What the machine's runners are held to together. */
	limits: { cpus: number; memoryMib: number };
	log: { say(line: string): void; error(line: string): void };
	check?: typeof vmCheck;
	open?: typeof openGuestMachines;
	signal?: AbortSignal;
	/** The connector's clock, in ms; for tests. */
	now?: () => number;
}): Promise<PoolGuests> {
	let { log, helper } = options;
	let folder = join(options.directory, "vm-launches");
	let launches = vmCleanups(folder);
	let recovery = guestRecovery(launches, helper, log, options.now);
	await recovery.start();
	let buildsOnHost = options.env[GUEST_VMS] === undefined;
	let ready = () => recovery.ready();
	let off = (why: string) => {
		log.say(`Guest VMs: off (${why}).`);
		return { buildsOnHost, ready };
	};
	let refused = (error: string) => {
		log.error(error);
		return off(`${GUEST_VMS} can't be used`);
	};
	let size: GuestVmSize | undefined;
	try {
		size = guestVmsSetting(options.env[GUEST_VMS]);
	} catch (error) {
		return refused((error as Error).message);
	}
	if (!size) return off(`${GUEST_VMS} isn't set`);
	if (!helper) return off("no image helper: set CHOPIN_IMAGE_HELPER");
	if (size.cpus > options.size) {
		return refused(
			`${GUEST_VMS} asks for ${size.cpus} CPUs, more than this machine's ${options.size} (size:${options.size}).`,
		);
	}
	if (size.cpus > options.limits.cpus) {
		return refused(
			`${GUEST_VMS} asks for ${size.cpus} CPUs, more than this machine's runner budget of ${options.limits.cpus} CPUs.`,
		);
	}
	if (size.memoryMiB > options.limits.memoryMib) {
		return refused(
			`${GUEST_VMS} asks for ${size.memoryMiB} MiB, more than this machine's runner budget of ${options.limits.memoryMib} MiB.`,
		);
	}
	let checked = await (options.check ?? vmCheck)(
		helper,
		options.signal ?? AbortSignal.timeout(30_000),
	);
	if (!checked.ok) return off(`the image helper's VM check answered ${checked.code}`);
	if (size.cpus > checked.cpus) {
		return refused(
			`${GUEST_VMS} asks for ${size.cpus} CPUs, more than the image helper starts a guest with (${checked.cpus}).`,
		);
	}
	if (size.memoryMiB > checked.memoryMiB) {
		return refused(
			`${GUEST_VMS} asks for ${size.memoryMiB} MiB, more than the image helper starts a guest with (${checked.memoryMiB} MiB).`,
		);
	}
	let machines: GuestMachines;
	try {
		machines = await (options.open ?? openGuestMachines)({
			folder,
			helper,
			cpus: size.cpus,
			memoryMiB: size.memoryMiB,
			launches,
		});
	} catch (error) {
		return off(`the guest machine record couldn't be opened: ${(error as Error).message}`);
	}
	log.say(
		`Guest VMs: on, ${size.cpus} CPUs and ${size.memoryMiB} MiB each, for repository base builds. Agents keep their sandbox until VM admission.`,
	);
	return { guests: machines, buildsOnHost: false, ready };
}
