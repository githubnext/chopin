import { afterEach, describe, expect, it } from "bun:test";
import * as Question from "@chopin/question";

import { isWhyTrigger } from "../conversation-plan/prose-job";
import * as edit from "../plan/edit";
import * as Service from "../plan/service";
import { testLease } from "../storage/contract-support";
import { openPlan } from "../testing/plan";
import * as Questions from "./service";
import * as Store from "./store";
import { answerFromInbox, InboxHolds } from "./inbox-answer";

import type * as Chat from "../chat/service";
import type { Plan } from "../plan/service";
import type { Saver } from "./answer-turns";
import type { InboxAnswerDeps } from "./inbox-answer";
import type { InboxAnswerInput } from "./inbox-routes";
import type { Socket } from "../wire";

let plans: Plan[] = [];

afterEach(async () => {
	for (let plan of plans.splice(0)) await Service.close(plan);
});

/** Mona's answer from her inbox. */
function monaAnswers(
	channelId: string,
	cardId: string,
	revision: number,
	answers: InboxAnswerInput["answers"],
): InboxAnswerInput {
	return {
		channelId,
		cardId,
		revision,
		answers,
		resolver: "mona",
		userId: "U_mona",
		sessionId: "session-mona",
		repository: { id: "R_test", owner: "owner", name: "repository", defaultBranch: "main" },
	};
}

async function document() {
	let opened = await openPlan("# Release plan\n\nDeploy the new service.\n");
	plans.push(opened.plan);
	let handedOff: Array<[string, string, number, Saver]> = [];
	let woken = 0;
	let opens = 0;
	let unavailable = new Set<string>();
	let remembered: string[] = [];
	let kept = 0;
	let released = 0;
	// The time holds are measured by: each look's wait moves it on, and nothing else does.
	let time = 0;
	let releasedAt: number | undefined;
	let gone = Promise.withResolvers<void>();
	let runs = true;
	let saver = { claimantSessionId: "session-mona" } as unknown as Chat.Room;
	let deps: InboxAnswerDeps = {
		channels: opened.storage.channels,
		unavailable: id => unavailable.has(id),
		withPlan: (id, action) => {
			opens++;
			if (id !== opened.channel.id) throw new Error("document is unavailable");
			return action(opened.plan);
		},
		saver: () => saver,
		remember: (_plan, trigger, context) => {
			if (context === saver) remembered.push(trigger);
		},
		wake: () => {
			woken++;
		},
		handOff: (channelId, decisionId, generation, saver) => {
			handedOff.push([channelId, decisionId, generation, saver]);
		},
		canRun: () => runs,
		keep: () => {
			kept++;
			return {
				loaded: () => true,
				release: () => {
					released++;
					releasedAt = time;
					gone.resolve();
				},
			};
		},
		holds: new InboxHolds(),
		conversationPlan: false,
		timing: { limitMs: 600_000, claimMs: 5_000, pollMs: 500 },
		clock: {
			now: () => time,
			sleep: async ms => {
				time += ms;
			},
		},
	};
	let input = (cardId: string, revision: number, answers: InboxAnswerInput["answers"]) =>
		monaAnswers(opened.channel.id, cardId, revision, answers);
	return {
		...opened,
		deps,
		input,
		handedOff,
		remembered,
		unavailable,
		woken: () => woken,
		opens: () => opens,
		kept: () => kept,
		released: () => released,
		letGo: () => gone.promise,
		releasedAt: () => releasedAt,
		stopRunning: () => {
			runs = false;
		},
	};
}

/** A Planner's choice card nobody waits on, as `open_decisions` leaves one. */
async function plannerCard(context: Awaited<ReturnType<typeof document>>) {
	let { plan, server, channel } = context;
	let result = await Questions.captureDecisions(
		plan,
		server,
		channel.id,
		{
			revision: plan.revision,
			questions: [{
				key: `card-${crypto.randomUUID().slice(0, 8)}`,
				header: "Region",
				question: "Which region launches first?",
				multiple: false,
				options: [
					{ label: "US East", description: "Virginia." },
					{ label: "EU West", description: "Dublin." },
				],
				blocks: [{ index: 1, digest: edit.outline(plan)[1]!.digest }],
			}],
		},
	);
	let id = result.decisions[0]!.id;
	let question = plan.records.get(id)!.definition.questions[0]!;
	return { id, question };
}

function member(handle: string): Socket {
	return {
		data: { handle, client: `client-${handle}`, room: "test" },
		send() {},
		publish() {},
	} as unknown as Socket;
}

