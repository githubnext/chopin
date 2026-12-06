/**
 * What a document's commits keep of its Yjs state: the last state written out whole and the updates
 * committed since, written out together only when a checkpoint or a rebuild needs them. An edit costs
 * no more as the document's history grows, and nothing committed is left out of either.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import * as Y from "yjs";

import * as Room from "./room";
import * as Service from "./service";
import { REGISTRY } from "../testing/peer";
import { openPlan } from "../testing/plan";

import type { ElementNode, TextNode } from "lexical";
import type { Socket } from "../wire";

/** Lexical's link node, as the dialect registers it. */
const LinkNode = (REGISTRY.nodes ?? []).find(node =>
	typeof node === "function" && (node as { getType?: () => string }).getType?.() === "link"
) as unknown as new(url: string) => ElementNode;

async function typing() {
	let context = await openPlan("# Release\n\nFirst paragraph.\n");
	let { plan } = context;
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
	/** Sends `change` as a batch from the browser and waits until it is committed or refused. */
	let send = async (change: () => void) => {
		let before = Y.encodeStateVector(peer.doc);
		peer.editor.update(change, { discrete: true });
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
	let type = (text: string) =>
		send(() => {
			$getRoot().append($createParagraphNode().append($createTextNode(text)));
		});
	/** The browser takes in what the server committed since it last did. */
	let catchUp = async () => {
		Y.applyUpdate(
			peer.doc,
			Y.encodeStateAsUpdate(plan.document.doc, Y.encodeStateVector(peer.doc)),
			"remote",
		);
		await Room.settle();
	};
	return { ...context, peer, send, type, catchUp };
}

describe("the committed state of a document", () => {
	it("writes out no whole-document state for an edit", async () => {
		let { plan, type } = await typing();
		try {
			await type("one");
			let encodes = spyOn(Y, "encodeStateAsUpdate");
			try {
				await type("two");
				// A state vector asks for an update since it; none asks for the whole document.
				expect(encodes.mock.calls.filter(call => call.length < 2 || !call[1]).length).toBe(0);
			} finally {
				encodes.mockRestore();
			}
		} finally {
			await Service.close(plan);
		}
	}, 20_000);

	it(
		"keeps no more for an edit after a long history of scattered deletions than for one early",
		async () => {
			let { plan, type, send } = await typing();
			/** Bytes of what the commit of a batch typing `text` keeps of the document. */
			let kept = async (text: string) => {
				await type(text);
				return plan.persistence.committed.since.at(-1)?.byteLength ?? 0;
			};
			try {
				await type("first");
				let early = await kept("early");
				await type("abcdefghij".repeat(40));
				// Every fifth letter deleted, one batch each: 79 separate deleted ranges.
				for (let index = 79; index > 0; index--) {
					await send(() => {
						let text = $getRoot().getLastChild<ElementNode>()!.getFirstChild<TextNode>()!;
						text.spliceText(index * 5, 1, "");
					});
				}
				expect(Service.source(plan)).toContain("\n\nabcdeghijbcdeghijbcde");
				let late = await kept("later");
				expect(early).toBeGreaterThan(0);
				expect(late).toBeGreaterThan(0);
				// A few bytes more for the larger clock numbers an item refers to, never the deletions before
				// it: one typed paragraph is about 300 bytes.
				expect(late).toBeLessThan(early * 1.5);
			} finally {
				await Service.close(plan);
			}
		},
		30_000,
	);

	it("checkpoints exactly what was committed, whatever committed it", async () => {
		let { plan, server, storage, channel, now, type, send, catchUp } = await typing();
		/** The document the checkpoint written now holds, as source. */
		let checkpointed = async () => {
			await Service.settle(plan);
			let stored = (await storage.collaboration.load(channel.id, now))!;
			expect(stored.updates).toEqual([]);
			let restored = await Room.restore(
				stored.snapshot!.epoch,
				stored.snapshot!.document,
				stored.snapshot!.source,
				[],
			);
			try {
				return Room.project(restored);
			} finally {
				restored.doc.destroy();
			}
		};
		try {
			// Edits, and a deletion.
			await type("one");
			await type("two");
			await send(() => {
				$getRoot().getChildren().find(node => node.getTextContent() === "one")!.remove();
			});
			// A Chat save.
			await Service.persist(plan);
			// A server change.
			plan.document.editor.update(() => {
				$getRoot().append($createParagraphNode().append($createTextNode("From the server.")));
			}, { discrete: true });
			await Room.settle();
			await Service.publish(plan, server, plan.id, {
				update: Y.encodeStateAsUpdate(plan.document.doc),
				source: Room.project(plan.document),
			});
			// An agent's rewrite, committed from a staged copy of the document.
			let rewritten = await Service.rewrite(
				plan,
				Service.source(plan).replace("From the server.", "From the agent."),
				undefined,
				null,
			);
			expect(rewritten.ok).toBe(true);
			expect(await checkpointed()).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo\n\nFrom the agent.\n",
			);
			await catchUp();
			await type("three");
			expect(await checkpointed()).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo\n\nFrom the agent.\n\nthree\n",
			);
			expect(Service.source(plan)).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo\n\nFrom the agent.\n\nthree\n",
			);
		} finally {
			await Service.close(plan);
		}
	}, 20_000);

	it("rebuilds a refused batch's document from what was committed before it", async () => {
		let { plan, type, send } = await typing();
		try {
			await type("one");
			let committed = Service.source(plan);
			let epoch = plan.document.epoch;
			// A link nobody may put in a document: the batch is refused, and the document rebuilt.
			await send(() => {
				let paragraph = $createParagraphNode();
				paragraph.append(new LinkNode("//evil.example/x").append($createTextNode("here")));
				$getRoot().append(paragraph);
			});
			expect(plan.document.epoch).not.toBe(epoch);
			expect(Service.source(plan)).toBe(committed);
		} finally {
			await Service.close(plan);
		}
	}, 20_000);
});
