import { execFile } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { ConnectorError } from "./mcp";
import { type PathFacts, trustedHelper } from "./snapshot-engine";

const MAX_REQUEST_BYTES = 4 * 1024;
const MAX_REPLY_BYTES = 64 * 1024;
/**
 * How long the connector waits for the helper's answer: longer than a helper request takes by the
 * helper's own budget, and under the minute its service gets before systemd ends it, so the
 * connector, not that ending, says what happened.
 */
export const HELPER_TIMEOUT_MS = 57_000;
/** How long finding the helper's socket unit, for the log the connector names, may take. */
const LIST_SOCKETS_MS = 2_000;

export class PoolImageReplacement extends ConnectorError {
	constructor(reason: "paired" | "pairing-conflict" | "key") {
		super(
			"pool-image-replacement",
			{
				paired: "this VM's pairing token was already used; the scaler replaces this VM",
				"pairing-conflict":
					"Chopin refused to pair this VM again, and the connector did not receive a machine token. The scaler replaces this VM.",
				key: "this VM can't register its helper key any more; the scaler replaces it",
			}[reason],
		);
	}
}

/** A helper's or engine's code as said in a log and to Chopin: a plain code, never its other words. */
export function plainCode(code: unknown) {
	return typeof code === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(code) ? code : "unknown";
}

/** The longest of the helper's own words a person is shown. */
const MAX_SHOWN_WORDS = 300;

/**
 * The helper's own words, where they are one plain line a person can be shown: printable ASCII, not
 * only spaces, no path separator, at most {@link MAX_SHOWN_WORDS} characters; undefined for anything
 * else.
 */
function plainWords(message: unknown) {
	return typeof message === "string" && message.length <= MAX_SHOWN_WORDS
			&& /^[\x20-\x7e]+$/.test(message) && /\S/.test(message) && !/[/\\]/.test(message)
		? message
		: undefined;
}

function helperError(message: string, code = "pool-image-helper") {
	return new ConnectorError(code, message);
}

/**
 * An image whose digest would read more than the helper can check in time, which stays so however
 * often it is asked: its own error, in the helper's words (`message`), which name the size and the
 * limit, or else in its code's.
 */
export function imageTooLarge(message: unknown, code: string) {
	return helperError(
		plainWords(message)
			?? `The pool image helper found the image too large to check (${code}). Check the helper's service logs.`,
		"pool-image-too-large",
	);
}

export function imageHelperPath(path: string | undefined) {
	if (process.platform !== "linux") {
		throw helperError(
			"Snapshot pairing needs the pool image's privileged helper, which is only available on Linux. "
				+ "Use a Linux pool image with the helper, or keep snapshot images off for this pool.",
		);
	}
	if (!path) {
		throw helperError(
			"Snapshot pairing needs the pool image's privileged helper. "
				+ "Make the image again with chopin init --image-helper SOCKET, its Unix socket.",
		);
	}
	return path;
}

