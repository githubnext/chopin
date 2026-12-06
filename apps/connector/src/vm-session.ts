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
