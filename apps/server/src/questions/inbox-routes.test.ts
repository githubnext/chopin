import { describe, expect, it } from "bun:test";

import { Admission } from "../auth/admission";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { GitHubError } from "../github/client";
import { Router } from "../http/router";
import { MemoryStorage } from "../storage/memory/adapter";
import { registerDecisionInboxRoutes } from "./inbox-routes";

import type {
	DecisionHistoryPage,
	DecisionInboxDocument,
	DecisionInboxPage,
} from "@chopin/protocol/decision-inbox";
import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import type { JsonValue, Lease } from "../storage/model";
import type { InboxAnswerInput, InboxAnswerOutcome } from "./inbox-routes";
import type { InboxCardState } from "./inbox-card";

const NOW = new Date("2026-08-21T12:00:00.000Z");
const ORIGIN = "https://chopin.test";

class FakeGitHub implements GitHub {
	repositories = new Map<string, Repository | GitHubError>();
	authorize(): string {
		return "https://github.test/authorize";
	}
	async exchange(): Promise<GitHubTokenGrant> {
		return grant();
	}
	async refresh(): Promise<GitHubTokenGrant> {
		return grant();
	}
	async user(): Promise<GitHubUser> {
		return { id: "U_octocat", login: "octocat", avatarUrl: "avatar" };
	}
	async organizationMembership() {
		return undefined;
	}
	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}
	async installationRepositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}
	async repository(): Promise<Repository> {
		throw new Error("not used");
	}
	accesses: string[] = [];
	async repositoryAccess(_token: string, owner: string, name: string) {
		this.accesses.push(`${owner}/${name}`);
		let found = this.repositories.get(`${owner}/${name}`);
		if (found instanceof GitHubError) throw found;
		return found;
	}
	invalidate(): void {}
}

function grant(): GitHubTokenGrant {
	return {
		accessToken: "ghu_user",
		accessExpiresIn: 28_800,
		refreshToken: "ghr_user",
		refreshExpiresIn: 15_897_600,
	};
}

function repository(id: string, name: string, access: "pull" | "push" = "push"): Repository {
	return {
		id,
		owner: "octo-org",
		ownerAvatarUrl: "https://avatars.test/octo-org.png",
		name,
		fullName: `octo-org/${name}`,
		private: true,
		url: `https://github.test/octo-org/${name}`,
		defaultBranch: "main",
		permissions: { pull: true, push: access === "push", admin: false },
	};
}

type Card = { id: string; askedAt?: number; status?: string; history?: number; answer?: string };

function definition(id: string): JsonValue {
	return {
		questions: [{
			id: `${id}-q`,
			header: `${id} header`,
			question: `What about ${id}?`,
			multiple: false,
			options: [{ id: `${id}-o`, label: "Option", description: "" }],
		}],
	};
}

function sidecar(...cards: Card[]): JsonValue {
	return {
		questions: cards.map(card => ({
			id: card.id,
			status: card.status ?? "open",
			origin: "planner",
			...(card.askedAt !== undefined ? { askedAt: card.askedAt } : {}),
			...(card.answer !== undefined ? { answers: { [`${card.id}-q`]: card.answer } } : {}),
			history: Array.from({ length: card.history ?? 0 }, () => ({
				choices: [],
				owner: "ana",
				at: 1,
			})),
			definition: definition(card.id),
		})),
		openQuestions: cards.map(card => ({
			id: card.id,
			definition: definition(card.id),
			model: [],
			revision: 0,
		})),
	};
}

async function saved(input: InboxAnswerInput): Promise<InboxAnswerOutcome> {
	return {
		ok: true,
		decisionId: input.cardId,
		resolver: input.resolver,
		answers: { [`${input.cardId}-q`]: "Option" },
		channelRevision: 9,
	};
}

