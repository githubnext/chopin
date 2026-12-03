import { afterEach, expect, test } from "bun:test";

import { ulid } from "@chopin/dialect";

import * as Plan from "../plan/service";
import { MemoryStorage } from "../storage/memory/adapter";
import { publishQuestions } from "./service-publish";
import { answerDecision } from "./service-submit";

import type { Server } from "bun";
import type { SocketData } from "../wire";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

test("a Decision answered while another person's turn runs is the answerer's change, and one nobody is named for is nobody's", async () => {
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
	let ask = () => ({
		id: ulid(),
		header: "Pick",
		question: "Pick one?",
		response: "text" as const,
		multiple: false,
		options: [],
	});
	let [first, second] = await publishQuestions(plan, server, channel.id, {
		questions: [ask(), ask()],
	});
	targets.length = 0;
	// Bo's turn runs in Chat while Ana answers in her browser.
	plan.chat.busy = true;
	plan.chat.payer = { userId: "U_bo", handle: "bo" };
	let answer = (id: string, by?: string) =>
		answerDecision(plan, server, channel.id, {
			decisionId: id,
			revision: plan.questions.open.get(id)!.revision,
			resolver: "ana",
			...(by ? { by } : {}),
			text: "This one.",
		});
	expect(await answer(first!.id, "U_ana")).toMatchObject({ ok: true });
	expect(await answer(second!.id)).toMatchObject({ ok: true });
	plan.chat.busy = false;
	plan.chat.payer = undefined;
	expect(targets.map(target => target.cause)).toEqual(["U_ana", null]);
});
