/**
 * An answer saved in the Decisions inbox is the person's own Save in a browser, as one saved in the
 * document is: the turn that hands it to the Planner is their request, so it may create documents
 * and work with the ones this document created, for them alone, under `answerTurns`' rules for any
 * Save (while their answer stands, dropped once its delivery is let go, and for `SAVER_TTL_MS` at
 * most). An agent's answer in the same turn still makes it act for no one.
 */
import { afterEach, expect, test } from "bun:test";

import * as Chat from "../chat/service";
import { harness, installJobCleanup, until } from "../chat/job.test-fixtures";
import { documentTools } from "../agent/tools";
import * as Room from "../plan/room";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import { answerTurns } from "./answer-turns";
import { answerFromInbox, InboxHolds } from "./inbox-answer";
import * as Questions from "./service";
import * as Store from "./store";

import type { NewDocumentRequest } from "../agent/new-documents";
import type { OrchestrateRequest } from "../agent/orchestrate";
import type { Instruction } from "../chat/server-instruction";
import type { Plan } from "../plan/service";
import type { InboxAnswerDeps } from "./inbox-answer";

installJobCleanup();

let plans: Plan[] = [];
let cleanups: Array<() => void> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) cleanup();
	for (let plan of plans.splice(0)) await Service.close(plan);
});

/** Long enough that only `pending` sends answers, as an owner appearing or a Planner attaching does. */
const WINDOW = { quietMs: 60_000, longestMs: 60_000 };
const ANA = { userId: "U_ana", handle: "ana", claimantSessionId: "session-ana" };

const DRAFT = {
	idempotencyKey: "settings-page",
	title: "Settings page",
	brief: {
		goal: "Add the settings page.",
		constraints: [],
		settledDecisions: [],
		openQuestions: [],
		repositoryFindings: [],
	},
	document: "# Settings page\n",
};

/** A document with Planner cards nobody waits on, its answers handed to `answerTurns`. */
async function document(...questions: string[]) {
	let opened = await openPlan("# Login plan\n\n## Strip rule\n\nA short password has a strip.\n");
	plans.push(opened.plan);
	let ids: string[] = [];
	for (let question of questions) {
		let result = await Questions.captureDecisions(opened.plan, opened.server, opened.plan.id, {
			revision: opened.plan.revision,
			questions: [{
				key: `key-${question.toLowerCase().replace(/[^a-z]+/g, "-")}`,
				header: "Split",
				question,
				options: [{ label: "Yes", description: "Split it." }],
				multiple: false,
				blocks: [{ index: 2, digest: Room.digests(opened.plan.document)[2]! }],
			}],
		});
		ids.push(result.decisions[0]!.id);
	}
	let started: Instruction[] = [];
	let answers = answerTurns({
		store: opened.storage.decisionAnswers,
		start: async (_channelId, compose) => {
			let instruction = compose(opened.plan);
			if (instruction) started.push(instruction);
			return true;
		},
		window: WINDOW,
	});
	cleanups.push(() => answers.close());
	let handed: Array<Promise<void>> = [];
	let deps: InboxAnswerDeps = {
		channels: opened.storage.channels,
		unavailable: () => false,
		withPlan: (_id, action) => action(opened.plan),
		saver: () => ({}) as Chat.Room,
		remember: () => {},
		wake: () => {},
		// As `main.ts` hands an inbox answer over: with the saver `answerFromInbox` names.
		handOff: (channelId, id, generation, saver) => {
			handed.push(answers.answered(channelId, id, generation, saver));
		},
		canRun: () => false,
		keep: () => ({ loaded: () => true, release: () => {} }),
		holds: new InboxHolds(),
		conversationPlan: false,
	};
	/** Ana answers the card from her inbox. */
	async function inbox(id: string) {
		let question = Store.get(opened.plan.questions, id)!.definition.questions[0]!;
		expect(
			await answerFromInbox(deps, {
				channelId: opened.plan.id,
				cardId: id,
				revision: 0,
				answers: { [question.id]: { optionIds: [question.options[0]!.id] } },
				resolver: "ana",
				userId: "U_ana",
				sessionId: "session-ana",
				repository: { id: "R_test", owner: "owner", name: "repository", defaultBranch: "main" },
			}),
		).toMatchObject({ ok: true });
	}
	/** The turns the answers saved so far start. */
	async function turns() {
		await Promise.all(handed);
		await answers.pending(opened.plan.id);
		return started;
	}
	return { ...opened, ids, answers, inbox, turns };
}

