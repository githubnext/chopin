/**
 * Git's pkt-line framing (gitprotocol-common): each packet is four hex digits giving its whole
 * length, header included, then that many bytes less four. `0000` is a flush packet, and in protocol
 * version 2 `0001` is a delimiter and `0002` ends a response. A packet carries at most 65516 bytes
 * of data (LARGE_PACKET_MAX, 65520, less the header).
 *
 * Everything here is strict and bounded: a length that isn't four hex digits, one of 3, one over the
 * maximum, or a body that ends inside a packet is an error, and nothing is held beyond the one
 * packet being read.
 */

/** The longest packet, header included (git's LARGE_PACKET_MAX). */
export const MAX_PKT_LENGTH = 65520;
/** The most data one packet carries. */
export const MAX_PKT_DATA = MAX_PKT_LENGTH - 4;

export type Pkt =
	| { kind: "data"; data: Uint8Array }
	| { kind: "flush" }
	| { kind: "delim" }
	| { kind: "response-end" };

/** A body that isn't well-formed pkt-lines, or breaks a limit. */
export class PktLineError extends Error {
	override name = "PktLineError";
}

function hexValue(byte: number): number {
	if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
	if (byte >= 0x61 && byte <= 0x66) return byte - 0x61 + 10;
	if (byte >= 0x41 && byte <= 0x46) return byte - 0x41 + 10;
	return -1;
}

/** The length four header bytes give, or a `PktLineError`. */
export function pktLength(header: Uint8Array): number {
	if (header.length !== 4) throw new PktLineError("a pkt-line header is four bytes");
	let length = 0;
	for (let byte of header) {
		let value = hexValue(byte);
		if (value < 0) throw new PktLineError("a pkt-line length is four hex digits");
		length = length * 16 + value;
	}
	if (length === 3 || length > MAX_PKT_LENGTH) {
		throw new PktLineError(`a pkt-line can't be ${length} bytes long`);
	}
	return length;
}

/**
 * Checks, as bytes pass through unchanged, that a body is nothing but whole pkt-lines. `inspect`
 * sees each packet as it completes; it may throw a `PktLineError` to refuse the body. With
 * `holdFirst`, nothing passes until the first packet is complete and inspected, so a refusal of it
 * lets none of its bytes through, and a body with no packet at all is refused. The transform holds at most one packet's bytes, and errors at the
 * end if the body stops inside a packet.
 */
export function pktLineCheck(
	inspect?: (pkt: Pkt, index: number) => void,
	options: { holdFirst?: boolean } = {},
): TransformStream<Uint8Array, Uint8Array> {
	let held: Uint8Array[] | undefined = options.holdFirst ? [] : undefined;
	let header = new Uint8Array(4);
	let headerFilled = 0;
	/** Bytes of the current packet's data still to come, or -1 while reading a header. */
	let remaining = -1;
	let data: Uint8Array | undefined;
	let dataFilled = 0;
	let index = 0;
	function complete(pkt: Pkt) {
		inspect?.(pkt, index);
		index++;
	}
	return new TransformStream({
		transform(chunk, controller) {
			let at = 0;
			while (at < chunk.length) {
				if (remaining < 0) {
					let take = Math.min(4 - headerFilled, chunk.length - at);
					header.set(chunk.subarray(at, at + take), headerFilled);
					headerFilled += take;
					at += take;
					if (headerFilled < 4) break;
					headerFilled = 0;
					let length = pktLength(header);
					if (length === 0) complete({ kind: "flush" });
					else if (length === 1) complete({ kind: "delim" });
					else if (length === 2) complete({ kind: "response-end" });
					else if (length === 4) complete({ kind: "data", data: new Uint8Array(0) });
					else {
						remaining = length - 4;
						data = inspect ? new Uint8Array(remaining) : undefined;
						dataFilled = 0;
					}
					continue;
				}
				let take = Math.min(remaining, chunk.length - at);
				data?.set(chunk.subarray(at, at + take), dataFilled);
				dataFilled += take;
				remaining -= take;
				at += take;
				if (remaining === 0) {
					remaining = -1;
					complete({ kind: "data", data: data ?? new Uint8Array(0) });
					data = undefined;
				}
			}
			if (held && index === 0) {
				held.push(chunk);
				return;
			}
			if (held) {
				for (let earlier of held) controller.enqueue(earlier);
				held = undefined;
			}
			controller.enqueue(chunk);
		},
		flush(controller) {
			if (headerFilled > 0 || remaining >= 0) {
				throw new PktLineError("the body ends inside a pkt-line");
			}
			if (held && index === 0) throw new PktLineError("the body holds no pkt-line");
			for (let earlier of held ?? []) controller.enqueue(earlier);
		},
	});
}

const encoder = new TextEncoder();

/** One data packet holding `data`. */
export function pktLine(data: string | Uint8Array): Uint8Array {
	let bytes = typeof data === "string" ? encoder.encode(data) : data;
	if (bytes.length > MAX_PKT_DATA) throw new PktLineError("too much data for one pkt-line");
	let out = new Uint8Array(bytes.length + 4);
	out.set(encoder.encode((bytes.length + 4).toString(16).padStart(4, "0")), 0);
	out.set(bytes, 4);
	return out;
}

/** The flush packet, `0000`. */
export const flushPkt: Uint8Array = encoder.encode("0000");

/** An `ERR` packet git shows its user as `remote error: <text>`. */
export function errPkt(text: string): Uint8Array {
	return pktLine(`ERR ${text}\n`);
}

/**
 * A side-band packet: band 1 carries pack data, 2 progress text the client prints as `remote: …`,
 * 3 a fatal error.
 */
export function sideband(band: 1 | 2 | 3, data: string | Uint8Array): Uint8Array {
	let bytes = typeof data === "string" ? encoder.encode(data) : data;
	let out = new Uint8Array(bytes.length + 1);
	out[0] = band;
	out.set(bytes, 1);
	return pktLine(out);
}
