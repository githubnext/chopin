/**
 * Git's smart HTTP `git-receive-pack` framing: filtering advertised capabilities, streaming command
 * parsing without buffering the packfile, 32-byte empty pack for packless forwards, and parsing /
 * encoding `report-status` (plain and `side-band-64k`).
 */

import { flushPkt, pktLength, pktLine, PktLineError, sideband } from "./pkt-line";

export const ZERO_OID = "0".repeat(40);

/**
 * Valid 32-byte empty Git packfile (version 2, 0 objects, trailing SHA-1). `git-receive-pack`
 * requires a packfile whenever any command has a non-zero `new` OID, even when all objects are
 * already in the repository (after staging).
 */
export const EMPTY_PACK = new Uint8Array([
	0x50,
	0x41,
	0x43,
	0x4b,
	0x00,
	0x00,
	0x00,
	0x02,
	0x00,
	0x00,
	0x00,
	0x00,
	0x02,
	0x9d,
	0x08,
	0x82,
	0x3b,
	0xd8,
	0xa8,
	0xea,
	0xb5,
	0x10,
	0xad,
	0x6a,
	0xc7,
	0x5c,
	0x82,
	0x3c,
	0xfd,
	0x3e,
	0xd3,
	0x1e,
]);

/** Maximum size of the pkt-line command header (shallow + command lines before pack). */
export const MAX_COMMAND_HEADER_BYTES = 256 * 1024;
/** Maximum ref update commands in one push request. */
export const MAX_COMMANDS_PER_PUSH = 1_000;
/** Maximum push body size (GitHub's own 2 GiB push limit). */
export const MAX_PUSH_BYTES = 2 * 1024 * 1024 * 1024;
/** Maximum gzipped push body size. */
export const MAX_COMPRESSED_PUSH_BYTES = 512 * 1024 * 1024;

const OID = /^[0-9a-f]{40}$/;
const ALLOWED_ADVERT_CAPS = new Set([
	"report-status",
	"delete-refs",
	"side-band-64k",
	"ofs-delta",
	"quiet",
]);

export type ReceiveCommand = {
	old: string;
	new: string;
	ref: string;
};

export type ReceiveCapabilities = {
	reportStatus: boolean;
	reportStatusV2: boolean;
	sideband64k: boolean;
	quiet: boolean;
	deleteRefs: boolean;
	ofsDelta: boolean;
	atomic: boolean;
	pushOptions: boolean;
	pushCert: boolean;
	agent?: string;
};

export type ParsedReceivePack = {
	shallows: string[];
	commands: ReceiveCommand[];
	capabilities: ReceiveCapabilities;
	/** Remaining unbuffered bytes after the command flush (packfile for non-delete pushes). */
	pack: ReadableStream<Uint8Array>;
};

export class ReceivePackWireError extends Error {
	override name = "ReceivePackWireError";
	constructor(readonly status: number, message: string) {
		super(message);
	}
}

export class ReportStatusError extends Error {
	override name = "ReportStatusError";
}

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: false });

/** Exact Phase W refusal wording shown to a launch when workflow edits are off. */
export function workflowEditsOffMessage(fullName: string): string {
	return `Workflow edits are off for ${fullName}, so Chopin's builds can't change files under `
		+ `.github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add `
		+ `${fullName} to GITHUB_APP_WORKFLOW_REPOSITORIES.`;
}

/** Whether GitHub's report-status or remote text indicates a workflows permission refusal. */
export function isGitHubWorkflowRefusal(
	message?: string,
	remotes: readonly string[] = [],
): boolean {
	let hay = [message ?? "", ...remotes].join("\n").toLowerCase();
	return hay.includes("workflow") && (hay.includes("without `workflows` permission")
		|| hay.includes("without 'workflows' permission")
		|| hay.includes("create or update workflow"));
}

function keepAdvertCap(cap: string): boolean {
	if (ALLOWED_ADVERT_CAPS.has(cap)) return true;
	if (cap.startsWith("agent=") || cap.startsWith("object-format=")) return true;
	return false;
}

/**
 * Filters `info/refs?service=git-receive-pack` advertisement capabilities to only those the proxy
 * honors (`report-status`, `delete-refs`, `side-band-64k`, `ofs-delta`, `quiet`, `agent=...`,
 * `object-format=...`), stripping `atomic`, `report-status-v2`, `push-options`, and `push-cert`.
 * Streams the remainder of the ref list untouched.
 */
