import { afterEach, expect, test } from "bun:test";

import * as edit from "../plan/edit";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import { readOpenCard, readSettledCard, StoredCards } from "./inbox-card";
import * as Questions from "./service";

import type { Plan } from "../plan/service";

let plans: Plan[] = [];

afterEach(async () => {
	for (let plan of plans.splice(0)) await Service.close(plan);
});

/** A document holding an open Planner card nobody waits on, for each of `keys`. */
async function withCards(...keys: string[]) {
	let opened = await openPlan("# Release plan\n\nDeploy the new service.\n");
	let ids: string[] = [];
	for (let key of keys) {
		let result = await Questions.captureDecisions(opened.plan, opened.server, opened.channel.id, {
			revision: opened.plan.revision,
			questions: [{
				key,
				header: "Region",
				question: `Which region launches first (${key})?`,
				multiple: false,
				options: [{ label: "US East", description: "Virginia." }],
				blocks: [{ index: 1, digest: edit.outline(opened.plan)[1]!.digest }],
			}],
		});
		ids.push(result.decisions[0]!.id);
	}
	return { ...opened, ids, id: ids[0]! };
}

/** Reads a document nobody has open from storage, counting how often it is loaded. */
function fromStorage(context: Awaited<ReturnType<typeof withCards>>, stored = new StoredCards()) {
	let loads = 0;
	return {
		reading: {
			live: () => undefined,
			revision: async (id: string) => (await context.storage.channels.get(id))?.revision,
			load: (id: string) => {
				loads++;
				return context.storage.collaboration.load(id, new Date());
			},
			stored,
		},
		loads: () => loads,
	};
}

test("reading a card of a document nobody has open starts, writes and publishes nothing", async () => {
	let context = await withCards("inbox-read");
	await Service.close(context.plan);
	let before = await context.storage.channels.get(context.channel.id);
	let frames = context.broadcasts.length;
	let { reading, loads } = fromStorage(context);

	let card = await readOpenCard(reading, context.channel.id, context.id);

	expect(card).toMatchObject({
		value: { id: context.id, questions: [{ header: "Region" }] },
		definition: { questions: [{ header: "Region" }] },
		revision: 0,
		draft: false,
		meta: { status: "open", origin: "planner" },
	});
	expect(card!.model.length).toBeGreaterThan(0);
	expect(loads()).toBe(1);
	expect(context.broadcasts).toHaveLength(frames);
	expect(await context.storage.channels.get(context.channel.id)).toEqual(before);
	// No Planner owner was claimed for it.
	expect((await context.storage.channels.readAgent(context.channel.id, new Date()))?.agent)
		.toBeUndefined();
	expect(await context.storage.decisionAnswers.pending(context.channel.id)).toEqual([]);
	expect(await context.storage.jobs.list(context.channel.id, 10)).toMatchObject({ jobs: [] });
});

test("reading a card of an open document reads its room and changes nothing", async () => {
	let context = await withCards("inbox-read");
	plans.push(context.plan);
	let revision = context.plan.persistence.revision;
	let frames = context.broadcasts.length;
	let reading = {
		live: () => context.plan,
		revision: () => Promise.reject(new Error("an open document is not read from storage")),
		load: () => Promise.reject(new Error("an open document is not read from storage")),
		stored: new StoredCards(),
	};

	let card = await readOpenCard(reading, context.channel.id, context.id);

	expect(card).toMatchObject({ value: { id: context.id }, revision: 0, draft: false });
	expect(context.plan.persistence.revision).toBe(revision);
	expect(context.broadcasts).toHaveLength(frames);
	expect(await readOpenCard(reading, context.channel.id, "missing")).toBeUndefined();
});

test("restores a stored document once for reads at one revision, and again once it moves", async () => {
	let context = await withCards("inbox-read", "inbox-read-2");
	await Service.close(context.plan);
	let { reading, loads } = fromStorage(context, new StoredCards(60_000, 4, () => new Date(0)));

	for (let id of [context.ids[0]!, context.ids[1]!, context.ids[0]!]) {
		expect(await readOpenCard(reading, context.channel.id, id)).toMatchObject({ value: { id } });
	}
	expect(loads()).toBe(1);

	// An answer since moves the revision: the next read restores the document as it is now.
	let reopened = await Service.open(context.channel.id, context.backend, context.server);
	plans.push(reopened);
	let option = reopened.records.get(context.id)!.definition.questions[0]!.options[0]!.id;
	await Questions.answerDecision(reopened, context.server, context.channel.id, {
		decisionId: context.id,
		revision: 0,
		resolver: "mona",
		optionIds: [option],
	});
	await Service.drain(reopened);
	expect(await readOpenCard(reading, context.channel.id, context.id)).toBeUndefined();
	expect(loads()).toBe(2);
});

test("lets a restored document go once its time is up", async () => {
	let context = await withCards("inbox-read");
	await Service.close(context.plan);
	let now = Date.parse("2026-11-30T10:00:00.000Z");
	let stored = new StoredCards(30_000, 4, () => new Date(now));
	let { reading, loads } = fromStorage(context, stored);

	await readOpenCard(reading, context.channel.id, context.id);
	now += 29_999;
	await readOpenCard(reading, context.channel.id, context.id);
	expect(loads()).toBe(1);
	now += 1;
	expect(await readOpenCard(reading, context.channel.id, context.id)).toMatchObject({
		value: { id: context.id },
	});
	expect(loads()).toBe(2);
});

test("a settled card reads as its document shows it, with who settled it; an open one does not", async () => {
	let context = await withCards("inbox-past", "inbox-past-2");
	plans.push(context.plan);
	let reading = {
		live: () => context.plan,
		revision: () => Promise.reject(new Error("an open document is not read from storage")),
		load: () => Promise.reject(new Error("an open document is not read from storage")),
		stored: new StoredCards(),
	};
	let [answered, cancelled] = context.ids as [string, string];
	expect(await readSettledCard(reading, context.channel.id, answered)).toBeUndefined();

	let option = context.plan.records.get(answered)!.definition.questions[0]!.options[0]!;
	await Questions.answerDecision(context.plan, context.server, context.channel.id, {
		decisionId: answered,
		revision: 0,
		resolver: "mona",
		optionIds: [option.id],
	});
	await Questions.withdraw(context.plan, context.server, context.channel.id, cancelled, "ana");
	await Service.drain(context.plan);

	let past = await readSettledCard(reading, context.channel.id, answered);
	expect(past).toMatchObject({
		card: { id: answered, status: "answered", title: "Region", answer: "US East" },
		value: {
			id: answered,
			status: "decided",
			by: "mona",
			questions: [{ header: "Region", answer: "US East", choices: [option.id] }],
		},
		meta: { status: "decided", resolver: "mona", owner: "mona" },
	});
	expect(past!.meta.decidedAt).toBeNumber();
	expect(await readOpenCard(reading, context.channel.id, answered)).toBeUndefined();

	// Its document no longer holds a cancelled card: it reads from its record, with no status.
	let withdrawn = await readSettledCard(reading, context.channel.id, cancelled);
	expect(withdrawn).toMatchObject({
		card: { id: cancelled, status: "cancelled" },
		value: { id: cancelled, by: "ana", questions: [{ header: "Region" }] },
		meta: { resolver: "ana" },
	});
	expect(withdrawn!.value).not.toHaveProperty("status");
	expect(withdrawn!.value.questions[0]).not.toHaveProperty("answer");
	expect(await readSettledCard(reading, context.channel.id, "missing")).toBeUndefined();
});
