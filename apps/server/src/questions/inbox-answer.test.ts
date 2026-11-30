import { afterEach, describe, expect, it } from "bun:test";
import * as Question from "@chopin/question";

import * as edit from "../plan/edit";
import * as Service from "../plan/service";
import { testLease } from "../storage/contract-support";
import { openPlan } from "../testing/plan";
import * as Questions from "./service";
import * as Store from "./store";
import { answerFromInbox } from "./inbox-answer";

import type { Plan } from "../plan/service";
import type { InboxAnswerDeps } from "./inbox-answer";
import type { Socket } from "../wire";

let plans: Plan[] = [];

afterEach(async () => {
	for (let plan of plans.splice(0)) await Service.close(plan);
});

async function document() {
	let opened = await openPlan("# Release plan\n\nDeploy the new service.\n");
	plans.push(opened.plan);
	let handedOff: Array<[string, string, number]> = [];
	let woken = 0;
	let opens = 0;
	let unavailable = new Set<string>();
	let deps: InboxAnswerDeps = {
		channels: opened.storage.channels,
		unavailable: id => unavailable.has(id),
		withPlan: (id, action) => {
			opens++;
			if (id !== opened.channel.id) throw new Error("document is unavailable");
			return action(opened.plan);
		},
		wake: () => {
			woken++;
		},
		handOff: (channelId, decisionId, generation) => {
			handedOff.push([channelId, decisionId, generation]);
		},
	};
	return {
		...opened,
		deps,
		handedOff,
		unavailable,
		woken: () => woken,
		opens: () => opens,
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

		let outcome = await answerFromInbox(context.deps, {
			channelId: context.channel.id,
			cardId: id,
			revision: 0,
			answers: { [question.id]: { optionIds: [question.options[1]!.id] } },
			resolver: "mona",
		});

		expect(outcome).toEqual({
			ok: true,
			decisionId: id,
			resolver: "mona",
			answers: { [question.id]: "EU West" },
			channelRevision: context.plan.persistence.revision,
		});
		expect(context.plan.records.get(id)).toMatchObject({ status: "answered", resolver: "mona" });
		expect(context.handedOff).toEqual([[context.channel.id, id, 1]]);
		expect(context.woken()).toBe(1);
		// Nobody joined the document to answer it.
		expect(context.plan.presence.awareness.getStates().size).toBe(0);
		let stored = await context.storage.decisionInbox.document("U_test", context.channel.id, [
			context.channel.repositoryId,
		]);
		expect(stored).toEqual({ revision: outcome.ok ? outcome.channelRevision : -1, cards: [] });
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

		let stale = await answerFromInbox(context.deps, {
			channelId: context.channel.id,
			cardId: id,
			revision: 0,
			answers: { [question.id]: { optionIds: [question.options[1]!.id] } },
			resolver: "mona",
		});
		expect(stale).toEqual({ ok: false, code: "stale", currentRevision: 1 });

		// At the current revision, the unsaved draft in the document still wins.
		let drafted = await answerFromInbox(context.deps, {
			channelId: context.channel.id,
			cardId: id,
			revision: 1,
			answers: { [question.id]: { optionIds: [question.options[1]!.id] } },
			resolver: "mona",
		});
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

		let late = await answerFromInbox(context.deps, {
			channelId: context.channel.id,
			cardId: id,
			revision: 1,
			answers: { [question.id]: { optionIds: [question.options[1]!.id] } },
			resolver: "mona",
		});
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
			await answerFromInbox(context.deps, {
				channelId: context.channel.id,
				cardId: second.id,
				revision: 0,
				answers: { [second.question.id]: { optionIds: [second.question.options[1]!.id] } },
				resolver: "mona",
			}),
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
		let input = {
			channelId: context.channel.id,
			cardId: id,
			revision: 0,
			answers: { [question.id]: { optionIds: [question.options[0]!.id] } },
			resolver: "mona",
		};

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
		let input = {
			channelId: context.channel.id,
			cardId: id,
			revision: 0,
			answers: { [question.id]: { optionIds: [question.options[0]!.id] } },
			resolver: "mona",
		};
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
			await answerFromInbox(context.deps, {
				channelId: context.channel.id,
				cardId: question.id,
				revision: 0,
				answers: { [question.id]: { optionIds: [question.options[0]!.id] } },
				resolver: "mona",
			}),
		).toEqual({ ok: false, code: "unknown-decision" });
	});
});
