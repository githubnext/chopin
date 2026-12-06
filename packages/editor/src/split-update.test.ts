import { describe, expect, it } from "bun:test";
import * as Y from "yjs";

import { splitUpdate } from "./split-update";

/** Appends `n` as Yjs's V1 updates write a number, to build a deletion by hand. */
function varUint(out: number[], n: number): void {
	while (n > 0x7f) {
		out.push(0x80 | (n & 0x7f));
		n = Math.floor(n / 0x80);
	}
	out.push(n);
}

/**
 * A document of `length` letters typed in one go by one writer, and a peer that has it: then every
 * other letter is deleted, a range of its own each, in one update.
 */
function scattered(length: number) {
	let doc = new Y.Doc();
	doc.clientID = 7;
	doc.getText("t").insert(0, "x".repeat(length));
	let peer = new Y.Doc();
	Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));

	let out: number[] = [0, 1];
	varUint(out, doc.clientID);
	varUint(out, Math.floor(length / 2));
	for (let clock = 0; clock + 1 < length; clock += 2) {
		varUint(out, clock);
		varUint(out, 1);
	}
	let update: Uint8Array | undefined;
	doc.once("update", (made: Uint8Array) => (update = made));
	Y.applyUpdate(doc, Uint8Array.from(out), "local");
	return { doc, peer, update: update! };
}

describe("splitting an update the server would refuse", () => {
	it("leaves an update that fits as it is", () => {
		let doc = new Y.Doc();
		let update: Uint8Array | undefined;
		doc.once("update", (made: Uint8Array) => (update = made));
		doc.getText("t").insert(0, "hello");

		expect(splitUpdate(update!, 1024)).toEqual([update!]);
	});

	it("sends deletions recorded by more ranges than one update holds in parts, which leave the peer as the whole did", () => {
		let { doc, peer, update } = scattered(400_000);
		expect(update.byteLength).toBeGreaterThan(512 * 1024);

		let parts = splitUpdate(update, 512 * 1024);
		expect(parts.length).toBeGreaterThan(2);
		for (let part of parts) expect(part.byteLength).toBeLessThanOrEqual(512 * 1024);
		for (let part of parts) Y.applyUpdate(peer, part);

		expect(peer.getText("t").toString()).toBe(doc.getText("t").toString());
		expect(Y.encodeStateAsUpdate(peer)).toEqual(Y.encodeStateAsUpdate(doc));
	});

	it("sends what an update inserts first, and its deletions after, in parts", () => {
		let { doc, peer, update: earlier } = scattered(400_000);
		Y.applyUpdate(peer, earlier);
		let update: Uint8Array | undefined;
		doc.once("update", (made: Uint8Array) => (update = made));
		doc.transact(() => {
			let text = doc.getText("t");
			text.insert(0, "kept ");
			text.delete(5, text.length - 5);
		});
		expect(update!.byteLength).toBeGreaterThan(64 * 1024);

		let parts = splitUpdate(update!, 64 * 1024);
		for (let part of parts) expect(part.byteLength).toBeLessThanOrEqual(64 * 1024);
		for (let part of parts) Y.applyUpdate(peer, part);

		expect(peer.getText("t").toString()).toBe("kept ");
		expect(Y.encodeStateAsUpdate(peer)).toEqual(Y.encodeStateAsUpdate(doc));
	});
});
