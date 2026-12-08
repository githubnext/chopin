import { join } from "node:path";
import { mkdirSync } from "node:fs";
import { arch } from "node:os";
import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough, type Readable, Writable } from "node:stream";
import type { AgentKind, SandboxReport } from "@chopin/protocol/connector";
import type { AiRelay } from "./ai-relay";
import {
	type FastForward,
	type GuestRepository,
	type SupportHost,
	type Unsupported,
	unsupportedWords,
} from "./launch-spec";
import { background } from "./background";

export { SandboxRefused } from "./launch-spec";
export type { Unsupported } from "./launch-spec";

/** What one agent or Planner process is started with, and what its sandbox is given. */
export type Launch = {
	command: string[];
	cwd: string;
	/** The whole environment the process gets, before the guest's own (see `vmSpec`). */
	env: NodeJS.ProcessEnv;
	/** Whether it has a stdin to write to; its stdout and stderr are always pipes. */
	stdin: "pipe" | "ignore";
	/** Directories it writes beside its working directory, which are made where they aren't yet. */
	writable?: string[];
	/**
	 * Its own paths in the connector's state directory: its token folder and its agent state. It
	 * reads them, and writes the ones that are also writable.
	 */
	own?: string[];
	/** The agent's state directory, made for this launch and among `own`, which it writes. */
	agentHome?: string;
	/** Host folders it only reads: a Planner's checkout, its own clone, files and all. */
	reads?: string[];
	/**
	 * The repository its guest clones and works in (see `GuestRepository`), from the git directory of
	 * its launch's own clone.
	 */
	repository?: GuestRepository;
	/** The folder its work lasts in between its launches, which outlives it (a Planner's). */
	disk?: string;
	snapshot?: { exportsDirectory: string; slot: string };
	/** A restored Planner's branch head, which its guest moves to before the agent starts. */
	fastForward?: FastForward;
	/**
	 * What it is, as `chopin status` names a launch waiting for room in the machine's pool, and the
	 * refusal of one that waited too long names the agents filling it: "the Planner of <document>".
	 */
	what?: string;
	/** Which room it is let in with: a Planner's, or a build's (see `ResourceLimits`). */
	kind: AgentKind;
};

/**
 * A started process: its stdout and stderr are always pipes. It emits `workload` once its sandbox
 * starts the agent. A launch in a Windows session carries `stopSession`, which ends it with its
 * session (see `createWindowsSandbox`).
 */
export type Spawned = ChildProcess & {
	stdout: Readable;
	stderr: Readable;
	stopSession?: (graceMs: number) => Promise<void>;
	/**
	 * Translates a sandbox path (such as `Sandbox.work` or a repository path under it) into the
	 * concrete path the started launch actually sees on disk (see `createWindowsSandbox`).
	 */
	relocate?: (path: string) => string;
};

/** Where agents are started: each in a sandbox of its own. */
export type Sandbox = {
	report: SandboxReport;
	/** Start `launch` in a sandbox of its own. Throws a `SandboxRefused` for a launch it can't give one. */
	spawn(launch: Launch): Spawned;
	/** The loopback relay through which its launches reach Chopin's credential proxy. */
	aiRelay?: AiRelay;
	/**
	 * The exact HTTP proxy URL launches inside this sandbox use to reach `host.chopin.internal`
	 * (such as `http://10.0.2.2:<port>` in Linux MXC bubblewrap), written into a `0600` `<file>.proxy`
	 * sidecar beside each launch's credential-relay stand-in file so the stand-in file stays
	 * byte-identical `{"url","token"}` for older readers while new readers bind strictly to that proxy.
	 */
	relayProxy?: string;
	/** What a process its guest starts needs to reach out: the proxy's variables. */
	guestEnvironment?: Record<string, string>;
	/**
	 * `value` naming each host address in it as its guests reach that address: one on the host's
	 * loopback by the host's name in a guest (see `hostLoopbackInGuest`).
	 */
	reached?: (value: string) => string;
	/** How a run's agent starts the MCP bridge to Chopin's tools for its run, beside it. */
	bridge: { command: string; args: string[] };
	/** The folder its guests clone their repositories in (see `guestRepositoryPath`). */
	work: string;
	/** Makes the folder at `path` a launch's work lasts in (a Planner's, see `plannerDisk`). */
	makeDisk?(path: string): Promise<void>;
	/**
	 * Lets go of what the sandbox keeps for the Planner disk at `path` outside it, once the disk is
	 * removed and while it is held (see `holdDisk`): a guest Planner leaving the machine. A sandbox
	 * that keeps nothing beside a disk has none.
	 */
	forgetDisk?(path: string): Promise<void>;
	allow?(entry: string): void;
	/**
	 * Lets guests reach this machine's loopback `port` until the returned function runs: a launch's own
	 * service, such as a Planner's snapshot service. A port allowed before stays allowed after.
	 */
	allowLaunchPort?(port: number): () => void;
	/**
	 * What an MXC sandbox staged on this machine: the MXC release and the SHA-256 of its program, and
	 * the tools its launches run their programs from, by key (see `mxcTools`, and `windowsToolsStore`
	 * on Windows), for `init` to record.
	 */
	staged?: { mxc: { version: string; sha256: string }; tools: string[] };
	close(): Promise<void>;
};

