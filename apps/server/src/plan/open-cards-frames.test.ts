import { expect, test } from "bun:test";

import * as Question from "@chopin/question";

import * as Questions from "../questions/service";
import * as Store from "../questions/store";
import { openPlan } from "../testing/plan";
import * as Service from "./service";

import { repositoryTopic } from "../wire";

import type { Server } from "bun";
import type { StorageAdapter } from "../storage/port";
import type { Socket, SocketData } from "../wire";
import type { Plan } from "./service";

/**
 * Waits until every sidebar frame the repository had queued is sent: frames for one repository
 * go out in order, and this one goes after them.
 */
async function sent(storage: StorageAdapter, repositoryId: string): Promise<void> {
	await Service.tellRepositoryUnanswered(storage, { send: () => 0 }, repositoryId, [], () => false);
}

function recordTopics(server: Server<SocketData>) {
	let published: Array<{ topic: string; frame: Record<string, unknown> }> = [];
	let publish = server.publish.bind(server);
	server.publish = ((target: string, data: string) => {
		published.push({ topic: target, frame: JSON.parse(data) });
		return publish(target, data);
	}) as typeof server.publish;
	return published;
}

function member(): Socket {
	return {
		data: { handle: "ana", client: "client-ana", room: "test" },
		send() {},
		publish() {},
	} as unknown as Socket;
}

async function ask(plan: Plan, server: Server<SocketData>): Promise<string> {
	let created = Promise.withResolvers<void>();
	void Questions.ask(
		plan,
		server,
		plan.id,
		Questions.identify({
			questions: [{
				header: "Storage",
				question: "Where should room state live?",
				multiple: false,
				options: [
					{ label: "On disk", description: "Readable." },
					{ label: "In memory", description: "Fast." },
				],
			}],
		}),
		undefined,
		created.resolve,
	);
	await created.promise;
	return [...plan.records.keys()].at(-1)!;
}

/** Picks one of the card's options in its shared draft, as someone answering in the document does. */
async function select(plan: Plan, id: string, option = 0): Promise<void> {
	let entry = Store.get(plan.questions, id)!;
	let question = entry.definition.questions[0]!;
	let model = entry.model.fork() as Question.Model;
	model.api.val([question.id, "mode"]).set("choices");
	model.api.val([question.id, "choice"]).set(question.options[option]!.id);
	await Questions.edit(plan, member(), {
		kind: "question:edit",
		ts: 0,
		rid: "select",
		id,
		patch: [...model.api.flush().toBinary()],
	});
}

test("tells sidebars when a document's open cards change, even when its count does not", async () => {
	let { channel, plan, server, storage } = await openPlan();
	let published = recordTopics(server);
	let cards = () => published.filter(entry => entry.frame.kind === "sidebar:cards");
	let counts = () => published.filter(entry => entry.frame.kind === "sidebar:decisions");
	try {
		let id = await ask(plan, server);
		await sent(storage, channel.repositoryId);
		let asked = cards()[0]!;
		expect(asked).toEqual({
			topic: repositoryTopic(channel.repositoryId),
			frame: {
				kind: "sidebar:cards",
				ts: expect.any(Number),
				repositoryId: channel.repositoryId,
				channelId: channel.id,
				revision: plan.persistence.revision,
			},
		});
		expect(counts()).toHaveLength(1);

		// A draft started in the document leaves one unanswered question, and changes the card.
		await select(plan, id);
		await sent(storage, channel.repositoryId);
		let drafted = cards()[1]!;
		expect(drafted.frame.revision).toBe(plan.persistence.revision);
		expect(drafted.frame.revision).toBeGreaterThan(asked.frame.revision as number);
		expect(counts()).toHaveLength(1);
		let read = await storage.decisionInbox.document("U_test", channel.id, [channel.repositoryId]);
		expect(read?.revision).toBe(drafted.frame.revision as number);
		expect(read?.cards.map(row => row.card)).toEqual([
			expect.objectContaining({ id, draft: true }),
		]);

		// Another edit within the unsaved answer moves its revision, and tells no sidebar.
		let before = plan.persistence.revision;
		await select(plan, id, 1);
		expect(plan.persistence.revision).toBeGreaterThan(before);
		await sent(storage, channel.repositoryId);
		expect(cards()).toHaveLength(2);
	} finally {
		await Service.close(plan);
	}
});

test("stays quiet when a commit leaves the open cards as they were", async () => {
	let { channel, plan, server, storage } = await openPlan();
	let published = recordTopics(server);
	let cards = () => published.filter(entry => entry.frame.kind === "sidebar:cards");
	try {
		await ask(plan, server);
		await sent(storage, channel.repositoryId);
		expect(cards()).toHaveLength(1);
		let before = plan.persistence.revision;
		await Service.persist(plan, () => ({
			entries: plan.chat.entries,
			initiativePaused: true,
			lastSeq: plan.chat.lastSeq,
		}));
		expect(plan.persistence.revision).toBeGreaterThan(before);
		await sent(storage, channel.repositoryId);
		expect(cards()).toHaveLength(1);
	} finally {
		await Service.close(plan);
	}
});

test("compares a reopened document with what storage holds, not with nothing", async () => {
	let context = await openPlan();
	let published = recordTopics(context.server);
	let cards = () => published.filter(entry => entry.frame.kind === "sidebar:cards");
	let plan = context.plan;
	try {
		await ask(plan, context.server);
		await sent(context.storage, context.channel.repositoryId);
		expect(cards()).toHaveLength(1);
		await Service.close(plan);
		plan = await Service.open(context.channel.id, context.backend, context.server);
		await Service.persist(plan, () => ({
			entries: plan.chat.entries,
			initiativePaused: true,
			lastSeq: plan.chat.lastSeq,
		}));
		await sent(context.storage, context.channel.repositoryId);
		expect(cards()).toHaveLength(1);
	} finally {
		await Service.close(plan);
	}
});
