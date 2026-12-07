import { lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createConnection, type Socket } from "node:net";
import { join } from "node:path";
import { writeOwn } from "./ai-agent";
import { GuestAgent, GuestChannelError, GuestLauncher, REQUEST_MS } from "./guest-channel";
import { credentialFolder, GUEST_AGENT_PORT, LAUNCHER_PORT } from "./guest-protocol";
import { later } from "./background";
import { imageHelperReply, plainCode } from "./pool-image-helper";
import { launchSecrets, type Proxy, PROXY_USER, startProxy } from "./sandbox-proxy";

/**
 * A guest virtual machine the connector runs on a pool machine, as the base builder sees it: started
 * through the pool image helper on a disk the helper verified, reached through the guest's launcher,
 * and stopped in order. The `vm` sandbox engine opens them with `openGuestMachines`; a pool image
 * without it has no guest machines, and its connector builds bases on the host as before.
 */

/** One of a launch's two output streams. */
export type GuestStream = "stdout" | "stderr";

/** The next byte the host expects of each of a launch's streams. */
export type GuestOffsets = Record<GuestStream, number>;

/** How a launch ended: its exit code, or the signal that ended it. */
export type GuestEnded = { code: number | null; signal: string | null };

/** What the host hears of one launch it attached to. */
export type GuestOutput = {
	/** The launch's bytes from `offset` on, in order, each byte once. */
	output(stream: GuestStream, data: Buffer, offset: number): void;
	/** The launcher no longer held the bytes from `from` up to `to`: they are lost. */
	skipped?(stream: GuestStream, from: number, to: number): void;
	/** How the launch ended, after every byte the launcher still held. */
	exit(ended: GuestEnded): void;
};

/**
 * The guest launcher's requests the builder uses. Each launch id is used once per run of the
 * launcher; a launch's credential files live in its own folder on the guest's tmpfs and are removed
 * when the launch is forgotten.
 */
export type GuestLaunches = {
	start(
		launch: string,
		process: { argv: string[]; env: Record<string, string>; cwd: string },
	): Promise<unknown>;
	attach(launch: string, from: GuestOffsets, handlers: GuestOutput): Promise<unknown>;
	signal(launch: string, signal: "SIGTERM" | "SIGKILL"): Promise<void>;
	put(launch: string, name: string, data: Uint8Array): Promise<unknown>;
	forget(launch: string): Promise<void>;
};

/**
 * What a guest machine may reach: the allow list its own proxy on the host serves (the sandbox's
 * list and the store's host, never anything the guest names), and who hears what it refuses.
 */
export type GuestEgress = {
	hosts: readonly string[];
	refused?: (host: string, port: number, why: string) => void;
};

/** A running guest machine. */
export type VmSession = {
	/** The pool machine's guest slot the machine runs in. */
	slot: number;
	/** Whether the helper restored a checkpoint of its memory rather than booting its disk. */
	restored?: boolean;
	/**
	 * Asks the guest's agent one thing it alone does (its clock, its shutdown), over a connection of
	 * its own through the helper, closed once answered: the connector never holds the agent, which
	 * serves one client at a time and is the helper's for its file systems' freeze. A connection the
	 * helper answers `busy` is asked for again. One deadline covers all of it: `timeoutMs` (20 s unless
	 * said) and `signal`, whichever ends first, which closes its connection at once. A machine whose stop
	 * began refuses (`stopped`). Linux guests only.
	 */
	agent?(
		command: string,
		args?: Record<string, unknown>,
		options?: { timeoutMs?: number; signal?: AbortSignal },
	): Promise<unknown>;
	/**
	 * The only address the guest reaches the network through: `http://HOST:PORT`, with its proxy's
	 * credentials (`http://chopin:SECRET@HOST:PORT`) where the connector serves that proxy, which a
	 * launch gets only in its environment.
	 */
	proxy: string;
	/** What a save of the machine's disk must never hold: its proxy's secret, where it has one. */
	secrets?: readonly string[];
	launcher: GuestLaunches;
	/** Where, in the guest, the launcher keeps credential file `name` of `launch`. */
	credentialFile(launch: string, name: string): string;
	/**
	 * A connection of its own to the guest's launcher, through the helper, once the launcher answers:
	 * for one launch to attach to again when its connection breaks, without touching another's. Its
	 * caller closes it.
	 */
	connectLauncher(signal: AbortSignal): Promise<GuestLauncher>;
	/** Paths, in the guest, on the read-only tools disk the machine runs with. */
	tools: {
		/** Node.js. */
		node: string;
		/** The Atomic package's entry module, which exports `runBlueprintBuild`. */
		atomic: string;
	};
	/**
	 * Stops the machine: asks the guest to shut down, waits for its monitor to exit, then has the
	 * helper take the slot down. Once it returns, nothing writes the machine's disk. Stopping a
	 * stopped machine does nothing.
	 */
	stop(signal: AbortSignal): Promise<void>;
};

