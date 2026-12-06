import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { background, later } from "./background";
import { GuestChannelError, type GuestLauncher } from "./guest-channel";
import { type Ended, MAX_CHUNK, type Offsets, type Stream } from "./guest-protocol";
import type { Spawned } from "./sandbox";

/**
 * A process in a guest machine, started through the guest's launcher and returned as a `Spawned`,
 * as a sandbox's `spawn` returns one. It opens a connection to the launcher of its own and, when
 * that connection breaks, opens another and attaches again from the offsets it reached, so its
 * stdout and stderr carry each byte once and in order, and its stdin reaches the process whole.
 */

/** What a guest launch needs of its machine: a new connection to the guest's launcher, each time. */
export type GuestLaunchSession = {
	/** Opens a connection to the guest's launcher that answered `hello`; the caller closes it. */
	connectLauncher(signal: AbortSignal): Promise<GuestLauncher>;
};

/** What a guest launch runs, and with what. */
export type GuestLaunch = {
	argv: string[];
	env: Record<string, string>;
	cwd: string;
	stdin: "pipe" | "ignore";
	/** Credential files, by name, written to the launch's own folder in the guest before it starts. */
	files?: Record<string, Uint8Array>;
};

/** The exit code of a launch the guest couldn't start, as a sandbox's own refusal to start. */
export const NEVER_STARTED = 125;

/** How long a launch keeps trying to reach its guest's launcher before it counts the guest as gone. */
const RECONNECT_MS = 60_000;
/** How long it waits between two tries. */
const RETRY_MS = 1_000;

/** Whether `error` is the connection to the launcher breaking, which another connection may mend. */
function broken(error: unknown) {
	return error instanceof GuestChannelError && error.code !== "refused"
		&& error.code !== "version";
}

/**
 * Starts `launch` in the guest as `launchId` and answers at once. Its credential `files` are put
 * first; `workload` comes once the launcher started the process, and a launch the guest couldn't
 * start ends with exit code 125 and why on its stderr. `exit` and `close` come after every byte the
 * launcher held of its output, and the launch is forgotten then. A guest that stops answering for
 * good, or whose launcher no longer knows the launch, ends it with one `error` and then `exit` and
 * `close` with no code and no signal. Bytes of its output the launcher no longer held are reported
 * with `skipped` (stream, from, to), never made up. `kill` sends SIGKILL for SIGKILL and SIGTERM
 * for any other signal. Its `pid` is unset: the guest's process numbers mean nothing on this host.
 */
