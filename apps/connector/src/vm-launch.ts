import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { background, later } from "./background";
import { GuestChannelError, type GuestLauncher } from "./guest-channel";
import { type Ended, MAX_CHUNK, type Offsets, type Stream } from "./guest-protocol";
import type { Spawned } from "./sandbox";

/**
 * A process in a guest machine, started through the guest's launcher and returned as a `Spawned`,
 * as a sandbox's `spawn` returns one. It opens connections to the launcher of its own and, when one
 * breaks, opens another and attaches again from the offsets it reached, so its stdout and stderr
 * carry each byte once and in order, and its stdin reaches the process whole.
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
/** How often it asks again whether a launch it stopped has ended. */
const STOPPED_POLL_MS = 100;
/** How often a launch whose output waits unread asks whether its process ended. */
const WATCH_MS = 1_000;

/**
 * Whether `error` is the connection to the launcher breaking, which another connection may mend. A
 * launcher that refused, speaks another version or broke the protocol answers a new one the same.
 */
function broken(error: unknown) {
	return error instanceof GuestChannelError
		&& (error.code === "unreachable" || error.code === "timeout" || error.code === "closed");
}

/** An answer no launcher keeping the protocol gives: `words` say what it answered. */
function untrue(words: string) {
	return new GuestChannelError(
		"protocol",
		`The guest's launcher ${words}, which no launcher keeping the protocol answers.`,
	);
}

function wait(ms: number) {
	return new Promise<void>(resolve =>
		later("wait to ask a guest's launcher again", ms, () => resolve())
	);
}

/**
 * Starts `launch` in the guest as `launchId` and answers at once. Its credential `files` are put
 * first; `workload` comes once the launcher started the process, and its stdin is written only
 * then. A launch the guest couldn't start ends with exit code 125 and why on its stderr, once the
 * guest confirmed it holds nothing of it: a process started after all, its start's answer lost, is
 * stopped, and the launch is forgotten with its files. A guest that can't confirm that ends it as a
 * lost guest does. `exit` comes once the process ended, and `close` after every byte the launcher
 * held of its output; the launch is forgotten then. Output nobody reads waits in the guest, once a
 * stream holds its high-water mark here, as a process's pipe would, and its `exit` still comes; bytes
 * the launcher no longer held by then are reported with `skipped` (stream, from, to), never made up. A guest that stops answering for good,
 * whose launcher no longer knows the launch, or whose launcher answers what no launcher keeping the
 * protocol does, ends it with one `error` and then `exit` and `close` with no code and no signal.
 * `kill` sends SIGKILL for SIGKILL and SIGTERM for any other signal. Its `pid` is unset: the guest's
 * process numbers mean nothing on this host.
 */