function object(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function decode(text: string) {
	try {
		return object(JSON.parse(text));
	} catch {
		return undefined;
	}
}

export function imageChallenge(value: unknown) {
	let challenge = object(value);
	let payload = challenge?.payload;
	let expiresAt = typeof payload === "string" && payload.length <= MAX_REQUEST_BYTES
		? decode(Buffer.from(payload, "base64url").toString("utf8"))?.expiresAt
		: undefined;
	if (
		challenge?.v !== 1 || typeof challenge.keyId !== "string"
		|| typeof challenge.signature !== "string" || typeof expiresAt !== "number"
		|| !Number.isSafeInteger(expiresAt)
	) {
		throw helperError("Chopin returned an invalid pool image challenge. Check the server version.");
	}
	return { challenge, expiresAt };
}

function malformed() {
	return helperError(
		"The pool image helper returned an invalid reply. Check the helper's service logs.",
		"pool-image-helper-malformed",
	);
}

export function imageDocument(value: unknown) {
	let document = object(value);
	if (
		document?.encoding !== "pkcs7" || typeof document.signature !== "string" || !document.signature
	) {
		throw malformed();
	}
	return document;
}

/**
 * Asks the pool image's helper at `path` to pin a build's shell's out-of-memory score (`pin-oom`):
 * the process `pid` that started at `startTime`, in clock ticks since boot (field 22 of
 * `/proc/PID/stat`). Only a helper whose socket nobody but root could have placed is asked, so
 * nothing else can say it pinned one.
 */
export async function pinOom(path: string, pid: number, startTime: number, facts?: PathFacts) {
	if (!trustedHelper(path, facts)) {
		throw helperError(
			"The pool image helper's socket isn't one only root could have placed, so chopin won't ask it to pin a build's out-of-memory score. Make the image again with chopin init --image-helper SOCKET.",
		);
	}
	await askImageHelper(path, { op: "pin-oom", pid, startTime }, new AbortController().signal);
}

export async function askImageHelper(
	path: string,
	request: { op: string } & Record<string, unknown>,
	signal: AbortSignal,
	expiresAt = Infinity,
) {
	let reply = await imageHelperReply(path, request, signal, expiresAt);
	if (reply?.ok === false) {
		if (request.op === "detach" && reply.code === "not-attached") {
			throw helperError("The pool image is already detached.", "pool-image-not-attached");
		}
		if (request.op === "attach-disk" && reply.code === "attached") {
			throw helperError("The pool image is already attached.", "pool-image-attached");
		}
		if (reply.code === "paired") throw new PoolImageReplacement("paired");
		if (reply.code === "imds-unavailable") {
			throw helperError(
				"The pool image helper couldn't reach Azure metadata. Check the VM's managed identity and the helper's service logs.",
			);
		}
		// (`too-large` is a request or signed object over its length, and stays the generic refusal.)
		if (reply.code === "image-too-large") throw imageTooLarge(reply.message, reply.code);
		if (reply.code === "caller-refused") {
			throw helperError(
				"The pool image helper refused this connector. Run the connector in the boot unit or service allowed by the helper.",
			);
		}
		throw helperError(
			`The pool image helper refused ${plainCode(request.op)} (${
				plainCode(reply.code)
			}). Check the helper's service logs.`,
		);
	}
	if (reply?.ok !== true || reply.op !== request.op) throw malformed();
	return reply;
}

/**
 * Sends the helper one request and answers its one-line reply as it gave it, a refusal (`ok: false`
 * with its `code`) included; only a helper that can't be reached, doesn't answer in time or answers
 * something that isn't one line of JSON throws.
 */
export async function imageHelperReply(
	path: string,
	request: { op: string } & Record<string, unknown>,
	signal: AbortSignal,
	expiresAt = Infinity,
) {
	let line = Buffer.from(`${JSON.stringify(request)}\n`);
	if (line.length > MAX_REQUEST_BYTES) {
		throw helperError(
			"The request to the pool image helper is too large. Check the server and helper versions.",
		);
	}
	let time = Math.min(HELPER_TIMEOUT_MS, expiresAt - Date.now());
	if (time <= 0) {
		throw helperError("The pool image challenge expired. Check the VM and server clocks.");
	}
	signal.throwIfAborted();
	let deadline = AbortSignal.timeout(time);
	let socket: Socket | undefined;
	let chunks: Buffer[] = [];
	let size = 0;
	let complete = false;
	/** Whether the helper took the connection, so its ending is its own, not an unreachable socket. */
	let connected = false;
	try {
		socket = createConnection({ path, signal: AbortSignal.any([signal, deadline]) });
		socket.once("connect", () => {
			connected = true;
		});
		socket.write(line);
		for await (let chunk of socket as AsyncIterable<Buffer>) {
			size += chunk.length;
			if (complete || size > MAX_REPLY_BYTES) throw malformed();
			let newline = chunk.indexOf(0x0a);
			if (newline !== -1 && newline !== chunk.length - 1) throw malformed();
			complete = newline !== -1;
			chunks.push(chunk);
		}
	} catch (error) {
		signal.throwIfAborted();
		if (error instanceof ConnectorError) throw error;
		if (deadline.aborted) {
			throw helperError(
				`The pool image helper didn't answer within ${
					Math.max(1, Math.round(time / 1000))
				} s. ${await helperLog(path)}`,
			);
		}
		if (!connected) {
			throw helperError(
				"Can't reach the pool image helper. Start its service, and check the socket the image's chopin init --image-helper names.",
			);
		}
	} finally {
		socket?.destroy();
	}
	// The helper ended the connection before its reply's line was complete, by closing or resetting
	// it, as its service does when systemd stops or ends it before it answers.
	if (!complete) {
		throw helperError(`The pool image helper ended without answering. ${await helperLog(path)}`);
	}
	let reply;
	try {
		reply = decode(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
	} catch {
		throw malformed();
	}
	if (!reply) throw malformed();
	return reply;
}

/** `value` as one word for a POSIX shell, quoted only when it needs to be. */
function shellWord(value: string) {
	return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;
}

/**
 * Where to read the helper's log, from `systemctl list-sockets` (`listing`): the socket unit that
 * listens on `path`, and the services it starts, one per connection (`NAME@….service`, which the
 * listing names only while they run) or one for all; else how to find that unit.
 */
export function helperLogHint(path: string, listing: string | undefined) {
	for (let line of listing?.split("\n") ?? []) {
		let [listen, unit, activates] = line.trim().split(/\s+/);
		if (listen !== path || !unit?.endsWith(".socket")) continue;
		let service = activates && activates !== "-"
			? activates
			: `${unit.slice(0, -".socket".length)}@`;
		let at = service.indexOf("@");
		if (at !== -1) service = `${service.slice(0, at)}@*.service`;
		return `See its log: journalctl -u ${shellWord(unit)} -u ${shellWord(service)}`;
	}
	return `Find the unit that serves it: systemctl list-sockets --all --full | grep -F -- ${
		shellWord(path)
	}`;
}

/** `helperLogHint` for this machine, asking systemd which socket unit listens on `path`. */
async function helperLog(path: string) {
	let listing = await new Promise<string | undefined>(resolve =>
		execFile(
			"systemctl",
			["list-sockets", "--all", "--full", "--no-legend"],
			{ timeout: LIST_SOCKETS_MS },
			(error, stdout) => resolve(error ? undefined : stdout),
		)
	);
	return helperLogHint(path, listing);
}
