import { isIP } from "node:net";
import { posix } from "node:path";

/**
 * What a Planner's virtual machine and the machine that runs it say to each other: the guest
 * launcher's messages, one JSON object a line each way, read by both ends from this module.
 *
 * A Linux guest has one vsock device, its CID `GUEST_CID`. The stock QEMU guest agent listens on
 * `GUEST_AGENT_PORT`, and the launcher on `LAUNCHER_PORT`. Both are below 1024, so only root in the
 * guest can listen on them. The launcher starts processes in the guest, keeps each one's recent
 * output and how it ended, and writes its credentials into `CREDENTIALS_ROOT`, a tmpfs. A
 * connection that drops never stops a process: the host attaches again and reads on from the
 * offsets it reached.
 *
 * Nothing here trusts the other end. Every line is bounded (`MAX_LINE`), every field is checked, and
 * a message that breaks these rules is refused, never half read.
 */

/** The version of these messages; `hello` names it, and a launcher of another version is refused. */
export const GUEST_PROTOCOL_VERSION = 1;

/** The guest's vsock address; every guest has its own device, so they all use the same one. */
export const GUEST_CID = 3;

/** Where the stock QEMU guest agent listens in a Linux guest. */
export const GUEST_AGENT_PORT = 1001;

/** Where the launcher listens in a Linux guest. */
export const LAUNCHER_PORT = 1002;

/** The tmpfs folder that holds the launcher's socket and each launch's credentials. */
export const CREDENTIALS_ROOT = "/run/chopin";

/** The folder the launcher keeps `launch`'s credential files in, under `root`. */
export function credentialFolder(launch: string, root = CREDENTIALS_ROOT) {
	return posix.join(root, "launches", launch);
}

/** The longest line either end reads; a longer one ends the connection. */
export const MAX_LINE = 1024 * 1024;

/** The most output one `output` message carries, before base64. */
export const MAX_CHUNK = 64 * 1024;

/** How much of each of a launch's streams the launcher keeps for a host that attaches later. */
export const TAIL_BYTES = 256 * 1024;

/** The largest credential file `put` writes. */
export const MAX_FILE = 64 * 1024;

/** A launch's id, and a credential file's name: short, and never a path. */
const NAME = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,63}$/;

/** The signals a host may send a launch's process group. */
export const SIGNALS = ["SIGTERM", "SIGKILL", "SIGINT", "SIGHUP"] as const;

export type Signal = (typeof SIGNALS)[number];
export type Stream = "stdout" | "stderr";
const STREAMS: ReadonlySet<unknown> = new Set<Stream>(["stdout", "stderr"]);

/** Where a host reads a launch's streams from: the next byte offset of each. */
export type Offsets = Record<Stream, number>;

/** How a launch ended: its exit code, or the signal that ended it. */
export type Ended = { code: number | null; signal: string | null };

/** What the host asks the launcher. Every request carries an `id` its reply repeats. */
export type Request =
	| { id: number; op: "hello"; version: number }
	| {
		id: number;
		op: "start";
		launch: string;
		argv: string[];
		env: Record<string, string>;
		cwd: string;
		/** Whether the process gets a stdin the host writes with `input`; without it, none. */
		stdin: "pipe" | "ignore";
		/**
		 * Where a Windows guest's launcher sends the launch's network connections: the host's proxy
		 * for its slot. A Linux guest's launches reach it themselves, and its launcher ignores this.
		 */
		proxy?: { host: string; port: number };
	}
	| { id: number; op: "attach"; launch: string; from: Offsets }
	| { id: number; op: "input"; launch: string; offset: number; data: string }
	| { id: number; op: "close-input"; launch: string; at: number }
	| { id: number; op: "signal"; launch: string; signal: Signal }
	| { id: number; op: "put"; launch: string; name: string; data: string }
	| { id: number; op: "remove"; launch: string; name: string }
	| { id: number; op: "forget"; launch: string }
	| { id: number; op: "list" }
	| { id: number; op: "identity"; chain: string; hostname: string };