/** A machine that can't run Chopin's work: nothing pairs, connects or starts, and `words` say why. */
export class MachineUnsupported extends Error {
	override name = "MachineUnsupported";
	constructor(readonly support: Unsupported) {
		super(unsupportedWords(support).join("\n"));
	}
}

/** Start `launch` in `sandbox`. There is no other way to start an agent. */
export function spawnIn(sandbox: Sandbox, launch: Launch): Spawned {
	return sandbox.spawn(launch);
}

/** The machine as the support check reads it. */
export function systemSupportHost(): SupportHost {
	return { platform: process.platform, arch: arch() };
}

/**
 * How a launch joins the pool's cgroup (see `cgroupCap`) before it starts anything: its shell
 * writes itself into the `cgroup.procs` its first argument names, then becomes the sandbox, so it
 * starts in the pool. One that can't join starts nothing.
 */
export const JOIN_POOL = 'echo $$ > "$1" || exit 125; shift; ';

/**
 * How a launch's shell puts it first for the kernel to end when the pool's memory runs out (see
 * `LaunchShare.oomScoreAdj`): it raises its own `oom_score_adj` to its first argument, which every
 * process it starts inherits, then goes on. One that can't starts nothing.
 */
export const ENDED_FIRST = 'echo "$1" > /proc/self/oom_score_adj || exit 125; shift; ';

/**
 * A launch the machine's pool had no room for in time (see `ResourcePool.admit`), in the
 * connector's own words, which name what the machine runs (`roomRefusal`). A launch that ends so
 * emits `no-room` with it before it exits, and its run tells Chopin `NO_ROOM_RUN`.
 */
export class NoRoom extends Error {
	override name = "NoRoom";
}

/**
 * A launch the machine ended because its pool's memory ran out while it ran (`LaunchShare.ended`).
 * The launch emits `out-of-memory` with it as it exits, and its run tells Chopin
 * `OUT_OF_MEMORY_RUN`.
 */
export class OutOfMemory extends Error {
	override name = "OutOfMemory";
}

/** A launch's start, once it may start, and what lets go of what it holds if it never does. */
export type Starter = { start(): Spawned; cancel(): void | Promise<void> };

/**
 * A launch whose sandbox starts once `starting` gives it its start: one the machine's pool has no
 * room for yet waits for room. Until then its stdin is kept for the workload, a stop starts nothing
 * and ends it at once (`starting`'s signal ends its waits), and a start that can't be made ends it
 * with exit 1 and why on its stderr. Once started it is the sandbox's launch. With
 * `options.session`, its `stopSession` awaits cancellation and cleanup before resolving.
 */
export function awaitingStart(
	stdin: "pipe" | "ignore",
	starting: (signal: AbortSignal) => Promise<Starter>,
	options?: { session?: boolean },
): Spawned {
	let child: Spawned | undefined;
	let stopped: NodeJS.Signals | undefined;
	let waits = new AbortController();
	let queue: Buffer[] = [];
	let ending = false;
	let input = stdin === "pipe"
		? new Writable({
			write(chunk: Buffer, _encoding, done) {
				if (child) child.stdin?.write(chunk);
				else queue.push(chunk);
				done();
			},
			final(done) {
				if (child) child.stdin?.end();
				else ending = true;
				done();
			},
		})
		: null;
	let stop = (signal: NodeJS.Signals) => {
		if (stopped) return;
		stopped = signal;
		waits.abort(new Error("stopped"));
	};
	let launch = Object.assign(new EventEmitter(), {
		stdin: input,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(signal?: NodeJS.Signals | number) {
			if (child) return child.kill(signal);
			stop(typeof signal === "string" ? signal : "SIGTERM");
			return true;
		},
		relocate(path: string) {
			return child?.relocate?.(path) ?? path;
		},
	});
	Object.defineProperty(launch, "pid", { enumerable: true, get: () => child?.pid });
	let ended = false;
	let end = (code: number | null, signal: NodeJS.Signals | null, said?: string) => {
		if (ended) return;
		ended = true;
		if (said) launch.stderr.write(said);
		launch.exitCode = code;
		launch.signalCode = signal;
		launch.emit("exit", code, signal);
		launch.stdout.end();
		launch.stderr.end();
		input?.destroy();
		launch.emit("close", code, signal);
	};
	let failed = (error: unknown) => {
		if (stopped) return end(null, stopped);
		if (error instanceof NoRoom) launch.emit("no-room", error);
		end(1, null, `${error instanceof Error ? error.message : String(error)}\n`);
	};
	let ready = (async () => {
		let starter: Starter;
		try {
			starter = await starting(waits.signal);
		} catch (error) {
			return failed(error);
		}
		if (stopped) {
			try {
				await starter.cancel();
			} finally {
				end(null, stopped);
			}
			return;
		}
		let started: Spawned;
		try {
			started = starter.start();
		} catch (error) {
			if (options?.session) {
				try {
					await starter.cancel();
				} finally {
					failed(error);
				}
				return;
			}
			return failed(error);
		}
		child = started;
		// Its close comes once what it printed has passed through.
		let flushed = Promise.all(
			[launch.stdout, launch.stderr].map(stream =>
				new Promise(resolve => stream.once("finish", resolve))
			),
		);
		started.stdout.pipe(launch.stdout);
		started.stderr.pipe(launch.stderr);
		for (let chunk of queue) started.stdin?.write(chunk);
		queue = [];
		if (ending) started.stdin?.end();
		// What ended it is said before its exit, as the started process says it.
		started.once("out-of-memory", error => launch.emit("out-of-memory", error));
		started.once("exit", (code, signal) => {
			launch.exitCode = code;
			launch.signalCode = signal;
			launch.emit("exit", code, signal);
		});
		started.once("close", (code, signal) => {
			background("close a launch", flushed.then(() => launch.emit("close", code, signal)));
		});
		started.once("error", error => launch.emit("error", error));
		started.once("workload", () => launch.emit("workload"));
	})();
	background("start a launch that waited for room", ready);
	if (options?.session || process.platform === "win32") {
		let current = () => child;
		Object.assign(launch, {
			async stopSession(graceMs: number) {
				let started = current();
				if (started) {
					await (started.stopSession?.(graceMs) ?? Promise.resolve());
					return;
				}
				stop("SIGTERM");
				await ready;
				started = current();
				if (started) await (started.stopSession?.(graceMs) ?? Promise.resolve());
			},
		});
	}
	return launch as unknown as Spawned;
}