export async function filterReceiveAdvert(
	body: ReadableStream<Uint8Array>,
): Promise<ReadableStream<Uint8Array>> {
	let reader = body.getReader();
	let buf = new Uint8Array(0);
	let eof = false;

	const fill = async (need: number): Promise<boolean> => {
		while (buf.length < need && !eof) {
			let step = await reader.read();
			if (step.done) {
				eof = true;
				break;
			}
			if (step.value?.length) {
				let next = new Uint8Array(buf.length + step.value.length);
				next.set(buf, 0);
				next.set(step.value, buf.length);
				buf = next;
			}
		}
		return buf.length >= need;
	};

	const readPkt = async (): Promise<
		{ raw: Uint8Array; kind: "flush" | "data"; payload?: Uint8Array } | undefined
	> => {
		if (!await fill(4)) return undefined;
		let len = pktLength(buf.subarray(0, 4));
		if (len === 0) {
			let raw = buf.subarray(0, 4);
			buf = buf.subarray(4);
			return { raw, kind: "flush" };
		}
		if (len < 4) {
			let raw = buf.subarray(0, 4);
			buf = buf.subarray(4);
			return { raw, kind: "flush" };
		}
		if (!await fill(len)) throw new PktLineError("truncated receive-pack advertisement");
		let raw = buf.subarray(0, len);
		let payload = raw.subarray(4);
		buf = buf.subarray(len);
		return { raw, kind: "data", payload };
	};

	let prefix: Uint8Array[] = [];
	let filtered = false;
	for (let i = 0; i < 4 && !filtered; i++) {
		let pkt = await readPkt();
		if (!pkt) break;
		if (pkt.kind === "flush") {
			prefix.push(pkt.raw);
			continue;
		}
		let payload = pkt.payload!;
		if (decoder.decode(payload).startsWith("# service=")) {
			prefix.push(pkt.raw);
			continue;
		}
		let nul = payload.indexOf(0);
		if (nul >= 0) {
			let head = payload.subarray(0, nul);
			let capText = decoder.decode(payload.subarray(nul + 1)).replace(/\r?\n$/, "");
			let kept = capText.split(/\s+/).filter(c => c.length > 0 && keepAdvertCap(c));
			let tail = encoder.encode(`\0${kept.join(" ")}\n`);
			let combined = new Uint8Array(head.length + tail.length);
			combined.set(head, 0);
			combined.set(tail, head.length);
			prefix.push(pktLine(combined));
		} else {
			prefix.push(pkt.raw);
		}
		filtered = true;
	}
	if (buf.length > 0) prefix.push(buf);

	return new ReadableStream<Uint8Array>({
		start(controller) {
			for (let chunk of prefix) {
				if (chunk.length > 0) controller.enqueue(chunk);
			}
			if (eof) controller.close();
		},
		async pull(controller) {
			if (eof) {
				controller.close();
				return;
			}
			let step = await reader.read();
			if (step.done) {
				eof = true;
				controller.close();
			} else if (step.value) {
				controller.enqueue(step.value);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });
}

function parseCapabilities(raw: string): ReceiveCapabilities {
	let caps: ReceiveCapabilities = {
		reportStatus: false,
		reportStatusV2: false,
		sideband64k: false,
		quiet: false,
		deleteRefs: false,
		ofsDelta: false,
		atomic: false,
		pushOptions: false,
		pushCert: false,
	};
	for (let token of raw.trim().split(/\s+/)) {
		if (!token) continue;
		if (token === "report-status") caps.reportStatus = true;
		else if (token === "report-status-v2") caps.reportStatusV2 = true;
		else if (token === "side-band-64k") caps.sideband64k = true;
		else if (token === "quiet") caps.quiet = true;
		else if (token === "delete-refs") caps.deleteRefs = true;
		else if (token === "ofs-delta") caps.ofsDelta = true;
		else if (token === "atomic") caps.atomic = true;
		else if (token === "push-options") caps.pushOptions = true;
		else if (token.startsWith("push-cert")) caps.pushCert = true;
		else if (token.startsWith("agent=")) caps.agent = token.slice("agent=".length);
	}
	return caps;
}

function hasControlChars(text: string): boolean {
	for (let i = 0; i < text.length; i++) {
		let c = text.charCodeAt(i);
		if (c < 0x20 || c === 0x7f) return true;
	}
	return false;
}

/**
 * Parses only the pkt-line header (`shallow` lines + command lines up to `0000`) of a decoded
 * `git-receive-pack` stream, returning the remaining unbuffered bytes as `pack`.
 */
export async function parseReceivePackStream(
	stream: ReadableStream<Uint8Array>,
	options: { maxHeaderBytes?: number; maxCommands?: number } = {},
): Promise<ParsedReceivePack> {
	let maxHeader = options.maxHeaderBytes ?? MAX_COMMAND_HEADER_BYTES;
	let maxCommands = options.maxCommands ?? MAX_COMMANDS_PER_PUSH;
	let reader = stream.getReader();
	let buf = new Uint8Array(0);
	let headerRead = 0;
	let eof = false;

	const fill = async (need: number): Promise<boolean> => {
		while (buf.length < need && !eof) {
			let step = await reader.read();
			if (step.done) {
				eof = true;
				break;
			}
			if (step.value?.length) {
				let next = new Uint8Array(buf.length + step.value.length);
				next.set(buf, 0);
				next.set(step.value, buf.length);
				buf = next;
			}
		}
		return buf.length >= need;
	};

	const readPkt = async (): Promise<{ kind: "flush" } | { kind: "data"; data: Uint8Array }> => {
		if (!await fill(4)) throw new ReceivePackWireError(400, "The push request ended unexpectedly.");
		let len: number;
		try {
			len = pktLength(buf.subarray(0, 4));
		} catch (error) {
			throw new ReceivePackWireError(
				400,
				`Malformed push pkt-line: ${error instanceof Error ? error.message : "invalid length"}.`,
			);
		}
		if (len === 0) {
			headerRead += 4;
			buf = buf.subarray(4);
			return { kind: "flush" };
		}
		if (len < 4) {
			throw new ReceivePackWireError(400, "Unexpected delimiter packet in receive-pack request.");
		}
		headerRead += len;
		if (headerRead > maxHeader) {
			throw new ReceivePackWireError(413, "The push command list is larger than the proxy allows.");
		}
		if (!await fill(len)) {
			throw new ReceivePackWireError(400, "The push command list ended inside a pkt-line.");
		}
		let data = buf.subarray(4, len);
		buf = buf.subarray(len);
		return { kind: "data", data };
	};

	let shallows: string[] = [];
	let commands: ReceiveCommand[] = [];
	let seenRefs = new Set<string>();
	let capabilities: ReceiveCapabilities = parseCapabilities("");

	try {
		for (;;) {
			let pkt = await readPkt();
			if (pkt.kind === "flush") break;
			let nul = pkt.data.indexOf(0);
			let lineBytes = nul >= 0 ? pkt.data.subarray(0, nul) : pkt.data;
			let line = decoder.decode(lineBytes).replace(/\r?\n$/, "");
			if (commands.length === 0 && line.startsWith("shallow ")) {
				if (nul >= 0) {
					throw new ReceivePackWireError(400, "Malformed shallow line in receive-pack request.");
				}
				let oid = line.slice("shallow ".length);
				if (!OID.test(oid)) {
					throw new ReceivePackWireError(400, "Invalid shallow commit ID in receive-pack request.");
				}
				shallows.push(oid);
				continue;
			}
			if (commands.length === 0 && nul >= 0) {
				capabilities = parseCapabilities(decoder.decode(pkt.data.subarray(nul + 1)));
			} else if (nul >= 0) {
				throw new ReceivePackWireError(400, "Only the first push command may carry capabilities.");
			}
			let parts = line.split(" ");
			if (parts.length !== 3) {
				throw new ReceivePackWireError(400, "Each push command must name old, new, and ref.");
			}
			let [oldOid, newOid, ref] = parts as [string, string, string];
			if (!OID.test(oldOid) || !OID.test(newOid)) {
				throw new ReceivePackWireError(
					400,
					"Push command commit IDs must be 40 lowercase hex digits.",
				);
			}
			if (oldOid === ZERO_OID && newOid === ZERO_OID) {
				throw new ReceivePackWireError(
					400,
					"A push command cannot have zero for both old and new.",
				);
			}
			if (!ref || ref.length > 266 || hasControlChars(ref)) {
				throw new ReceivePackWireError(400, "Invalid ref name in push command.");
			}
			if (seenRefs.has(ref)) {
				throw new ReceivePackWireError(400, `Duplicate ref in push command list: ${ref}.`);
			}
			seenRefs.add(ref);
			commands.push({ old: oldOid, new: newOid, ref });
			if (commands.length > maxCommands) {
				throw new ReceivePackWireError(
					413,
					`A push may update at most ${maxCommands} refs at once.`,
				);
			}
		}
	} catch (error) {
		await reader.cancel().catch(() => {});
		throw error;
	}

	if (commands.length === 0) {
		await reader.cancel().catch(() => {});
		throw new ReceivePackWireError(400, "The push request contains no commands.");
	}
	if (capabilities.atomic) {
		await reader.cancel().catch(() => {});
		throw new ReceivePackWireError(
			400,
			"Chopin's git proxy doesn't support atomic pushes. Push without --atomic.",
		);
	}
	if (capabilities.pushOptions) {
		await reader.cancel().catch(() => {});
		throw new ReceivePackWireError(
			400,
			"Chopin's git proxy doesn't support push options. Push without -o/--push-option.",
		);
	}
	if (capabilities.pushCert) {
		await reader.cancel().catch(() => {});
		throw new ReceivePackWireError(
			400,
			"Chopin's git proxy doesn't support signed push certificates.",
		);
	}

	let leftover = buf;
	let pack = new ReadableStream<Uint8Array>({
		start(controller) {
			if (leftover.length > 0) controller.enqueue(leftover);
			if (eof) controller.close();
		},
		async pull(controller) {
			if (eof) {
				controller.close();
				return;
			}
			let step = await reader.read();
			if (step.done) {
				eof = true;
				controller.close();
			} else if (step.value) {
				controller.enqueue(step.value);
			}
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });

	return { shallows, commands, capabilities, pack };
}

/** Encodes `shallow` lines + `commands` + flush `0000` for an upstream `git-receive-pack` call. */
export function encodeReceivePackHeader(
	shallows: readonly string[],
	commands: readonly ReceiveCommand[],
	capabilities: readonly string[],
): Uint8Array {
	let parts: Uint8Array[] = [];
	for (let oid of shallows) parts.push(pktLine(`shallow ${oid}\n`));
	commands.forEach((cmd, index) => {
		let line = index === 0
			? `${cmd.old} ${cmd.new} ${cmd.ref}\0${capabilities.join(" ")}\n`
			: `${cmd.old} ${cmd.new} ${cmd.ref}\n`;
		parts.push(pktLine(line));
	});
	parts.push(flushPkt);
	return joinBytes(parts);
}

/** Joins `header` in front of an optional streaming body without buffering the body. */
export function prependStream(
	header: Uint8Array,
	rest?: ReadableStream<Uint8Array>,
): ReadableStream<Uint8Array> {
	if (!rest) {
		return new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(header);
				controller.close();
			},
		});
	}
	let reader = rest.getReader();
	let sentHeader = false;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (!sentHeader) {
				sentHeader = true;
				controller.enqueue(header);
				return;
			}
			let step = await reader.read();
			if (step.done) controller.close();
			else if (step.value) controller.enqueue(step.value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	}, { highWaterMark: 0 });
}

