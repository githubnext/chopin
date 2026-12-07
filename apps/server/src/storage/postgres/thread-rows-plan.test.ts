/**
 * A document on PostgreSQL, killed after typing moved some of its comment threads and not others,
 * reopens in the next process exactly as acknowledged: every thread where it sat, the document's
 * revision and sequence, and its source.
 */

import { describe, expect, it, spyOn } from "bun:test";
import { $getRoot, $isParagraphNode, $isTextNode } from "lexical";
import * as Y from "yjs";

import * as Room from "../../plan/room";
import * as Service from "../../plan/service";
import { userAndChannel } from "../contract-support";
import { checkpointSource, seedOpenThread } from "../../testing/plan";
import { PostgresStorage } from "./adapter";

import type { Server } from "bun";
import type { CommitChannel } from "../model";
import type { Socket, SocketData } from "../../wire";

let url = process.env.TEST_DATABASE_URL;

describe("a document typed into on PostgreSQL", () => {
	if (!url) {
		it.skip("needs TEST_DATABASE_URL", () => {});
		return;
	}

	it("reopens after a kill as acknowledged, threads moved and not", async () => {
		let storage = new PostgresStorage(url);
		await storage.migrate();
		let next: { storage: PostgresStorage; plan?: Service.Plan } | undefined;
		try {
			let { channelId, lease } = await userAndChannel(storage);
			let source = "# Release\n\n"
				+ Array.from({ length: 5 }, (_, index) => `Para${index} has some words in it.`).join("\n\n")
				+ "\n";
			await checkpointSource(storage as never, lease, channelId, source);
			let server = { publish() {} } as unknown as Server<SocketData>;
			let backend = (held: PostgresStorage): Service.Backend => ({
				storage: held,
				lease: () => lease,
				fatal: err => {
					throw err;
				},
			});
			let plan = await Service.open(channelId, backend(storage), server);
			for (let index = 1; index <= 5; index++) seedOpenThread(plan, index);
			await Service.persist(plan);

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
			let type = async (which: number, word: string, start: boolean) => {
				let updates: Uint8Array[] = [];
				let take = (update: Uint8Array) => updates.push(update);
				peer.doc.on("update", take);
				try {
					peer.editor.update(() => {
						let text = $getRoot().getChildren().filter($isParagraphNode)[which]!.getFirstChild();
						if (!$isTextNode(text)) throw new Error("expected a paragraph of words");
						if (start) text.spliceText(0, 0, `${word} `);
						else text.setTextContent(`${text.getTextContent()} ${word}`);
					}, { discrete: true });
					await Room.settle();
				} finally {
					peer.doc.off("update", take);
				}
				count++;
				Service.submit(plan, ws, {
					kind: "plan:update",
					ts: 0,
					rid: `request-${count}`,
					id: `update-${count}`,
					epoch: plan.document.epoch,
					update: Buffer.from(Y.mergeUpdates(updates)).toString("base64"),
				});
				await Service.drain(plan);
			};
			let commits = spyOn(storage.collaboration, "commit");
			try {
				// The first and third paragraphs' threads move; the others' stay as they were.
				await type(0, "Now", true);
				await type(2, "later", false);
				await type(0, "again", true);
				expect(commits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors))
					.toEqual([true, true, true]);
			} finally {
				commits.mockRestore();
			}
			let acknowledged = {
				threads: Object.fromEntries(plan.threads),
				revision: plan.revision,
				seq: plan.document.seq,
				source: Service.source(plan),
			};
			peer.doc.destroy();

			// Killed: nothing of its shutdown writes; the next process, with its own connections, opens it.
			await Service.abortOpening(plan);
			next = { storage: new PostgresStorage(url) };
			// What storage holds, before opening brings anything forward: every thread as acknowledged.
			let stored = (await next.storage.collaboration.load(channelId, new Date()))!;
			expect(stored.sidecar).toEqual(expect.objectContaining({
				revision: acknowledged.revision,
				documentSeq: acknowledged.seq,
				threads: JSON.parse(JSON.stringify(Object.values(acknowledged.threads))),
			}));
			next.plan = await Service.open(channelId, backend(next.storage), server);
			expect({
				threads: Object.fromEntries(next.plan.threads),
				revision: next.plan.revision,
				seq: next.plan.document.seq,
				source: Service.source(next.plan),
			}).toEqual(acknowledged);

			// Very first typing edit after reopen on PostgreSQL also uses anchor-only commit
			// without a prior full-sidecar persist, and reloads equal to memory.
			let reopenPeer = await Room.restore(
				next.plan.document.epoch,
				Y.encodeStateAsUpdate(next.plan.document.doc),
				Service.source(next.plan),
				[],
			);
			let reopenCommits = spyOn(next.storage.collaboration, "commit");
			try {
				let updates: Uint8Array[] = [];
				let take = (update: Uint8Array) => updates.push(update);
				reopenPeer.doc.on("update", take);
				try {
					reopenPeer.editor.update(() => {
						let text = $getRoot().getChildren().filter($isParagraphNode)[1]!.getFirstChild();
						if (!$isTextNode(text)) throw new Error("expected a paragraph of words");
						text.spliceText(0, 0, "Reopened ");
					}, { discrete: true });
					await Room.settle();
				} finally {
					reopenPeer.doc.off("update", take);
				}
				Service.submit(next.plan, ws, {
					kind: "plan:update",
					ts: 0,
					rid: "request-reopen-1",
					id: "update-reopen-1",
					epoch: next.plan.document.epoch,
					update: Buffer.from(Y.mergeUpdates(updates)).toString("base64"),
				});
				await Service.drain(next.plan);
				expect(reopenCommits.mock.calls.map(([input]: [CommitChannel]) => !!input.anchors))
					.toEqual([true]);
				expect(reopenCommits.mock.calls[0]?.[0]?.sidecar).toBeUndefined();
			} finally {
				reopenCommits.mockRestore();
				reopenPeer.doc.destroy();
			}
			let afterReopen = (await next.storage.collaboration.load(channelId, new Date()))!;
			expect(afterReopen.sidecar).toEqual(expect.objectContaining({
				revision: next.plan.revision,
				documentSeq: next.plan.document.seq,
				threads: JSON.parse(JSON.stringify([...next.plan.threads.values()])),
			}));
		} finally {
			if (next?.plan) await Service.close(next.plan);
			await next?.storage.close();
			await storage.close();
		}
	}, 30_000);
});
