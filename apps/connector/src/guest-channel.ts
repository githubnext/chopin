import { connect, type Socket } from "node:net";
import { later } from "./background";
import {
	encode,
	type Ended,
	GUEST_PROTOCOL_VERSION,
	type GuestEvent,
	GuestProtocolError,
	type InputState,
	type LaunchState,
	LineSplitter,
	type Offsets,
	parseFromGuest,
	type RefusalCode,
	type Reply,
	type Request,
	type Signal,
	type Stream,
} from "./guest-protocol";

/**
 * The host's end of a Planner virtual machine's channels: a stream to a port of the guest's vsock
 * through its virtual machine monitor, the guest launcher's requests and attached output, and the
 * stock QEMU guest agent's commands. Every byte from the guest is the guest's word only: lines are
 * bounded, every read has a deadline, output is handed on as it arrives and never piles up here, and
 * a message that breaks the protocol ends the channel with a `GuestChannelError`, never a crash.
 */

/** Why a channel to a guest failed: a stable code to branch on, and words that say what happened. */
export class GuestChannelError extends Error {
	override name = "GuestChannelError";
	constructor(
		readonly code: "unreachable" | "timeout" | "closed" | "protocol" | "refused" | "version",
		message: string,
		/** For `refused`: the launcher's own code. */
		readonly refusal?: RefusalCode,
		options?: { cause?: unknown },
	) {
		super(message, options);
	}
}

/** How long a request to a guest may take before its channel gives up on it. */
export const REQUEST_MS = 10_000;

/** How long a launch's process may leave a write to its stdin unread. */
const INPUT_MS = 60_000;

/** How long setting a guest's identity may take: it makes new SSH host keys. */
const IDENTITY_MS = 60_000;

/** The longest line `CONNECT` is answered with. */
const MAX_HANDSHAKE = 64;

function abortError(signal: AbortSignal) {
	return signal.reason instanceof Error ? signal.reason : new Error("Aborted.");
}

/**
 * Opens a stream to `port` of the guest whose virtual machine monitor serves its vsock on the unix
 * socket `path` (Cloud Hypervisor's and Firecracker's way: `CONNECT <port>` is answered `OK <port>`).
 * Rejects with `unreachable` when nothing listens on that port yet, and `timeout` after `timeoutMs`.
 */
