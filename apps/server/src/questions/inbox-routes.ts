/**
 * The Decisions inbox's HTTP routes (`@chopin/protocol/decision-inbox`): every open decision card
 * across the documents of the projects in a person's sidebar, read and answered without opening
 * a document, and the settled ones of the same documents, to read. Each repository is checked
 * against GitHub on every request, as `/api/navigation` checks it; answering needs what saving in
 * the document needs.
 */

import {
	DECISION_HISTORY_PAGE,
	DECISION_INBOX_PAGE,
	DECISION_INBOX_SEEN_LIMIT,
} from "@chopin/protocol/decision-inbox";
import { childDocumentPath, documentPath } from "@chopin/protocol/document-url";
import { limits } from "@chopin/question";

import { ownOrigin } from "../auth/config";
import { isChannelId } from "../channels/id";
import { GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { searchWords } from "./decision-search";
import { retryLater } from "../http/unavailable";

import type {
	DecisionHistoryCard,
	DecisionHistoryDetail,
	DecisionHistoryPage,
	DecisionInboxAnswer,
	DecisionInboxAnswered,
	DecisionInboxAnswerValue,
	DecisionInboxCard,
	DecisionInboxDetail,
	DecisionInboxDocument,
	DecisionInboxPage,
	DecisionInboxRefusal,
} from "@chopin/protocol/decision-inbox";
import type { HostedRepository } from "../agent/repository";
import type { HostedAuth } from "../auth/routes";
import type { AuthenticatedSession } from "../auth/session";
import type { Repository } from "../github/client";
import type { Router } from "../http/router";
import type {
	ChannelRecord,
	DecisionHistoryRow,
	DecisionInboxCursor,
	DecisionInboxRow,
	UserProject,
} from "../storage/model";
import type { InboxCardState, PastCardState } from "./inbox-card";

const ID_LIMIT = 128;
const ANSWER_BODY_LIMIT = 256 * 1024;
const SEEN_BODY_LIMIT = 32 * 1024;

export type InboxAnswerInput = {
	channelId: string;
	cardId: string;
	revision: number;
	answers: { [questionId: string]: DecisionInboxAnswerValue };
	resolver: string;
	/** The answering person, and the browser session whose sign-in the work the answer starts uses. */
	userId: string;
	sessionId: string;
	repository: HostedRepository;
};

export type InboxAnswerOutcome =
	| Omit<DecisionInboxAnswered, "id"> & { decisionId: string }
	| DecisionInboxRefusal;

export type DecisionInboxOptions = {
	/** The card's full state, from its live room or from storage; nothing once it is not open. */
	readCard: (channelId: string, cardId: string) => Promise<InboxCardState | undefined>;
	/** A settled card, read as `readCard` reads an open one; nothing while it is open. */
	readPast: (channelId: string, cardId: string) => Promise<PastCardState | undefined>;
	/**
	 * Saves an answer through the document's own server-side path, fenced by `revision`, and hands
	 * it to the document's Planner as a Save in the document does. It joins no room.
	 */
	answer: (input: InboxAnswerInput) => Promise<InboxAnswerOutcome>;
};

type Readable = { project: UserProject; repository: Repository };

function json(value: unknown, status = 200, cookie?: string): Response {
	let headers = new Headers({
		"cache-control": "no-store",
		"content-type": "application/json; charset=utf-8",
		"x-content-type-options": "nosniff",
	});
	if (cookie) headers.append("set-cookie", cookie);
	return Response.json(value, { status, headers });
}

function failure(err: unknown, auth: HostedAuth): Response {
	if (err instanceof GitHubError) {
		if (err.status === 401) {
			return json({ error: "GitHub authorization expired" }, 401, auth.sessions.clearCookie());
		}
		return json({ error: err.message }, err.status);
	}
	if (err instanceof StorageError) {
		let status = err.failure === "missing"
			? 404
			: err.failure === "conflict"
			? 409
			: err.failure === "unavailable"
			? 503
			: 500;
		let response = json(
			{ error: status === 503 ? "storage is unavailable" : "decision storage failed" },
			status,
		);
		return status === 503 ? retryLater(response) : response;
	}
	console.error("chopin: a decisions inbox request failed -", err);
	return json({ error: "request failed" }, 500);
}

async function body(request: Request, limit: number): Promise<Record<string, unknown> | undefined> {
	let length = Number(request.headers.get("content-length") || "0");
	if (Number.isFinite(length) && length > limit) return undefined;
	let source = await request.text();
	if (new TextEncoder().encode(source).length > limit) return undefined;
	try {
		let value = JSON.parse(source) as unknown;
		return value && typeof value === "object" && !Array.isArray(value)
			? value as Record<string, unknown>
			: undefined;
	} catch {
		return undefined;
	}
}

/** A repository the person can read now, or why not. */
async function access(
	auth: HostedAuth,
	session: AuthenticatedSession,
	repository: { repositoryId: string; repositoryOwner: string; repositoryName: string },
): Promise<Repository | "denied" | "unavailable"> {
	try {
		let found = (await auth.sessions.use(
			session,
			token =>
				auth.github.repositoryAccess(token, repository.repositoryOwner, repository.repositoryName),
		)).value;
		return found?.id === repository.repositoryId && found.permissions.pull ? found : "denied";
	} catch (err) {
		if (err instanceof GitHubError && err.status === 401) throw err;
		if (err instanceof GitHubError && ![429, 502, 503].includes(err.status)) return "denied";
		return "unavailable";
	}
}

/** The person's sidebar projects they can read now, and those GitHub refused or did not answer. */
async function readable(
	auth: HostedAuth,
	session: AuthenticatedSession,
): Promise<{ readable: Readable[]; unavailable: string[]; refused: string[] }> {
	let projects = (await auth.storage.navigation.snapshot(session.user.id)).projects;
	let checked = await Promise.all(projects.map(async project => ({
		project,
		repository: await access(auth, session, project),
	})));
	return {
		readable: checked.flatMap(({ project, repository }) =>
			typeof repository === "string" ? [] : [{ project, repository }]
		),
		unavailable: checked.flatMap(({ project, repository }) =>
			repository === "unavailable" ? [project.repositoryId] : []
		),
		refused: checked.flatMap(({ project, repository }) =>
			repository === "denied" ? [project.repositoryId] : []
		),
	};
}

function isCardId(value: unknown): value is string {
	return typeof value === "string" && value.length > 0 && value.length <= ID_LIMIT;
}

function canAnswer(repository: Repository): boolean {
	return repository.permissions.push || repository.permissions.admin;
}

function path(row: Pick<DecisionInboxRow, "channel" | "parent">): string {
	let { channel } = row;
	let owner = channel.repositoryOwner;
	let name = channel.repositoryName;
	return row.parent
		? childDocumentPath(owner, name, row.parent.slug, channel.slug)
		: documentPath(owner, name, channel.slug);
}

function asked(seconds: number | undefined): { askedAt?: string } {
	return seconds !== undefined ? { askedAt: new Date(seconds * 1_000).toISOString() } : {};
}

function wire(row: DecisionInboxRow, readable: Readable): DecisionInboxCard {
	let { channel, card } = row;
	let owner = channel.repositoryOwner;
	let name = channel.repositoryName;
	return {
		id: card.id,
		generation: card.generation,
		channelId: channel.id,
		channelRevision: channel.revision,
		documentTitle: channel.title,
		path: path(row),
		...(row.parent ? { parent: { channelId: row.parent.id, title: row.parent.title } } : {}),
		repositoryId: channel.repositoryId,
		repositoryOwner: owner,
		repositoryName: name,
		projectPosition: readable.project.position,
		title: card.title,
		prompt: card.prompt,
		questions: card.questions,
		unanswered: card.unanswered,
		status: card.status,
		...asked(card.askedAt),
		origin: card.origin,
		...(card.askedBy ? { askedBy: card.askedBy } : {}),
		draft: card.draft,
		canAnswer: canAnswer(readable.repository),
		seen: row.seen,
	};
}

function historyWire(row: DecisionHistoryRow): DecisionHistoryCard {
	let { channel, card } = row;
	return {
		id: card.id,
		channelId: channel.id,
		documentTitle: channel.title,
		path: path(row),
		...(row.parent ? { parent: { channelId: row.parent.id, title: row.parent.title } } : {}),
		repositoryId: channel.repositoryId,
		repositoryOwner: channel.repositoryOwner,
		repositoryName: channel.repositoryName,
		title: card.title,
		prompt: card.prompt,
		questions: card.questions,
		status: card.status,
		...(card.answer !== undefined ? { answer: card.answer } : {}),
		...asked(card.askedAt),
		origin: card.origin,
		...(card.askedBy ? { askedBy: card.askedBy } : {}),
	};
}

/** The cursor after a page's last row, when the page is full and more may follow. */
function nextCursor(
	rows: ReadonlyArray<{ channel: { id: string }; card: { id: string; askedAt?: number } }>,
	limit: number,
): string | undefined {
	let last = rows.at(-1);
	if (!last || rows.length < limit) return undefined;
	return encodedCursor({
		askedAt: last.card.askedAt ?? -1,
		cardId: last.card.id,
		channelId: last.channel.id,
	});
}

function encodedCursor(cursor: DecisionInboxCursor): string {
	return Buffer.from(JSON.stringify({
		v: 1,
		a: cursor.askedAt,
		c: cursor.cardId,
		d: cursor.channelId,
	})).toString("base64url");
}

function decodedCursor(value: string | null): DecisionInboxCursor | undefined | false {
	if (value === null) return undefined;
	if (!/^[A-Za-z0-9_-]{1,1024}$/.test(value)) return false;
	try {
		let parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8")) as unknown;
		if (!parsed || typeof parsed !== "object") return false;
		let { v, a, c, d } = parsed as Record<string, unknown>;
		if (
			v !== 1 || typeof a !== "number" || !Number.isSafeInteger(a) || a < -1
			|| typeof c !== "string" || !c || c.length > ID_LIMIT || c.includes("\0")
			|| typeof d !== "string" || !isChannelId(d)
		) return false;
		return { askedAt: a, cardId: c, channelId: d };
	} catch {
		return false;
	}
}

function single(url: URL, name: string): string | null | false {
	let values = url.searchParams.getAll(name);
	if (values.length > 1) return false;
	return values[0] ?? null;
}

/** The `cursor` asked for: none, the one given, or false for a malformed or repeated one. */
function cursorParam(url: URL): DecisionInboxCursor | undefined | false {
	let value = single(url, "cursor");
	return value === false ? false : decodedCursor(value || null);
}

/** Each question's answer: option ids, or written text, as `answerDecision` takes them. */
function answers(value: unknown): DecisionInboxAnswer["answers"] | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	let entries = Object.entries(value as Record<string, unknown>);
	if (entries.length === 0 || entries.length > limits.MAX_QUESTIONS) return undefined;
	let result: DecisionInboxAnswer["answers"] = {};
	for (let [questionId, answer] of entries) {
		if (!questionId || questionId.length > ID_LIMIT) return undefined;
		if (!answer || typeof answer !== "object" || Array.isArray(answer)) return undefined;
		let { optionIds, text, ...rest } = answer as Record<string, unknown>;
		if (Object.keys(rest).length > 0) return undefined;
		if (optionIds !== undefined) {
			if (
				!Array.isArray(optionIds) || optionIds.length > limits.MAX_OPTIONS
				|| !optionIds.every(id => typeof id === "string" && id.length > 0 && id.length <= ID_LIMIT)
			) return undefined;
		}
		if (text !== undefined && typeof text !== "string") return undefined;
		result[questionId] = {
			...(optionIds !== undefined ? { optionIds: optionIds as string[] } : {}),
			...(text !== undefined ? { text: text as string } : {}),
		};
	}
	return result;
}