/** What a machine runs on: the helper's verified disk for `imageId`, with these resources. */
export type StartVmRequest = {
	imageId: string;
	cpus: number;
	memoryMiB: number;
	/** Whether the guest gets its network card, which reaches only the proxy. */
	tap: boolean;
	/** The host's name for this run of the machine, in its logs. */
	launchId: string;
	/** Starts with its network card closed to everything, the proxy included, until `open-egress`. */
	fenced?: boolean;
	/** `false` boots the verified disk even where the helper verified a memory image to restore. */
	memory?: false;
};

/**
 * Starts a guest machine through the helper at `helper`, answering once its launcher answers.
 * A refusal throws `VmRefused` with the helper's code.
 */
export type StartVm = (
	helper: string,
	request: StartVmRequest,
	signal: AbortSignal,
) => Promise<VmSession>;

/** The `vm` engine's guest machines, with the resources a base build's machine gets. */
export type GuestMachines = { startVm: StartVm; cpus: number; memoryMiB: number };

/** Why the helper didn't start a guest machine: its own code, and what it said. */
export class VmRefused extends Error {
	override name = "VmRefused";
	constructor(
		readonly code: string,
		message: string,
		/**
		 * Where a start failed and the machine it may have started couldn't be confirmed down: takes it
		 * down, for the caller to try again before it gives the machine's disk back.
		 */
		readonly cleanup?: (signal: AbortSignal) => Promise<void>,
		options?: ErrorOptions,
	) {
		super(message, options);
	}
}

/** Where the read-only tools disk is in a guest, and what the connector runs from it. */
export const GUEST_TOOLS = {
	node: "/opt/chopin/node/bin/node",
	atomic: "/opt/chopin/atomic/index.js",
};

/** How long a guest's own shutdown may take before the helper takes its machine down. */
const SHUTDOWN_MS = 20_000;
/** How often a failed start's cleanup is tried before it goes to the caller, and how far apart. */
const CLEANUP_ATTEMPTS = 3;
const CLEANUP_WAIT_MS = 1_000;
/** The longest first line the helper answers a stream request with. */
const MAX_STREAM_ANSWER = 4 * 1024;
/** How long the helper has to answer a stream request's first line. */
const STREAM_ANSWER_MS = 10_000;

/**
 * A stream into the guest machine `imageId` through the pool image helper: its vsock `port` (the
 * guest agent's or the launcher's) or, read-only, its serial console from its first byte, and only
 * while the machine runs as `launchId`: the helper refuses one for another launch (`other-launch`)
 * or for none (`not-running`), so a stream never reaches a later machine on the same disk. The helper
 * answers one line, `{"ok":true,"op":…}`, and then carries the stream on the same connection until
 * the machine stops; nothing is sent before that line. The connector never reaches the machine's
 * monitor or its sockets itself.
 */
export function helperStream(
	helper: string,
	request:
		| { op: "vsock"; imageId: string; port: number; launchId: string }
		| { op: "console"; imageId: string; launchId: string },
	signal: AbortSignal,
	answerMs = STREAM_ANSWER_MS,
): Promise<Socket> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		let socket = createConnection({ path: helper });
		let answer = Buffer.alloc(0);
		let done = false;
		// Only the helper's first line has a deadline; the stream it then carries has none.
		let late = later(
			"end a stream request the pool image helper didn't answer",
			answerMs,
			() =>
				fail(new VmRefused("timeout", "The pool image helper didn't answer the stream request.")),
		);
		let fail = (error: Error) => {
			if (done) return;
			done = true;
			clearTimeout(late);
			signal.removeEventListener("abort", stop);
			socket.destroy();
			reject(error);
		};
		let stop = () => fail(signal.reason instanceof Error ? signal.reason : new Error("Stopped."));
		signal.addEventListener("abort", stop, { once: true });
		socket.once(
			"error",
			error =>
				fail(
					new VmRefused(
						"helper-unreachable",
						`Can't reach the pool image helper: ${error.message}`,
					),
				),
		);
		socket.once(
			"close",
			() =>
				fail(new VmRefused("closed", "The pool image helper closed the stream before answering.")),
		);
		socket.once("connect", () => socket.write(`${JSON.stringify(request)}\n`));
		let reading = (chunk: Buffer) => {
			answer = Buffer.concat([answer, chunk]);
			let newline = answer.indexOf(0x0a);
			if ((newline === -1 ? answer.length : newline) > MAX_STREAM_ANSWER) {
				return fail(new VmRefused("malformed", "The pool image helper's answer is too long."));
			}
			if (newline === -1) return;
			let reply: Record<string, unknown> | undefined;
			try {
				reply = JSON.parse(answer.subarray(0, newline).toString("utf8"));
			} catch {
				reply = undefined;
			}
			if (reply?.ok !== true || reply.op !== request.op) {
				let code = typeof reply?.code === "string" ? reply.code : "malformed";
				return fail(new VmRefused(code, `The pool image helper refused ${request.op} (${code}).`));
			}
			done = true;
			clearTimeout(late);
			signal.removeEventListener("abort", stop);
			socket.off("data", reading);
			socket.removeAllListeners("error");
			socket.removeAllListeners("close");
			socket.pause();
			let rest = answer.subarray(newline + 1);
			if (rest.length) socket.unshift(rest);
			resolve(socket);
		};
		socket.on("data", reading);
	});
}

