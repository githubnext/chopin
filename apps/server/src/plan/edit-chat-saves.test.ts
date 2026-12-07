/**
 * What a document edit saves of Chat: nothing. Chat saves its own changes (`persist`), and an edit's
 * commit keeps the Chat storage holds, so typing never writes a reply Chat hasn't saved, never takes
 * out what Chat saved ahead of showing it, and costs nothing that grows with the Chat.
 */

import { describe, expect, it, spyOn } from "bun:test";

import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import * as Y from "yjs";

import * as Room from "./room";
import * as Service from "./service";
import { appendEntries } from "../chat/chronology";
import { MemoryStorage } from "../storage/memory/adapter";
import { seedOpenThread } from "../testing/plan";

import type { Server } from "bun";
import type { Chat, Plan as Wire, Request } from "@chopin/protocol";
import type { Socket, SocketData } from "../wire";

async function typed() {
	let now = new Date("2026-08-13T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Release",
		createdBy: "U_octocat",
		now,
	});
	let lease = await storage.leases.acquire("writer", "test", 60_000);
	if (!lease) throw new Error("could not acquire test lease");
	let server = { publish() {} } as unknown as Server<SocketData>;
	let backend: Service.Backend = {
		storage,
		lease: () => lease,
		fatal: err => {
			throw err;
		},
	};
	let plan = await Service.open(channel.id, backend, server);
	let peer = await Room.restore(
		plan.document.epoch,
		Y.encodeStateAsUpdate(plan.document.doc),
		Service.source(plan),
		[],
	);
	let ws = {
		data: { room: channel.id, handle: "octocat", client: "client", canEdit: true },
		send() {},
		publish() {},
		close() {},
	} as unknown as Socket;
	let count = 0;
	/** Types one paragraph and waits until it is committed. */
	let type = async (text: string) => {
		let before = Y.encodeStateVector(peer.doc);
		peer.editor.update(() => {
			let paragraph = $createParagraphNode();
			paragraph.append($createTextNode(text));
			$getRoot().append(paragraph);
		}, { discrete: true });
		await Room.settle();
		count++;
		let message: Request<Wire.Submit> = {
			kind: "plan:update",
			ts: 0,
			rid: `request-${count}`,
			id: `update-${count}`,
			epoch: plan.document.epoch,
			update: Buffer.from(Y.encodeStateAsUpdate(peer.doc, before)).toString("base64"),
		};
		Service.submit(plan, ws, message);
		await Service.drain(plan);
	};
	/** The ids of the Chat storage holds. */
	let stored = async () => {
		let loaded = (await storage.collaboration.load(channel.id, now))!;
		let sidecar = (loaded.sidecar ?? loaded.snapshot!.sidecar) as { transcript: Chat.Entry[] };
		return sidecar.transcript.map(entry => entry.id);
	};
	return {
		plan,
		type,
		stored,
		storage,
		/** A process that takes over after this one died: nothing of this one's shutdown ran. */
		takeOver: () => Service.open(channel.id, backend, server),
	};
}

function said(id: string, text = id): Chat.Entry {
	return { id, author: { kind: "agent" }, text, ts: 1 } as Chat.Entry;
}

describe("what a document edit saves of Chat", () => {
	it("saves none of what Chat holds and hasn't saved, and keeps what it has", async () => {
		let { plan, type, stored, storage } = await typed();
		try {
			await type("first");
			await Service.persist(plan);
			let saved = await stored();
			// A reply streaming in: Chat holds it, and saves it with its turn's next save.
			appendEntries(plan.chat, said("streaming", "Half a rep"));
			let commits = spyOn(storage.collaboration, "commit");
			try {
				await type("second");
				// It writes no Chat: typing's threads and counters alone, or a sidecar keeping the Chat stored.
				expect(commits.mock.calls.map(([input]) => !!input.anchors || input.transcriptKept))
					.toEqual([true]);
			} finally {
				commits.mockRestore();
			}
			expect(await stored()).toEqual(saved);
			await Service.persist(plan);
			expect(await stored()).toEqual([...saved, "streaming"]);
		} finally {
			await Service.close(plan);
		}
	}, 20_000);

	it("never takes out what Chat saved ahead of showing it", async () => {
		let { plan, type, stored } = await typed();
		try {
			// As a reaction is: saved first, shown once it is.
			await Service.persist(plan, () => ({
				entries: [...plan.chat.entries, said("saved first")],
				initiativePaused: plan.chat.initiativePaused,
			}));
			await type("meanwhile");
			expect(await stored()).toContain("saved first");
		} finally {
			await Service.close(plan);
		}
	}, 20_000);

	it(
		"keeps whatever Chat last saved through any typing, for a process that takes over after a crash",
		async () => {
			let { plan, type, stored, takeOver } = await typed();
			// A fixed walk of edits, Chat changes Chat saves and Chat changes it hasn't saved yet.
			let steps = "teustetteusteeuutsteu";
			let saved = await stored();
			let next = 0;
			for (let step of steps) {
				if (step === "t") await type(`word ${next++}`);
				else if (step === "u") appendEntries(plan.chat, said(`unsaved ${next++}`));
				else if (step === "s") {
					appendEntries(plan.chat, said(`saved ${next++}`));
					await Service.persist(plan);
					saved = plan.chat.entries.map(entry => entry.id);
				} else {
					await type(`word ${next++}`);
					await Service.persist(plan);
					saved = plan.chat.entries.map(entry => entry.id);
				}
				expect({ step: next, stored: await stored() }).toEqual({ step: next, stored: saved });
			}
			// Killed: nothing of its shutdown runs, and the next process opens what storage holds.
			let next_ = await takeOver();
			try {
				expect(next_.chat.entries.map(entry => entry.id)).toEqual(saved);
			} finally {
				await Service.close(next_);
			}
		},
		30_000,
	);
});

describe("what any other save writes of Chat", () => {
	it(
		"keeps the Chat storage holds while Chat reads as it saved it, and writes it once it doesn't",
		async () => {
			let { plan, type, stored, storage } = await typed();
			try {
				await type("A paragraph to comment on.");
				appendEntries(plan.chat, said("saved", "A reply."));
				await Service.persist(plan);
				let commits = spyOn(storage.collaboration, "commit");
				try {
					// A comment saves, and Chat is as it saved it.
					seedOpenThread(plan, 0);
					await Service.persist(plan);
					// A reply streaming into the entry it saved, written in place, and another comment.
					(plan.chat.entries.at(-1) as { text: string }).text = "A reply, longer.";
					seedOpenThread(plan, 0);
					await Service.persist(plan);
					expect(commits.mock.calls.map(([input]) => input.transcriptKept)).toEqual([
						true,
						undefined,
					]);
				} finally {
					commits.mockRestore();
				}
				expect(await stored()).toEqual(["saved"]);
				let loaded = (await storage.collaboration.load(plan.id, new Date()))!;
				let sidecar = (loaded.sidecar ?? loaded.snapshot!.sidecar) as { transcript: Chat.Entry[] };
				expect(sidecar.transcript.map(entry => entry.text)).toEqual(["A reply, longer."]);
			} finally {
				await Service.close(plan);
			}
		},
		20_000,
	);
});