/**
 * The open cards, by document and then card, with their generations, of the documents a person can
 * read now among these: a seen mark is kept only for a card that is there to be seen.
 */
async function seeable(
	auth: HostedAuth,
	session: AuthenticatedSession,
	channelIds: string[],
): Promise<Map<string, Map<string, number>>> {
	let open = new Map<string, Map<string, number>>();
	let checked = new Map<string, Promise<Repository | "denied" | "unavailable">>();
	await Promise.all(channelIds.map(async channelId => {
		let channel = await auth.storage.channels.get(channelId);
		if (!channel) return;
		let repository = checked.get(channel.repositoryId)
			?? access(auth, session, channel);
		checked.set(channel.repositoryId, repository);
		let found = await repository;
		if (typeof found === "string") return;
		let read = await auth.storage.decisionInbox.document(session.user.id, channelId, [found.id]);
		if (read) {
			open.set(channelId, new Map(read.cards.map(row => [row.card.id, row.card.generation])));
		}
	}));
	return open;
}

/** A child is answerable only while its parent is a top-level, active document of its repository. */
async function listed(auth: HostedAuth, channel: ChannelRecord): Promise<boolean> {
	if (channel.archivedAt) return false;
	if (!channel.parentChannelId) return true;
	let parent = await auth.storage.channels.get(channel.parentChannelId);
	return !!parent && !parent.archivedAt && !parent.parentChannelId
		&& parent.repositoryId === channel.repositoryId;
}