/**
 * A launch's stdin as the launcher holds it: how many bytes it has written to the process, and
 * whether it closed the stdin after them.
 */
export type InputState = { written: number; closed: boolean };

/** One launch as `list`, `start` and `attach` describe it; `input` is null without a stdin. */
export type LaunchState = {
	launch: string;
	pid: number;
	ended: Ended | null;
	written: Offsets;
	input: InputState | null;
};

/** Why the launcher refused a request. */
export type RefusalCode =
	| "bad-request"
	| "version"
	| "unknown-launch"
	| "spawn-failed"
	| "running"
	| "ended"
	| "not-tmpfs"
	| "no-input"
	| "pipe-squatted"
	| "not-watched"
	| "failed";

export type Reply =
	| { id: number; ok: true; version: number; boot: string; reseeds: boolean }
	| { id: number; ok: true; launch: LaunchState }
	| { id: number; ok: true; launches: LaunchState[] }
	| { id: number; ok: true; changed: boolean }
	| { id: number; ok: true; removed: boolean }
	/** A credential put: where the launch reads it. */
	| { id: number; ok: true; path: string }
	| { id: number; ok: true; input: InputState }
	| { id: number; ok: true }
	| { id: number; ok: false; code: RefusalCode; message: string };

/**
 * What the launcher sends on its own once a host attached: a launch's output from an offset on, a
 * note that output before `to` is gone from the launcher's tail, and how the launch ended, which
 * comes after all the output the launcher still held.
 */
export type GuestEvent =
	| { event: "output"; launch: string; stream: Stream; offset: number; data: string }
	| { event: "skipped"; launch: string; stream: Stream; to: number }
	| { event: "exit"; launch: string; code: number | null; signal: string | null };

/** A line the other end sent that breaks these rules; the connection that carried it ends. */
export class GuestProtocolError extends Error {
	override name = "GuestProtocolError";
}

/** One message as a line on the wire. */
export function encode(message: Request | Reply | GuestEvent): string {
	return `${JSON.stringify(message)}\n`;
}

/**
 * Splits what a connection carries into lines, holding at most `MAX_LINE` bytes of one unfinished
 * line: `push` hands back each whole line, without its newline, and throws a `GuestProtocolError`
 * once an unfinished line passes `max`.
 */
export class LineSplitter {
	#held: Buffer[] = [];
	#heldBytes = 0;
	constructor(private readonly max = MAX_LINE) {}

	push(chunk: Buffer): Buffer[] {
		let lines: Buffer[] = [];
		let at = 0;
		for (let end = chunk.indexOf(10, at); end !== -1; end = chunk.indexOf(10, at)) {
			let part = chunk.subarray(at, end);
			if (this.#heldBytes + part.length > this.max) throw this.#tooLong();
			lines.push(this.#heldBytes ? Buffer.concat([...this.#held, part]) : part);
			this.#held = [];
			this.#heldBytes = 0;
			at = end + 1;
		}
		let rest = chunk.subarray(at);
		if (rest.length) {
			if (this.#heldBytes + rest.length > this.max) throw this.#tooLong();
			this.#held.push(rest);
			this.#heldBytes += rest.length;
		}
		return lines;
	}

	#tooLong() {
		return new GuestProtocolError(`A line passed ${this.max} bytes.`);
	}
}

function object(line: Buffer): Record<string, unknown> {
	let value: unknown;
	try {
		value = JSON.parse(line.toString("utf8"));
	} catch {
		throw new GuestProtocolError("A line isn't JSON.");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new GuestProtocolError("A line isn't a JSON object.");
	}
	return value as Record<string, unknown>;
}

function offset(value: unknown): value is number {
	return Number.isSafeInteger(value) && (value as number) >= 0;
}

/** Whether `value` names a launch or a credential file: no path, no dot or dot-dot. */
export function isName(value: unknown): value is string {
	return typeof value === "string" && NAME.test(value) && value !== "." && value !== "..";
}

/** Whether `value` is a hostname of one RFC 1123 label: lowercase letters, digits and inner hyphens. */
export function isHostname(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
}

function strings(value: unknown): value is string[] {
	return Array.isArray(value) && value.every(item => typeof item === "string");
}

function environment(value: unknown): value is Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(([key, item]) =>
		key.length > 0 && !key.includes("=") && !key.includes("\0") && typeof item === "string"
		&& !item.includes("\0")
	);
}

function offsets(value: unknown): value is Offsets {
	if (!value || typeof value !== "object") return false;
	let given = value as Record<string, unknown>;
	return offset(given.stdout) && offset(given.stderr);
}

/** Base64 of at most `most` bytes, counted as decoded, padding and all. */
function base64(value: unknown, most: number): value is string {
	if (
		typeof value !== "string" || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)
	) {
		return false;
	}
	let padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
	return (value.length / 4) * 3 - padding <= most;
}

