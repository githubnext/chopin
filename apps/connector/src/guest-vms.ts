import { join } from "node:path";
import { background, every, later } from "./background";
import { errorCode } from "./machine";
import { imageHelperReply } from "./pool-image-helper";
import {
	type GuestEgress,
	type GuestMachines,
	openGuestMachines,
	vmCleanups,
	type VmLaunches,
	VmRefused,
} from "./vm-session";

/**
 * Whether a Linux pool machine runs work in guest virtual machines: only where its image was made
 * with `chopin init --guest-size CPUS:MEMORY_MIB`, each guest's size, within the machine's own budget
 * and the bounds the image helper starts guests with, and the helper's VM check passes. No image is
 * made with it until guest machines are ready for its work; until then nothing changes.
 */

/** The `chopin init` option that sizes guest virtual machines. */
export const GUEST_SIZE = "--guest-size";

/** One guest machine's size. */
export type GuestVmSize = { cpus: number; memoryMiB: number };

/** The largest size the option's words can say: 4 digits of CPUs, 8 of MiB. */
const MAX_CPUS = 9_999;
const MAX_MEMORY_MIB = 99_999_999;

/** The size `--guest-size VALUE` asks for: `CPUS:MEMORY_MIB` in whole numbers; undefined for anything else. */
export function guestSizeArgument(value: string): GuestVmSize | undefined {
	let match = /^([1-9]\d{0,3}):([1-9]\d{0,7})$/.exec(value);
	return match ? { cpus: Number(match[1]), memoryMiB: Number(match[2]) } : undefined;
}

/**
 * The size `init` saved, as config.json holds it: none where none was saved, and an error where what
 * is there isn't a size the option could have said, as when config.json was changed by hand.
 */