export function registerDecisionInboxRoutes(
	router: Router,
	auth: HostedAuth,
	options: DecisionInboxOptions,
): void {
	let storage = auth.storage;

	router.on("GET", "/api/decisions", async (request, url) => {
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let channelId = single(url, "channel");
			let cursor = cursorParam(url);
			if (channelId === false || cursor === false || channelId !== null && cursor !== undefined) {
				return json({ error: "invalid decisions request" }, 400);
			}
			if (channelId !== null) {
				let none: DecisionInboxDocument = { channelId, cards: [] };
				if (!isChannelId(channelId)) return json(none);
				let channel = await storage.channels.get(channelId);
				if (!channel) return json(none);
				// Only the document's own repository is asked about: this read follows every change.
				let project = (await storage.navigation.snapshot(session.user.id)).projects.find(item =>
					item.repositoryId === channel.repositoryId
				);
				if (!project) return json(none);
				let repository = await access(auth, session, project);
				// Cards GitHub could not vouch for just now are kept, not answered as gone.
				if (repository === "unavailable") {
					return json({ error: "GitHub is unavailable; try again shortly" }, 503);
				}
				if (repository === "denied") return json(none);
				let read = await storage.decisionInbox.document(session.user.id, channelId, [
					repository.id,
				]);
				if (!read) return json({ ...none, channelRevision: channel.revision });
				let document: DecisionInboxDocument = {
					channelId,
					channelRevision: read.revision,
					cards: read.cards.map(row => wire(row, { project, repository })),
				};
				return json(document);
			}
			let found = await readable(auth, session);
			let byRepository = new Map(found.readable.map(item => [item.repository.id, item]));
			let page = await storage.decisionInbox.page({
				userId: session.user.id,
				repositoryIds: [...byRepository.keys()],
				limit: DECISION_INBOX_PAGE,
				...(cursor ? { after: cursor } : {}),
			});
			let next = nextCursor(page.cards, DECISION_INBOX_PAGE);
			let response: DecisionInboxPage = {
				cards: page.cards.map(row => wire(row, byRepository.get(row.channel.repositoryId)!)),
				total: page.total,
				...(next ? { next } : {}),
				unavailable: found.unavailable,
				refused: found.refused,
			};
			return json(response);
		} catch (err) {
			return failure(err, auth);
		}
	});

	router.on("GET", "/api/decisions/history", async (request, url) => {
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			// No query lists every settled decision; one with no words, or too many, is refused.
			let query = single(url, "q");
			let words = query === null ? [] : query === false ? undefined : searchWords(query);
			let cursor = cursorParam(url);
			if (!words || cursor === false) return json({ error: "invalid decisions search" }, 400);
			// The same projects, checked against GitHub the same way, as the open list reads.
			let found = await readable(auth, session);
			// One row past the page says whether another follows, so the last page has no `next`.
			let rows = await storage.decisionInbox.history({
				repositoryIds: found.readable.map(item => item.repository.id),
				words,
				limit: DECISION_HISTORY_PAGE + 1,
				...(cursor ? { after: cursor } : {}),
			});
			let shown = rows.slice(0, DECISION_HISTORY_PAGE);
			let next = rows.length > DECISION_HISTORY_PAGE
				? nextCursor(shown, DECISION_HISTORY_PAGE)
				: undefined;
			let page: DecisionHistoryPage = {
				cards: shown.map(historyWire),
				...(next ? { next } : {}),
				unavailable: found.unavailable,
				refused: found.refused,
			};
			return json(page);
		} catch (err) {
			return failure(err, auth);
		}
	});

	// Before the open card's route, which a settled card's address would otherwise not reach.
	router.on("GET", "/api/decisions/history/:channelId/:cardId", async (request, _url, params) => {
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let channelId = params.channelId!;
			let cardId = params.cardId!;
			let gone = json({ error: "decision not found" }, 404);
			if (!isChannelId(channelId) || !isCardId(cardId)) return gone;
			let channel = await storage.channels.get(channelId);
			if (!channel) return gone;
			// The open list's rule: a sidebar project GitHub lets the person read now, and a listed
			// document of it.
			let projects = (await storage.navigation.snapshot(session.user.id)).projects;
			let project = projects.find(item => item.repositoryId === channel.repositoryId);
			if (!project) return gone;
			let repository = await access(auth, session, project);
			if (repository === "unavailable") {
				return json({ error: "GitHub is unavailable; try again shortly" }, 503);
			}
			if (repository === "denied" || !await listed(auth, channel)) return gone;
			let state = await options.readPast(channelId, cardId);
			if (!state) return gone;
			let parent = channel.parentChannelId
				? await storage.channels.get(channel.parentChannelId)
				: undefined;
			let detail: DecisionHistoryDetail = {
				card: historyWire({
					channel,
					...(parent ? { parent: { id: parent.id, title: parent.title, slug: parent.slug } } : {}),
					card: state.card,
				}),
				value: state.value,
				meta: state.meta,
			};
			return json(detail);
		} catch (err) {
			return failure(err, auth);
		}
	});

	router.on("GET", "/api/decisions/:channelId/:cardId", async (request, _url, params) => {
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let channelId = params.channelId!;
			let cardId = params.cardId!;
			let gone = json({ error: "decision not found" }, 404);
			if (!isChannelId(channelId) || !isCardId(cardId)) return gone;
			let channel = await storage.channels.get(channelId);
			if (!channel) return gone;
			let projects = (await storage.navigation.snapshot(session.user.id)).projects;
			let project = projects.find(item => item.repositoryId === channel.repositoryId);
			if (!project) return gone;
			let repository = await access(auth, session, project);
			if (repository === "unavailable") {
				return json({ error: "GitHub is unavailable; try again shortly" }, 503);
			}
			if (repository === "denied") return gone;
			let read = await storage.decisionInbox.document(session.user.id, channelId, [repository.id]);
			let row = read?.cards.find(item => item.card.id === cardId);
			if (!row) return gone;
			let state = await options.readCard(channelId, cardId);
			if (!state) return gone;
			let card = wire(row, { project, repository });
			let detail: DecisionInboxDetail = {
				card: { ...card, revision: state.revision, draft: state.draft },
				value: state.value,
				definition: state.definition,
				model: state.model,
				meta: state.meta,
			};
			return json(detail);
		} catch (err) {
			return failure(err, auth);
		}
	});

	router.on("POST", "/api/decisions/:channelId/:cardId/answer", async (request, _url, params) => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let channelId = params.channelId!;
			let cardId = params.cardId!;
			let gone = json({ error: "decision not found" }, 404);
			if (!isChannelId(channelId) || !isCardId(cardId)) return gone;
			let input = await body(request, ANSWER_BODY_LIMIT);
			let revision = input?.revision;
			let given = answers(input?.answers);
			if (
				typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0 || !given
			) {
				let invalid: DecisionInboxRefusal = {
					ok: false,
					code: "invalid-answer",
					message: "An answer needs the card's revision and an answer for each question.",
				};
				return json(invalid, 400);
			}
			let channel = await storage.channels.get(channelId);
			if (!channel) return gone;
			let repository = await access(auth, session, channel);
			if (repository === "unavailable") {
				return json({ error: "GitHub is unavailable; try again shortly" }, 503);
			}
			if (repository === "denied") return gone;
			if (!canAnswer(repository)) {
				return json({ error: "repository write access is required" }, 403);
			}
			if (!await listed(auth, channel)) {
				let unavailable: DecisionInboxRefusal = { ok: false, code: "document-unavailable" };
				return json(unavailable, 409);
			}
			let outcome = await options.answer({
				channelId,
				cardId,
				revision,
				answers: given,
				resolver: session.user.login,
				userId: session.user.id,
				sessionId: session.session.id,
				repository: {
					id: repository.id,
					owner: repository.owner,
					name: repository.name,
					defaultBranch: repository.defaultBranch,
				},
			});
			if (!outcome.ok) return json(outcome, outcome.code === "invalid-answer" ? 400 : 409);
			let answered: DecisionInboxAnswered = {
				ok: true,
				id: outcome.decisionId,
				resolver: outcome.resolver,
				answers: outcome.answers,
				channelRevision: outcome.channelRevision,
			};
			return json(answered);
		} catch (err) {
			return failure(err, auth);
		}
	});

	router.on("POST", "/api/decisions/seen", async request => {
		if (!ownOrigin(auth.config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		try {
			let session = await auth.sessions.authenticate(request);
			if (!session) return json({ error: "authentication required" }, 401);
			let input = await body(request, SEEN_BODY_LIMIT);
			let cards = input?.cards;
			if (
				!Array.isArray(cards) || cards.length > DECISION_INBOX_SEEN_LIMIT
				|| !cards.every(card => {
					if (!card || typeof card !== "object" || Array.isArray(card)) return false;
					let { channelId, id, generation } = card as Record<string, unknown>;
					return typeof channelId === "string" && isChannelId(channelId)
						&& isCardId(id)
						&& typeof generation === "number" && Number.isSafeInteger(generation)
						&& generation >= 1;
				})
			) return json({ error: "invalid seen marks" }, 400);
			let marks = cards as Array<{ channelId: string; id: string; generation: number }>;
			let open = await seeable(auth, session, [...new Set(marks.map(mark => mark.channelId))]);
			await storage.decisionInbox.markSeen({
				userId: session.user.id,
				cards: marks.flatMap(mark => {
					let generation = open.get(mark.channelId)?.get(mark.id);
					return generation !== undefined && mark.generation <= generation
						? [{ channelId: mark.channelId, cardId: mark.id, generation: mark.generation }]
						: [];
				}),
				now: auth.clock(),
			});
			return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
		} catch (err) {
			return failure(err, auth);
		}
	});
}
