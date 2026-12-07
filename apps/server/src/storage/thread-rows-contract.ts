import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { CommitChannel, JsonValue, Lease } from "./model";
import type { StorageAdapter } from "./port";

const NOW = new Date("2026-01-04T03:04:05.000Z");

/** A comment thread as a sidecar keeps it: what typing moves is its passage. */
function thread(name: string, quote: string, offset = 0, status = "open") {
	return {
		id: name,
		status,
		passage: { quote, offset, length: quote.length },
		notes: [{ id: `${name}-note`, handle: "mona", text: `About ${quote}.`, ts: 1 }],
	};
}

function sidecar(
	revision: number,
	documentSeq: number,
	threads: JsonValue[],
	questions: JsonValue[] = [],
): JsonValue {
	return { version: 1, revision, documentSeq, questions, threads };
}

function committing(storage: StorageAdapter, channelId: string, lease: Lease) {
	return (expectedRevision: number, input: Pick<CommitChannel, "sidecar" | "anchors">) =>
		storage.collaboration.commit({
			channelId,
			lease,
			expectedRevision,
			operationId: id("operation"),
			epoch: "epoch-1",
			update: new Uint8Array([expectedRevision + 1]),
			events: [],
			now: NOW,
			...input,
		});
}

export function threadRowsContract(name: string, factory: StorageFactory): void {
	describe(`${name} comment threads beside the sidecar`, () => {
		test("reopens threads added, edited, resolved and taken out, and a core changed alone", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let commit = committing(storage, channelId, lease);
				let load = async () => (await storage.collaboration.load(channelId, NOW))!.sidecar;
				await commit(0, { sidecar: sidecar(1, 1, [thread("a", "one"), thread("b", "two")]) });
				expect(await load()).toEqual(sidecar(1, 1, [thread("a", "one"), thread("b", "two")]));
				let edited = [
					thread("a", "one, edited"),
					thread("b", "two", 0, "resolved"),
					thread("c", "three"),
				];
				await commit(1, { sidecar: sidecar(2, 2, edited) });
				expect(await load()).toEqual(sidecar(2, 2, edited));
				await commit(2, {
					sidecar: sidecar(3, 3, [thread("c", "three"), thread("a", "one, edited")]),
				});
				expect(await load()).toEqual(
					sidecar(3, 3, [thread("c", "three"), thread("a", "one, edited")]),
				);
				let asked = [{ id: "q1" }];
				await commit(3, {
					sidecar: sidecar(3, 3, [thread("c", "three"), thread("a", "one, edited")], asked),
				});
				expect(await load()).toEqual(
					sidecar(3, 3, [thread("c", "three"), thread("a", "one, edited")], asked),
				);
			} finally {
				await storage.close();
			}
		});

		test("keeps the rest of the sidecar for a commit of anchors, and reopens it whole", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let commit = committing(storage, channelId, lease);
				let asked = [{ id: "q1" }];
				await commit(0, {
					sidecar: sidecar(1, 1, [thread("a", "one"), thread("b", "two")], asked),
				});
				let loaded = (await storage.collaboration.load(channelId, NOW))!;
				expect(loaded.threadsCurrent).toBe(true);
				// Typing moved a's passage, the document's revision and its sequence; nothing else.
				await commit(1, {
					anchors: { threads: [thread("a", "one", 4)], revision: 2, documentSeq: 7 },
				});
				await commit(2, {
					anchors: { threads: [thread("b", "two", 1)], revision: 2, documentSeq: 8 },
				});
				let reopened = (await storage.collaboration.load(channelId, NOW))!;
				expect(reopened.sidecar).toEqual(
					sidecar(2, 8, [thread("a", "one", 4), thread("b", "two", 1)], asked),
				);
				expect(reopened.threadsCurrent).toBe(true);
				// A whole sidecar after them is read as written.
				await commit(3, { sidecar: sidecar(3, 9, [thread("b", "two", 1)], asked) });
				expect((await storage.collaboration.load(channelId, NOW))!.sidecar).toEqual(
					sidecar(3, 9, [thread("b", "two", 1)], asked),
				);
			} finally {
				await storage.close();
			}
		});

		test("writes nothing of a commit of anchors it refuses: not its journal, not its threads", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let commit = committing(storage, channelId, lease);
				await commit(0, { sidecar: sidecar(1, 1, [thread("a", "one")]) });
				let before = (await storage.collaboration.load(channelId, NOW))!;
				// The second thread named is none the document keeps: refused after the first is in hand.
				await expect(commit(1, {
					anchors: {
						threads: [thread("a", "one", 3), thread("z", "nowhere")],
						revision: 2,
						documentSeq: 5,
					},
				})).rejects.toThrow();
				let after = (await storage.collaboration.load(channelId, NOW))!;
				expect(after.channel.revision).toBe(1);
				expect(after.updates).toEqual(before.updates);
				expect(after.sidecar).toEqual(sidecar(1, 1, [thread("a", "one")]));
			} finally {
				await storage.close();
			}
		});
	});
}
