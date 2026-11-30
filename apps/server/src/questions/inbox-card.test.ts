import { afterEach, expect, test } from "bun:test";

import * as edit from "../plan/edit";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import { readOpenCard } from "./inbox-card";
import * as Questions from "./service";

import type { Plan } from "../plan/service";

let plans: Plan[] = [];

afterEach(async () => {
	for (let plan of plans.splice(0)) await Service.close(plan);
});

/** A document holding one open Planner card nobody waits on. */
async function withCard() {
	let opened = await openPlan("# Release plan\n\nDeploy the new service.\n");
	let result = await Questions.captureDecisions(opened.plan, opened.server, opened.channel.id, {
		revision: opened.plan.revision,
		questions: [{
			key: "inbox-read",
			header: "Region",
			question: "Which region launches first?",
			multiple: false,
			options: [{ label: "US East", description: "Virginia." }],
			blocks: [{ index: 1, digest: edit.outline(opened.plan)[1]!.digest }],
		}],
	});
	return { ...opened, id: result.decisions[0]!.id };
}

test("reading a card of a document nobody has open starts, writes and publishes nothing", async () => {
	let context = await withCard();
	await Service.close(context.plan);
	let before = await context.storage.channels.get(context.channel.id);
	let frames = context.broadcasts.length;
	let loads = 0;

	let card = await readOpenCard(
		{
			live: () => undefined,
			load: id => {
				loads++;
				return context.storage.collaboration.load(id, new Date());
			},
		},
		context.channel.id,
		context.id,
	);

	expect(card).toMatchObject({
		value: { id: context.id, questions: [{ header: "Region" }] },
		definition: { questions: [{ header: "Region" }] },
		revision: 0,
		draft: false,
		meta: { status: "open", origin: "planner" },
	});
	expect(card!.model.length).toBeGreaterThan(0);
	expect(loads).toBe(1);
	expect(context.broadcasts).toHaveLength(frames);
	expect(await context.storage.channels.get(context.channel.id)).toEqual(before);
	// No Planner owner was claimed for it.
	expect((await context.storage.channels.readAgent(context.channel.id, new Date()))?.agent)
		.toBeUndefined();
	expect(await context.storage.decisionAnswers.pending(context.channel.id)).toEqual([]);
	expect(await context.storage.jobs.list(context.channel.id, 10)).toMatchObject({ jobs: [] });
});

test("reading a card of an open document reads its room and changes nothing", async () => {
	let context = await withCard();
	plans.push(context.plan);
	let revision = context.plan.persistence.revision;
	let frames = context.broadcasts.length;

	let card = await readOpenCard(
		{
			live: () => context.plan,
			load: () => Promise.reject(new Error("an open document is not read from storage")),
		},
		context.channel.id,
		context.id,
	);

	expect(card).toMatchObject({ value: { id: context.id }, revision: 0, draft: false });
	expect(context.plan.persistence.revision).toBe(revision);
	expect(context.broadcasts).toHaveLength(frames);
	expect(
		await readOpenCard(
			{
				live: () => context.plan,
				load: () => Promise.reject(new Error("unused")),
			},
			context.channel.id,
			"no-such-card",
		),
	).toBeUndefined();
});
