import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { JsonValue } from "./model";

function sidecar(transcript: JsonValue[]): JsonValue {
	return {
		version: 1,
		revision: 0,
		documentSeq: 0,
		questions: [],
		openQuestions: [],
		threads: [],
		transcript,
	};
}

/** A member's message to the Planner; one waiting in line keeps what its turn needs (`waits`). */
function message(text: string, waits = false): JsonValue {
	return {
		id: crypto.randomUUID(),
		author: { kind: "member", handle: "ana" },
		text,
		ts: 1,
		...(waits
			? { queued: { rev: 1, position: 1 }, waits: { userId: "U_ana", sessionId: "s" } }
			: {}),
	};
}

/**
 * A starting process finds the documents whose saved Chat holds a message waiting in line, so it
 * can start what waits: every unarchived top-level one, and nothing else.
 */
export function waitingChatContract(name: string, factory: StorageFactory) {
	describe(`${name} Chats with messages waiting in line`, () => {
		test("lists unarchived top-level documents whose saved transcript holds a waiting message", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				let now = new Date("2026-01-03T03:04:05.000Z");
				let document = (title: string, transcript: JsonValue[], parentChannelId?: string) =>
					storage.channels.create({
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						createdBy: userId,
						now,
						id: crypto.randomUUID(),
						title: `${title} ${id("c")}`,
						...(parentChannelId ? { parentChannelId } : {}),
						initial: {
							generation: id("generation"),
							epoch: id("epoch"),
							source: "# Doc\n",
							sourceHash: "sha256:doc",
							document: new Uint8Array([1, 2, 3]),
							sidecar: sidecar(transcript),
						},
					});
				let waiting = await document("Waiting", [message("done"), message("next", true)]);
				let started = await document("Started", [message("answered")]);
				let archived = await document("Archived", [message("next", true)]);
				let child = await document("Child", [message("next", true)], channelId);
				await storage.channels.archive({
					id: archived.id,
					now,
					lease: await testLease(storage),
				});

				let found = await storage.collaboration.waitingChats();
				expect(found).toContain(waiting.id);
				expect(found).not.toContain(started.id);
				expect(found).not.toContain(archived.id);
				expect(found).not.toContain(child.id);
				expect(found).not.toContain(channelId);
			} finally {
				await storage.close();
			}
		});
	});
}