export function spawnInGuest(
	session: GuestLaunchSession,
	launchId: string,
	launch: GuestLaunch,
	signal?: AbortSignal,
): Spawned {
	let done = new AbortController();
	let started = false;
	/** Whether a put or the start may have reached the guest, so the guest may hold the launch. */
	let sent = false;
	let forgotten = false;
	let ended = false;
	/** How the launch's process ended, once `exit` said so. */
	let exited: Ended | undefined;
	let pendingSignal: "SIGTERM" | "SIGKILL" | undefined;
	let next: Offsets = { stdout: 0, stderr: 0 };
	let written = 0;
	let accepted = 0;
	/** Settles once the start did: the stdin is written only to a launch that started. */
	let launched = Promise.withResolvers<void>();
	launched.promise.catch(() => {});

	let child = Object.assign(new EventEmitter(), {
		stdin: null as Writable | null,
		stdout: new PassThrough(),
		stderr: new PassThrough(),
		exitCode: null as number | null,
		signalCode: null as NodeJS.Signals | null,
		kill(sent?: NodeJS.Signals | number) {
			let mapped: "SIGTERM" | "SIGKILL" = sent === "SIGKILL" || sent === 9 ? "SIGKILL" : "SIGTERM";
			if (ended || exited) return false;
			if (!started) {
				pendingSignal = mapped;
				return true;
			}
			background(
				"signal a launch in a guest",
				control.run(guest => guest.signal(launchId, mapped)),
			);
			return true;
		},
	});

	/**
	 * A connection to the launcher for one kind of work, opened when a step needs one and opened again
	 * once it broke. Steps that run at once share one opening; a step that fails closes only the
	 * connection it ran on. The output has a lane of its own because it pauses while nobody reads, and
	 * the stdin has one because a process that leaves its stdin unread long enough for a write to time
	 * out breaks that lane, never another.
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
						// A connection that failed for anything but a refusal is of no more use.
						if (!(error instanceof GuestChannelError && error.code === "refused")) {
							if (guest && open === guest) open = undefined;
							guest?.close();
						}
						failingSince ??= performance.now();
						if (
							!broken(error) || performance.now() - failingSince >= RECONNECT_MS
							|| done.signal.aborted
						) {
							throw error;
						}
						await wait(RETRY_MS);
					}
				}
			},
			close() {
				open?.close();
				open = undefined;
			},
		};
	};
	let control = lane();
	let output = lane();
	let stdin = lane();

	/** Lets the launcher drop the ended launch, then lets go of the connections. */
	let forget = async () => {
		try {
			if (sent && !forgotten) await control.run(guest => guest.forget(launchId));
		} catch {
			// The launcher forgets it when it restarts, and the guest's memory goes when its machine stops.
		} finally {
			done.abort();
			control.close();
			output.close();
			stdin.close();
		}
	};

	/**
	 * Leaves nothing in the guest of a launch whose start failed: a process started after all, its
	 * start's answer lost, is stopped, then the launch is forgotten with its credential files. Answers
	 * whether a process had to be stopped; throws when the guest can't confirm it holds nothing.
	 */
	let settle = async () => {
		let stopped = false;
		let until = performance.now() + RECONNECT_MS;
		await control.run(async guest => {
			for (;;) {
				try {
					return await guest.forget(launchId);
				} catch (error) {
					let running = error instanceof GuestChannelError && error.refusal === "running";
					if (!running || performance.now() >= until) throw error;
				}
				stopped = true;
				await guest.signal(launchId, "SIGKILL");
				await wait(STOPPED_POLL_MS);
			}
		});
		forgotten = true;
		return stopped;
	};

	/** Says how the launch's process ended, once, whether or not its output was read. */
	let exit = (how: Ended) => {
		if (exited) return;
		exited = how;
		child.exitCode = how.code;
		child.signalCode = how.signal as NodeJS.Signals | null;
		child.emit("exit", how.code, how.signal);
	};

	let end = (how: Ended, error?: unknown) => {
		if (ended) return;
		ended = true;
		// An 'error' nobody listens for would throw here, and the launch must still end.
		if (error !== undefined && child.listenerCount("error") > 0) child.emit("error", error);
		child.stdin?.destroy();
		exit(how);
		let { code, signal } = exited!;
		let flushed = Promise.all(
			[child.stdout, child.stderr].map(stream =>
				new Promise(resolve => stream.once("finish", resolve))
			),
		);
		child.stdout.end();
		child.stderr.end();
		background(
			"close a launch in a guest",
			flushed.then(() => child.emit("close", code, signal)),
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
					launched.promise.then(() =>
						stdin.run(async (guest, progressed) => {
							// Sent again after a broken connection, bytes the launcher wrote already are skipped.
							while (written < from + chunk.length) {
								let at = Math.max(written, from);
								let piece = chunk.subarray(at - from, at - from + MAX_CHUNK);
								let now = (await guest.input(launchId, at, piece)).written;
								if (now <= at || now > at + piece.length) {
									throw untrue(
										`answered bytes ${at} to ${at + piece.length} of the stdin with ${now} written`,
									);
								}
								written = now;
								progressed();
							}
						})
					).then(() => callback(), error => callback(error as Error)),
				);
			},
			final(callback) {
				background(
					"close a launch's stdin in a guest",
					launched.promise.then(() =>
						stdin.run(async guest => {
							let input = await guest.closeInput(launchId, accepted);
							if (!input.closed || input.written !== accepted) {
								throw untrue(
									`answered closing the stdin after ${accepted} bytes with ${input.written} written, ${
										input.closed ? "closed" : "open"
									}`,
								);
							}
						})
					).then(() => callback(), error => callback(error as Error)),
				);
			},
		});
		// A launch that ended refuses what is still being written; its writer hears that through its
		// own callbacks, and the stream's error must not stop the connector.
		input.on("error", () => {});
		child.stdin = input;
	}

	/** The output lane's connection, paused while a stream holds its high-water mark. */
	let hearing: GuestLauncher | undefined;
	let full = new Set<Stream>();
	let roomWaiters: Array<() => void> = [];
	/** Settles once no stream holds its high-water mark, or the launch ended. */
	let room = () => new Promise<void>(resolve => full.size ? roomWaiters.push(resolve) : resolve());
	done.signal.addEventListener("abort", () => roomWaiters.splice(0).forEach(resolve => resolve()));

	let deliver = (stream: Stream, data: Buffer, offset: number) => {
		next[stream] = offset + data.length;
		if (child[stream].write(data)) return;
		// What comes next waits in the guest, as much of it as the launcher's tail keeps, until it drains.
		hearing?.pause();
		if (full.has(stream)) return;
		full.add(stream);
		child[stream].once("drain", () => {
			full.delete(stream);
			if (full.size) return;
			hearing?.resume();
			roomWaiters.splice(0).forEach(resolve => resolve());
		});
		background("watch a launch whose output waits", watch());
	};

	let watching = false;
	/**
	 * While its output waits, asks the launcher whether the launch's process ended, so `exit` comes
	 * when it did rather than once the output is read. A guest that stops answering meanwhile ends
	 * the launch as a lost guest, as does a launcher that no longer knows it.
	 */
	let watch = async () => {
		if (watching) return;
		watching = true;
		try {
			while (full.size && !exited && !ended) {
				let states = await control.run(guest => guest.list());
				let state = states.find(found => found.launch === launchId);
				if (!state) {
					throw new GuestChannelError(
						"refused",
						`The guest's launcher no longer knows launch ${launchId}.`,
						"unknown-launch",
					);
				}
				if (state.ended) exit(state.ended);
				else await wait(WATCH_MS);
			}
		} catch (error) {
			end({ code: null, signal: null }, error);
		} finally {
			watching = false;
		}
	};

	/** Hears the launch's output and end from `next` on, attaching again whenever a connection breaks. */
	let attend = async () => {
		let how = await output.run(async (guest, progressed) => {
			let finished = Promise.withResolvers<Ended>();
			let lost = guest.closed.then(error => {
				throw error;
			});
			lost.catch(() => {});
			// A connection opened again while a stream holds its high-water mark attaches once it drained.
			await room();
			hearing = guest;
			await guest.attach(launchId, { ...next }, {
				output: deliver,
				skipped(stream, from, to) {
					next[stream] = to;
					child.emit("skipped", stream, from, to);
				},
				exit: how => finished.resolve(how),
			});
			progressed();
			return Promise.race([finished.promise, lost]);
		});
		end(how);
	};

	/**
	 * Ends a launch whose start failed with `why`: with exit code 125 once the guest confirmed it holds
	 * nothing of it, and as a lost guest otherwise.
	 */
	let unstarted = async (why: unknown) => {
		let stopped = false;
		try {
			if (sent) stopped = await settle();
		} catch (error) {
			return end(
				{ code: null, signal: null },
				new Error(
					`The guest may still run the launch, or hold its credential files: its start failed (${
						(why as Error).message
					}), and so did stopping and forgetting it (${(error as Error).message}).`,
					{ cause: error },
				),
			);
		}
		child.stderr.write(`The guest couldn't start the launch: ${(why as Error).message}\n`);
		if (stopped) {
			child.stderr.write("It had started after all, its answer lost, and was stopped.\n");
		}
		end({ code: NEVER_STARTED, signal: null });
	};

	let start = async () => {
		try {
			await control.run(async guest => {
				for (let [name, data] of Object.entries(launch.files ?? {})) {
					sent = true;
					await guest.put(launchId, name, data);
				}
				sent = true;
				await guest.start(launchId, {
					argv: launch.argv,
					env: launch.env,
					cwd: launch.cwd,
					stdin: launch.stdin,
				});
			});
		} catch (error) {
			launched.reject(new Error("The launch never started, so its stdin takes nothing."));
			return unstarted(error);
		}
		started = true;
		launched.resolve();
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
