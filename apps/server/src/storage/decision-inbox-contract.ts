import { describe, expect, test } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";

import type { StorageFactory } from "./contract-support";
import type { DecisionHistoryRow, DecisionInboxRow, JsonValue, Lease } from "./model";
import type { StorageAdapter } from "./port";

const AT = new Date("2026-01-02T03:04:05.000Z");

type Card = {
	id: string;
	status: string;
	askedAt?: number;
	questions?: string[];
	answers?: { [question: string]: string };
	history?: number;
	origin?: string;
	askedBy?: string;
};

function record(card: Card): JsonValue {
	let questions = card.questions ?? [`${card.id}-q`];
	return {
		id: card.id,
		status: card.status,
		origin: card.origin ?? "planner",
		...(card.askedAt !== undefined ? { askedAt: card.askedAt } : {}),
		...(card.askedBy ? { askedBy: card.askedBy } : {}),
		...(card.answers ? { answers: card.answers } : {}),
		history: Array.from({ length: card.history ?? 0 }, () => ({
			choices: [],
			owner: "ana",
			at: 1,
		})),
		definition: {
			questions: questions.map(question => ({
				id: question,
				header: `${question} header`,
				question: `What about ${question}?`,
				multiple: false,
				options: [],
			})),
		},
	};
}

function sidecar(...cards: Card[]): JsonValue {
	return {
		questions: cards.map(record),
		openQuestions: cards.map(card => ({
			id: card.id,
			definition: (record(card) as { definition: JsonValue }).definition,
			model: [],
			revision: 0,
		})),
	};
}

function keys(rows: Array<DecisionInboxRow | DecisionHistoryRow>): string[] {
	return rows.map(row => `${row.channel.title}/${row.card.id}`);
}

async function fixture(storage: StorageAdapter) {
	let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
	let revisions = new Map<string, number>();
	let commit = async (channel: string, value: JsonValue) => {
		let result = await storage.collaboration.commit({
			channelId: channel,
			lease,
			expectedRevision: revisions.get(channel) ?? 0,
			operationId: id("inbox"),
			epoch: "epoch-inbox",
			sidecar: value,
			events: [],
			now: AT,
		});
		revisions.set(channel, result.revision);
		return result.revision;
	};
	let channel = async (title: string, parentChannelId?: string, repository = repositoryId) =>
		(await storage.channels.create({
			id: id("inbox-channel"),
			repositoryId: repository,
			repositoryOwner: "octo-org",
			repositoryName: "score",
			title,
			createdBy: userId,
			...(parentChannelId ? { parentChannelId } : {}),
			now: AT,
		})).id;
	return { userId, channelId, repositoryId, lease, commit, channel };
}

async function archive(storage: StorageAdapter, channelId: string, lease?: Lease) {
	await storage.channels.archive({
		id: channelId,
		now: AT,
		lease: lease ?? await testLease(storage),
	});
}

