/**
 * Fetches through the git proxy: the ref advertisement (`info/refs?service=git-upload-pack`) and
 * `git-upload-pack` itself, in protocol versions 0, 1 and 2, partial clone included. Bodies stream
 * both ways. A request body is read once: decoded if the client gzipped it, under a limit on its
 * compressed and decoded size and a deadline, checked to be nothing but pkt-lines of a fetch, and
 * that same decoded stream is what GitHub receives, with no stale encoding or length.
 */

import { type Pkt, pktLineCheck, PktLineError } from "./pkt-line";

/** The most a fetch request's body may be once decoded. A request lists wants and haves. */
export const MAX_REQUEST_BYTES = 64 * 1024 * 1024;
/** The most a gzipped request body may be as sent. */
export const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
/** How long a client may take to send a request's body. */
export const REQUEST_BODY_MS = 2 * 60_000;

/** The protocol version 2 commands a fetch uses; each only reads. */
const V2_COMMANDS = new Set(["ls-refs", "fetch", "object-info", "bundle-uri"]);
/** What each line of a version 0 or 1 upload request starts with (gitprotocol-pack). */
const V0_LINES = [
	"want ",
	"shallow ",
	"deepen ",
	"deepen-since ",
	"deepen-not ",
	"filter ",
	"have ",
	"done",
];

const GIT_PROTOCOL = /^[A-Za-z0-9=:._,-]{1,256}$/;
const PRINTABLE = /^[\x20-\x7e]{1,256}$/;

/** A request the proxy refuses, with plain words for the client. */
export class RefusedRequest extends Error {
	override name = "RefusedRequest";
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

/** Whether a `Git-Protocol` header asks for protocol version 2. */
export function wantsV2(gitProtocol: string | undefined): boolean {
	return !!gitProtocol?.split(":").includes("version=2");
}

/**
 * The headers GitHub is sent for a fetch: `Git-Protocol` and `User-Agent` when well-formed, and
 * the content type of a request body. Nothing else of the client's, its authorization above all.
 */
export function upstreamHeaders(
	request: Request,
	body: boolean,
): Record<string, string> {
	let headers: Record<string, string> = { accept: "*/*" };
	let protocol = request.headers.get("git-protocol");
	if (protocol !== null) {
		if (!GIT_PROTOCOL.test(protocol)) {
			throw new RefusedRequest(400, "The Git-Protocol header isn't one git sends.");
		}
		headers["git-protocol"] = protocol;
	}
	let agent = request.headers.get("user-agent");
	headers["user-agent"] = agent && PRINTABLE.test(agent) ? agent : "git/2 (chopin-git-proxy)";
	if (body) headers["content-type"] = "application/x-git-upload-pack-request";
	return headers;
}

/** Counts bytes through, erroring past `max`. */
function capped(max: number, what: string): TransformStream<Uint8Array, Uint8Array> {
	let total = 0;
	return new TransformStream({
		transform(chunk, controller) {
			total += chunk.length;
			if (total > max) {
				controller.error(new RefusedRequest(413, `The ${what} is larger than ${max} bytes.`));
				return;
			}
			controller.enqueue(chunk);
		},
	});
}

/** Errors the stream if it isn't finished within `ms`. */
function deadline(ms: number): TransformStream<Uint8Array, Uint8Array> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	return new TransformStream({
		start(controller) {
			timer = setTimeout(() => {
				controller.error(new RefusedRequest(408, "The request's body took too long to arrive."));
			}, ms);
		},
		transform(chunk, controller) {
			controller.enqueue(chunk);
		},
		flush() {
			clearTimeout(timer);
		},
	});
}

/** Checks each packet of an upload request: a read-only v2 command, or a v0/v1 upload request. */
function uploadRequestInspector(v2: boolean): (pkt: Pkt, index: number) => void {
	let decoder = new TextDecoder("utf-8", { fatal: false });
	return (pkt, index) => {
		if (pkt.kind === "response-end") {
			throw new PktLineError("a request carries no response-end packet");
		}
		if (v2) {
			if (index > 0) return;
			let line = pkt.kind === "data" ? decoder.decode(pkt.data) : "";
			let command = /^command=([a-z-]{1,32})\n?$/.exec(line)?.[1];
			if (!command || !V2_COMMANDS.has(command)) {
				throw new PktLineError("a fetch request starts with a read-only command");
			}
			return;
		}
		if (pkt.kind === "delim") throw new PktLineError("a version 0 request has no delimiter");
		if (pkt.kind !== "data") return;
		let line = decoder.decode(pkt.data.subarray(0, 16));
		if (!V0_LINES.some(start => line.startsWith(start))) {
			throw new PktLineError("an upload request line isn't one a fetch sends");
		}
	};
}

/**
 * `body` once its first chunk has come through, so a request refused on its first packet, its
 * command included, reaches GitHub not at all. Throws what refused it.
 */
export async function checkedStart(
	body: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
	let reader = body.getReader();
	let first: Awaited<ReturnType<typeof reader.read>>;
	try {
		first = await reader.read();
	} catch (error) {
		if (error instanceof RefusedRequest || error instanceof PktLineError) throw error;
		throw new RefusedRequest(
			400,
			"The request's body couldn't be read: it isn't valid gzip, or it was cut off.",
		);
	}
	return new ReadableStream<Uint8Array>({
		start(controller) {
			if (first.done) controller.close();
			else controller.enqueue(first.value);
		},
		async pull(controller) {
			let { done, value } = await reader.read();
			if (done) controller.close();
			else controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });
}

export type BodyLimits = {
	maxRequestBytes?: number;
	maxCompressedBytes?: number;
	requestBodyMs?: number;
};

/**
 * The decoded, checked body of an upload-pack request, to send GitHub as it is read. Refuses an
 * encoding other than gzip or none before reading anything.
 */
export function uploadRequestBody(
	request: Request,
	limits: BodyLimits = {},
): ReadableStream<Uint8Array> {
	let encoding = (request.headers.get("content-encoding") ?? "identity").trim().toLowerCase();
	if (encoding !== "identity" && encoding !== "gzip" && encoding !== "x-gzip") {
		throw new RefusedRequest(415, "A fetch request's body is sent plain or gzipped.");
	}
	if (!request.body) throw new RefusedRequest(400, "A fetch request has a body.");
	let body: ReadableStream<Uint8Array> = request.body.pipeThrough(
		deadline(limits.requestBodyMs ?? REQUEST_BODY_MS),
	);
	if (encoding !== "identity") {
		body = body
			.pipeThrough(capped(limits.maxCompressedBytes ?? MAX_COMPRESSED_BYTES, "gzipped request"))
			.pipeThrough(
				new DecompressionStream("gzip") as unknown as TransformStream<
					Uint8Array,
					Uint8Array
				>,
			);
	}
	return body
		.pipeThrough(capped(limits.maxRequestBytes ?? MAX_REQUEST_BYTES, "request"))
		.pipeThrough(pktLineCheck(
			uploadRequestInspector(wantsV2(request.headers.get("git-protocol") ?? undefined)),
			{ holdFirst: true },
		));
}