export function savedGuestSize(value: unknown): GuestVmSize | undefined {
	if (value === undefined) return undefined;
	let { cpus, memoryMiB } = (value && typeof value === "object" ? value : {}) as Record<
		string,
		unknown
	>;
	if (
		!whole(cpus) || !whole(memoryMiB) || (cpus as number) > MAX_CPUS
		|| (memoryMiB as number) > MAX_MEMORY_MIB
	) {
		throw new Error(
			`The saved ${GUEST_SIZE} isn't CPUS:MEMORY_MIB in whole numbers. Make the image again with chopin init ${GUEST_SIZE} CPUS:MEMORY_MIB, such as 4:8192.`,
		);
	}
	return { cpus: cpus as number, memoryMiB: memoryMiB as number };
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

/** How often what an earlier start left owed is settled again while it is. */
const RECOVERY_RETRY_MS = 60_000;
/** How long the connector's start waits for that before it goes on, its base builds held. */
const RECOVERY_START_MS = 60_000;

/** Words a pool machine's guest machines are logged with. */
type GuestLog = { say(line: string): void; error(line: string): void };

/**
 * Runs `run` every `ms` until the returned function stops it; for tests, a clock that only moves
 * when told.
 */
export type Every = (what: string, ms: number, run: () => void) => () => void;

const systemEvery: Every = (what, ms, run) => {
	let timer = every(what, ms, run);
	timer.unref?.();
	return () => clearInterval(timer);
};

/**
 * The recovery of the guest machines `launches` says an earlier start, of this connector or one
 * before it, may have left running: settled through `helper` at the connector's start and again every
 * minute while anything is still owed, for as long as the connector runs, whether or not it builds
 * bases. It says so when something is first owed, and when that is over.
 */
function guestRecovery(options: {
	launches: VmLaunches;
	helper: string | undefined;
	log: GuestLog;
	signal: AbortSignal;
	every: Every;
	later: (what: string, ms: number, run: () => void) => () => void;
}) {
	let { launches, helper, log, signal } = options;
	let told = "";
	/** What may still run, in words; empty where nothing does, "record" where the record can't be trusted. */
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
						? "the image helper confirms them down. It tries again every minute"
						: "an image helper (chopin init --image-helper) can stop them"
				}.`,
			);
		} else log.say("Guest VMs: every guest machine an earlier start left is confirmed down.");
		told = words;
	};
	/** The settle under way: while it is, nothing counts as settled. */
	let settling: Promise<void> | undefined;
	let settle = () => {
		if (settling) return settling;
		let current: Promise<void> | undefined;
		current = (async () => {
			// Kept as under way before it can end, however soon that is.
			await Promise.resolve();
			try {
				if (helper) await launches.settle(helper, signal);
			} catch {
				// What it couldn't settle stays outstanding, for the next try.
			} finally {
				if (settling === current) settling = undefined;
				if (!signal.aborted) tell(left());
			}
		})();
		settling = current;
		return current;
	};
	let stopRepeating: (() => void) | undefined;
	return {
		/**
		 * Settles what is owed at the connector's start, waiting at most a minute, or until the connector
		 * stops, before it goes on; then tries again every minute while anything is still owed.
		 */
		async start() {
			let first = settle();
			let stopWaiting: (() => void) | undefined;
			await Promise.race([
				first,
				new Promise<void>(resolve => {
					let stop = options.later(
						"go on while the guest machines settle",
						RECOVERY_START_MS,
						resolve,
					);
					stopWaiting = stop;
					signal.addEventListener("abort", () => resolve(), { once: true });
				}),
			]);
			stopWaiting?.();
			// A connector that is stopping tries nothing more; its next start does.
			if (signal.aborted) return;
			stopRepeating = options.every(
				"settle the guest machines an earlier start left",
				RECOVERY_RETRY_MS,
				() => {
					if (signal.aborted || settling || !left()) return;
					background("settle the guest machines an earlier start left", settle());
				},
			);
		},
		/** Stops trying, and waits for a settle under way to end; its stops end with `signal`. */
		async stop() {
			stopRepeating?.();
			stopRepeating = undefined;
			await settling;
		},
		/** Whether nothing an earlier start left is still owed, or being settled. */
		settled() {
			if (settling) return false;
			let words = left();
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
	 * Whether a base build may start now: no guest machine an earlier start left still owes its stop
	 * or is being stopped, and a guest's size still fits the runners' budget as it is now. Until then,
	 * the machine builds no bases, in guests or on the host.
	 */
	ready(): boolean;
	/**
	 * Ends the recovery of what earlier starts left, and waits for any stop under way to end: before
	 * the connector lets go of its state folder, on every way it stops, so no other connector shares
	 * the record with it.
	 */
	stop(): Promise<void>;
};

/**
 * A pool machine's guest machines, at its start and before it takes any work. First, whatever its
 * image says, every guest machine its record (`<directory>/vm-launches`) says an earlier start left
 * running is stopped through the helper, and again every minute while one still owes its stop, for as
 * long as the connector runs (`signal`). Then it opens guest machines only where the image sets
 * a size (`guestSize`, as `init --guest-size` saved it) and this machine can give it: a guest larger than the machine's size (`size`) or
 * its runners' budget (`limits`, as it is at the start and before each build), or than the helper
 * starts, is refused, never made smaller. It says one line of whether guest machines are on, and why
 * not, and an error for a setting it can't use.
 */
export async function poolGuests(options: {
	/** Each guest's size, as `init --guest-size` saved it in config.json. */
	guestSize: unknown;
	/** The image's snapshot disk (`init --snapshot-root`): guest machines build bases under it, and none without it. */
	snapshotRoot: string | undefined;
	directory: string;
	helper: string | undefined;
	/** The machine's size in cores, from its `size:<cores>` label. */
	size: number;
	/** What the machine's runners are held to together, now. */
	limits: () => { cpus: number; memoryMib: number };
	log: GuestLog;
	/** The connector's lifetime: recovery stops trying when it ends. */
	signal: AbortSignal;
	check?: typeof vmCheck;
	open?: typeof openGuestMachines;
	every?: Every;
	later?: (what: string, ms: number, run: () => void) => () => void;
	/** Where each guest machine's own proxy lets it go. */
	egress?: GuestEgress;
}): Promise<PoolGuests> {
	let { log, helper } = options;
	let folder = join(options.directory, "vm-launches");
	let launches = vmCleanups(folder);
	// Its own lifetime, which ends with the connector's or with `stop`, whichever comes first.
	let lifetime = new AbortController();
	let signal = AbortSignal.any([options.signal, lifetime.signal]);
	let recovery = guestRecovery({
		launches,
		helper,
		log,
		signal,
		every: options.every ?? systemEvery,
		later: options.later ?? ((what, ms, run) => {
			let timer = later(what, ms, run);
			return () => clearTimeout(timer);
		}),
	});
	let stop = async () => {
		lifetime.abort();
		await recovery.stop();
	};
	await recovery.start();
	let buildsOnHost = options.guestSize === undefined;
	let off = (why: string) => {
		log.say(`Guest VMs: off (${why}).`);
		return { buildsOnHost, ready: () => recovery.settled(), stop };
	};
	let refused = (error: string) => {
		log.error(error);
		return off(`${GUEST_SIZE} can't be used`);
	};
	let size: GuestVmSize | undefined;
	try {
		size = savedGuestSize(options.guestSize);
	} catch (error) {
		return refused((error as Error).message);
	}
	if (!size) return off(`the image was made with no ${GUEST_SIZE}`);
	// A guest builds the bases a host would, under the same snapshot disk: without one, none is built.
	if (!options.snapshotRoot) {
		return refused(
			`${GUEST_SIZE} builds bases in guest machines under --snapshot-root DIRECTORY, and this image has none. Make the image again with chopin init --snapshot-root DIRECTORY ${GUEST_SIZE} CPUS:MEMORY_MIB.`,
		);
	}
	if (!helper) {
		return off("no image helper: make the image again with chopin init --image-helper SOCKET");
	}
	if (size.cpus > options.size) {
		return refused(
			`${GUEST_SIZE} asks for ${size.cpus} CPUs, more than this machine's ${options.size} (size:${options.size}).`,
		);
	}
	let overBudget = (budget: { cpus: number; memoryMib: number }) =>
		size.cpus > budget.cpus
			? `${GUEST_SIZE} asks for ${size.cpus} CPUs, more than this machine's runner budget of ${budget.cpus} CPUs`
			: size.memoryMiB > budget.memoryMib
			? `${GUEST_SIZE} asks for ${size.memoryMiB} MiB, more than this machine's runner budget of ${budget.memoryMib} MiB`
			: undefined;
	let over = overBudget(options.limits());
	if (over) return refused(`${over}.`);
	let checked = await (options.check ?? vmCheck)(
		helper,
		AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
	);
	if (!checked.ok) return off(`the image helper's VM check answered ${checked.code}`);
	if (size.cpus > checked.cpus) {
		return refused(
			`${GUEST_SIZE} asks for ${size.cpus} CPUs, more than the image helper starts a guest with (${checked.cpus}).`,
		);
	}
	if (size.memoryMiB > checked.memoryMiB) {
		return refused(
			`${GUEST_SIZE} asks for ${size.memoryMiB} MiB, more than the image helper starts a guest with (${checked.memoryMiB} MiB).`,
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
			...options.egress ? { egress: options.egress } : {},
		});
	} catch (error) {
		return off(`the guest machine record couldn't be opened: ${(error as Error).message}`);
	}
	log.say(
		`Guest VMs: on, ${size.cpus} CPUs and ${size.memoryMiB} MiB each, for repository base builds. Agents keep their sandbox until VM admission.`,
	);
	// The budget can change while the connector runs: each build checks it as it is then.
	let toldOver: string | undefined;
	let fits = () => {
		let now = overBudget(options.limits());
		if (now && now !== toldOver) {
			log.error(`Guest VMs: ${now} now, so no base build starts until it fits.`);
		} else if (!now && toldOver) {
			log.say("Guest VMs: the runner budget fits a guest machine again.");
		}
		toldOver = now;
		return !now;
	};
	// Checked again as a guest machine starts, after the job was claimed: one that no longer fits
	// doesn't start, and its build ends without running.
	let guests: GuestMachines = {
		...machines,
		startVm: (helper, request, startSignal) => {
			if (!fits()) {
				return Promise.reject(
					new VmRefused(
						"over-budget",
						"The guest machine doesn't fit this machine's runner budget now, so it didn't start.",
					),
				);
			}
			return machines.startVm(helper, request, startSignal);
		},
	};
	return { guests, buildsOnHost: false, ready: () => recovery.settled() && fits(), stop };
}
