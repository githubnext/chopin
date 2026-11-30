import { afterEach, expect, test } from "bun:test";
import { ulid } from "@chopin/dialect";

import { JOB_TOOLS } from "../agent/job-scope";
import { authenticatedMemory } from "../chat/job-authenticated-memory.test-fixtures";
import { applyEvent } from "../conversation-plan/events";
import { createConversationRuntime } from "../conversation-plan/runtime";
import * as PlanRoom from "../plan/room";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import { scopeSnapshot } from "./decision-followup";
import { fixture } from "./decision-followup.test-fixtures";
import { answerFromInbox, InboxHolds } from "./inbox-answer";
import * as Questions from "./service";

import type { Room } from "../rooms";
import type { InboxAnswerDeps } from "./inbox-answer";

let closing: Array<() => Promise<void>> = [];

afterEach(async () => {
	for (let close of closing.splice(0)) await close();
});

type Opened = Awaited<ReturnType<typeof openPlan>>;

/**
 * The document as the server holds it with nobody in it: its Chat-driven work running, and an
 * inbox answer's dependencies wired as `main.ts` wires them.
 */
async function unattended(
	opened: Opened,
	kind: "prose" | "decision-followup",
	conversationPlan: boolean,
	input: () => Record<string, unknown>,
) {
	let call = { name: JOB_TOOLS[kind], input: {} as Record<string, unknown> };
	let auth = await authenticatedMemory(opened, kind, call);
	auth.onStart(async () => {
		Object.assign(call.input, input());
	});
	auth.onResult(async () => {
		auth.driver.finish();
	});
	let errors: unknown[] = [];
	let runtime = createConversationRuntime({
		config: { agent: true, conversationPlan },
		server: () => opened.server,
		unavailable: () => false,
		onError: error => errors.push(error),
	});
	let members = new Map();
	await runtime.attach(
		{ id: opened.plan.id, plan: opened.plan, members } as unknown as Room,
		opened.plan,
		false,
		false,
	);
	closing.push(async () => {
		auth.revokeAll();
		await runtime.stop(opened.plan);
	});
	let released = Promise.withResolvers<void>();
	let deps: InboxAnswerDeps = {
		channels: opened.storage.channels,
		unavailable: () => false,
		withPlan: (_id, action) => action(opened.plan),
		saver: () => runtime.bind(auth.context),
		remember: (plan, trigger, context) => runtime.contexts.remember(plan, trigger, context),
		wake: plan => runtime.wake(plan),
		handOff: () => {},
		canRun: () => true,
		keep: () => ({ loaded: () => true, release: () => released.resolve() }),
		holds: new InboxHolds(),
		conversationPlan,
		timing: { limitMs: 10_000, claimMs: 2_000, pollMs: 5 },
		// Time stands still, so only the work's end lets the document go, however slow the run.
		clock: { now: () => 0, sleep: () => new Promise(resolve => setImmediate(resolve)) },
	};
	return { auth, runtime, deps, errors, members, released: released.promise };
}

test("an inbox answer to a Chat-raised card writes it up with the answering person's sign-in", async () => {
	let opened = await openPlan("Context for sign-in.\n\nLater prose.\n");
	closing.push(() => Service.close(opened.plan));
	// The Chat thread that raised the card, as the classifier opens and links one.
	let threadId = ulid();
	let at = Math.floor(Date.now() / 1_000);
	opened.plan.conversationPlan = applyEvent(opened.plan.conversationPlan, {
		id: `test:${threadId}:opened`,
		type: "thread.opened",
		threadId,
		observedThreadVersion: 0,
		origin: "planner",
		actor: { kind: "agent" },
		at,
		question: "What auth system should we use?",
	});
	let option = ulid();
	let id = await Questions.insertConversationCard(opened.plan, opened.server, opened.channel.id, {
		threadId,
		header: "Authentication",
		question: "What auth system should we use?",
		options: [{ id: option, label: "GitHub Apps" }],
	});
	opened.plan.conversationPlan = applyEvent(opened.plan.conversationPlan, {
		id: `test:${threadId}:linked`,
		type: "card.linked",
		threadId,
		observedThreadVersion: opened.plan.conversationPlan.threads.find(thread =>
			thread.id === threadId
		)!.version,
		origin: "classifier",
		actor: { kind: "classifier" },
		at,
		questionnaireId: id,
	});
	await Service.persist(opened.plan);
	let question = opened.plan.records.get(id)!.definition.questions[0]!;
	let work = await unattended(opened, "prose", true, () => ({
		revision: opened.plan.revision,
		id,
		text: "We chose GitHub Apps.",
	}));

	let outcome = await answerFromInbox(work.deps, {
		channelId: opened.channel.id,
		cardId: id,
		revision: 0,
		answers: { [question.id]: { optionIds: [option] } },
		resolver: "ana",
		userId: "U_test",
		sessionId: work.auth.sessionId,
		repository: work.auth.context.repository,
	});
	expect(outcome).toMatchObject({ ok: true, decisionId: id });
	await work.released;

	expect(opened.plan.conversationPlanJobs).toMatchObject([
		{ kind: "prose", target: id, status: "done" },
	]);
	expect(work.auth.driver.starts()).toBe(1);
	expect(PlanRoom.project(opened.plan.document)).toContain("We chose GitHub Apps.");
	expect(work.members.size).toBe(0);
	expect(work.errors).toEqual([]);
});

test("an inbox answer runs a Planner card's passage update with nobody in the document", async () => {
	let opened = await fixture();
	let id = opened.ids[0]!;
	let question = opened.plan.records.get(id)!.definition.questions[0]!;
	let work = await unattended(opened, "decision-followup", false, () => {
		let snapshot = scopeSnapshot(opened.plan, id);
		return {
			id,
			revision: snapshot.revision,
			answersHash: snapshot.answersHash,
			source: "Offline operation is required.",
		};
	});
	// The document's Planner owner, which a Save in the document needs for this work too.
	await opened.storage.channels.claimAgentOwner(opened.plan.id, work.auth.sessionId, new Date());

	let outcome = await answerFromInbox(work.deps, {
		channelId: opened.channel.id,
		cardId: id,
		revision: 0,
		answers: { [question.id]: { text: "Keep offline operation." } },
		resolver: "ana",
		userId: "U_test",
		sessionId: work.auth.sessionId,
		repository: work.auth.context.repository,
	});
	expect(outcome).toMatchObject({ ok: true, decisionId: id });
	await work.released;

	expect(work.runtime.jobs(opened.plan)!.jobs()).toMatchObject([
		{ kind: "decision-followup", target: id, status: "done" },
	]);
	expect(work.auth.driver.starts()).toBe(1);
	expect(PlanRoom.project(opened.plan.document)).toContain("Offline operation is required.");
	expect(work.members.size).toBe(0);
	expect(work.errors).toEqual([]);
});
