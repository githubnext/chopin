/**
 * Documents holding open and settled decisions, stored as a commit stores them, so the Decisions
 * inbox reads them from the server's own summaries: the open cards, the unanswered count and the
 * settled cards a search reads (`decision_history`).
 */

import { SQL } from "bun";

import { ulid, withDocumentTitle } from "../packages/dialect/src/index";
import { sidecarOpenCards } from "../apps/server/src/questions/open-cards";
import { sidecarUnansweredDecisions } from "../apps/server/src/questions/unanswered";
import { historyRows, writeHistory } from "../apps/server/src/storage/postgres/decision-history";
import { storedQuestion } from "../apps/server/src/testing/plan";
import { createChannel, databaseUrl, seedChannel, titleChannel } from "./database";

import type { TestRepository } from "./database";

export type SeededCard = {
	header: string;
	prompt: string;
	options: string[];
	/** How it stands: open, or settled one way or another. */
	status: "open" | "answered" | "discarded" | "expired" | "cancelled";
	/** The option chosen, by its index, for an answered card. */
	chosen?: number;
	/** When it was asked, in Unix seconds. */
	askedAt: number;
	/** Who settled it, and when, in Unix seconds. */
	resolver?: string;
	settledAt?: number;
};

export type SeededDocument = {
	id: string;
	title: string;
	path: string;
	cards: Array<SeededCard & { id: string; question: string; optionIds: string[] }>;
};

function card(seeded: SeededDocument["cards"][number]): string | undefined {
	if (seeded.status === "cancelled") return undefined;
	let options = seeded.options.map((label, index) =>
		`<Option id="${seeded.optionIds[index]}" label="${label}" />`
	);
	let answer = seeded.status === "answered"
		? [
			`<Answer value="${seeded.options[seeded.chosen ?? 0]}" choices="${
				seeded.optionIds[seeded.chosen ?? 0]
			}" />`,
		]
		: [];
	let status = seeded.status === "answered"
		? ` by="${seeded.resolver}" status="decided"`
		: seeded.status === "open"
		? ""
		: ` by="${seeded.resolver ?? "chopin"}" status="${seeded.status}"`;
	return [
		`<Questionnaire id="${seeded.id}"${status}>`,
		`<Question id="${seeded.question}" header="${seeded.header}" prompt="${seeded.prompt}" multiple="false">`,
		...options,
		...answer,
		"</Question>",
		"</Questionnaire>",
	].join("\n");
}

function record(seeded: SeededDocument["cards"][number]) {
	let definition = {
		questions: [{
			id: seeded.question,
			header: seeded.header,
			question: seeded.prompt,
			multiple: false,
			options: seeded.options.map((label, index) => ({
				id: seeded.optionIds[index]!,
				label,
				description: "",
			})),
		}],
	};
	let chosen = seeded.optionIds[seeded.chosen ?? 0]!;
	let settled = seeded.status !== "open";
	return {
		definition,
		record: {
			id: seeded.id,
			definition,
			status: seeded.status,
			origin: "planner",
			askedAt: seeded.askedAt,
			history: [],
			optionOrigins: {},
			editors: [],
			...(seeded.status === "answered"
				? {
					answers: { [seeded.question]: seeded.options[seeded.chosen ?? 0] },
					choices: [chosen],
					owner: seeded.resolver,
					decidedAt: seeded.settledAt,
				}
				: {}),
			...(settled && seeded.resolver ? { resolver: seeded.resolver } : {}),
			...(settled && seeded.settledAt ? { at: seeded.settledAt } : {}),
		},
	};
}

/**
 * A document of `repository` titled `title`, holding `cards` in order, with its decision
 * summaries written as a commit writes them.
 */
export async function seedDecisionDocument(
	port: number,
	repository: TestRepository,
	title: string,
	cards: readonly SeededCard[],
): Promise<SeededDocument> {
	let id = crypto.randomUUID();
	await createChannel(port, id, repository);
	await titleChannel(port, id, title);
	let seeded = cards.map(value => ({
		...value,
		id: ulid(),
		question: ulid(),
		optionIds: value.options.map(() => ulid()),
	}));
	let blocks = seeded.flatMap(value => card(value) ?? []);
	let records = seeded.map(record);
	let source = withDocumentTitle(`Decisions for ${title}.\n\n${blocks.join("\n\n")}\n`, title);
	await seedChannel(port, id, source, {
		revision: 1,
		questions: records.map(value => value.record),
		openQuestions: seeded.flatMap((value, index) =>
			value.status === "open"
				? [{
					definition: records[index]!.definition,
					id: value.id,
					model: storedQuestion(records[index]!.definition as never),
					revision: 0,
					widget: value.id,
				}]
				: []
		),
	});
	let database = new SQL(databaseUrl(port));
	try {
		await database.begin(async transaction => {
			let [snapshot] = await transaction<{ sidecar: unknown }[]>`
				SELECT sidecar FROM channel_snapshots WHERE channel_id = ${id}
			`;
			let sidecar = typeof snapshot!.sidecar === "string"
				? JSON.parse(snapshot!.sidecar) as unknown
				: snapshot!.sidecar;
			await transaction`
				UPDATE channel_state
				SET
					sidecar = ${JSON.stringify(sidecar)}::jsonb,
					unanswered_decisions = ${sidecarUnansweredDecisions(sidecar)},
					open_cards = ${JSON.stringify(sidecarOpenCards(sidecar))}::text::jsonb,
					open_cards_revision = 0,
					history_revision = 0
				WHERE channel_id = ${id}
			`;
			await writeHistory(transaction, id, historyRows(sidecar));
		});
	} finally {
		await database.close();
	}
	return {
		id,
		title,
		path: `/documents/${repository.owner}/${repository.name}/test-${id.slice(0, 8)}`,
		cards: seeded,
	};
}
