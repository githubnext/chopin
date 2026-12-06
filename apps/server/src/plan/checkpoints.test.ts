import { describe, expect, it, spyOn } from "bun:test";

import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import * as Y from "yjs";

import * as Room from "./room";
import * as Service from "./service";
import { MemoryStorage } from "../storage/memory/adapter";

import type { Server } from "bun";
import type { Plan as Wire, Request } from "@chopin/protocol";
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
	let stored = async () => (await storage.collaboration.load(channel.id, now))!;
	return {
		plan,
		peer,
		type,
		stored,
		storage,
		reopen: () => Service.open(channel.id, backend, server),
	};
}

async function until(done: () => Promise<boolean>, ms = 10_000): Promise<void> {
	let deadline = performance.now() + ms;
	while (!await done()) {
		if (performance.now() > deadline) throw new Error("timed out");
		await Bun.sleep(25);
	}
}

describe("checkpoints of a document being edited", () => {
	it("waits for edits to pause, for at most half a minute, or until a hundred updates", () => {
		expect(Service.checkpointDelay(1, 0)).toBe(2_000);
		expect(Service.checkpointDelay(99, 10_000)).toBe(2_000);
		expect(Service.checkpointDelay(100, 0)).toBe(0);
		expect(Service.checkpointDelay(5, 29_000)).toBe(1_000);
		expect(Service.checkpointDelay(5, 31_000)).toBe(0);
	}, 20_000);

	it(
		"writes no checkpoint while someone types, and one of the last edit once they pause",
		async () => {
			let { plan, peer, type, stored } = await typed();
			try {
				let opened = (await stored()).snapshot!.throughSequence;
				// Two words a second for a second and a half: the old timer checkpointed every 500 ms.
				for (let word of ["one", "two", "three", "four"]) {
					await type(word);
					await Bun.sleep(400);
				}
				let typing = await stored();
				expect(typing.snapshot!.throughSequence).toBe(opened);
				expect(typing.updates).toHaveLength(4);

				await until(async () =>
					(await stored()).snapshot!.throughSequence === plan.persistence.sequence
				);
				let paused = await stored();
				expect(paused.updates).toEqual([]);
				expect(paused.snapshot!.source).toBe(Service.source(plan));
				expect(paused.snapshot!.source).toContain("four");
			} finally {
				peer.doc.destroy();
				await Service.close(plan);
			}
		},
		20_000,
	);

	it("checkpoints a journal of a hundred updates without waiting for a pause", async () => {
		let { plan, peer, type, stored } = await typed();
		try {
			for (let index = 0; index < Service.CHECKPOINT_MAX_UPDATES; index++) {
				await type(`word ${index}`);
			}
			await until(async () => (await stored()).updates.length === 0, 1_500);
			expect((await stored()).snapshot!.source).toBe(Service.source(plan));
		} finally {
			peer.doc.destroy();
			await Service.close(plan);
		}
	}, 20_000);

	it("doesn't put a checkpoint off for commits that change nothing", async () => {
		let { plan, peer, type, stored } = await typed();
		try {
			await type("one");
			// Saving state that hasn't changed, more often than edits would have to pause.
			for (let index = 0; index < 8; index++) {
				await Service.persist(plan);
				await Bun.sleep(400);
			}
			expect((await stored()).updates).toEqual([]);
		} finally {
			peer.doc.destroy();
			await Service.close(plan);
		}
	}, 20_000);

	it("checkpoints a journal that a process left behind once the document opens again", async () => {
		let { plan, peer, type, stored, reopen } = await typed();
		await type("one");
		await type("two");
		// The process stops before its checkpoint.
		plan.persistence.closing = true;
		clearTimeout(plan.persistence.checkpointTimer);
		peer.doc.destroy();
		expect((await stored()).updates).toHaveLength(2);

		let reopened = await reopen();
		try {
			await until(async () => (await stored()).updates.length === 0);
			expect((await stored()).snapshot!.source).toBe(Service.source(reopened));
			expect(Service.source(reopened)).toContain("two");
		} finally {
			await Service.close(reopened);
		}
	}, 20_000);

	it("writes a checkpoint once when asked twice with nothing new", async () => {
		let { plan, peer, type, storage } = await typed();
		let checkpoints = spyOn(storage.collaboration, "checkpoint");
		try {
			await type("one");
			await Service.settle(plan);
			await Service.settle(plan);
			expect(checkpoints).toHaveBeenCalledTimes(1);
		} finally {
			checkpoints.mockRestore();
			peer.doc.destroy();
			await Service.close(plan);
		}
	}, 20_000);

	it("writes no checkpoint for opening a document its checkpoint already covers", async () => {
		let { plan, peer, type, stored, storage, reopen } = await typed();
		await type("one");
		peer.doc.destroy();
		await Service.close(plan);
		expect((await stored()).updates).toEqual([]);
		let checkpoints = spyOn(storage.collaboration, "checkpoint");
		let reopened = await reopen();
		try {
			await Bun.sleep(Service.CHECKPOINT_IDLE_MS + 500);
			expect(checkpoints).not.toHaveBeenCalled();
		} finally {
			checkpoints.mockRestore();
			await Service.close(reopened);
		}
	}, 20_000);
});