async function setup() {
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_octocat", login: "octocat", avatarUrl: "avatar", now: NOW });
	let sessions = new Sessions(storage, true, () => NOW);
	let issued = await sessions.issue("U_octocat", grant());
	let github = new FakeGitHub();
	let config = {
		origin: ORIGIN,
		appSlug: "chopin-test",
		clientId: "client-id",
		clientSecret: "client-secret",
		encryptionKey: new Uint8Array(32).fill(4),
	};
	let auth: HostedAuth = {
		config,
		storage,
		github,
		admission: new Admission(config, github, () => NOW.getTime()),
		sessions,
		clock: () => NOW,
		machines: new Machines(storage, () => NOW, { origin: ORIGIN, clientId: "test" }),
		pairings: {},
	};
	let lease = (await storage.leases.acquire("writer", "instance", 60_000)) as Lease;
	let answers: InboxAnswerInput[] = [];
	let reads: Array<[string, string]> = [];
	let answer = saved;
	let card: InboxCardState | undefined;
	let router = new Router();
	registerDecisionInboxRoutes(router, auth, {
		readCard: async (channelId, cardId) => {
			reads.push([channelId, cardId]);
			return card;
		},
		answer: input => {
			answers.push(input);
			return answer(input);
		},
	});
	let revisions = new Map<string, number>();
	let document = async (input: {
		repositoryId: string;
		name: string;
		title: string;
		cards: Card[];
		parent?: string;
	}) => {
		let created = await storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: input.repositoryId,
			repositoryOwner: "octo-org",
			repositoryName: input.name,
			title: input.title,
			createdBy: "U_octocat",
			...(input.parent ? { parentChannelId: input.parent } : {}),
			now: NOW,
		});
		let result = await storage.collaboration.commit({
			channelId: created.id,
			lease,
			expectedRevision: revisions.get(created.id) ?? 0,
			operationId: crypto.randomUUID(),
			epoch: "epoch",
			sidecar: sidecar(...input.cards),
			events: [],
			now: NOW,
		});
		revisions.set(created.id, result.revision);
		return { ...created, revision: result.revision };
	};
	let project = async (repositoryId: string, name: string) =>
		storage.navigation.addProject({
			userId: "U_octocat",
			repositoryId,
			repositoryOwner: "octo-org",
			repositoryName: name,
			now: NOW,
		});
	let send = (path: string, init: RequestInit = {}) => {
		let headers = new Headers(init.headers);
		headers.set("cookie", issued.cookie.split(";", 1)[0]!);
		return router.handle(new Request(`${ORIGIN}${path}`, { ...init, headers }));
	};
	let post = (path: string, body: unknown, origin = ORIGIN) =>
		send(path, {
			method: "POST",
			headers: { origin, "content-type": "application/json" },
			body: JSON.stringify(body),
		});
	return {
		router,
		storage,
		github,
		lease,
		answers,
		reads,
		document,
		project,
		send,
		post,
		setAnswer(next: typeof answer) {
			answer = next;
		},
		setCard(next: InboxCardState | undefined) {
			card = next;
		},
	};
}

/** Sidebar projects: one the person can push to, one they can only read, and their documents. */
async function sidebar() {
	let context = await setup();
	await context.project("R_push", "push");
	await context.project("R_read", "read");
	context.github.repositories.set("octo-org/push", repository("R_push", "push"));
	context.github.repositories.set("octo-org/read", repository("R_read", "read", "pull"));
	let root = await context.document({
		repositoryId: "R_push",
		name: "push",
		title: "Root",
		cards: [{ id: "c-old", askedAt: 100 }, { id: "c-legacy" }],
	});
	let child = await context.document({
		repositoryId: "R_push",
		name: "push",
		title: "Child",
		parent: root.id,
		cards: [{ id: "k-new", askedAt: 300 }],
	});
	let readOnly = await context.document({
		repositoryId: "R_read",
		name: "read",
		title: "Read only",
		cards: [{ id: "r-mid", askedAt: 200, status: "reopened", history: 1 }],
	});
	return { ...context, root, child, readOnly };
}

async function page(response: Response | undefined): Promise<DecisionInboxPage> {
	expect(response?.status).toBe(200);
	return await response!.json() as DecisionInboxPage;
}

