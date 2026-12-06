import { createConnection, type Socket } from "node:net";
import { GuestAgent, GuestChannelError, GuestLauncher } from "./guest-channel";
import { CREDENTIALS_ROOT, GUEST_AGENT_PORT, LAUNCHER_PORT } from "./guest-protocol";
import { imageHelperReply } from "./pool-image-helper";

/**
 * A guest virtual machine the connector runs on a pool machine, as the base builder sees it: started
 * through the pool image helper on a disk the helper verified, reached through the guest's launcher,
 * and stopped in order. The `vm` sandbox engine provides `startVm`; a pool image without it has no
 * guest machines, and its connector builds bases on the host as before.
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
	put(launch: string, name: string, data: Uint8Array): Promise<void>;
	forget(launch: string): Promise<void>;
};

/** A running guest machine. */
export type VmSession = {
	/** The pool machine's guest slot the machine runs in. */
	slot: number;
	/** Whether the helper restored a checkpoint of its memory rather than booting its disk. */
	restored?: boolean;
	/** The guest's agent, for what only it does: its file systems' freeze, its clock, its shutdown. */
	agent?: GuestAgent;
	/** The only address the guest reaches the network through: `http://HOST:PORT`. */
	proxy: string;
	launcher: GuestLaunches;
	/** Where, in the guest, the launcher keeps credential file `name` of `launch`. */
	credentialFile(launch: string, name: string): string;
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
	constructor(readonly code: string, message: string) {
		super(message);
	}
}

/** Where the read-only tools disk is in a guest, and what the connector runs from it. */
export const GUEST_TOOLS = {
	node: "/opt/chopin/node/bin/node",
	atomic: "/opt/chopin/atomic/index.js",
};

/** How long a guest's own shutdown may take before the helper takes its machine down. */
const SHUTDOWN_MS = 20_000;
/** The longest first line the helper answers a stream request with. */
const MAX_STREAM_ANSWER = 4 * 1024;

/**
 * A stream into the guest machine `imageId` through the pool image helper: its vsock `port` (the
 * guest agent's or the launcher's) or, read-only, its serial console from its first byte. The helper
 * answers one line, `{"ok":true,"op":…}`, and then carries the stream on the same connection until
 * the machine stops; nothing is sent before that line. The connector never reaches the machine's
 * monitor or its sockets itself.
 */
export function helperStream(
	helper: string,
	request: { op: "vsock"; imageId: string; port: number } | { op: "console"; imageId: string },
	signal: AbortSignal,
): Promise<Socket> {
	return new Promise((resolve, reject) => {
		signal.throwIfAborted();
		let socket = createConnection({ path: helper });
		let answer = Buffer.alloc(0);
		let done = false;
		let fail = (error: Error) => {
			if (done) return;
			done = true;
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
			if (newline === -1) {
				if (answer.length > MAX_STREAM_ANSWER) {
					fail(new VmRefused("malformed", "The pool image helper's answer is too long."));
				}
				return;
			}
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
 * Starts a guest machine through the helper at `helper`, answering once its launcher answers.
 * A refusal throws `VmRefused` with the helper's code; a boot that timed out is tried once more.
 */
export const startVm: StartVm = async (helper, request, signal) => {
	let { imageId } = request;
	let ask = () =>
		imageHelperReply(helper, {
			op: "start-vm",
			imageId,
			cpus: request.cpus,
			memoryMiB: request.memoryMiB,
			tap: request.tap,
			launchId: request.launchId,
			...request.fenced ? { fenced: true } : {},
			...request.memory === false ? { memory: false } : {},
		}, signal);
	let reply = await ask();
	if (reply.ok === false && reply.code === "boot-timeout") reply = await ask();
	if (reply.ok !== true) {
		let code = typeof reply.code === "string" ? reply.code : "malformed";
		throw new VmRefused(code, `The pool image helper didn't start the guest machine (${code}).`);
	}
	let { slot, proxy } = reply;
	// Any other yes may have started a machine this connector can't use: it is taken down.
	if (
		reply.op !== "start-vm" || typeof slot !== "number" || !Number.isSafeInteger(slot) || slot < 0
		|| typeof proxy !== "string" || !/^http:\/\/[0-9.]+:[0-9]{1,5}$/.test(proxy)
	) {
		await stopMachine(helper, imageId);
		throw new VmRefused("malformed", "The pool image helper's answer to start-vm can't be used.");
	}
	let launcher: GuestLauncher | undefined;
	let agent: GuestAgent | undefined;
	try {
		launcher = new GuestLauncher(
			await helperStream(helper, { op: "vsock", imageId, port: LAUNCHER_PORT }, signal),
		);
		await launcher.hello();
		agent = await GuestAgent.open(
			await helperStream(helper, { op: "vsock", imageId, port: GUEST_AGENT_PORT }, signal),
		);
	} catch (error) {
		launcher?.close();
		agent?.close();
		await stopMachine(helper, imageId);
		throw error instanceof VmRefused || error instanceof GuestChannelError
			? error
			: new VmRefused("guest-unreachable", "The guest machine's launcher didn't answer.");
	}
	let stopping: Promise<void> | undefined;
	return {
		slot,
		proxy,
		restored: reply.restored === true,
		launcher,
		agent,
		credentialFile: (launch, name) => `${CREDENTIALS_ROOT}/${launch}/${name}`,
		tools: GUEST_TOOLS,
		stop: () =>
			stopping ??= (async () => {
				await agent!.execute("guest-shutdown", undefined, { timeoutMs: SHUTDOWN_MS }).catch(
					() => {},
				);
				launcher!.close();
				agent!.close();
				await stopMachine(helper, imageId);
			})(),
	};
};

/** Has the helper take machine `imageId` down; one already down is no error. */
async function stopMachine(helper: string, imageId: string) {
	let reply = await imageHelperReply(
		helper,
		{ op: "stop-vm", imageId },
		AbortSignal.timeout(SHUTDOWN_MS + 30_000),
	).catch(() => undefined);
	if (reply?.ok === true || reply?.code === "not-running") return;
	throw new VmRefused(
		typeof reply?.code === "string" ? reply.code : "helper-unreachable",
		"The pool image helper didn't take the guest machine down.",
	);
}