export type ParsedReportStatus = {
	unpack: string;
	statuses: Map<string, { ok: boolean; message?: string }>;
	remotes: string[];
};

/**
 * Parses an upstream `git-receive-pack` `report-status` body (either `side-band-64k` wrapped or
 * plain pkt-lines). Throws `ReportStatusError` on any truncation, malformed packet, or missing
 * `unpack` line so the caller never treats an ambiguous answer as `ok`.
 */
export function parseReportStatus(bytes: Uint8Array): ParsedReportStatus {
	let remotes: string[] = [];
	let innerChunks: Uint8Array[] = [];
	let sawSideband = false;
	let sawPlain = false;
	let sawOuterFlush = false;
	let at = 0;

	while (at < bytes.length) {
		if (at + 4 > bytes.length) throw new ReportStatusError("truncated pkt-line header");
		let len: number;
		try {
			len = pktLength(bytes.subarray(at, at + 4));
		} catch (error) {
			throw new ReportStatusError(
				error instanceof Error ? error.message : "malformed pkt-line length",
			);
		}
		if (len === 0) {
			at += 4;
			sawOuterFlush = true;
			if (sawPlain) {
				// Outer flush ends plain report-status.
				break;
			}
			continue;
		}
		if (len < 4 || at + len > bytes.length) {
			throw new ReportStatusError("truncated pkt-line payload");
		}
		let payload = bytes.subarray(at + 4, at + len);
		at += len;
		if (payload.length > 0 && (payload[0] === 1 || payload[0] === 2 || payload[0] === 3)) {
			sawSideband = true;
			let band = payload[0];
			let rest = payload.subarray(1);
			if (band === 1) innerChunks.push(rest);
			else if (band === 2) remotes.push(decoder.decode(rest));
			else throw new ReportStatusError(`remote fatal error: ${decoder.decode(rest).trim()}`);
		} else {
			if (sawSideband) throw new ReportStatusError("mixed sideband and plain packets");
			sawPlain = true;
			innerChunks.push(pktLine(payload));
		}
	}

	if (!sawOuterFlush) throw new ReportStatusError("truncated report-status without outer flush");
	let inner = sawPlain ? joinBytes([...innerChunks, flushPkt]) : joinBytes(innerChunks);
	if (inner.length === 0) throw new ReportStatusError("empty report-status body");

	let unpack: string | undefined;
	let statuses = new Map<string, { ok: boolean; message?: string }>();
	let pos = 0;
	let sawFlush = false;
	while (pos < inner.length) {
		if (pos + 4 > inner.length) throw new ReportStatusError("truncated report-status packet");
		let len: number;
		try {
			len = pktLength(inner.subarray(pos, pos + 4));
		} catch (error) {
			throw new ReportStatusError(
				error instanceof Error ? error.message : "malformed report-status packet",
			);
		}
		if (len === 0) {
			sawFlush = true;
			pos += 4;
			break;
		}
		if (len < 4 || pos + len > inner.length) {
			throw new ReportStatusError("truncated report-status payload");
		}
		let line = decoder.decode(inner.subarray(pos + 4, pos + len)).replace(/\r?\n$/, "");
		pos += len;
		if (unpack === undefined) {
			if (!line.startsWith("unpack ")) {
				throw new ReportStatusError(`expected unpack status, got: ${line}`);
			}
			unpack = line.slice("unpack ".length);
			continue;
		}
		if (line.startsWith("ok ")) {
			let ref = line.slice("ok ".length);
			statuses.set(ref, { ok: true });
		} else if (line.startsWith("ng ")) {
			let rest = line.slice("ng ".length);
			let sp = rest.indexOf(" ");
			let ref = sp < 0 ? rest : rest.slice(0, sp);
			let message = sp < 0 ? "refused" : rest.slice(sp + 1);
			statuses.set(ref, { ok: false, message });
		}
	}
	if (unpack === undefined || !sawFlush) {
		throw new ReportStatusError("incomplete report-status stream");
	}
	return { unpack, statuses, remotes };
}