export function openVsock(
	path: string,
	port: number,
	options: { timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<Socket> {
	let timeoutMs = options.timeoutMs ?? REQUEST_MS;
	return new Promise((resolve, reject) => {
		let socket = connect(path);
		let held = Buffer.alloc(0);
		let settled = false;
		let fail = (error: Error) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", aborted);
			socket.destroy();
			reject(error);
		};
		let aborted = () => fail(abortError(options.signal!));
		let timer = later(
			"give up on a guest's vsock port",
			timeoutMs,
			() =>
				fail(
					new GuestChannelError(
						"timeout",
						`The guest didn't answer on vsock port ${port} within ${timeoutMs} ms.`,
					),
				),
		);
		if (options.signal?.aborted) return aborted();
		options.signal?.addEventListener("abort", aborted, { once: true });
		socket.once("connect", () => socket.write(`CONNECT ${port}\n`));
		socket.on(
			"error",
			error =>
				fail(
					new GuestChannelError(
						"unreachable",
						`Couldn't reach the guest's vsock at ${path}.`,
						undefined,
						{ cause: error },
					),
				),
		);
		socket.once(
			"close",
			() =>
				fail(
					new GuestChannelError(
						"unreachable",
						`Nothing in the guest listens on vsock port ${port} yet.`,
					),
				),
		);
		let reading = (chunk: Buffer) => {
			held = Buffer.concat([held, chunk]);
			let end = held.indexOf(10);
			if (end === -1) {
				if (held.length > MAX_HANDSHAKE) {
					fail(new GuestChannelError("protocol", "The vsock answer to CONNECT is too long."));
				}
				return;
			}
			let answer = held.subarray(0, end).toString("latin1");
			if (!/^OK \d{1,10}$/.test(answer)) {
				return fail(new GuestChannelError("protocol", "The vsock answer to CONNECT isn't OK."));
			}
			settled = true;
			clearTimeout(timer);
			options.signal?.removeEventListener("abort", aborted);
			socket.off("data", reading);
			socket.removeAllListeners("error");
			socket.removeAllListeners("close");
			socket.pause();
			let rest = held.subarray(end + 1);
			if (rest.length) socket.unshift(rest);
			resolve(socket);
		};
		socket.on("data", reading);
	});
}

/** What a host hears of one launch it attached to. */
export type AttachHandlers = {
	/** The launch's bytes from `offset` on, in order, each byte once. */
	output(stream: Stream, data: Buffer, offset: number): void;
	/** The launcher no longer held the bytes from `from` up to `to`: they are lost. */
	skipped?(stream: Stream, from: number, to: number): void;
	/** How the launch ended, after every byte the launcher still held. */
	exit(ended: Ended): void;
};

type Pending = {
	/** What was asked, which its reply must fit. */
	request: { op: Request["op"]; launch?: string };
	/** Run as the fitting answer is read, before any message after it. */
	accepted?: (reply: Reply) => void;
	resolve(reply: Reply): void;
	reject(error: GuestChannelError): void;
	timer: ReturnType<typeof setTimeout>;
};

/** Whether `reply`, an answer that isn't a refusal, is the kind of answer `request` gets. */
function fits(request: Pending["request"], reply: Reply) {
	switch (request.op) {
		case "hello":
			return "version" in reply;
		case "start":
		case "attach":
			return "launch" in reply && reply.launch.launch === request.launch;
		case "list":
			return "launches" in reply;
		case "identity":
			return "changed" in reply;
		case "remove":
			return "removed" in reply;
		case "input":
		case "close-input":
			return "input" in reply;
		default:
			return !("version" in reply || "launch" in reply || "launches" in reply
				|| "changed" in reply || "removed" in reply);
	}
}

type Reader = { next: Offsets; handlers: AttachHandlers; exited: boolean };

/**
 * The host's side of the guest launcher over one connection (see `guest-launcher.ts`). Its requests
 * run concurrently, each with its own deadline. An attached launch's output reaches its handlers
 * once and in order: a message repeating bytes already handed on is cut to what is new, so
 * attaching again from `offsets(launch)` after the channel dropped neither repeats nor loses bytes;
 * output past the next byte expected, without the launcher's note that bytes were lost, ends the
 * channel.
 */
export class GuestLauncher {
	#socket: Socket;
	#lines = new LineSplitter();
	#pending = new Map<number, Pending>();
	#readers = new Map<string, Reader>();
	#nextId = 1;
	#failure?: GuestChannelError;
	#timeoutMs: number;
	#received = 0;
	/** Settles with why the channel ended, once it has. */
	readonly closed: Promise<GuestChannelError>;
	/** How many bytes the launcher has sent on this channel so far. */
	get received() {
		return this.#received;
	}

	constructor(socket: Socket, options: { timeoutMs?: number } = {}) {
		this.#socket = socket;
		this.#timeoutMs = options.timeoutMs ?? REQUEST_MS;
		let ended: (error: GuestChannelError) => void;
		this.closed = new Promise(resolve => ended = resolve);
		let close = (error: GuestChannelError) => {
			if (this.#failure) return;
			this.#failure = error;
			socket.destroy();
			for (let pending of this.#pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(error);
			}
			this.#pending.clear();
			ended(error);
		};
		this.#close = close;
		socket.on(
			"error",
			error =>
				close(
					new GuestChannelError("closed", "The channel to the guest broke.", undefined, {
						cause: error,
					}),
				),
		);
		socket.on(
			"close",
			() => close(new GuestChannelError("closed", "The channel to the guest closed.")),
		);
		socket.on("data", (chunk: Buffer) => {
			this.#received += chunk.length;
			try {
				this.#unread.push(...this.#lines.push(chunk));
			} catch (error) {
				this.#broke(error);
				return;
			}
			this.#handle();
		});
		socket.resume();
	}

	#close: (error: GuestChannelError) => void;
	/** Lines read from the guest and not handled yet, which wait while the channel is paused. */
	#unread: Buffer[] = [];
	#paused = false;

	#handle() {
		try {
			while (!this.#paused && this.#unread.length) {
				this.#receive(parseFromGuest(this.#unread.shift()!));
			}
		} catch (error) {
			this.#broke(error);
		}
	}

	#broke(error: unknown) {
		this.#close(
			error instanceof GuestChannelError
				? error
				: new GuestChannelError(
					"protocol",
					`The guest broke the protocol: ${(error as Error).message}`,
					undefined,
					{ cause: error },
				),
		);
	}

	#receive(message: Reply | GuestEvent) {
		if ("event" in message) return this.#event(message);
		let pending = this.#pending.get(message.id);
		if (!pending) return;
		this.#pending.delete(message.id);
		clearTimeout(pending.timer);
		if (message.ok && !fits(pending.request, message)) {
			let words =
				`The guest launcher answered ${pending.request.op} with a reply of another request.`;
			pending.reject(new GuestChannelError("protocol", words));
			throw new GuestProtocolError(words);
		}
		if (message.ok) pending.accepted?.(message);
		pending.resolve(message);
	}

	#event(event: GuestEvent) {
		let reader = this.#readers.get(event.launch);
		if (!reader) return;
		if (event.event === "exit") {
			if (reader.exited) return;
			reader.exited = true;
			reader.handlers.exit({ code: event.code, signal: event.signal });
			return;
		}
		let next = reader.next[event.stream];
		if (event.event === "skipped") {
			if (event.to <= next) return;
			reader.next[event.stream] = event.to;
			reader.handlers.skipped?.(event.stream, next, event.to);
			return;
		}
		if (event.offset > next) {
			throw new GuestProtocolError(
				`Output of ${event.launch} jumped from byte ${next} to ${event.offset}.`,
			);
		}
		let data = Buffer.from(event.data, "base64");
		if (event.offset + data.length <= next) return;
		let fresh = data.subarray(next - event.offset);
		reader.next[event.stream] = event.offset + data.length;
		reader.handlers.output(event.stream, fresh, next);
	}

	async #ask(
		request: Request extends infer R ? R extends { id: number } ? Omit<R, "id"> : never : never,
		options: { timeoutMs?: number; accepted?: (reply: Reply) => void } = {},
	) {
		if (this.#failure) throw this.#failure;
		let id = this.#nextId++;
		let timeoutMs = options.timeoutMs ?? this.#timeoutMs;
		let reply = await new Promise<Reply>((resolve, reject) => {
			let timer = later("give up on a guest launcher request", timeoutMs, () => {
				this.#pending.delete(id);
				let error = new GuestChannelError(
					"timeout",
					`The guest launcher didn't answer ${request.op} within ${timeoutMs} ms.`,
				);
				reject(error);
				this.#close(error);
			});
			let asked = { op: request.op, launch: "launch" in request ? request.launch : undefined };
			this.#pending.set(id, { request: asked, accepted: options.accepted, resolve, reject, timer });
			this.#socket.write(encode({ id, ...request } as Request));
		});
		if (!reply.ok) {
			throw new GuestChannelError(
				"refused",
				`The guest launcher refused ${request.op}: ${reply.message}`,
				reply.code,
			);
		}
		return reply;
	}

	/**
	 * Checks the launcher speaks this protocol. Answers the guest's boot id, which a reboot changes
	 * and a restored checkpoint keeps, and whether the guest kernel reseeds its random number
	 * generator when a checkpoint of its memory is restored. `timeoutMs` is this request's alone: later
	 * ones keep the channel's own.
	 */
	async hello(options: { timeoutMs?: number } = {}) {
		let reply;
		try {
			reply = await this.#ask(
				{ op: "hello", version: GUEST_PROTOCOL_VERSION },
				{ timeoutMs: options.timeoutMs },
			);
		} catch (error) {
			if (error instanceof GuestChannelError && error.refusal === "version") {
				throw new GuestChannelError("version", error.message, "version");
			}
			throw error;
		}
		if (!("version" in reply) || reply.version !== GUEST_PROTOCOL_VERSION) {
			throw new GuestChannelError("version", "The guest launcher speaks another protocol version.");
		}
		return { boot: reply.boot, reseeds: reply.reseeds };
	}

	/**
	 * Starts `argv` as `launch` in the guest, or answers the launch already started under that id: a
	 * start retried after a dropped channel never starts a second process.
	 */
	async start(
		launch: string,
		process: {
			argv: string[];
			env: Record<string, string>;
			cwd: string;
			stdin?: "pipe" | "ignore";
			proxy?: { host: string; port: number };
		},
	) {
		let reply = await this.#ask({ op: "start", launch, stdin: "ignore", ...process });
		return (reply as { launch: LaunchState }).launch;
	}

	/**
	 * Writes `data` to `launch`'s stdin at byte `offset`, at most `MAX_CHUNK` bytes. The launcher
	 * writes each offset once: bytes it already wrote are skipped, and bytes past what it wrote wait
	 * for the host to send what comes first. Answers how many bytes of the stdin are written now; it
	 * answers once the process's pipe took them, so a process that doesn't read its stdin holds the
	 * request back until `INPUT_MS`.
	 */
	async input(launch: string, offset: number, data: Uint8Array) {
		let reply = await this.#ask(
			{ op: "input", launch, offset, data: Buffer.from(data).toString("base64") },
			{ timeoutMs: INPUT_MS },
		);
		return (reply as { input: InputState }).input;
	}

	/**
	 * Closes `launch`'s stdin once exactly `at` bytes of it are written; otherwise changes nothing.
	 * Answers what the launcher holds: whether it closed, and how much was written.
	 */
	async closeInput(launch: string, at: number) {
		let reply = await this.#ask({ op: "close-input", launch, at });
		return (reply as { input: InputState }).input;
	}

	/**
	 * Hears `launch`'s output from `from` on, and its end, through `handlers`, until this channel
	 * ends. Attaching again replaces the earlier handlers.
	 */
	async attach(launch: string, from: Offsets, handlers: AttachHandlers) {
		// The launcher answers an attach before the output it starts, and what came before that answer
		// is the earlier attach's, so the new handlers take over exactly at the answer.
		let reply = await this.#ask({ op: "attach", launch, from }, {
			accepted: () => this.#readers.set(launch, { next: { ...from }, handlers, exited: false }),
		});
		return (reply as { launch: LaunchState }).launch;
	}

	/** The next byte of each of `launch`'s streams this channel expects: where to attach again from. */
	offsets(launch: string): Offsets | undefined {
		let reader = this.#readers.get(launch);
		return reader && { ...reader.next };
	}

	/** Sends `signal` to `launch`'s process group; a launch that has ended is left as it is. */
	async signal(launch: string, signal: Signal) {
		await this.#ask({ op: "signal", launch, signal });
	}

	/**
	 * Gives `launch` the credential `name`, `data`, replacing the old one whole: a file in the guest's
	 * tmpfs, or, in a Windows guest, a pipe the launcher serves. Answers the path the launch reads
	 * it at; a launcher older than one that says answers nothing.
	 */
	async put(launch: string, name: string, data: Uint8Array) {
		let reply = await this.#ask({
			op: "put",
			launch,
			name,
			data: Buffer.from(data).toString("base64"),
		});
		// Where the launch reads it; a launcher older than one that says leaves it to the host.
		return (reply as { path?: string }).path;
	}

	/**
	 * Removes the credential file `name` of `launch` from the guest's tmpfs, a running launch's too:
	 * its name goes at once, then the file is overwritten with zeros and unlinked. Answers whether
	 * there was one, once it is gone.
	 */
	async remove(launch: string, name: string) {
		let reply = await this.#ask({ op: "remove", launch, name });
		return (reply as { removed: boolean }).removed;
	}

	/** Lets the launcher drop an ended launch, its output and its credentials. */
	async forget(launch: string) {
		this.#readers.delete(launch);
		await this.#ask({ op: "forget", launch });
	}

	/**
	 * Makes the guest the machine of `chain` before it reaches the network: on a guest whose disk was
	 * recorded for another chain (a new document's first launch from a shared base, or a fork), a fresh
	 * machine ID, new SSH host keys and `hostname`; on the same chain, nothing. Answers whether
	 * anything changed. `hostname` is one RFC 1123 label.
	 */
	async identity(chain: string, hostname: string) {
		let reply = await this.#ask({ op: "identity", chain, hostname }, { timeoutMs: IDENTITY_MS });
		return (reply as { changed: boolean }).changed;
	}

	/** Every launch the launcher holds, running or ended. */
	async list() {
		let reply = await this.#ask({ op: "list" });
		return (reply as { launches: LaunchState[] }).launches;
	}

	/**
	 * Hands on nothing more of what the guest sends, and stops reading it, until `resume`, so its
	 * launcher holds this channel's output meanwhile, as much of it as its tail keeps; an attach
	 * reports the rest as skipped. Answers wait as well, so pause only a channel that carries nothing
	 * but attaches.
	 */
	pause() {
		this.#paused = true;
		this.#socket.pause();
	}

	/** Hands on what the guest sent, and reads on. */
	resume() {
		this.#paused = false;
		this.#handle();
		if (!this.#paused) this.#socket.resume();
	}

	/** Ends the channel; the guest's launches keep running. */
	close() {
		this.#close(new GuestChannelError("closed", "The host closed the channel to the guest."));
	}
}