/**
 * Where an agent's start check runs in its sandbox: an empty folder in the state directory, which a
 * guest only reads. It needs nothing of a checkout, and never the home folder, which holds the state
 * directory.
 */
export function checkFolder(base: string) {
	let folder = join(base, "check");
	mkdirSync(folder, { recursive: true });
	return folder;
}

/**
 * What `chopin status` and Chopin hear of where this machine's agents run: MXC sandboxes on Linux,
 * Windows sessions on Windows, or why it can't, with the fix.
 */
export function machineReport(host: SupportHost = systemSupportHost()): SandboxReport {
	let support = machineSupport(host);
	return support.supported
		? support.report
		: { engine: "none", reason: support.reason, ...support.fix ? { fix: support.fix } : {} };
}

/** What a Linux pool machine that can't run Chopin's work says first. */
export const MXC_POOL_LEAD =
	"This pool machine can't run Chopin's work: Chopin runs each of its agents in an MXC sandbox of its own, which this machine can't make.";

/** What every refusal of a Windows machine that can't run Chopin's work starts with. */
export const WINDOWS_UNSUPPORTED_LEAD =
	"This machine can't run Chopin's work: Chopin runs each agent "
	+ "in a Windows session of its own, which needs Windows 11 26H2 or later.";

/**
 * Whether this machine can run Chopin's work, and how: on Linux in an MXC sandbox of its own for
 * each launch, on Windows in a Windows session of its own for each (whether this machine can make
 * them is asked of it as its sandbox opens, see `openMachineSandbox`).
 */
export function machineSupport(
	host: SupportHost,
): { supported: true; report: Exclude<SandboxReport, { engine: "none" }> } | Unsupported {
	// A Linux machine runs each launch in an MXC sandbox, which needs no hypervisor; whether this
	// machine's MXC can hold launches apart is asked of it as its sandbox opens.
	if (host.platform === "linux") {
		// Its agents' tools run on the pinned Node.js, which is x86_64's.
		return host.arch === "x64"
			? { supported: true, report: { engine: "mxc" } }
			: {
				supported: false,
				lead: MXC_POOL_LEAD,
				reason: `This machine is ${host.arch}; a Linux pool machine runs on x86_64.`,
			};
	}
	if (host.platform === "win32") {
		return host.arch === "x64" || host.arch === "arm64"
			? { supported: true, report: { engine: "windows" } }
			: {
				supported: false,
				lead: WINDOWS_UNSUPPORTED_LEAD,
				reason: `This machine is ${host.arch}.`,
			};
	}
	return {
		supported: false,
		reason: host.platform === "darwin"
			? "A Mac can't be one of Chopin's machines."
			: `Chopin's work doesn't run on ${host.platform}.`,
	};
}

/** How this machine runs agents; throws `MachineUnsupported` when it can't. */
export function requireSupport(host: SupportHost = systemSupportHost()) {
	let support = machineSupport(host);
	if (!support.supported) throw new MachineUnsupported(support);
	return support.report;
}
