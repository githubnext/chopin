import { afterEach, expect, test } from "bun:test";

import { ulid } from "@chopin/dialect";

import * as Chat from "../chat/service";
import * as Plan from "../plan/service";
import { publishQuestions } from "../questions/service-publish";
import { MemoryStorage } from "../storage/memory/adapter";
import { applyBlockEdit } from "./document-ops";

import type { Server } from "bun";
import type { SocketData } from "../wire";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

test("a thread's turn that detaches a question credits the revision to its own payer, while another person's turn runs in Chat", async () => {
	let storage = new MemoryStorage();
	cleanups.push(() => storage.close());
	let now = new Date("2026-12-03T12:00:00.000Z");
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_app",
		repositoryOwner: "octo",
		repositoryName: "app",
		title: "Plan",
		createdBy: "U_ana",
		now,
	});
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let targets: Plan.DocumentTarget[] = [];
	let server = { publish() {} } as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			throw error;
		},
		onDocumentPersisted: target => targets.push(target),
	}, server);
	cleanups.push(() => Plan.close(plan));
	expect((await Plan.rewrite(plan, "# Plan\n\nIntro paragraph.\n", undefined, "U_ana")).ok)
		.toBe(true);
	let [card] = await publishQuestions(plan, server, channel.id, {
		questions: [{
			id: ulid(),
			header: "Pick",
			question: "Pick one?",
			response: "text",
			multiple: false,
			options: [],
		}],
	});
	targets.length = 0;
	// Ana's turn runs in Chat while Bo's runs in a thread of the same document.
	plan.chat.busy = true;
	plan.chat.payer = { userId: "U_ana", handle: "ana" };
	let thread = { ...plan.chat, busy: true, payer: { userId: "U_bo", handle: "bo" } };
	let room = Chat.documentRoom({
		chat: thread,
		plan,
		room: channel.id,
		server,
		persist: () => Plan.persist(plan),
	} as unknown as Chat.Room);
	let result = await room.exclusive(() =>
		applyBlockEdit(room, {
			revision: plan.revision,
			operations: [{ op: "detach_question", id: card!.id }],
		})
	);
	expect(result.ok).toBe(true);
	plan.chat.busy = false;
	plan.chat.payer = undefined;
	expect(targets.at(-1)?.cause).toBe("U_bo");
});