function bad(message: string): never {
	throw new GuestProtocolError(message);
}

/** Whether `path` is an absolute path a Linux guest starts a launch in. */
export function linuxWorkPath(path: string) {
	return path.startsWith("/");
}

/**
 * Whether `path` is an absolute path a Windows guest starts a launch in: on a drive (`C:\…`), never
 * a share or a device, with no `..` part, no stream named after a colon, and no part that ends in a
 * dot or a space, which Windows drops, so the path names exactly the folder it spells.
 */
export function windowsWorkPath(path: string) {
	if (!/^[A-Za-z]:\\/.test(path) || path.includes("\0")) return false;
	let parts = path.slice(3).split(/[\\/]/);
	return !path.slice(2).includes(":")
		&& parts.every(part => part !== ".." && !/[. ]$/.test(part));
}

/**
 * The request on `line`, checked field by field, its `cwd` by `workPath`, the guest's rule for where
 * a launch may start. A line that isn't a request at all throws a `GuestProtocolError`; one with an
 * `id` but a bad field throws a `BadRequest` the launcher answers.
 */
export function parseRequest(
	line: Buffer,
	workPath: (path: string) => boolean = linuxWorkPath,
): Request {
	let message = object(line);
	let id = message.id;
	if (!Number.isSafeInteger(id) || (id as number) < 0) bad("A request has no id.");
	let refuse = (why: string): never => {
		throw new BadRequest(id as number, why);
	};
	let launch = () =>
		isName(message.launch) ? message.launch : refuse("Its launch isn't a launch id.");
	switch (message.op) {
		case "hello":
			if (!Number.isSafeInteger(message.version)) refuse("It names no version.");
			return { id: id as number, op: "hello", version: message.version as number };
		case "start": {
			let name = launch();
			if (!strings(message.argv) || message.argv.length === 0 || !message.argv[0]) {
				refuse("Its argv isn't a list of strings with a program first.");
			}
			if ((message.argv as string[]).some(arg => arg.includes("\0"))) {
				refuse("Its argv holds a NUL.");
			}
			if (!environment(message.env)) refuse("Its env isn't a map of strings.");
			if (typeof message.cwd !== "string" || !workPath(message.cwd)) {
				refuse("Its cwd isn't an absolute path this guest starts launches in.");
			}
			if (message.stdin !== undefined && message.stdin !== "pipe" && message.stdin !== "ignore") {
				refuse("Its stdin is neither pipe nor ignore.");
			}
			let proxy = message.proxy as { host?: unknown; port?: unknown } | undefined;
			if (
				proxy !== undefined
				&& (!proxy || typeof proxy !== "object" || typeof proxy.host !== "string"
					|| !isIP(proxy.host) || !Number.isInteger(proxy.port) || (proxy.port as number) < 1
					|| (proxy.port as number) > 65_535)
			) {
				refuse("Its proxy isn't an IP address and a port.");
			}
			return {
				id: id as number,
				op: "start",
				launch: name,
				argv: message.argv as string[],
				env: message.env as Record<string, string>,
				cwd: message.cwd as string,
				stdin: message.stdin === "pipe" ? "pipe" : "ignore",
				...proxy ? { proxy: { host: proxy.host as string, port: proxy.port as number } } : {},
			};
		}
		case "input": {
			let name = launch();
			if (!offset(message.offset)) refuse("Its offset isn't a whole number.");
			if (!base64(message.data, MAX_CHUNK)) {
				refuse(`Its data isn't base64 of at most ${MAX_CHUNK} bytes.`);
			}
			return {
				id: id as number,
				op: "input",
				launch: name,
				offset: message.offset as number,
				data: message.data as string,
			};
		}
		case "close-input": {
			let name = launch();
			if (!offset(message.at)) refuse("Its offset isn't a whole number.");
			return { id: id as number, op: "close-input", launch: name, at: message.at as number };
		}
		case "attach": {
			let name = launch();
			if (!offsets(message.from)) refuse("Its offsets aren't two whole numbers.");
			let from = message.from as Offsets;
			return {
				id: id as number,
				op: "attach",
				launch: name,
				from: { stdout: from.stdout, stderr: from.stderr },
			};
		}
		case "signal": {
			let name = launch();
			if (!(SIGNALS as readonly unknown[]).includes(message.signal)) {
				refuse("It names no signal a host may send.");
			}
			return { id: id as number, op: "signal", launch: name, signal: message.signal as Signal };
		}
		case "put": {
			let name = launch();
			if (!isName(message.name)) refuse("Its name isn't a file name.");
			if (!base64(message.data, MAX_FILE)) {
				refuse(`Its data isn't base64 of at most ${MAX_FILE} bytes.`);
			}
			return {
				id: id as number,
				op: "put",
				launch: name,
				name: message.name as string,
				data: message.data as string,
			};
		}
		case "remove": {
			let name = launch();
			if (!isName(message.name)) refuse("Its name isn't a file name.");
			return { id: id as number, op: "remove", launch: name, name: message.name as string };
		}
		case "forget":
			return { id: id as number, op: "forget", launch: launch() };
		case "list":
			return { id: id as number, op: "list" };
		case "identity":
			if (!isName(message.chain)) refuse("Its chain isn't a chain id.");
			if (!isHostname(message.hostname)) refuse("Its hostname isn't one RFC 1123 label.");
			return {
				id: id as number,
				op: "identity",
				chain: message.chain as string,
				hostname: message.hostname as string,
			};
		default:
			return refuse("It names no operation the launcher knows.");
	}
}