/** The sentinel byte the guest agent's resync starts with, and which never appears in its JSON. */
const SENTINEL = 0xff;

/** The longest line the guest agent's commands that Chopin sends are answered with. */
const MAX_AGENT_LINE = 64 * 1024;

/**
 * The stock QEMU guest agent over one stream: the vsock port `GUEST_AGENT_PORT` of a Linux guest, or a
 * Windows guest's serial port socket. `open` resynchronises first, as libvirt does: a 0xFF byte
 * clears whatever an earlier client left half written, and `guest-sync-delimited` with a fresh id is
 * answered after a 0xFF of the agent's own, so every byte before it is thrown away. Commands then run
 * one at a time, each with a deadline.
 */
export class GuestAgent {
	#socket: Socket;
	#bytes = Buffer.alloc(0);
	#waiting?: () => void;
	#failure?: GuestChannelError;
	#queue = Promise.resolve();
	/** While resynchronising, the id the agent's delimited answer must carry. */
	#syncing?: number;

	private constructor(socket: Socket) {
		this.#socket = socket;
		let fail = (error: GuestChannelError) => {
			this.#failure ??= error;
			this.#waiting?.();
		};
		socket.on(
			"error",
			error =>
				fail(
					new GuestChannelError("closed", "The channel to the guest agent broke.", undefined, {
						cause: error,
					}),
				),
		);
		socket.on(
			"close",
			() => fail(new GuestChannelError("closed", "The channel to the guest agent closed.")),
		);
		socket.on("data", (chunk: Buffer) => {
			this.#bytes = Buffer.concat([this.#bytes, chunk]);
			if (this.#syncing !== undefined) this.#skipToSync();
			else if (this.#bytes.length > 2 * MAX_AGENT_LINE) {
				fail(new GuestChannelError("protocol", "The guest agent sent more than it was asked for."));
				socket.destroy();
			}
			this.#waiting?.();
		});
		socket.resume();
	}

	/**
	 * Drops what came before the agent's answer to the resync: a serial port hands a new client all
	 * the guest wrote while nobody read it, console output included, and only a line after a 0xFF
	 * that carries the resync's id ends it. Bytes after that answer stay for the first command.
	 */
	#skipToSync() {
		let bytes = this.#bytes;
		for (;;) {
			let end = bytes.indexOf(10);
			if (end === -1) {
				// Keep only the frame the last 0xFF starts, while it can still be an answer.
				let at = bytes.lastIndexOf(SENTINEL);
				bytes = at === -1 || bytes.length - at > MAX_AGENT_LINE + 1
					? Buffer.alloc(0)
					: bytes.subarray(at);
				break;
			}
			// A frame starts at the last 0xFF before its newline: one left half written before it is gone.
			let at = bytes.lastIndexOf(SENTINEL, end);
			let line = at === -1 ? undefined : bytes.subarray(at + 1, end);
			bytes = bytes.subarray(end + 1);
			if (!line || line.length > MAX_AGENT_LINE) continue;
			let reply: unknown;
			try {
				reply = JSON.parse(line.toString("utf8"));
			} catch {
				continue;
			}
			if ((reply as { return?: unknown } | null)?.return === this.#syncing) {
				this.#syncing = undefined;
				break;
			}
		}
		this.#bytes = bytes;
	}