/** The document's Chat, running a turn, whose tools record who they create and orchestrate for. */
async function running(turn: Instruction) {
	let h = harness();
	// As `serverInstruction` opens it: a turn nobody typed claims no Planner owner.
	h.context.claimantSessionId = undefined;
	Object.assign(h.context.auth.storage.channels, {
		readAgent: async () => ({
			agent: { ownerSessionId: "session", generation: 1, summary: "", transcriptCursor: 0 },
		}),
	});
	let creators: unknown[] = [];
	h.context.createDocument = async (request: Omit<NewDocumentRequest, "sourceId">) => {
		creators.push(request.creator);
		await request.announce({ id: "doc-2", title: "Settings page", path: "/d/settings-page" });
		return {
			ok: true,
			document: { id: "doc-2", title: "Settings page", url: "https://chopin.test/d" },
			next: "done",
		};
	};
	h.context.orchestrate = async (request: Omit<OrchestrateRequest, "sourceId">) => {
		creators.push(request.creator);
		return { ok: true, operation: "list", documents: [] };
	};
	await Chat.instruct(h.context, turn.handle, turn.text, turn.said, turn.about);
	await until(() => h.prompts.length > 0);
	let call = async (name: "create_document" | "orchestrate", input: unknown) =>
		JSON.parse(
			String(
				await documentTools[name].execute!(input as never, {
					context: { room: Chat.documentRoom(h.context) },
					toolCallId: "call",
					messages: [],
				} as never),
			),
		) as unknown;
	return {
		creators,
		call,
		async finish() {
			h.emit("session.idle");
			await until(() => !h.chat.busy);
		},
	};
}

test("an inbox answer's turn creates documents and works with created ones as the person who answered", async () => {
	let context = await document("Split the app?");
	await context.inbox(context.ids[0]!);

	let [turn] = await context.turns();
	expect(turn?.about?.requester).toMatchObject(ANA);
	let chat = await running(turn!);
	expect(await chat.call("create_document", DRAFT)).toMatchObject({ ok: true });
	expect(await chat.call("orchestrate", { operation: "list" })).toMatchObject({ ok: true });
	expect(chat.creators).toEqual([ANA, ANA]);
	await chat.finish();
});

test("an agent's answer in the same turn as an inbox answer makes it act for no one", async () => {
	let context = await document("Split the app?", "Split the API?");
	await context.inbox(context.ids[0]!);
	// An agent answers the other card through `/mcp` or another document's `orchestrate`.
	let other = Store.get(context.plan.questions, context.ids[1]!)!.definition.questions[0]!;
	expect(
		await Questions.answerDecision(context.plan, context.server, context.plan.id, {
			decisionId: context.ids[1]!,
			revision: 0,
			resolver: "lee",
			optionIds: [other.options[0]!.id],
		}),
	).toMatchObject({ ok: true });
	await context.answers.answered(context.plan.id, context.ids[1]!, 1, undefined);

	let started = await context.turns();
	expect(started).toHaveLength(1);
	expect(started[0]!.about?.requester).toBeUndefined();
	let chat = await running(started[0]!);
	expect(await chat.call("create_document", DRAFT)).toMatchObject({
		ok: false,
		reason: "member-request-required",
	});
	expect(await chat.call("orchestrate", { operation: "list" })).toMatchObject({
		ok: false,
		reason: "member-request-required",
	});
	expect(chat.creators).toEqual([]);
	await chat.finish();
});