export function spawnInGuest(
	session: GuestLaunchSession,
	launchId: string,
	launch: GuestLaunch,
	signal?: AbortSignal,
): Spawned {
	let done = new AbortController();
	let started = false;
	/** Whether a credential file may be in the guest, which forgetting the launch removes. */
	let put = false;
	let ended = false;
	let pendingSignal: "SIGTERM" | "SIGKILL" | undefined;
	let next: Offsets = { stdout: 0, stderr: 0 };
	let written = 0;
	let accepted = 0;

	let child = Object.assign(new EventEmitter(), {
		stdin: null as Writable | null,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(sent?: NodeJS.Signals | number) {
			let mapped: "SIGTERM" | "SIGKILL" = sent === "SIGKILL" || sent === 9 ? "SIGKILL" : "SIGTERM";
			if (ended) return false;
			if (!started) {
				pendingSignal = mapped;
				return true;
			}
			background(
				"signal a launch in a guest",
				withLauncher(guest => guest.signal(launchId, mapped)),
			);
			return true;
		},
	});

	/**
	 * A connection to the launcher for one kind of work, opened when a step needs one and opened again
	 * once it broke. Steps that run at once share one opening; a step that fails closes only the
	 * connection it ran on. The stdin has a lane of its own, so a process that leaves its stdin unread
	 * long enough for a write to time out breaks only that lane, never the output's.
	 */
	let lane = () => {
		let open: GuestLauncher | undefined;
		let opening: Promise<GuestLauncher> | undefined;
		let connect = () => {
			if (open) return Promise.resolve(open);
			return opening ??= (async () => {
				try {
					return open = await session.connectLauncher(done.signal);
				} finally {
					opening = undefined;
				}
			})();
		};
		return {
			/**
			 * Runs `step` on this lane's connection, opening it again each time it breaks, until
			 * `RECONNECT_MS` passed since the first failure after the last progress (`step` calls
			 * `progressed`, and a step that returns made progress).
			 */
			async run<T>(step: (guest: GuestLauncher, progressed: () => void) => Promise<T>): Promise<T> {
				let failingSince: number | undefined;
				let progressed = () => {
					failingSince = undefined;
				};
				for (;;) {
					let guest: GuestLauncher | undefined;
					try {
						guest = await connect();
						return await step(guest, progressed);
					} catch (error) {
						failingSince ??= performance.now();
						if (
							!broken(error) || performance.now() - failingSince >= RECONNECT_MS
							|| done.signal.aborted
						) {
							throw error;
						}
						if (guest && open === guest) open = undefined;
						guest?.close();
						await new Promise<void>(resolve =>
							later("reach a guest's launcher again", RETRY_MS, () => resolve())
						);
					}
				}
			},
			close() {
				open?.close();
				open = undefined;
			},
		};
	};
	let main = lane();
	let stdin = lane();
	let withLauncher = main.run;

	/** Lets the launcher drop the ended launch, then lets go of the connection. */
	let forget = async () => {
		try {
			if (started || put) await withLauncher(guest => guest.forget(launchId));
		} catch {
			// The launcher forgets it when it restarts, and the guest's memory goes when its machine stops.
		} finally {
			done.abort();
			main.close();
			stdin.close();
		}
	};

	let end = (how: Ended, error?: unknown) => {
		if (ended) return;
		ended = true;
		// An 'error' nobody listens for would throw here, and the launch must still end.
		if (error !== undefined && child.listenerCount("error") > 0) child.emit("error", error);
		child.exitCode = how.code;
		child.signalCode = how.signal as NodeJS.Signals | null;
		child.stdin?.destroy();
		child.emit("exit", how.code, how.signal);
		let flushed = Promise.all(
			[child.stdout, child.stderr].map(stream =>
				new Promise(resolve => stream.once("finish", resolve))
			),
		);
		child.stdout.end();
		child.stderr.end();
		background(
			"close a launch in a guest",
			flushed.then(() => child.emit("close", how.code, how.signal)),
		);
		// Its output and credentials go from the guest at once, whether or not its output is read.
		background("forget a launch in a guest", forget());
	};

	if (launch.stdin === "pipe") {
		let input = new Writable({
			write(chunk: Buffer, _encoding, callback) {
				let from = accepted;
				accepted += chunk.length;
				background(
					"write to a launch's stdin in a guest",
					stdin.run(async guest => {
						// Sent again after a broken connection, bytes the launcher wrote already are skipped.
						while (written < from + chunk.length) {
							let at = Math.max(written, from);
							let piece = chunk.subarray(at - from, at - from + MAX_CHUNK);
							written = (await guest.input(launchId, at, piece)).written;
						}
					}).then(() => callback(), error => callback(error as Error)),
				);
			},
			final(callback) {
				background(
					"close a launch's stdin in a guest",
					stdin.run(async guest => {
						let input = await guest.closeInput(launchId, accepted);
						if (!input.closed) {
							throw new GuestChannelError(
								"protocol",
								"The guest's launcher didn't close the stdin after every byte.",
							);
						}
					}).then(() => callback(), error => callback(error as Error)),
				);
			},
		});
		// A launch that ended refuses what is still being written; its writer hears that through its
		// own callbacks, and the stream's error must not stop the connector.
		input.on("error", () => {});
		child.stdin = input;
	}

	let output = (stream: Stream, data: Buffer, offset: number) => {
		next[stream] = offset + data.length;
		child[stream].write(data);
	};

	/** Hears the launch's output and end from `next` on, attaching again whenever a connection breaks. */
	let attend = async () => {
		let how = await withLauncher(async (guest, progressed) => {
			let exited = Promise.withResolvers<Ended>();
			let lost = guest.closed.then(error => {
				throw error;
			});
			lost.catch(() => {});
			await guest.attach(launchId, { ...next }, {
				output,
				skipped(stream, from, to) {
					next[stream] = to;
					child.emit("skipped", stream, from, to);
				},
				exit: ended => exited.resolve(ended),
			});
			progressed();
			return Promise.race([exited.promise, lost]);
		});
		end(how);
	};

	let start = async () => {
		try {
			await withLauncher(async guest => {
				for (let [name, data] of Object.entries(launch.files ?? {})) {
					put = true;
					await guest.put(launchId, name, data);
				}
				await guest.start(launchId, {
					argv: launch.argv,
					env: launch.env,
					cwd: launch.cwd,
					stdin: launch.stdin,
				});
			});
		} catch (error) {
			child.stderr.write(`The guest couldn't start the launch: ${(error as Error).message}\n`);
			return end({ code: NEVER_STARTED, signal: null });
		}
		started = true;
		child.emit("workload");
		if (pendingSignal) child.kill(pendingSignal);
		try {
			await attend();
		} catch (error) {
			end({ code: null, signal: null }, error);
		}
	};

	if (signal) {
		let abort = () => child.kill("SIGKILL");
		if (signal.aborted) abort();
		else signal.addEventListener("abort", abort, { once: true });
	}
	background("start a launch in a guest", start());
	return child as unknown as Spawned;
}