export function decisionInboxContract(name: string, factory: StorageFactory) {
	describe(`${name} decisions inbox`, () => {
		test("lists the open cards of listed documents, newest asked first, in pages", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, commit, channel } = await fixture(storage);
				await commit(
					channelId,
					sidecar(
						{ id: "c-old", status: "open", askedAt: 100 },
						{ id: "c-new", status: "open", askedAt: 300, origin: "human", askedBy: "ana" },
						{
							id: "c-answered",
							status: "answered",
							askedAt: 400,
							answers: { "c-answered-q": "x" },
						},
						{ id: "c-legacy-a", status: "open" },
						{ id: "c-discarded", status: "discarded", askedAt: 500 },
					),
				);
				let child = await channel("Child", channelId);
				await commit(
					child,
					sidecar(
						{ id: "k-reopened", status: "reopened", askedAt: 200, history: 1 },
						{ id: "c-legacy-b", status: "open" },
						{
							id: "k-partly",
							status: "open",
							askedAt: 300,
							questions: ["one", "two"],
							answers: { one: "x" },
						},
					),
				);
				let archivedChild = await channel("Archived child", channelId);
				await commit(
					archivedChild,
					sidecar({ id: "x-archived-child", status: "open", askedAt: 900 }),
				);
				await archive(storage, archivedChild);
				let archivedParent = await channel("Archived parent");
				await commit(archivedParent, sidecar({ id: "x-archived", status: "open", askedAt: 900 }));
				let orphan = await channel("Child of archived", archivedParent);
				await commit(orphan, sidecar({ id: "x-orphan", status: "open", askedAt: 900 }));
				await archive(storage, archivedParent);
				let elsewhere = await channel("Elsewhere", undefined, id("repository"));
				await commit(elsewhere, sidecar({ id: "x-elsewhere", status: "open", askedAt: 900 }));

				let all = await storage.decisionInbox.page({
					userId,
					repositoryIds: [repositoryId],
					limit: 50,
				});
				expect(keys(all.cards)).toEqual([
					// The same second: the larger card id first.
					"Child/k-partly",
					"Release plan/c-new",
					"Child/k-reopened",
					"Release plan/c-old",
					"Child/c-legacy-b",
					"Release plan/c-legacy-a",
				]);
				expect(all.total).toBe(6);

				let partly = all.cards.find(row => row.card.id === "k-partly")!;
				expect(partly).toEqual({
					channel: {
						id: child,
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						parentChannelId: channelId,
						title: "Child",
						slug: partly.channel.slug,
						revision: 1,
					},
					parent: { id: channelId, title: "Release plan", slug: all.cards[1]!.channel.slug },
					card: {
						id: "k-partly",
						generation: 1,
						status: "open",
						title: "one header",
						prompt: "What about one?",
						questions: 2,
						unanswered: 1,
						askedAt: 300,
						origin: "planner",
						draft: false,
					},
					seen: false,
				});
				let reopened = all.cards.find(row => row.card.id === "k-reopened")!.card;
				expect({ status: reopened.status, generation: reopened.generation }).toEqual({
					status: "reopened",
					generation: 2,
				});
				expect(all.cards[1]!.card).toMatchObject({ origin: "human", askedBy: "ana" });

				let pages: string[] = [];
				let after: { askedAt: number; cardId: string; channelId: string } | undefined;
				while (true) {
					let page = await storage.decisionInbox.page({
						userId,
						repositoryIds: [repositoryId],
						limit: 4,
						...(after ? { after } : {}),
					});
					expect(page.total).toBe(6);
					pages.push(...keys(page.cards));
					let last = page.cards.at(-1);
					if (page.cards.length < 4 || !last) break;
					after = {
						askedAt: last.card.askedAt ?? -1,
						cardId: last.card.id,
						channelId: last.channel.id,
					};
				}
				expect(pages).toEqual(keys(all.cards));

				expect(
					await storage.decisionInbox.page({ userId, repositoryIds: [], limit: 50 }),
				).toEqual({ cards: [], total: 0 });
			} finally {
				await storage.close();
			}
		});

		test("reads one listed document's cards with its revision, and none it does not list", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, commit, channel } = await fixture(storage);
				let revision = await commit(
					channelId,
					sidecar(
						{ id: "first", status: "open", askedAt: 10 },
						{ id: "second", status: "open", askedAt: 20 },
						{ id: "settled", status: "cancelled", askedAt: 30 },
					),
				);
				let read = await storage.decisionInbox.document(userId, channelId, [repositoryId]);
				expect(read?.revision).toBe(revision);
				expect(read?.cards.map(row => row.card.id)).toEqual(["first", "second"]);

				let later = await commit(
					channelId,
					sidecar(
						{ id: "first", status: "answered", askedAt: 10, answers: { "first-q": "x" } },
						{ id: "second", status: "open", askedAt: 20 },
					),
				);
				expect(await storage.decisionInbox.document(userId, channelId, [repositoryId])).toEqual({
					revision: later,
					cards: [expect.objectContaining({ card: expect.objectContaining({ id: "second" }) })],
				});

				let quiet = await channel("Quiet");
				expect(await storage.decisionInbox.document(userId, quiet, [repositoryId])).toEqual({
					revision: 0,
					cards: [],
				});
				expect(await storage.decisionInbox.document(userId, channelId, [id("repository")]))
					.toBeUndefined();
				expect(await storage.decisionInbox.document(userId, id("missing"), [repositoryId]))
					.toBeUndefined();
				await archive(storage, channelId);
				expect(await storage.decisionInbox.document(userId, channelId, [repositoryId]))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("keeps the summary with every way a document's state is written", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await fixture(storage);
				let created = await storage.channels.create({
					id: id("inbox-initial"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Initial",
					createdBy: userId,
					now: AT,
					initial: {
						generation: id("generation"),
						epoch: "epoch-initial",
						source: "# Initial\n",
						sourceHash: "sha256:initial",
						document: new Uint8Array([1]),
						sidecar: sidecar({ id: "initial", status: "open", askedAt: 5 }),
					},
				});
				await storage.collaboration.replace({
					channelId,
					lease,
					expectedRevision: 0,
					operationId: id("inbox-replace"),
					generation: id("generation"),
					epoch: "epoch-replaced",
					source: "# Replaced\n",
					sourceHash: "sha256:replaced",
					document: new Uint8Array([2]),
					sidecar: sidecar({ id: "replaced", status: "open", askedAt: 6 }),
					now: AT,
				});
				let page = await storage.decisionInbox.page({
					userId,
					repositoryIds: [repositoryId],
					limit: 50,
				});
				expect(page.cards.map(row => [row.channel.id, row.card.id])).toEqual([
					[channelId, "replaced"],
					[created.id, "initial"],
				]);
			} finally {
				await storage.close();
			}
		});

		test("finds settled cards of listed documents holding every word, newest asked first, in pages", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, commit, channel } = await fixture(storage);
				await commit(
					channelId,
					sidecar(
						{ id: "open", status: "open", askedAt: 900 },
						{ id: "reopened", status: "reopened", askedAt: 900, history: 1 },
						{
							id: "a-store",
							status: "answered",
							askedAt: 100,
							answers: { "a-store-q": "PostgreSQL rows" },
						},
						{ id: "discarded", status: "discarded", askedAt: 300 },
						{ id: "cancelled", status: "cancelled", askedAt: 200 },
						{ id: "expired", status: "expired" },
						{
							id: "z-answered",
							status: "answered",
							askedAt: 300,
							questions: ["first", "second"],
							answers: { first: "Weekly", second: "Postgres" },
							origin: "human",
							askedBy: "ana",
						},
					),
				);
				let child = await channel("Child", channelId);
				await commit(
					child,
					sidecar({ id: "k-answered", status: "answered", askedAt: 300, answers: {} }),
				);
				let archivedChild = await channel("Archived child", channelId);
				await commit(archivedChild, sidecar({ id: "x-archived-child", status: "discarded" }));
				await archive(storage, archivedChild);
				let archivedParent = await channel("Archived parent");
				await commit(archivedParent, sidecar({ id: "x-archived", status: "discarded" }));
				let orphan = await channel("Child of archived", archivedParent);
				await commit(orphan, sidecar({ id: "x-orphan", status: "discarded" }));
				await archive(storage, archivedParent);
				let elsewhere = await channel("Elsewhere", undefined, id("repository"));
				await commit(elsewhere, sidecar({ id: "x-elsewhere", status: "discarded" }));

				let search = (words: string[], limit = 50, repositoryIds = [repositoryId]) =>
					storage.decisionInbox.history({ repositoryIds, words, limit });
				// Every prompt asks "What about…?": all the settled cards of searchable documents.
				let all = await search(["what"]);
				expect(keys(all)).toEqual([
					"Release plan/z-answered",
					"Child/k-answered",
					"Release plan/discarded",
					"Release plan/cancelled",
					"Release plan/a-store",
					"Release plan/expired",
				]);
				expect(all[0]).toEqual({
					channel: {
						id: channelId,
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title: "Release plan",
						slug: all[0]!.channel.slug,
						revision: 1,
					},
					card: {
						id: "z-answered",
						status: "answered",
						title: "first header",
						prompt: "What about first?",
						questions: 2,
						answer: "Weekly",
						askedAt: 300,
						origin: "human",
						askedBy: "ana",
					},
				});
				let inChild = all.find(row => row.card.id === "k-answered")!;
				expect(inChild.parent).toEqual({
					id: channelId,
					title: "Release plan",
					slug: all[0]!.channel.slug,
				});
				expect(inChild.card).not.toHaveProperty("answer");
				expect(all.find(row => row.card.id === "discarded")!.card).toMatchObject({
					status: "discarded",
					title: "discarded-q header",
				});

				// The first question's answer, any case; another question's answer is not searched.
				expect(keys(await search(["postgresql"]))).toEqual(["Release plan/a-store"]);
				expect(keys(await search(["postgres"]))).toEqual(["Release plan/a-store"]);
				// Every word, each in any field: a header, the project, the document, a child's parent.
				expect(keys(await search(["weekly", "score", "release"]))).toEqual([
					"Release plan/z-answered",
				]);
				expect(keys(await search(["k-answered-q", "release"]))).toEqual(["Child/k-answered"]);
				expect(keys(await search(["child"]))).toEqual(["Child/k-answered"]);
				expect(keys(await search(["weekly", "child"]))).toEqual([]);
				// No search reaches an open card, another repository, or what the inbox does not list.
				for (let word of ["open", "reopened", "x-", "elsewhere", "archived"]) {
					expect({ word, found: keys(await search([word])) }).toEqual({ word, found: [] });
				}
				expect(await search(["what"], 50, [])).toEqual([]);
				// No words lists every settled card the inbox lists a document for, as one every card
				// matches does.
				expect(keys(await search([]))).toEqual(keys(all));
				expect(await search([], 50, [])).toEqual([]);

				let pages: string[] = [];
				let after: { askedAt: number; cardId: string; channelId: string } | undefined;
				while (true) {
					let page = await storage.decisionInbox.history({
						repositoryIds: [repositoryId],
						words: ["what"],
						limit: 4,
						...(after ? { after } : {}),
					});
					pages.push(...keys(page));
					let last = page.at(-1);
					if (page.length < 4 || !last) break;
					after = {
						askedAt: last.card.askedAt ?? -1,
						cardId: last.card.id,
						channelId: last.channel.id,
					};
				}
				expect(pages).toEqual(keys(all));
			} finally {
				await storage.close();
			}
		});

		test("pages settled cards in one order, ties by card then document, whatever the page size", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, commit, channel } = await fixture(storage);
				let documents = [channelId, await channel("Second"), await channel("Third")];
				for (let document of documents) {
					await commit(
						document,
						sidecar(
							{ id: "same", status: "discarded", askedAt: 500 },
							{ id: "a", status: "expired", askedAt: 500 },
							{ id: "b", status: "cancelled", askedAt: 600 },
							{ id: "undated", status: "discarded" },
						),
					);
				}
				let words = ["what"];
				let search = (
					limit: number,
					after?: { askedAt: number; cardId: string; channelId: string },
				) =>
					storage.decisionInbox.history({
						repositoryIds: [repositoryId],
						words,
						limit,
						...(after ? { after } : {}),
					});
				let byDocument = [...documents].sort().toReversed();
				let order = (card: string) => byDocument.map(document => `${document}/${card}`);
				let all = (await search(50)).map(row => `${row.channel.id}/${row.card.id}`);
				// Newest asked first, then card id and document id, both descending; undated last.
				expect(all).toEqual([
					...order("b"),
					...order("same"),
					...order("a"),
					...order("undated"),
				]);
				// With a search and with none, as the inbox lists every settled card.
				for (let [limit, searched] of [[1, ["what"]], [2, []], [5, ["what"]], [5, []]] as const) {
					words = [...searched];
					let pages: string[] = [];
					let after: { askedAt: number; cardId: string; channelId: string } | undefined;
					while (true) {
						let page = await search(limit, after);
						pages.push(...page.map(row => `${row.channel.id}/${row.card.id}`));
						let last = page.at(-1);
						if (page.length < limit || !last) break;
						after = {
							askedAt: last.card.askedAt ?? -1,
							cardId: last.card.id,
							channelId: last.channel.id,
						};
					}
					expect({ limit, words, pages }).toEqual({ limit, words, pages: all });
				}
			} finally {
				await storage.close();
			}
		});

		test("keeps the settled cards with every way a document's state is written", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, commit } = await fixture(storage);
				let created = await storage.channels.create({
					id: id("history-initial"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Initial",
					createdBy: userId,
					now: AT,
					initial: {
						generation: id("generation"),
						epoch: "epoch-initial",
						source: "# Initial\n",
						sourceHash: "sha256:initial",
						document: new Uint8Array([1]),
						sidecar: sidecar({ id: "initial", status: "expired", askedAt: 5 }),
					},
				});
				let found = async () =>
					(await storage.decisionInbox.history({
						repositoryIds: [repositoryId],
						words: ["what"],
						limit: 50,
					})).map(row => [row.channel.id, row.card.id, row.card.status]);
				expect(await found()).toEqual([[created.id, "initial", "expired"]]);

				await commit(channelId, sidecar({ id: "card", status: "open", askedAt: 7 }));
				expect(await found()).toEqual([[created.id, "initial", "expired"]]);
				let answered = sidecar({
					id: "card",
					status: "answered",
					askedAt: 7,
					answers: { "card-q": "Yes" },
				});
				await commit(channelId, answered);
				expect(await found()).toEqual([
					[channelId, "card", "answered"],
					[created.id, "initial", "expired"],
				]);
				// A commit that leaves the sidecar as it was keeps what was found.
				let revision = await commit(channelId, answered);
				let unchanged = await storage.collaboration.commit({
					channelId,
					lease,
					expectedRevision: revision,
					operationId: id("history-update"),
					epoch: "epoch-inbox",
					update: new Uint8Array([3]),
					events: [],
					now: AT,
				});
				expect(unchanged.revision).toBe(revision + 1);
				expect(await found()).toEqual([
					[channelId, "card", "answered"],
					[created.id, "initial", "expired"],
				]);

				await storage.collaboration.replace({
					channelId,
					lease,
					expectedRevision: unchanged.revision,
					operationId: id("history-replace"),
					generation: id("generation"),
					epoch: "epoch-replaced",
					source: "# Replaced\n",
					sourceHash: "sha256:replaced",
					document: new Uint8Array([2]),
					sidecar: sidecar({ id: "card", status: "reopened", askedAt: 7, history: 1 }),
					now: AT,
				});
				// Reopened, it is open again and leaves the history.
				expect(await found()).toEqual([[created.id, "initial", "expired"]]);
			} finally {
				await storage.close();
			}
		});

		test("keeps what each person has seen, per generation of a card", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, commit } = await fixture(storage);
				let other = id("user");
				await storage.users.put({ id: other, login: "lee", avatarUrl: "", now: AT });
				await commit(channelId, sidecar({ id: "card", status: "open", askedAt: 1 }));
				let seen = async (user: string) =>
					(await storage.decisionInbox.page({
						userId: user,
						repositoryIds: [repositoryId],
						limit: 5,
					}))
						.cards.map(row => row.seen);

				await storage.decisionInbox.markSeen({
					userId,
					cards: [
						{ channelId, cardId: "card", generation: 1 },
						{ channelId: id("gone"), cardId: "card", generation: 1 },
					],
					now: AT,
				});
				expect(await seen(userId)).toEqual([true]);
				expect(await seen(other)).toEqual([false]);

				// Reopening raises the generation: the card is new to everyone again.
				await commit(
					channelId,
					sidecar({ id: "card", status: "reopened", askedAt: 1, history: 1 }),
				);
				expect(await seen(userId)).toEqual([false]);
				await storage.decisionInbox.markSeen({
					userId,
					cards: [{ channelId, cardId: "card", generation: 2 }],
					now: AT,
				});
				expect(await seen(userId)).toEqual([true]);
				// An older mark arriving late takes nothing back.
				await storage.decisionInbox.markSeen({
					userId,
					cards: [{ channelId, cardId: "card", generation: 1 }],
					now: AT,
				});
				expect(await seen(userId)).toEqual([true]);
			} finally {
				await storage.close();
			}
		});
	});
}