/** A request with an `id` whose fields are wrong: the launcher refuses it and keeps the connection. */
export class BadRequest extends Error {
	override name = "BadRequest";
	constructor(readonly id: number, message: string) {
		super(message);
	}
}

function ended(value: Record<string, unknown>): Ended {
	let code = value.code;
	let signal = value.signal;
	if (code !== null && !Number.isSafeInteger(code)) bad("An exit code isn't a whole number.");
	if (signal !== null && (typeof signal !== "string" || !/^SIG[A-Z0-9]{1,16}$/.test(signal))) {
		bad("An exit signal isn't a signal name.");
	}
	return { code: code as number | null, signal: signal as string | null };
}

function launchState(value: unknown): LaunchState {
	if (!value || typeof value !== "object") bad("A launch isn't an object.");
	let given = value as Record<string, unknown>;
	if (!isName(given.launch)) bad("A launch has no id.");
	if (!Number.isSafeInteger(given.pid) || (given.pid as number) <= 0) bad("A launch has no pid.");
	if (!offsets(given.written)) bad("A launch's offsets aren't whole numbers.");
	let written = given.written as Offsets;
	return {
		launch: given.launch,
		pid: given.pid as number,
		ended: given.ended === null
			? null
			: ended((given.ended ?? bad("A launch says nothing of its end.")) as Record<string, unknown>),
		written: { stdout: written.stdout, stderr: written.stderr },
		input: given.input === null || given.input === undefined ? null : inputState(given.input),
	};
}