	/** Takes over `socket` and resynchronises with the agent on it. */
	static async open(socket: Socket, options: { timeoutMs?: number } = {}) {
		let agent = new GuestAgent(socket);
		let deadline = Date.now() + (options.timeoutMs ?? REQUEST_MS);
		let id = Math.floor(Math.random() * 2 ** 31);
		agent.#syncing = id;
		socket.write(Buffer.from([SENTINEL]));
		socket.write(encodeAgent("guest-sync-delimited", { id }));
		while (agent.#syncing !== undefined) await agent.#more(deadline);
		return agent;
	}

	#more(deadline: number) {
		if (this.#failure) return Promise.reject(this.#failure);
		return new Promise<void>((resolve, reject) => {
			let timer = later("give up on the guest agent", Math.max(0, deadline - Date.now()), () => {
				this.#waiting = undefined;
				let error = new GuestChannelError("timeout", "The guest agent didn't answer in time.");
				this.#failure ??= error;
				this.#socket.destroy();
				reject(error);
			});
			this.#waiting = () => {
				clearTimeout(timer);
				this.#waiting = undefined;
				if (this.#failure) reject(this.#failure);
				else resolve();
			};
		});
	}

	/** The next line the agent sends, parsed; a line that isn't a JSON object ends the channel. */
	async #line(deadline: number): Promise<Record<string, unknown>> {
		for (;;) {
			let end = this.#bytes.indexOf(10);
			if (end !== -1) {
				let line = this.#bytes.subarray(0, end);
				this.#bytes = this.#bytes.subarray(end + 1);
				if (line.length > MAX_AGENT_LINE) {
					throw this.#broken("The guest agent sent too long a line.");
				}
				let value: unknown;
				try {
					value = JSON.parse(line.toString("utf8"));
				} catch {
					throw this.#broken("The guest agent sent a line that isn't JSON.");
				}
				if (!value || typeof value !== "object" || Array.isArray(value)) {
					throw this.#broken("The guest agent sent a line that isn't a JSON object.");
				}
				return value as Record<string, unknown>;
			}
			if (this.#bytes.length > MAX_AGENT_LINE) {
				throw this.#broken("The guest agent sent too long a line.");
			}
			await this.#more(deadline);
		}
	}

