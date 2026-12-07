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
	/** What the browser changes in `change`, as it sends it: the updates its document reports. */
	let edit = async (change: () => void) => {
		let updates: Uint8Array[] = [];
		let take = (update: Uint8Array) => updates.push(update);
		peer.doc.on("update", take);
		try {
			peer.editor.update(change, { discrete: true });
			await Room.settle();
		} finally {
			peer.doc.off("update", take);
		}
		return Y.mergeUpdates(updates);
	};
	/** Sends `update` to `target` as a batch from the browser and waits until it is committed or refused. */
	let deliver = async (target: Service.Plan, update: Uint8Array) => {
		count++;
		Service.submit(target, ws, {
			kind: "plan:update",
			ts: 0,
			rid: `request-${count}`,
			id: `update-${count}`,
			epoch: target.document.epoch,
			update: Buffer.from(update).toString("base64"),
		});
		await Service.drain(target);
	};
	let send = async (change: () => void) => deliver(plan, await edit(change));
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
	return { ...context, peer, edit, deliver, send, type, catchUp };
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
				let before = plan.persistence.committed.since.length;
				await type(text);
				return plan.persistence.committed.since.slice(before)
					.reduce((sum, change) => sum + change.byteLength, 0);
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

	it(
		"checkpoints every change the server's editor made on its own before an edit, not just the first",
		async () => {
			let { plan, storage, channel, now, type, catchUp } = await typing();
			try {
				await type("one");
				// Two changes in no update anybody sent, each reported by the document on its own.
				for (let text of ["First unsent.", "Second unsent."]) {
					plan.document.editor.update(() => {
						$getRoot().append($createParagraphNode().append($createTextNode(text)));
					}, { discrete: true });
					await Room.settle();
				}
				await catchUp();
				await type("two");
				await Service.settle(plan);
				let stored = (await storage.collaboration.load(channel.id, now))!;
				let restored = await Room.restore(
					stored.snapshot!.epoch,
					stored.snapshot!.document,
					stored.snapshot!.source,
					[],
				);
				try {
					expect(Room.project(restored)).toBe(
						"# Release\n\nFirst paragraph.\n\none\n\nFirst unsent.\n\nSecond unsent.\n\ntwo\n",
					);
				} finally {
					restored.doc.destroy();
				}
			} finally {
				await Service.close(plan);
			}
		},
		20_000,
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
			// A change the server's editor made on its own, in no update anybody sent, then an edit.
			plan.document.editor.update(() => {
				$getRoot().append($createParagraphNode().append($createTextNode("Unsent.")));
			}, { discrete: true });
			await Room.settle();
			await catchUp();
			await type("after");
			// A Chat save.
			await Service.persist(plan);
			// A server change, published as what it changed.
			let vector = Y.encodeStateVector(plan.document.doc);
			plan.document.editor.update(() => {
				$getRoot().append($createParagraphNode().append($createTextNode("From the server.")));
			}, { discrete: true });
			await Room.settle();
			await Service.publish(plan, server, plan.id, {
				update: Y.encodeStateAsUpdate(plan.document.doc, vector),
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
				"# Release\n\nFirst paragraph.\n\ntwo\n\nUnsent.\n\nafter\n\nFrom the agent.\n",
			);
			await catchUp();
			await type("three");
			expect(await checkpointed()).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo\n\nUnsent.\n\nafter\n\nFrom the agent.\n\nthree\n",
			);
			expect(Service.source(plan)).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo\n\nUnsent.\n\nafter\n\nFrom the agent.\n\nthree\n",
			);
		} finally {
			await Service.close(plan);
		}
	}, 20_000);

	it("checkpoints an edit still waiting for an earlier one it builds on", async () => {
		let { plan, edit, deliver, backend, server, channel } = await typing();
		let reopened: Service.Plan | undefined;
		try {
			let first = await edit(() => {
				$getRoot().append($createParagraphNode().append($createTextNode("one")));
			});
			let second = await edit(() => {
				$getRoot().append($createParagraphNode().append($createTextNode("two")));
			});
			// The second arrives first: it waits in the document for the first, which it builds on.
			await deliver(plan, second);
			await Service.settle(plan);
			await Service.close(plan);
			reopened = await Service.open(channel.id, backend, server);
			await deliver(reopened, first);
			expect(Service.source(reopened)).toBe("# Release\n\nFirst paragraph.\n\none\n\ntwo\n");
		} finally {
			await Service.close(reopened ?? plan);
		}
	}, 20_000);

	it("opens every acknowledged edit after a crash between checkpoints", async () => {
		let { plan, type, send, edit, deliver, storage, channel, now, backend, server } =
			await typing();
		let next: Service.Plan | undefined;
		let append = (text: string) => () => {
			$getRoot().append($createParagraphNode().append($createTextNode(text)));
		};
		try {
			await type("one");
			await type("two");
			await Service.settle(plan);
			// After a checkpoint: edits, a deletion, and an edit that waits for an earlier one it builds
			// on, all folded into the next checkpoint.
			await type("three");
			await send(() => {
				$getRoot().getChildren().find(node => node.getTextContent() === "one")!.remove();
			});
			let five = await edit(append("five"));
			let six = await edit(append("six"));
			await deliver(plan, six);
			await Service.settle(plan);
			// After that one, journaled only: another browser's edit. This browser's later edits wait
			// for "five" too, as Yjs takes each browser's changes in the order it made them.
			let other = await Room.restore(
				plan.document.epoch,
				Y.encodeStateAsUpdate(plan.document.doc),
				Service.source(plan),
				[],
			);
			let updates: Uint8Array[] = [];
			other.doc.on("update", (update: Uint8Array) => updates.push(update));
			other.editor.update(() => {
				let two = $getRoot().getChildren().find(node => node.getTextContent() === "two")!;
				(two as ElementNode).getFirstChild<TextNode>()!.setTextContent("two, edited");
			}, { discrete: true });
			await Room.settle();
			other.doc.destroy();
			await deliver(plan, Y.mergeUpdates(updates));
			let acknowledged = Service.source(plan);
			expect(acknowledged).toBe("# Release\n\nFirst paragraph.\n\ntwo, edited\n\nthree\n");
			expect((await storage.collaboration.load(channel.id, now))!.updates).toHaveLength(1);
			// Killed: nothing of its shutdown writes, its timers stop as a dead process's do, and the next
			// process opens what storage holds.
			await Service.abortOpening(plan);
			next = await Service.open(channel.id, backend, server);
			expect(Service.source(next)).toBe(acknowledged);
			await deliver(next, five);
			expect(Service.source(next)).toBe(
				"# Release\n\nFirst paragraph.\n\ntwo, edited\n\nthree\n\nfive\n\nsix\n",
			);
		} finally {
			if (next) await Service.close(next);
		}
	}, 20_000);

	it(
		"rebuilds a refused batch's document from what was committed before it, and checkpoints it",
		async () => {
			let { plan, type, send, server, storage, channel, now } = await typing();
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
				// What is committed after the rebuild is checkpointed with it.
				let vector = Y.encodeStateVector(plan.document.doc);
				plan.document.editor.update(() => {
					$getRoot().append($createParagraphNode().append($createTextNode("After the rebuild.")));
				}, { discrete: true });
				await Room.settle();
				await Service.publish(plan, server, plan.id, {
					update: Y.encodeStateAsUpdate(plan.document.doc, vector),
					source: Room.project(plan.document),
				});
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
					expect(Room.project(restored)).toBe(
						"# Release\n\nFirst paragraph.\n\none\n\nAfter the rebuild.\n",
					);
				} finally {
					restored.doc.destroy();
				}
			} finally {
				await Service.close(plan);
			}
		},
		20_000,
	);
});