/** Encodes a `git-receive-pack` `report-status` response for the git client. */
export function encodeReportStatus(input: {
	unpack: string;
	results: ReadonlyArray<{ ref: string; ok: boolean; message?: string }>;
	remotes?: readonly string[];
	capabilities: Pick<
		ReceiveCapabilities,
		"reportStatus" | "reportStatusV2" | "sideband64k" | "quiet"
	>;
}): Uint8Array<ArrayBuffer> {
	let reportParts: Uint8Array[] = [pktLine(`unpack ${input.unpack}\n`)];
	for (let r of input.results) {
		reportParts.push(
			pktLine(r.ok ? `ok ${r.ref}\n` : `ng ${r.ref} ${r.message ?? "refused"}\n`),
		);
	}
	reportParts.push(flushPkt);
	let reportBytes = joinBytes(reportParts);

	if (!input.capabilities.sideband64k) {
		if (!input.capabilities.reportStatus && !input.capabilities.reportStatusV2) {
			return new Uint8Array(new ArrayBuffer(0));
		}
		return reportBytes;
	}

	let out: Uint8Array[] = [];
	for (let line of input.remotes ?? []) {
		let text = line.endsWith("\n") ? line : `${line}\n`;
		out.push(sideband(2, text));
	}
	if (input.capabilities.reportStatus || input.capabilities.reportStatusV2) {
		// Split reportBytes into chunks <= 65515 bytes (MAX_PKT_DATA - 1 for band byte).
		let maxBand = 65515;
		for (let off = 0; off < reportBytes.length; off += maxBand) {
			out.push(sideband(1, reportBytes.subarray(off, Math.min(off + maxBand, reportBytes.length))));
		}
	}
	out.push(flushPkt);
	return joinBytes(out);
}

export function joinBytes(chunks: readonly Uint8Array[]): Uint8Array<ArrayBuffer> {
	let total = 0;
	for (let chunk of chunks) total += chunk.length;
	let out = new Uint8Array(new ArrayBuffer(total));
	let at = 0;
	for (let chunk of chunks) {
		out.set(chunk, at);
		at += chunk.length;
	}
	return out;
}