describe("answering from the Decisions inbox", () => {
	it("saves the answer as the document would and hands it to the Planner that asked", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);

		let outcome = await answerFromInbox(
			context.deps,
			context.input(id, 0, { [question.id]: { optionIds: [question.options[1]!.id] } }),
		);

		expect(outcome).toEqual({
			ok: true,
			decisionId: id,
			resolver: "mona",
			answers: { [question.id]: "EU West" },
			channelRevision: context.plan.persistence.revision,
		});
		expect(context.plan.records.get(id)).toMatchObject({ status: "answered", resolver: "mona" });
		// Handed over as Mona's own Save, as a browser's Save in the document is.
		expect(context.handedOff).toEqual([[context.channel.id, id, 1, {
			userId: "U_mona",
			handle: "mona",
			claimantSessionId: "session-mona",
		}]]);
		expect(context.woken()).toBeGreaterThan(0);
		// The why it starts is drafted with the answering person's sign-in, as after a Save.
		expect(context.remembered.map(isWhyTrigger)).toEqual([true]);
		// The document stays loaded for its passage update; nothing here runs it, so once nothing
		// has claimed it in a moment, the document is let go, long before the hold's limit.
		expect(context.kept()).toBe(1);
		await context.letGo();
		expect(context.released()).toBe(1);
		expect(context.releasedAt()).toBe(5_000);
		// Nobody joined the document to answer it.
		expect(context.plan.presence.awareness.getStates().size).toBe(0);
		let stored = await context.storage.decisionInbox.document("U_test", context.channel.id, [
			context.channel.repositoryId,
		]);
		expect(stored).toEqual({ revision: outcome.ok ? outcome.channelRevision : -1, cards: [] });
	});

	it("keeps nothing loaded for work that can't run now", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		context.stopRunning();
		expect(
			await answerFromInbox(
				context.deps,
				context.input(id, 0, { [question.id]: { optionIds: [question.options[0]!.id] } }),
			),
		).toMatchObject({ ok: true });
		expect(context.kept()).toBe(0);
	});

	it("keeps at most so many documents loaded, letting the oldest go first", () => {
		let holds = new InboxHolds(2);
		let released: string[] = [];
		let hold = (name: string) =>
			holds.add({ loaded: () => true, release: () => released.push(name) });
		let first = hold("first");
		hold("second");
		hold("third");
		expect(released).toEqual(["first"]);
		expect(first.loaded()).toBe(false);
		expect(holds.size).toBe(2);
		// Letting one go twice lets it go once.
		first.release();
		expect(released).toEqual(["first"]);
	});

	it("refuses an answer to a revision the card has moved past, changing nothing", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		let fork = Store.get(context.plan.questions, id)!.model.fork() as Question.Model;
		fork.api.val([question.id, "mode"]).set("choices");
		fork.api.val([question.id, "choice"]).set(question.options[0]!.id);
		await Questions.edit(context.plan, member("ana"), {
			kind: "question:edit",
			ts: 0,
			rid: "edit",
			id,
			patch: [...fork.api.flush().toBinary()],
		});

		let stale = await answerFromInbox(
			context.deps,
			context.input(id, 0, { [question.id]: { optionIds: [question.options[1]!.id] } }),
		);
		expect(stale).toEqual({ ok: false, code: "stale", currentRevision: 1 });

		// At the current revision, the unsaved draft in the document still wins.
		let drafted = await answerFromInbox(
			context.deps,
			context.input(id, 1, { [question.id]: { optionIds: [question.options[1]!.id] } }),
		);
		expect(drafted).toEqual({ ok: false, code: "draft-in-progress", currentRevision: 1 });
		expect(context.plan.records.get(id)?.status).toBe("open");
		expect(context.handedOff).toEqual([]);
	});

	it("lets one of a save in the document and one in the inbox win, and tells the other", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		let fork = Store.get(context.plan.questions, id)!.model.fork() as Question.Model;
		fork.api.val([question.id, "mode"]).set("choices");
		fork.api.val([question.id, "choice"]).set(question.options[0]!.id);
		let ana = member("ana");
		await Questions.edit(context.plan, ana, {
			kind: "question:edit",
			ts: 0,
			rid: "edit",
			id,
			patch: [...fork.api.flush().toBinary()],
		});
		await Questions.submit(context.plan, context.server, context.channel.id, ana, {
			kind: "question:submit",
			ts: 0,
			rid: "save",
			id,
			revision: 1,
		});

		let late = await answerFromInbox(
			context.deps,
			context.input(id, 1, { [question.id]: { optionIds: [question.options[1]!.id] } }),
		);
		expect(late).toEqual({
			ok: false,
			code: "already-settled",
			status: "answered",
			resolver: "ana",
		});
		expect(context.plan.records.get(id)?.answers).toEqual({ [question.id]: "US East" });

		// The other way round: the inbox saves first, and the document's Save is told.
		let second = await plannerCard(context);
		expect(
			await answerFromInbox(
				context.deps,
				context.input(second.id, 0, {
					[second.question.id]: { optionIds: [second.question.options[1]!.id] },
				}),
			),
		).toMatchObject({ ok: true });
		let frames: Array<Record<string, unknown>> = [];
		let lee = {
			data: { handle: "lee", client: "client-lee", room: "test" },
			send: (raw: string) => frames.push(JSON.parse(raw)),
			publish() {},
		} as unknown as Socket;
		await Questions.submit(context.plan, context.server, context.channel.id, lee, {
			kind: "question:submit",
			ts: 0,
			rid: "late-save",
			id: second.id,
			revision: 0,
		});
		expect(frames.find(frame => frame.rid === "late-save")).toMatchObject({
			kind: "question:submit",
			ok: false,
			reason: "resolved",
			resolver: "mona",
		});
		expect(context.plan.records.get(second.id)?.resolver).toBe("mona");
	});

	it("refuses a document being archived before opening it, and one already archived", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		let input = context.input(id, 0, { [question.id]: { optionIds: [question.options[0]!.id] } });

		context.unavailable.add(context.channel.id);
		expect(await answerFromInbox(context.deps, input)).toEqual({
			ok: false,
			code: "document-unavailable",
		});
		expect(context.opens()).toBe(0);
		context.unavailable.clear();

		await Service.drain(context.plan);
		await Service.persist(context.plan);
		let lease = await testLease(context.storage);
		await context.storage.channels.archive({ id: context.channel.id, now: context.now, lease });
		expect(await answerFromInbox(context.deps, input)).toEqual({
			ok: false,
			code: "document-unavailable",
		});
		expect(context.plan.records.get(id)?.status).toBe("open");
		expect(context.handedOff).toEqual([]);
	});

	it("checks a child's parent under the document's own transition", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		let parent = await context.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: context.channel.repositoryId,
			repositoryOwner: context.channel.repositoryOwner,
			repositoryName: context.channel.repositoryName,
			title: "Parent",
			createdBy: "U_test",
			now: context.now,
		});
		let child = { ...context.channel, parentChannelId: parent.id };
		let deps: InboxAnswerDeps = {
			...context.deps,
			channels: {
				get: async channelId =>
					channelId === context.channel.id ? child : context.storage.channels.get(channelId),
			},
		};
		let input = context.input(id, 0, { [question.id]: { optionIds: [question.options[0]!.id] } });
		await context.storage.channels.archive({
			id: parent.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect(await answerFromInbox(deps, input)).toEqual({ ok: false, code: "document-unavailable" });
		await context.storage.channels.restore({ id: parent.id, now: context.now });
		expect(await answerFromInbox(deps, input)).toMatchObject({ ok: true, decisionId: id });
	});

	it("answers only a card by its own id", async () => {
		let context = await document();
		let { question } = await plannerCard(context);
		expect(
			await answerFromInbox(
				context.deps,
				context.input(question.id, 0, { [question.id]: { optionIds: [question.options[0]!.id] } }),
			),
		).toEqual({ ok: false, code: "unknown-decision" });
	});

	it("never answers a past decision, at whatever revision it names", async () => {
		let context = await document();
		let { id, question } = await plannerCard(context);
		let answer = (cardId: string, revision: number, option: string) =>
			answerFromInbox(
				context.deps,
				context.input(cardId, revision, { [question.id]: { optionIds: [option] } }),
			);
		expect(await answer(id, 0, question.options[0]!.id)).toMatchObject({ ok: true });
		let saved = context.plan.records.get(id);
		for (let revision of [0, 1, 2, 9]) {
			expect(await answer(id, revision, question.options[1]!.id)).toEqual({
				ok: false,
				code: "already-settled",
				status: "answered",
				resolver: "mona",
			});
		}
		expect(context.plan.records.get(id)).toBe(saved);

		let withdrawn = await plannerCard(context);
		await Questions.withdraw(context.plan, context.server, context.channel.id, withdrawn.id, "ana");
		let closed = context.plan.records.get(withdrawn.id);
		expect(
			await answerFromInbox(
				context.deps,
				context.input(withdrawn.id, 0, {
					[withdrawn.question.id]: { optionIds: [withdrawn.question.options[0]!.id] },
				}),
			),
		).toMatchObject({ ok: false, code: "already-settled", status: "cancelled" });
		expect(context.plan.records.get(withdrawn.id)).toBe(closed);
	});
});