	#broken(message: string) {
		let error = new GuestChannelError("protocol", message);
		this.#failure ??= error;
		this.#socket.destroy();
		return error;
	}

	/**
	 * Runs `command` with `args` and answers what it returned; an error the agent answers rejects
	 * with `refused`, carrying the agent's own words.
	 */
	execute(
		command: string,
		args?: Record<string, unknown>,
		options: { timeoutMs?: number } = {},
	): Promise<unknown> {
		let run = async () => {
			if (this.#failure) throw this.#failure;
			let deadline = Date.now() + (options.timeoutMs ?? REQUEST_MS);
			this.#socket.write(encodeAgent(command, args));
			for (;;) {
				let reply = await this.#line(deadline);
				if ("return" in reply) return reply.return;
				if ("error" in reply) {
					let error = reply.error as { desc?: unknown } | undefined;
					let words = typeof error?.desc === "string"
						? error.desc.slice(0, 500)
						: "no reason given";
					throw new GuestChannelError("refused", `The guest agent refused ${command}: ${words}`);
				}
			}
		};
		let result = this.#queue.then(run);
		this.#queue = result.then(() => {}, () => {});
		return result;
	}

	/** Ends the channel; a freeze it started is not thawed by this. */
	close() {
		this.#socket.destroy();
	}
}

function encodeAgent(command: string, args?: Record<string, unknown>) {
	return `${JSON.stringify(args ? { execute: command, arguments: args } : { execute: command })}\n`;
}
