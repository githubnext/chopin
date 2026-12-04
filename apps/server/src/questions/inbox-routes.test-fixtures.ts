/** The Decisions inbox's routes under test, over memory or PostgreSQL storage. */

import { Admission } from "../auth/admission";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { GitHubError } from "../github/client";
import { Router } from "../http/router";
import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { registerDecisionInboxRoutes } from "./inbox-routes";

import type { HostedAuth } from "../auth/routes";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import type { JsonValue } from "../storage/model";
import type { StorageAdapter } from "../storage/port";
import type { InboxAnswerInput, InboxAnswerOutcome } from "./inbox-routes";
import type { InboxCardState, PastCardState } from "./inbox-card";

export const NOW = new Date("2026-08-21T12:00:00.000Z");
export const ORIGIN = "https://chopin.test";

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
	async teamMembership() {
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

export function repository(
	id: string,
	name: string,
	access: "pull" | "push" = "push",
): Repository {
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

/**
 * The inbox's routes over a storage (memory unless one is given), with a signed-in person, a GitHub
 * that answers from `repositories`, and helpers to add projects and documents.
 */
export async function setup(storage: StorageAdapter = new MemoryStorage()) {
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
	let lease = await testLease(storage);
	let answers: InboxAnswerInput[] = [];
	let reads: Array<[string, string]> = [];
	let answer = saved;
	let card: InboxCardState | undefined;
	let past: PastCardState | undefined;
	let pastReads: Array<[string, string]> = [];
	let router = new Router();
	registerDecisionInboxRoutes(router, auth, {
		readCard: async (channelId, cardId) => {
			reads.push([channelId, cardId]);
			return card;
		},
		readPast: async (channelId, cardId) => {
			pastReads.push([channelId, cardId]);
			return past;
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
		pastReads,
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
		setPast(next: PastCardState | undefined) {
			past = next;
		},
	};
}

/** A list cursor as the routes encode it. */
export function listCursor(askedAt: number, cardId: string, channelId: string): string {
	return Buffer.from(JSON.stringify({ v: 1, a: askedAt, c: cardId, d: channelId })).toString(
		"base64url",
	);
}

/**
 * What the routes answer to a search or cursor holding a NUL, which no stored text holds and
 * PostgreSQL's text refuses, and to the same without it: path to status.
 */
export async function nulAnswers(context: Awaited<ReturnType<typeof setup>>) {
	let document = "00000000-0000-4000-8000-000000000000";
	let paths = [
		`/api/decisions/history?q=${encodeURIComponent("yes\0no")}`,
		`/api/decisions/history?q=${encodeURIComponent("\0")}`,
		`/api/decisions/history?q=yes&cursor=${listCursor(1, "a\0b", document)}`,
		`/api/decisions?cursor=${listCursor(1, "a\0b", document)}`,
		`/api/decisions/history?cursor=${listCursor(1, "a\0b", document)}`,
		"/api/decisions/history?q=yes",
		`/api/decisions/history?q=yes&cursor=${listCursor(1, "ab", document)}`,
		`/api/decisions?cursor=${listCursor(1, "ab", document)}`,
		`/api/decisions/history?cursor=${listCursor(1, "ab", document)}`,
	];
	let answers: Record<string, number | undefined> = {};
	for (let path of paths) answers[path] = (await context.send(path))?.status;
	return answers;
}