function inputState(value: unknown): InputState {
	if (!value || typeof value !== "object") bad("A launch's input isn't an object.");
	let given = value as Record<string, unknown>;
	if (!offset(given.written)) bad("A launch's input offset isn't a whole number.");
	if (typeof given.closed !== "boolean") bad("A launch's input doesn't say whether it closed.");
	return { written: given.written as number, closed: given.closed };
}

const REFUSALS: ReadonlySet<unknown> = new Set<RefusalCode>([
	"bad-request",
	"version",
	"unknown-launch",
	"spawn-failed",
	"running",
	"ended",
	"not-tmpfs",
	"no-input",
	"pipe-squatted",
	"not-watched",
	"failed",
]);

/**
 * A reply or event on `line` from the launcher, checked field by field; anything else throws a
 * `GuestProtocolError`. Its text fields are cut to 1,000 characters.
 */
export function parseFromGuest(line: Buffer): Reply | GuestEvent {
	let message = object(line);
	if ("event" in message) {
		if (!isName(message.launch)) bad("An event names no launch.");
		let launch = message.launch;
		switch (message.event) {
			case "output":
				if (!STREAMS.has(message.stream)) bad("Output names no stream.");
				if (!offset(message.offset)) bad("Output has no offset.");
				if (!base64(message.data, MAX_CHUNK)) {
					bad(`Output isn't base64 of at most ${MAX_CHUNK} bytes.`);
				}
				return {
					event: "output",
					launch,
					stream: message.stream as Stream,
					offset: message.offset as number,
					data: message.data as string,
				};
			case "skipped":
				if (!STREAMS.has(message.stream)) bad("A skip names no stream.");
				if (!offset(message.to)) bad("A skip has no offset.");
				return {
					event: "skipped",
					launch,
					stream: message.stream as Stream,
					to: message.to as number,
				};
			case "exit":
				return { event: "exit", launch, ...ended(message) };
			default:
				return bad("An event the host doesn't know.");
		}
	}
	let id = message.id;
	if (!Number.isSafeInteger(id) || (id as number) < 0) bad("A reply has no id.");
	if (message.ok === false) {
		if (!REFUSALS.has(message.code)) bad("A refusal has no code.");
		let text = typeof message.message === "string" ? message.message.slice(0, 1000) : "";
		return { id: id as number, ok: false, code: message.code as RefusalCode, message: text };
	}
	if (message.ok !== true) bad("A reply is neither ok nor a refusal.");
	if ("version" in message) {
		if (!Number.isSafeInteger(message.version)) bad("A hello has no version.");
		if (typeof message.boot !== "string" || message.boot.length === 0 || message.boot.length > 64) {
			bad("A hello has no boot id.");
		}
		if (typeof message.reseeds !== "boolean") bad("A hello doesn't say whether the guest reseeds.");
		return {
			id: id as number,
			ok: true,
			version: message.version as number,
			boot: message.boot,
			reseeds: message.reseeds,
		};
	}
	if ("launch" in message) {
		return { id: id as number, ok: true, launch: launchState(message.launch) };
	}
	if ("changed" in message) {
		if (typeof message.changed !== "boolean") {
			bad("An identity reply doesn't say whether it changed.");
		}
		return { id: id as number, ok: true, changed: message.changed };
	}
	if ("input" in message) {
		return { id: id as number, ok: true, input: inputState(message.input) };
	}
	if ("removed" in message) {
		if (typeof message.removed !== "boolean") {
			bad("A remove reply doesn't say whether a file was removed.");
		}
		return { id: id as number, ok: true, removed: message.removed };
	}
	if ("path" in message) {
		if (typeof message.path !== "string" || !message.path || message.path.length > 512) {
			bad("A put reply names no path.");
		}
		return { id: id as number, ok: true, path: message.path };
	}
	if ("launches" in message) {
		if (!Array.isArray(message.launches) || message.launches.length > 1000) {
			bad("A list isn't a list.");
		}
		return { id: id as number, ok: true, launches: message.launches.map(launchState) };
	}
	return { id: id as number, ok: true };
}
