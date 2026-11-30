import { describe, expect, test } from "bun:test";
import { create } from "@chopin/question";
import { QuestionnaireController } from "@chopin/question/react";

import { inboxAnswers, InboxTransport, refusalMessage } from "./inbox-transport";

import type {
	DecisionInboxAnswer,
	DecisionInboxAnswered,
	DecisionInboxCard,
	DecisionInboxRefusal,
} from "@chopin/protocol/decision-inbox";
import type { Definition } from "@chopin/question";

const DEFINITION: Definition = {
	questions: [
		{
			id: "unit",
			header: "Promotion savings",
			question: "Are promotion savings worked out per unit or per order line?",
			multiple: false,
			options: [
				{ id: "per-unit", label: "Per unit", description: "" },
				{ id: "per-line", label: "Per order line", description: "" },
			],
		},
		{
			id: "why",
			header: "Why",
			question: "Why?",
			response: "text",
			multiple: false,
			options: [],
		},
	],
};

function detail(revision = 3) {
	return {
		card: { id: "savings", revision } as DecisionInboxCard & { revision: number },
		definition: DEFINITION,
		model: Array.from(create(DEFINITION).toBinary()),
	};
}

function answered(): DecisionInboxAnswered {
	return { ok: true, id: "savings", resolver: "mona", answers: {}, channelRevision: 9 };
}

async function settle() {
	for (let turn = 0; turn < 10; turn++) await new Promise(resolve => setTimeout(resolve, 0));
}

/** The card's own controller, driven as the Decision card drives it. */
async function answering(
	save: (answer: DecisionInboxAnswer) => Promise<DecisionInboxAnswered | DecisionInboxRefusal>,
) {
	let settled: Array<DecisionInboxAnswered | DecisionInboxRefusal | undefined> = [];
	let sending = 0;
	let transport = new InboxTransport(
		detail(),
		save,
		result => settled.push(result),
		() => sending++,
	);
	let controller = new QuestionnaireController(transport, "savings", undefined, true);
	let stop = controller.subscribe(() => {});
	await settle();
	controller.change("unit", { choice: "per-line" });
	controller.change("why", { custom: "Order lines carry the discount." });
	await settle();
	controller.submit();
	await settle();
	return { controller, settled, sending: () => sending, stop, transport };
}

describe("answers", () => {
	test("each question's choice or words, as the answer route takes them", () => {
		let model = create(DEFINITION);
		expect(inboxAnswers(DEFINITION, model)).toEqual({
			ok: false,
			message: "Promotion savings requires an answer",
		});
	});
});

describe("saving from the inbox", () => {
	test("sends the answer at the card's revision, closes the card and says it saved", async () => {
		let sent: DecisionInboxAnswer[] = [];
		let run = await answering(async answer => {
			sent.push(answer);
			return answered();
		});
		expect(sent).toEqual([{
			revision: 3,
			answers: {
				unit: { optionIds: ["per-line"] },
				why: { text: "Order lines carry the discount." },
			},
		}]);
		expect(run.sending()).toBe(1);
		expect(run.settled).toEqual([answered()]);
		expect(run.controller.getSnapshot().closed).toBe(true);
		run.stop();
	});

	test("a stale revision is refused like the document's: the answer stays, at the new revision", async () => {
		let sent: DecisionInboxAnswer[] = [];
		let run = await answering(async answer => {
			sent.push(answer);
			return sent.length === 1
				? { ok: false, code: "stale", currentRevision: 5 }
				: answered();
		});
		let snapshot = run.controller.getSnapshot();
		expect(snapshot.closed).toBe(false);
		expect(snapshot.error).toBe(
			"This decision changed while you answered. Check your answer and save again.",
		);
		expect(snapshot.drafts.unit?.choice).toBe("per-line");
		run.controller.submit();
		await settle();
		expect(sent.map(answer => answer.revision)).toEqual([3, 5]);
		expect(run.controller.getSnapshot().closed).toBe(true);
		run.stop();
	});

	test("one answered first elsewhere closes the card without an error of its own", async () => {
		let run = await answering(async () => ({
			ok: false,
			code: "already-settled",
			status: "answered",
			resolver: "ana",
		}));
		expect(run.controller.getSnapshot().closed).toBe(true);
		expect(run.settled[0]?.ok).toBe(false);
		run.stop();
	});

	test("an answer that never reached the server says so and can be saved again", async () => {
		let run = await answering(() => Promise.reject(new TypeError("Failed to fetch")));
		let snapshot = run.controller.getSnapshot();
		expect(snapshot.closed).toBe(false);
		expect(snapshot.submitting).toBe(false);
		expect(snapshot.error).toBe("Could not submit these answers.");
		expect(run.settled).toEqual([undefined]);
		run.stop();
	});

	test("nothing but answering reaches the inbox: discarding belongs to the document", async () => {
		let transport = new InboxTransport(detail(), async () => answered(), () => {});
		let reply = await (transport.ask("question:discard", { id: "savings" }) as Promise<unknown>);
		expect(reply).toEqual({ ok: false, message: "Open the document to do this." });
	});

	test("refusals that leave the card open say why in plain words", () => {
		expect(refusalMessage({ ok: false, code: "draft-in-progress", currentRevision: 4 }))
			.toBe("Someone is answering this in its document. Finish it there with them.");
		expect(refusalMessage({ ok: false, code: "document-unavailable" }))
			.toBe("Its document was archived or deleted.");
		expect(refusalMessage({ ok: false, code: "already-settled", status: "answered" }))
			.toBeUndefined();
	});
});