describe("decisions inbox routes", () => {
	it("requires a signed-in person", async () => {
		let context = await setup();
		for (
			let request of [
				new Request(`${ORIGIN}/api/decisions`),
				new Request(`${ORIGIN}/api/decisions/00000000-0000-4000-8000-000000000000/card`),
				new Request(`${ORIGIN}/api/decisions/history?q=what`),
				new Request(`${ORIGIN}/api/decisions/seen`, {
					method: "POST",
					headers: { origin: ORIGIN },
					body: JSON.stringify({ cards: [] }),
				}),
			]
		) {
			expect((await context.router.handle(request))?.status).toBe(401);
		}
	});

	it("lists open cards of the sidebar's readable projects, newest asked first", async () => {
		let context = await sidebar();
		await context.project("R_denied", "denied");
		context.github.repositories.set("octo-org/denied", repository("R_other", "denied"));
		await context.project("R_down", "down");
		context.github.repositories.set("octo-org/down", new GitHubError("rate limited", 429));
		await context.document({
			repositoryId: "R_denied",
			name: "denied",
			title: "Denied",
			cards: [{ id: "x-denied", askedAt: 900 }],
		});
		await context.document({
			repositoryId: "R_elsewhere",
			name: "elsewhere",
			title: "Not in the sidebar",
			cards: [{ id: "x-elsewhere", askedAt: 900 }],
		});
		context.github.repositories.set("octo-org/elsewhere", repository("R_elsewhere", "elsewhere"));
		let archived = await context.document({
			repositoryId: "R_push",
			name: "push",
			title: "Archived",
			cards: [{ id: "x-archived", askedAt: 900 }],
		});
		await context.storage.channels.archive({ id: archived.id, now: NOW, lease: context.lease });

		let listed = await page(await context.send("/api/decisions"));
		expect(listed.cards.map(card => `${card.documentTitle}/${card.id}`)).toEqual([
			"Child/k-new",
			"Read only/r-mid",
			"Root/c-old",
			"Root/c-legacy",
		]);
		expect(listed.total).toBe(4);
		expect(listed.next).toBeUndefined();
		expect(listed.unavailable).toEqual(["R_down"]);
		expect(listed.refused).toEqual(["R_denied"]);

		let [child, reopened, , legacy] = listed.cards;
		expect(child).toEqual({
			id: "k-new",
			generation: 1,
			channelId: context.child.id,
			channelRevision: context.child.revision,
			documentTitle: "Child",
			path: `/documents/octo-org/push/${context.root.slug}/children/${context.child.slug}`,
			parent: { channelId: context.root.id, title: "Root" },
			repositoryId: "R_push",
			repositoryOwner: "octo-org",
			repositoryName: "push",
			projectPosition: 0,
			title: "k-new header",
			prompt: "What about k-new?",
			questions: 1,
			unanswered: 1,
			status: "open",
			askedAt: new Date(300_000).toISOString(),
			origin: "planner",
			draft: false,
			canAnswer: true,
			seen: false,
		});
		expect(reopened).toMatchObject({
			path: `/documents/octo-org/read/${context.readOnly.slug}`,
			projectPosition: 1,
			status: "reopened",
			generation: 2,
			canAnswer: false,
		});
		expect(legacy).not.toHaveProperty("askedAt");
	});

	it("pages a long inbox with a cursor, counting every card in each page", async () => {
		let context = await setup();
		await context.project("R_push", "push");
		context.github.repositories.set("octo-org/push", repository("R_push", "push"));
		let cards = Array.from({ length: 501 }, (_, index) => ({
			id: `card-${String(index).padStart(3, "0")}`,
			askedAt: 1_000 + Math.floor(index / 2),
		}));
		await context.document({ repositoryId: "R_push", name: "push", title: "Many", cards });

		let first = await page(await context.send("/api/decisions"));
		expect(first.cards).toHaveLength(500);
		expect(first.total).toBe(501);
		expect(first.cards[0]?.id).toBe("card-500");
		expect(first.next).toBeString();
		let second = await page(
			await context.send(`/api/decisions?cursor=${encodeURIComponent(first.next!)}`),
		);
		expect(second).toMatchObject({ total: 501, cards: [{ id: "card-000" }] });
		expect(second.next).toBeUndefined();

		expect((await context.send("/api/decisions?cursor=nope!"))?.status).toBe(400);
		expect((await context.send(`/api/decisions?cursor=${first.next}&channel=x`))?.status).toBe(400);
	});

	it("finds settled decisions of the sidebar's readable projects only, each with its status", async () => {
		let context = await sidebar();
		let settled = await context.document({
			repositoryId: "R_push",
			name: "push",
			title: "Settled",
			cards: [
				{ id: "s-answered", askedAt: 500, status: "answered", answer: "Weekly releases" },
				{ id: "s-discarded", askedAt: 400, status: "discarded" },
				{ id: "s-cancelled", status: "cancelled" },
				{ id: "s-open", askedAt: 900 },
			],
		});
		let settledChild = await context.document({
			repositoryId: "R_push",
			name: "push",
			title: "Settled child",
			parent: context.root.id,
			cards: [{ id: "k-expired", askedAt: 450, status: "expired" }],
		});
		await context.document({
			repositoryId: "R_read",
			name: "read",
			title: "Read only, settled",
			cards: [{ id: "r-answered", askedAt: 300, status: "answered", answer: "Monthly" }],
		});
		await context.project("R_denied", "denied");
		context.github.repositories.set("octo-org/denied", repository("R_other", "denied"));
		await context.project("R_down", "down");
		context.github.repositories.set("octo-org/down", new GitHubError("rate limited", 429));
		for (let [repositoryId, name] of [["R_denied", "denied"], ["R_down", "down"]]) {
			await context.document({
				repositoryId: repositoryId!,
				name: name!,
				title: `Hidden ${name}`,
				cards: [{ id: `x-${name}`, askedAt: 900, status: "answered", answer: "Weekly" }],
			});
		}
		await context.document({
			repositoryId: "R_elsewhere",
			name: "elsewhere",
			title: "Not in the sidebar",
			cards: [{ id: "x-elsewhere", askedAt: 900, status: "answered", answer: "Weekly" }],
		});
		context.github.repositories.set("octo-org/elsewhere", repository("R_elsewhere", "elsewhere"));
		let archived = await context.document({
			repositoryId: "R_push",
			name: "push",
			title: "Archived",
			cards: [{ id: "x-archived", askedAt: 900, status: "answered", answer: "Weekly" }],
		});
		await context.storage.channels.archive({ id: archived.id, now: NOW, lease: context.lease });

		let search = async (q: string) => {
			let response = await context.send(`/api/decisions/history?q=${encodeURIComponent(q)}`);
			expect(response?.status).toBe(200);
			return await response!.json() as DecisionHistoryPage;
		};
		let all = await search("WHAT");
		expect(all.cards.map(card => `${card.documentTitle}/${card.id}`)).toEqual([
			"Settled/s-answered",
			"Settled child/k-expired",
			"Settled/s-discarded",
			"Read only, settled/r-answered",
			"Settled/s-cancelled",
		]);
		expect(all.next).toBeUndefined();
		expect(all.unavailable).toEqual(["R_down"]);
		expect(all.refused).toEqual(["R_denied"]);
		expect(all.cards[0]).toEqual({
			id: "s-answered",
			channelId: settled.id,
			documentTitle: "Settled",
			path: `/documents/octo-org/push/${settled.slug}`,
			repositoryId: "R_push",
			repositoryOwner: "octo-org",
			repositoryName: "push",
			title: "s-answered header",
			prompt: "What about s-answered?",
			questions: 1,
			status: "answered",
			answer: "Weekly releases",
			askedAt: new Date(500_000).toISOString(),
			origin: "planner",
		});
		expect(all.cards[1]).toMatchObject({
			status: "expired",
			path: `/documents/octo-org/push/${context.root.slug}/children/${settledChild.slug}`,
			parent: { channelId: context.root.id, title: "Root" },
		});
		expect(all.cards[1]).not.toHaveProperty("answer");
		expect(all.cards[4]).not.toHaveProperty("askedAt");

		// Every word, in the answer, the project and the document; only what GitHub lets them read.
		expect((await search("weekly")).cards.map(card => card.id)).toEqual(["s-answered"]);
		expect((await search("read monthly")).cards.map(card => card.id)).toEqual(["r-answered"]);
		expect((await search("weekly read")).cards).toEqual([]);

		// Once GitHub refuses a project, a search no longer reaches its decisions.
		context.github.repositories.set("octo-org/read", new GitHubError("Not Found", 404));
		let refused = await search("monthly");
		expect(refused.cards).toEqual([]);
		expect(refused.refused).toEqual(["R_read", "R_denied"]);
	});

	it("pages a search with a cursor, and refuses a search it cannot run", async () => {
		let context = await setup();
		await context.project("R_push", "push");
		context.github.repositories.set("octo-org/push", repository("R_push", "push"));
		let cards = Array.from({ length: 30 }, (_, index) => ({
			id: `card-${String(index).padStart(2, "0")}`,
			askedAt: 1_000 + Math.floor(index / 2),
			status: "answered",
			answer: "Yes",
		}));
		await context.document({ repositoryId: "R_push", name: "push", title: "Many", cards });
		let search = async (path: string) => {
			let response = await context.send(path);
			expect(response?.status).toBe(200);
			return await response!.json() as DecisionHistoryPage;
		};

		let first = await search("/api/decisions/history?q=yes");
		expect(first.cards).toHaveLength(25);
		expect(first.cards[0]?.id).toBe("card-29");
		expect(first.next).toBeString();
		let second = await search(
			`/api/decisions/history?q=yes&cursor=${encodeURIComponent(first.next!)}`,
		);
		expect(second.cards.map(card => card.id)).toEqual([
			"card-04",
			"card-03",
			"card-02",
			"card-01",
			"card-00",
		]);
		expect(second.next).toBeUndefined();

		for (
			let path of [
				"/api/decisions/history",
				"/api/decisions/history?q=",
				"/api/decisions/history?q=%20%20",
				`/api/decisions/history?q=${"a".repeat(201)}`,
				`/api/decisions/history?q=${Array.from({ length: 11 }, (_, i) => `w${i}`).join("+")}`,
				"/api/decisions/history?q=yes&q=no",
				"/api/decisions/history?q=yes&cursor=nope!",
			]
		) {
			expect({ path, status: (await context.send(path))?.status }).toEqual({ path, status: 400 });
		}
	});

	it("reads one document's cards, and none of a document it does not list", async () => {
		let context = await sidebar();
		context.github.accesses = [];
		let response = await context.send(`/api/decisions?channel=${context.root.id}`);
		let document = await response!.json() as DecisionInboxDocument;
		expect(document.channelRevision).toBe(context.root.revision);
		expect(document.cards.map(card => card.id)).toEqual(["c-old", "c-legacy"]);
		// This read follows every change to the document, so it asks about its repository alone.
		expect(context.github.accesses).toEqual(["octo-org/push"]);

		// GitHub not answering is no reason to drop a document's cards.
		context.github.repositories.set("octo-org/push", new GitHubError("unavailable", 503));
		expect((await context.send(`/api/decisions?channel=${context.root.id}`))?.status).toBe(503);
		context.github.repositories.set("octo-org/push", repository("R_push", "push"));

		await context.storage.channels.archive({ id: context.root.id, now: NOW, lease: context.lease });
		for (let id of [context.root.id, context.child.id]) {
			expect(await (await context.send(`/api/decisions?channel=${id}`))!.json()).toEqual({
				channelId: id,
				channelRevision: id === context.root.id ? context.root.revision : context.child.revision,
				cards: [],
			});
		}

		let elsewhere = await context.document({
			repositoryId: "R_elsewhere",
			name: "elsewhere",
			title: "Not in the sidebar",
			cards: [{ id: "x", askedAt: 1 }],
		});
		context.github.repositories.set("octo-org/elsewhere", repository("R_elsewhere", "elsewhere"));
		for (let id of [elsewhere.id, crypto.randomUUID(), "not-a-channel"]) {
			expect(await (await context.send(`/api/decisions?channel=${id}`))!.json()).toEqual({
				channelId: id,
				cards: [],
			});
		}
	});

	it("shows one open card read from its document, and nothing once it is not listed", async () => {
		let context = await sidebar();
		context.setCard({
			value: { id: "c-old", status: "open", questions: [] },
			definition: { questions: [] },
			model: [1, 2, 3],
			revision: 4,
			draft: true,
			meta: {
				status: "open",
				origin: "planner",
				involved: [],
				history: [],
				optionOrigins: {},
				refining: false,
				hasProse: false,
				proseOrphaned: false,
			},
		});
		let response = await context.send(`/api/decisions/${context.root.id}/c-old`);
		expect(response?.status).toBe(200);
		expect(await response!.json()).toMatchObject({
			card: { id: "c-old", channelId: context.root.id, revision: 4, draft: true },
			value: { id: "c-old" },
			model: [1, 2, 3],
			meta: { status: "open" },
		});
		expect(context.reads).toEqual([[context.root.id, "c-old"]]);

		context.setCard(undefined);
		expect((await context.send(`/api/decisions/${context.root.id}/c-old`))?.status).toBe(404);
		expect((await context.send(`/api/decisions/${context.root.id}/missing`))?.status).toBe(404);
		context.github.repositories.set("octo-org/push", repository("R_moved", "push"));
		expect((await context.send(`/api/decisions/${context.root.id}/c-old`))?.status).toBe(404);
		expect(context.reads).toHaveLength(2);
	});

	it("answers through the document's own path for someone who can push", async () => {
		let context = await sidebar();
		let body = { revision: 0, answers: { "c-old-q": { optionIds: ["c-old-o"] } } };
		let path = `/api/decisions/${context.root.id}/c-old/answer`;

		expect((await context.post(path, body, "https://elsewhere.test"))?.status).toBe(403);
		expect((await context.post(path, { answers: body.answers }))?.status).toBe(400);
		expect((await context.post(path, { ...body, answers: { q: { optionIds: [1] } } }))?.status)
			.toBe(400);
		expect((await context.post(path, { ...body, answers: { q: { choice: "a" } } }))?.status)
			.toBe(400);
		expect(context.answers).toEqual([]);

		let answered = await context.post(path, body);
		expect(answered?.status).toBe(200);
		expect(await answered!.json()).toEqual({
			ok: true,
			id: "c-old",
			resolver: "octocat",
			answers: { "c-old-q": "Option" },
			channelRevision: 9,
		});
		expect(context.answers).toEqual([{
			channelId: context.root.id,
			cardId: "c-old",
			revision: 0,
			answers: { "c-old-q": { optionIds: ["c-old-o"] } },
			resolver: "octocat",
			// The work the answer starts runs with this sign-in, as after a Save in the document.
			userId: "U_octocat",
			sessionId: expect.any(String),
			repository: { id: "R_push", owner: "octo-org", name: "push", defaultBranch: "main" },
		}]);

		context.setAnswer(async () => ({ ok: false, code: "stale", currentRevision: 3 }));
		let stale = await context.post(path, body);
		expect(stale?.status).toBe(409);
		expect(await stale!.json()).toEqual({ ok: false, code: "stale", currentRevision: 3 });
		context.setAnswer(async () => ({ ok: false, code: "invalid-answer", message: "No." }));
		expect((await context.post(path, body))?.status).toBe(400);
	});

	it("refuses an answer without push access, read access or a listed document", async () => {
		let context = await sidebar();
		let body = { revision: 0, answers: { "r-mid-q": { optionIds: ["r-mid-o"] } } };
		let readOnly = await context.post(`/api/decisions/${context.readOnly.id}/r-mid/answer`, body);
		expect(readOnly?.status).toBe(403);

		context.github.repositories.delete("octo-org/push");
		let unreadable = await context.post(`/api/decisions/${context.root.id}/c-old/answer`, body);
		expect(unreadable?.status).toBe(404);
		context.github.repositories.set("octo-org/push", repository("R_push", "push"));

		await context.storage.channels.archive({ id: context.root.id, now: NOW, lease: context.lease });
		for (let [id, card] of [[context.root.id, "c-old"], [context.child.id, "k-new"]] as const) {
			let refused = await context.post(`/api/decisions/${id}/${card}/answer`, body);
			expect(refused?.status).toBe(409);
			expect(await refused!.json()).toEqual({ ok: false, code: "document-unavailable" });
		}
		expect(context.answers).toEqual([]);
	});

	it("keeps what the person has seen, per generation", async () => {
		let context = await sidebar();
		let hidden = await context.document({
			repositoryId: "R_hidden",
			name: "hidden",
			title: "Hidden",
			cards: [{ id: "h-card", askedAt: 50 }],
		});
		let seen = await context.post("/api/decisions/seen", {
			cards: [
				{ channelId: context.root.id, id: "c-old", generation: 1 },
				{ channelId: context.readOnly.id, id: "r-mid", generation: 1 },
				// None of these is kept: a card of a document the person can't read, a document that
				// isn't there, a card that isn't open, and a generation the card hasn't reached.
				{ channelId: hidden.id, id: "h-card", generation: 1 },
				{ channelId: crypto.randomUUID(), id: "c-old", generation: 1 },
				{ channelId: context.root.id, id: "c-gone", generation: 1 },
				{ channelId: context.root.id, id: "c-legacy", generation: 5 },
			],
		});
		expect(seen?.status).toBe(204);
		let listed = await page(await context.send("/api/decisions"));
		expect(Object.fromEntries(listed.cards.map(card => [card.id, card.seen]))).toEqual({
			"k-new": false,
			"r-mid": false,
			"c-old": true,
			"c-legacy": false,
		});
		// Once the hidden document is readable and in the sidebar, its card is still unseen.
		await context.project("R_hidden", "hidden");
		context.github.repositories.set("octo-org/hidden", repository("R_hidden", "hidden"));
		let again = await page(await context.send("/api/decisions"));
		expect(again.cards.find(card => card.id === "h-card")?.seen).toBe(false);
		expect((await context.post("/api/decisions/seen", { cards: [{ id: "c-old" }] }))?.status)
			.toBe(400);
		expect(
			(await context.post("/api/decisions/seen", {
				cards: Array.from({ length: 101 }, () => ({
					channelId: context.root.id,
					id: "c-old",
					generation: 1,
				})),
			}))?.status,
		).toBe(400);
		expect(
			(await context.post("/api/decisions/seen", { cards: [] }, "https://elsewhere.test"))?.status,
		).toBe(403);
	});
});