/**
 * Which guest machines this connector may have running, kept on disk in its own `folder`: by image,
 * the launch it started there and how far it got. A start is written down before the helper is
 * asked (`starting`), so a connector that stops anywhere after still knows it; it is `running` once
 * its session answers and `stopping` once its stop begins, and is forgotten only once the helper
 * confirms the machine down, or refuses the start in a way that leaves nothing behind. Each change
 * names the launch it is about and is made only where that launch is still the one written down, so
 * a late cleanup of an earlier launch never touches a later one's. A `running` launch whose session
 * this connector holds (`hold`, from its start's answer until its stop begins) is its engine's: no
 * other machine starts on that image's disk meanwhile, and `settle` leaves it be. Every other launch
 * owes a cleanup, one `running` that no session holds included: its connector stopped, or its stop
 * began and didn't see it down. A later start of the same image runs that cleanup first, and `settle`
 * runs every one owed, as at the connector's start, when this connector holds no session yet. What
 * is there but can't be read as a launch is never replaced: no machine starts on that image's disk
 * until someone looks.
 */
export function vmCleanups(folder: string) {
	let path = (imageId: string) => {
		if (!LAUNCH_ID.test(imageId)) throw new VmRefused("malformed", "That isn't an image id.");
		return join(folder, `${imageId}.launch`);
	};
	let unreadable = () =>
		new VmRefused(
			"launch-unreadable",
			"What the connector wrote down of this disk's guest machine can't be read, so none starts on it.",
		);
	/** The launch written down for `imageId` and how far it got; nothing where none is written. */
	let find = (imageId: string): { launchId: string; state: LaunchState } | undefined => {
		let file = path(imageId);
		let stat;
		try {
			stat = lstatSync(file, { throwIfNoEntry: false });
		} catch (error) {
			// A folder on the way that is a file holds no launch.
			if ((error as NodeJS.ErrnoException).code === "ENOTDIR") return undefined;
			throw unreadable();
		}
		if (!stat) return undefined;
		let record: unknown;
		try {
			record = stat.isFile() ? JSON.parse(readFileSync(file, "utf8")) : undefined;
		} catch {}
		let { launchId, state } = (record ?? {}) as { launchId?: unknown; state?: unknown };
		if (
			typeof launchId === "string" && LAUNCH_ID.test(launchId)
			&& (state === "starting" || state === "running" || state === "stopping")
		) {
			return { launchId, state };
		}
		throw unreadable();
	};
	let write = (imageId: string, launchId: string, state: LaunchState) => {
		if (!LAUNCH_ID.test(launchId)) throw new VmRefused("malformed", "That isn't a launch id.");
		let file = path(imageId);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		writeOwn(file, JSON.stringify({ launchId, state }));
	};
	let unrecorded = () =>
		new VmRefused("launch-unrecorded", "That launch isn't the one written down for this disk.");
	/** The launch whose session this connector holds, by image. */
	let held = new Map<string, string>();
	/** Whether `imageId`'s launch is `running` with its session held here, so its own engine's. */
	let holds = (imageId: string) => {
		let record = find(imageId);
		return record?.state === "running" && held.get(imageId) === record.launchId;
	};
	/** The launch of `imageId` that may still run and owes its cleanup. */
	let owed = (imageId: string) => (holds(imageId) ? undefined : find(imageId)?.launchId);
	let clear = (imageId: string, launchId: string) => {
		if (find(imageId)?.launchId === launchId) rmSync(path(imageId), { force: true });
	};
	/** The images the record folder names a launch for; none where it isn't there yet. */
	/**
	 * Whether the record's folder is there: false where it isn't yet; true where it is a private folder
	 * of the connector's own (a real folder, not a link, its owner's, nobody else's to write); it
	 * throws for anything else, before anything in it is read or acted on.
	 */
	let trusted = () => {
		let entry;
		try {
			entry = lstatSync(folder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
			throw error;
		}
		if (
			!entry.isDirectory() || (process.getuid && entry.uid !== process.getuid())
			|| (entry.mode & 0o022) !== 0
		) {
			throw new VmRefused(
				"launch-unrecorded",
				"The connector's guest machine record isn't a private folder of its own.",
			);
		}
		return true;
	};
	let images = () => {
		if (!trusted()) return [];
		return readdirSync(folder, { withFileTypes: true }).filter(entry =>
			entry.name.endsWith(".launch")
		).map(
			entry => entry.name.slice(0, -".launch".length),
		).filter(id => LAUNCH_ID.test(id));
	};
	let turns = new Map<string, Promise<void>>();
	/** Runs `work` once every earlier one for `imageId` is over: one at a time per image. */
	let serial = async <T>(imageId: string, work: () => Promise<T>): Promise<T> => {
		let before = turns.get(imageId);
		let done!: () => void;
		let mine = new Promise<void>(resolve => {
			done = resolve;
		});
		turns.set(imageId, mine);
		try {
			await before;
			return await work();
		} finally {
			done();
			if (turns.get(imageId) === mine) turns.delete(imageId);
		}
	};
	return {
		find,
		owed,
		holds,
		serial,
		/** This connector holds `launchId`'s session, from its start's answer until its stop begins. */
		hold(imageId: string, launchId: string) {
			held.set(imageId, launchId);
		},
		/** Its stop began: until it is confirmed down, the launch owes its cleanup. */
		release(imageId: string, launchId: string) {
			if (held.get(imageId) === launchId) held.delete(imageId);
		},
		/** Writes `launchId` down for `imageId` as `starting`, only where nothing is written. */
		begin(imageId: string, launchId: string) {
			if (find(imageId)) throw unrecorded();
			write(imageId, launchId, "starting");
		},
		/** Moves `launchId` of `imageId` on to `state`, only where it is the launch written down. */
		move(imageId: string, launchId: string, state: "running" | "stopping") {
			if (find(imageId)?.launchId !== launchId) throw unrecorded();
			write(imageId, launchId, state);
		},
		/** Forgets `launchId` of `imageId`, only where it is the launch written down. */
		clear,
		/**
		 * Makes the record's folder where there is none (0700), and throws where what is there isn't a
		 * folder of the connector's own it can read and write: a start could write nothing there.
		 */
		prepare() {
			mkdirSync(folder, { recursive: true, mode: 0o700 });
			trusted();
			// A start writes its launch here before it asks for a machine: one that couldn't, as on a
			// folder or a mount that is read-only, fails now, by writing a file as a start would.
			let probe = join(folder, `.write-check-${process.pid}`);
			try {
				rmSync(probe, { force: true });
				writeFileSync(probe, "", { mode: 0o600, flag: "wx" });
				rmSync(probe, { force: true });
				// And read as a later start, or the next connector, reads it.
				readdirSync(folder);
			} catch {
				throw new VmRefused(
					"launch-unrecorded",
					"The connector can't write its guest machine record, so no guest machine starts.",
				);
			}
		},
		/**
		 * Every image whose record still owes a cleanup, or can't be read as a launch: what a guest
		 * machine may still be running for. An image a start or settle of this connector is working on
		 * right now isn't counted: that work ends it either way. None where the record folder isn't there
		 * yet; it throws where the folder can't be read.
		 */
		outstanding() {
			let left: Array<{ imageId: string; unreadable: boolean }> = [];
			for (let imageId of images()) {
				if (turns.has(imageId)) continue;
				try {
					if (owed(imageId)) left.push({ imageId, unreadable: false });
				} catch {
					left.push({ imageId, unreadable: true });
				}
			}
			return left;
		},
		/**
		 * Runs every cleanup owed through `helper`; a confirmed one is forgotten, the rest kept. A record
		 * folder that isn't there yet owes none; one that can't be read throws.
		 */
		async settle(helper: string, signal?: AbortSignal) {
			for (let imageId of images()) {
				// A connector that is stopping leaves the rest for its next start.
				if (signal?.aborted) return;
				// One this connector is starting or settling right now is left to that work.
				if (turns.has(imageId)) continue;
				await serial(imageId, async () => {
					let launch: string | undefined;
					try {
						launch = owed(imageId);
					} catch {
						// Can't be read: left as it is, for someone to look at.
						return;
					}
					if (!launch) return;
					let bound = AbortSignal.timeout(SHUTDOWN_MS + 30_000);
					await stopMachine(
						helper,
						imageId,
						launch,
						signal ? AbortSignal.any([signal, bound]) : bound,
					)
						.then(() => clear(imageId, launch), () => {});
				});
			}
		},
	};
}

/** How far a launch written down in `vmCleanups` got. */
type LaunchState = "starting" | "running" | "stopping";

/** How long a relay into a guest is asked for again while the helper can't open one yet. */
const RELAY_RETRY_MS = 30_000;

/**
 * `helperStream`, asked for again, waiting a little longer each time, while the helper says it can't
 * open the relay now: it carries as many as it may already (`busy`), or the guest's port takes no
 * connection yet (`guest-refused`, as before its launcher listens); for at most `retryMs` in all.
 */
export async function relayStream(
	helper: string,
	request: Parameters<typeof helperStream>[1],
	signal: AbortSignal,
	retryMs = RELAY_RETRY_MS,
) {
	let until = performance.now() + retryMs;
	for (let wait = 250;; wait = Math.min(wait * 2, 4_000)) {
		// Each try answers within what the whole wait has left, so all of it ends in `retryMs`: a wait
		// that ended late leaves no time, and no try.
		let left = until - performance.now();
		if (left <= 0) {
			throw new VmRefused("timeout", "The pool image helper didn't open the relay in time.");
		}
		try {
			return await helperStream(
				helper,
				request,
				signal,
				Math.min(STREAM_ANSWER_MS, left),
			);
		} catch (error) {
			let again = error instanceof VmRefused
				&& (error.code === "busy" || error.code === "guest-refused") && !signal.aborted
				&& performance.now() + wait < until;
			if (!again) throw error;
			// A wait the caller gives up on ends at once.
			await new Promise<void>((resolve, reject) => {
				let stop = () => {
					clearTimeout(timer);
					reject(signal.reason ?? new Error("Stopped."));
				};
				let timer = later("ask again for a relay into a guest machine", wait, () => {
					signal.removeEventListener("abort", stop);
					resolve();
				});
				signal.addEventListener("abort", stop, { once: true });
			});
		}
	}
}

/**
 * How long one ask of the guest's agent may take, all of it (its connection, asked for again while
 * the helper answers `busy`, the agent's resync and the command), where its caller says no less.
 */
const AGENT_ASK_MS = 20_000;
/** How long a start waits for the guest's launcher to answer `hello`, all of it, retries included. */
const LAUNCHER_ANSWER_MS = RELAY_RETRY_MS + REQUEST_MS;

/**
 * Asks the guest's agent of `launchId`'s machine for `command`, over a connection opened for it and
 * closed once answered, whatever came of it. One deadline covers all of it: `timeoutMs`
 * (`AGENT_ASK_MS` unless said) and `signal`, whichever ends first; it closes the connection at once,
 * so the agent is never held past it.
 */
async function askAgent(
	helper: string,
	imageId: string,
	launchId: string,
	command: string,
	args: Record<string, unknown> | undefined,
	options: { timeoutMs?: number; signal?: AbortSignal },
) {
	let timeoutMs = options.timeoutMs ?? AGENT_ASK_MS;
	let until = performance.now() + timeoutMs;
	let deadline = AbortSignal.any([
		...options.signal ? [options.signal] : [],
		AbortSignal.timeout(timeoutMs),
	]);
	let left = () => Math.max(until - performance.now(), 1);
	let late = () =>
		options.signal?.aborted
			? options.signal.reason
			: new VmRefused("timeout", `The guest agent didn't answer ${command} in time.`);
	let stream = await relayStream(
		helper,
		{ op: "vsock", imageId, port: GUEST_AGENT_PORT, launchId },
		deadline,
		left(),
	).catch(error => {
		throw deadline.aborted ? late() : error;
	});
	let cut = () => stream.destroy();
	deadline.addEventListener("abort", cut, { once: true });
	try {
		if (deadline.aborted) throw late();
		let agent = await GuestAgent.open(stream, { timeoutMs: left() });
		return await agent.execute(command, args, { timeoutMs: left() });
	} catch (error) {
		throw deadline.aborted ? late() : error;
	} finally {
		deadline.removeEventListener("abort", cut);
		stream.destroy();
	}
}

/**
 * A connection to the guest's launcher of `launchId`'s machine once it answers `hello`, and the boot
 * that answered. A relay that closes with nothing at all from the guest, as one does while the
 * guest's launcher isn't listening yet at boot, is opened again with a short wait; one that closes
 * after any byte of an answer isn't. One deadline covers it all, `LAUNCHER_ANSWER_MS` and `signal`,
 * whichever ends first: the launcher it opened is closed at once then.
 */
async function launcherAnswers(
	helper: string,
	imageId: string,
	launchId: string,
	signal: AbortSignal,
) {
	let until = performance.now() + LAUNCHER_ANSWER_MS;
	let deadline = AbortSignal.any([signal, AbortSignal.timeout(LAUNCHER_ANSWER_MS)]);
	let left = () => Math.max(until - performance.now(), 1);
	let late = () =>
		signal.aborted
			? signal.reason
			: new VmRefused("guest-unreachable", "The guest machine's launcher didn't answer in time.");
	for (let wait = 250;; wait = Math.min(wait * 2, 2_000)) {
		let stream = await relayStream(
			helper,
			{ op: "vsock", imageId, port: LAUNCHER_PORT, launchId },
			deadline,
			left(),
		).catch(error => {
			throw deadline.aborted ? late() : error;
		});
		let launcher = new GuestLauncher(stream);
		let cut = () => launcher.close();
		deadline.addEventListener("abort", cut, { once: true });
		try {
			if (deadline.aborted) throw late();
			// Which boot of the guest answered: any later connection must reach this one.
			// The start's deadline is hello's alone: the launcher it answers keeps a request's own.
			let { boot } = await launcher.hello({ timeoutMs: left() });
			if (deadline.aborted) throw late();
			return { launcher, boot };
		} catch (error) {
			launcher.close();
			if (deadline.aborted) throw late();
			let unheard = error instanceof GuestChannelError && error.code === "closed"
				&& launcher.received === 0;
			if (!unheard || wait >= left()) throw error;
			await new Promise<void>((resolve, reject) => {
				let stop = () => {
					clearTimeout(timer);
					reject(late());
				};
				let timer = later("ask a guest's launcher again", wait, () => {
					deadline.removeEventListener("abort", stop);
					resolve();
				});
				deadline.addEventListener("abort", stop, { once: true });
			});
		} finally {
			deadline.removeEventListener("abort", cut);
		}
	}
}

/** A launch id or image id as the helper takes it. */
const LAUNCH_ID = /^[A-Za-z0-9._-]{1,64}$/;

/** The guest machines this connector may have running, as `vmCleanups` keeps them. */
export type VmLaunches = ReturnType<typeof vmCleanups>;

/**
 * The `vm` engine's guest machines, each start written down in the connector's own `folder`: what
 * the connector opens them with, once, before it takes any work. Every cleanup still owed there, a
 * machine a connector before this one handed off and left running included, is run through
 * `helper` first; a machine still owed after that keeps its disk from any other start. They start
 * only through that same helper, which alone knows the machines this record names: a start that
 * names another is refused (`helper-mismatch`), asking nothing.
 */
export async function openGuestMachines(options: {
	folder: string;
	helper: string;
	cpus: number;
	memoryMiB: number;
	/**
	 * The record of `folder` this connector already keeps, so one record knows every session it holds;
	 * its keeper settles what it owes, on its own cadence.
	 */
	launches?: VmLaunches;
	/** Where each machine's own proxy lets it go; without it, the connector serves no proxy. */
	egress?: GuestEgress;
}): Promise<GuestMachines> {
	// The one helper, as given: what the caller's options say later changes nothing.
	let { folder, helper: opened, cpus, memoryMiB } = options;
	let launches = options.launches ?? vmCleanups(folder);
	// A record no start could write fails here, before any work is taken, not at the first start.
	launches.prepare();
	// A record the caller keeps is settled by the caller, on its own cadence.
	if (!options.launches) await launches.settle(opened);
	let start = createStartVm(launches, options.egress);
	return {
		startVm: async (helper, request, signal) => {
			if (helper !== opened) {
				throw new VmRefused(
					"helper-mismatch",
					"A guest machine starts only through the pool image helper its connector opened them with.",
				);
			}
			return await start(helper, request, signal);
		},
		cpus,
		memoryMiB,
	};
}

/**
 * Starts a guest machine through the helper at `helper`, answering once its launcher answers, its
 * launch written down in `launches` throughout. A refusal throws `VmRefused` with the helper's code;
 * a boot that timed out is tried once more. Starts of one image take turns.
 */
export function createStartVm(launches: VmLaunches, egress?: GuestEgress): StartVm {
	return (helper, request, signal) =>
		launches.serial(
			request.imageId,
			() => startMachine(helper, request, signal, launches, egress),
		);
}

async function startMachine(
	helper: string,
	request: StartVmRequest,
	signal: AbortSignal,
	cleanups: VmLaunches,
	egress?: GuestEgress,
): Promise<VmSession> {
	let { imageId, launchId } = request;
	if (!LAUNCH_ID.test(imageId) || !LAUNCH_ID.test(launchId)) {
		throw new VmRefused("malformed", "A guest machine needs a plain image id and launch id.");
	}
	let unrecorded = (cause?: unknown) =>
		new VmRefused(
			"launch-unrecorded",
			"The connector couldn't write down its guest machine, so none runs.",
			undefined,
			{ cause },
		);
	/**
	 * Forgets `launch` once the helper confirmed it down, or that its start left nothing: only where it
	 * is still the launch written down, and a record that won't go only costs one more stop.
	 */
	let forgetting = (launch: string) => () => {
		try {
			cleanups.clear(imageId, launch);
		} catch {}
	};
	let forget = forgetting(launchId);
	let earlier: ReturnType<VmLaunches["find"]>;
	try {
		earlier = cleanups.find(imageId);
	} catch (error) {
		throw error instanceof VmRefused ? error : unrecorded(error);
	}
	if (earlier && cleanups.holds(imageId)) {
		throw new VmRefused(
			"vm-running",
			"A guest machine this connector started still runs on this disk, so no other starts.",
		);
	}
	// A machine an earlier start or stop of this image, or a connector before this one, may have left
	// running goes first, or nothing starts.
	if (earlier) {
		let launch = earlier.launchId;
		let owed = (cleanupSignal: AbortSignal) =>
			stopMachine(helper, imageId, launch, cleanupSignal).then(forgetting(launch));
		try {
			await owed(AbortSignal.timeout(SHUTDOWN_MS + 30_000));
		} catch {
			throw new VmRefused(
				"cleanup-pending",
				"A guest machine an earlier start left may still run on this disk, so none starts.",
				owed,
			);
		}
	}
	// Written down before the helper is asked, so a connector that stops anywhere after still knows it.
	try {
		cleanups.begin(imageId, launchId);
	} catch (error) {
		throw unrecorded(error);
	}
	let ask = () =>
		imageHelperReply(helper, {
			op: "start-vm",
			imageId,
			cpus: request.cpus,
			memoryMiB: request.memoryMiB,
			tap: request.tap,
			os: "linux",
			launchId,
			fenced: request.fenced === true,
			...request.memory === false ? { memory: false } : {},
		}, signal);
	/**
	 * Takes down the machine this start may have started, and only it (by its launch id), whatever the
	 * caller's signal; a few times, then, unconfirmed, it hands the caller the cleanup with `error`.
	 */
	let undo = async (error: Error) => {
		// Confirmed down, the launch is forgotten; until then it stays written down as `starting`.
		let cleanup = (cleanupSignal: AbortSignal) =>
			stopMachine(helper, imageId, launchId, cleanupSignal).then(forget);
		for (let attempt = 0; attempt < CLEANUP_ATTEMPTS; attempt++) {
			try {
				await cleanup(AbortSignal.timeout(SHUTDOWN_MS + 30_000));
				return error;
			} catch {
				await new Promise<void>(resolve =>
					later("try a guest machine's cleanup again", CLEANUP_WAIT_MS, () => resolve())
				);
			}
		}
		// Still written down as `starting`, so a caller that gives up never loses it (see `vmCleanups`).
		return new VmRefused(
			"cleanup-unconfirmed",
			`${error.message} The machine it may have started isn't confirmed down.`,
			cleanup,
		);
	};
	let reply: Record<string, unknown>;
	try {
		reply = await ask();
		if (reply.ok === false && reply.op === "start-vm" && reply.code === "boot-timeout") {
			reply = await ask();
		}
	} catch (error) {
		// No answer, or one cut short: the helper may have started the machine all the same.
		throw await undo(error instanceof Error ? error : new Error(String(error)));
	}
	if (reply.ok === false && reply.op === "start-vm") {
		let code = typeof reply.code === "string" ? reply.code : "malformed";
		let refused = new VmRefused(
			code,
			`The pool image helper didn't start the guest machine (${code}).`,
		);
		// The helper takes down all a refused start set up before it answers; only one it couldn't
		// (`start-unclean`), or a refusal without its code, may have left the machine running.
		if (code === "start-unclean" || typeof reply.code !== "string") throw await undo(refused);
		forget();
		throw refused;
	}
	let { slot, proxy } = reply;
	// Any other answer may have started a machine this connector can't use: it is taken down.
	if (
		reply.ok !== true || reply.op !== "start-vm" || typeof slot !== "number"
		|| !Number.isSafeInteger(slot) || slot < 0 || typeof proxy !== "string" || !proxyAddress(proxy)
	) {
		throw await undo(
			new VmRefused("malformed", "The pool image helper's answer to start-vm can't be used."),
		);
	}
	let reached: string = proxy;
	// The machine's own proxy, on the address its slot's rules let it reach and nowhere else, served
	// only to requests that name its secret; it goes when the machine does.
	let served: Proxy | undefined;
	let secrets = launchSecrets();
	let secret = egress ? secrets.issue() : undefined;
	let unserve = async () => {
		if (secret) secrets.end(secret);
		await served?.close().catch(() => {});
	};
	if (egress) {
		// The address and port as the helper named them, which its slot's rules let the guest reach.
		let address = proxyAddress(reached)!;
		try {
			served = await startProxy({
				hosts: egress.hosts,
				launches: secrets,
				secretIn: "authorization",
				listen: address,
				...egress.refused ? { refused: egress.refused } : {},
			});
		} catch (error) {
			throw await undo(
				new VmRefused(
					"proxy-unavailable",
					"The connector couldn't serve the guest machine's proxy on its address.",
					undefined,
					{ cause: error },
				),
			);
		}
		reached = `http://${PROXY_USER}:${secret}@${address.host}:${address.port}`;
	}
	let launcher: GuestLauncher | undefined;
	let boot: string | undefined;
	try {
		({ launcher, boot } = await launcherAnswers(helper, imageId, launchId, signal));
	} catch (error) {
		await unserve();
		throw await undo(
			error instanceof VmRefused || error instanceof GuestChannelError
				? error
				: new VmRefused("guest-unreachable", "The guest machine's launcher didn't answer."),
		);
	}
	// Its session answers: it is its engine's now, once that is written down; a machine that can't
	// be is taken down rather than left looking like an unfinished start.
	try {
		cleanups.move(imageId, launchId, "running");
	} catch (error) {
		launcher.close();
		await unserve();
		throw await undo(unrecorded(error));
	}
	cleanups.hold(imageId, launchId);
	let stopping: Promise<void> | undefined;
	let stopped = false;
	/** Its stop began: from then on, nothing new reaches the machine. */
	let ended = false;
	return {
		slot,
		proxy: reached,
		// The secret as the guest's clients send it too, base64 in their proxy authentication.
		...secret
			? { secrets: [secret, Buffer.from(`${PROXY_USER}:${secret}`).toString("base64")] }
			: {},
		restored: reply.restored === true,
		launcher,
		// A machine whose stop began reaches nothing more, its agent included.
		agent: (command, args, options = {}) =>
			ended
				? Promise.reject(new VmRefused("stopped", "The guest machine is stopped or stopping."))
				: askAgent(helper, imageId, launchId, command, args, options),
		credentialFile: (launch, name) => `${credentialFolder(launch)}/${name}`,
		// Only while this session lasts, and only to this boot of its guest: the helper finds a guest
		// by its image, which a later launch on the same disk shares.
		connectLauncher: async connectSignal => {
			let gone = () =>
				new VmRefused(
					"vm-stopped",
					"This guest machine's session has ended, so nothing reaches it.",
				);
			// Still this session's machine: its stop hasn't begun, and its launch is the one written down
			// as running on the disk (a machine restored from a checkpoint keeps its boot id).
			let current = () => {
				let record: ReturnType<VmLaunches["find"]>;
				try {
					record = cleanups.find(imageId);
				} catch {
					record = undefined;
				}
				if (ended || record?.launchId !== launchId || record.state !== "running") throw gone();
			};
			current();
			let another = new GuestLauncher(
				await relayStream(
					helper,
					{ op: "vsock", imageId, port: LAUNCHER_PORT, launchId },
					connectSignal,
				),
			);
			// A caller that gives up before the launcher answers gets no connection.
			let abandon = () => another.close();
			connectSignal.addEventListener("abort", abandon, { once: true });
			try {
				connectSignal.throwIfAborted();
				let answered = await another.hello();
				connectSignal.throwIfAborted();
				current();
				if (answered.boot !== boot) {
					throw new VmRefused(
						"other-boot",
						"The guest launcher that answered isn't this machine's, so it isn't used.",
					);
				}
				return another;
			} catch (error) {
				another.close();
				throw connectSignal.aborted ? connectSignal.reason : error;
			} finally {
				connectSignal.removeEventListener("abort", abandon);
			}
		},
		tools: GUEST_TOOLS,
		// One stop at a time; once it confirmed the machine down, stopping again does nothing, and a
		// stop that failed may be tried again.
		stop: stopSignal => {
			ended = true;
			if (stopped) return Promise.resolve();
			return stopping ??= (async () => {
				try {
					// From here the machine owes its cleanup, should this stop not see it through: no session
					// holds it, whether or not `stopping` could be written down, so a later start of its
					// image or `settle` takes it down.
					cleanups.release(imageId, launchId);
					try {
						cleanups.move(imageId, launchId, "stopping");
					} catch {}
					// A machine being stopped reaches nothing more.
					await unserve();
					// The guest's own shutdown, unless the caller can't wait for it.
					if (!stopSignal.aborted) {
						await Promise.race([
							askAgent(helper, imageId, launchId, "guest-shutdown", undefined, {
								timeoutMs: SHUTDOWN_MS,
								signal: stopSignal,
							}),
							new Promise((_, reject) =>
								stopSignal.addEventListener("abort", () => reject(stopSignal.reason), {
									once: true,
								})
							),
						]).catch(() => {});
					}
					launcher!.close();
					await stopMachine(helper, imageId, launchId);
					stopped = true;
					forget();
				} finally {
					stopping = undefined;
				}
			})();
		},
	};
}

/** `http://A.B.C.D:PORT`, an IPv4 address and a port the guest can reach, or nothing else. */
function proxyAddress(proxy: string): { host: string; port: number } | undefined {
	let match = /^http:\/\/(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})$/.exec(proxy);
	if (!match) return undefined;
	let [, ...parts] = match;
	let port = Number(parts.pop());
	let host = parts.join(".");
	// One address of one host: never every address, nor every host's.
	if (host === "0.0.0.0" || host === "255.255.255.255") return undefined;
	return parts.every(part => Number(part) <= 255 && String(Number(part)) === part) && port >= 1
			&& port <= 65_535
		? { host, port }
		: undefined;
}

