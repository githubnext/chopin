/**
 * What carrying comment and decision anchors through an edit reads: the document's blocks once for
 * the batch, however many threads and decisions it carries. Each thread still costs its own anchors'
 * work; what no longer grows with the threads is reading the whole document again for each one.
 */

import { describe, expect, it, spyOn } from "bun:test";
import * as crypto from "node:crypto";
import * as lexical from "lexical";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as Room from "./room";
import * as Service from "./service";
import { note } from "../comments/store";
import { openPlan } from "../testing/plan";

import type { Socket } from "../wire";

/** A document of 60 paragraphs with a comment thread on each of the first `threads` of them. */
async function commented(threads: number) {
	let source = "# Release\n\n"
		+ Array.from({ length: 60 }, (_, index) => `Para${index} holds a few words.`).join("\n\n")
		+ "\n";
	let { plan } = await openPlan(source);
	for (let index = 0; index < threads; index++) {
		let quote = `Para${index}`;
		let passage = Room.passageAt(plan.document, [1 + index], quote, 0, quote.length);
		let id = `01K0N4TR8K7JGM4R1J7PW4R${String(index).padStart(3, "0")}`;
		plan.threads.set(id, { id, status: "open", passage, notes: [note("mona", "A comment.")] });
	}
	let peer = await Room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let ws = {
		data: { room: plan.id, handle: "mona", client: "client", canEdit: true },
		send() {},
		publish() {},
		close() {},
	} as unknown as Socket;
	let count = 0;
	/** Types a word into the last paragraph, which no thread is on, and waits until it is committed. */
	let type = async (word: string) => {
		let before = Y.encodeStateVector(peer.doc);
		peer.editor.update(() => {
			let text = $getRoot().getChildren().filter($isParagraphNode).at(-1)!.getLastChild();
			if (!$isTextNode(text)) throw new Error("expected text");
			text.setTextContent(`${text.getTextContent()} ${word}`);
		}, { discrete: true });
		await Room.settle();
		count++;
		Service.submit(plan, ws, {
			kind: "plan:update",
			ts: 0,
			rid: `request-${count}`,
			id: `update-${count}`,
			epoch: plan.document.epoch,
			update: Buffer.from(Y.encodeStateAsUpdate(peer.doc, before)).toString("base64"),
		});
		await Service.drain(plan);
	};
	return { plan, type, close: () => Service.close(plan) };
}

describe("carrying anchors through an edit", () => {
	it("reads the document's blocks as often for forty threads as for one", async () => {
		let reads: number[] = [];
		for (let threads of [1, 5, 40]) {
			let { plan, type, close } = await commented(threads);
			try {
				await type("first");
				let roots = spyOn(lexical, "$getRoot");
				try {
					await type("second");
					reads.push(roots.mock.calls.length);
				} finally {
					roots.mockRestore();
				}
				// Every thread is still on its own paragraph: the one after the title, then one each.
				let places = [...plan.threads.values()].map(record => ({
					drifted: !!record.passage.drifted,
					block: Room.blockNamedBy(plan.document, record.passage.blocks[0]!),
				}));
				expect(places).toEqual(
					Array.from({ length: threads }, (_, index) => ({ drifted: false, block: 1 + index })),
				);
			} finally {
				await close();
			}
		}
		expect(reads[1]).toBe(reads[0]);
		expect(reads[2]).toBe(reads[0]);
	}, 30_000);
});

describe("committing typing", () => {
	/**
	 * Hashing the whole document costs more as it grows. A typing commit hashes only what it was
	 * sent; the document's hash is worked out for whoever reads it, when they do.
	 */
	it("hashes less than the document it commits", async () => {
		let { plan, type, close } = await commented(0);
		try {
			await type("first");
			let hashed = 0;
			let create = crypto.createHash;
			let hashes = spyOn(crypto, "createHash").mockImplementation((...args) => {
				let hash = create(...args);
				let update = hash.update.bind(hash);
				hash.update = ((data: string | NodeJS.ArrayBufferView) => {
					hashed += typeof data === "string" ? Buffer.byteLength(data) : data.byteLength;
					return update(data as string);
				}) as typeof hash.update;
				return hash;
			});
			try {
				await type("second");
			} finally {
				hashes.mockRestore();
			}
			expect(hashed).toBeGreaterThan(0);
			expect(hashed).toBeLessThan(Service.source(plan).length);
		} finally {
			await close();
		}
	});
});