/**
 * Has the helper replace the fence on machine `imageId`'s slot with its usual rules, so its guest may
 * reach its own proxy and nothing else: only once Chopin said the guest may have the network
 * (`awaitPlannerFence`), and only while the slot runs `launchId` (`other-launch` otherwise, so a late
 * answer never opens a replacement machine's network). Anything but the helper's answer that it did
 * throws `VmRefused` with the helper's code. That leaves the machine's network unconfirmed, not
 * fenced: the helper may have changed its rules and lost its answer, so the caller stops the machine
 * and confirms it down before anything runs in it.
 */
export async function openEgress(
	helper: string,
	imageId: string,
	launchId: string,
	signal: AbortSignal,
) {
	if (!LAUNCH_ID.test(imageId) || !LAUNCH_ID.test(launchId)) {
		throw new VmRefused("malformed", "A guest machine needs a plain image id and launch id.");
	}
	let reply = await imageHelperReply(
		helper,
		{ op: "open-egress", imageId, launchId },
		signal,
	).catch(() => undefined);
	if (reply?.ok === true && reply.op === "open-egress") return;
	throw new VmRefused(
		!reply
			? "helper-unreachable"
			: reply.ok === false && reply.op === "open-egress"
			? plainCode(reply.code)
			: "malformed",
		"The pool image helper didn't confirm it opened the guest machine's network, so nothing runs in it.",
	);
}

/**
 * Has the helper take machine `imageId` down, only where it runs as `launchId`: a stop answered for
 * it, or its own refusal that no such machine runs (`not-running`), confirms it down. Anything else,
 * a stop for another launch included (`other-launch`), throws: the machine may still write its disk.
 */
async function stopMachine(
	helper: string,
	imageId: string,
	launchId: string,
	signal = AbortSignal.timeout(SHUTDOWN_MS + 30_000),
) {
	let reply = await imageHelperReply(helper, { op: "stop-vm", imageId, launchId }, signal).catch(
		() => undefined,
	);
	if (
		reply?.op === "stop-vm"
		&& (reply.ok === true || reply.ok === false && reply.code === "not-running")
	) {
		return;
	}
	throw new VmRefused(
		reply?.op === "stop-vm" && typeof reply.code === "string" ? reply.code : "helper-unreachable",
		"The pool image helper didn't take the guest machine down.",
	);
}
