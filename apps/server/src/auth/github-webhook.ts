import { createHmac, timingSafeEqual } from "node:crypto";

import { changesBase } from "../experiments/base-inputs";
import { GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";

import type { Router } from "../http/router";
import type { GitHubRevocation, StorageAdapter } from "../storage/port";
import type { Sessions } from "./session";

/**
 * The largest delivery read. A revocation is a few KiB; a larger delivery is one Chopin doesn't act
 * on, such as an installation event listing thousands of repositories.
 */
export const WEBHOOK_MAX_BYTES = 1024 * 1024;
/**
 * How long a delivery's body may take to arrive, and how long its answer may take in all: GitHub
 * gives up on an answer after 10 seconds, and a revocation is sent at once.
 */
export const WEBHOOK_READ_MS = 3_000;
export const WEBHOOK_ANSWER_MS = 9_000;
/** How many deliveries' bodies are read at once; one more is answered 503 unread. */
export const WEBHOOK_READS_AT_ONCE = 8;
/** How long a delivery taken is remembered: longer than the 3 days GitHub redelivers within. */
export const WEBHOOK_DELIVERY_KEPT_MS = 7 * 24 * 60 * 60 * 1_000;

const SIGNATURE = /^sha256=([0-9a-f]{64})$/i;
const COMMIT = /^[0-9a-f]{40}$/;
const EVENT = /^[a-z_]{1,64}$/;
const DELIVERY = /^[A-Za-z0-9-]{1,100}$/;

type Dependencies = {
	/** GITHUB_APP_WEBHOOK_SECRET, which GitHub signs each delivery's body with. */
	secret: string;
	storage: StorageAdapter;
	/** Whose `stamp` every time this records is taken on. */
	sessions: Sessions;
	/** Whether this process holds the writer lease now (`Sessions`' `writer`). */
	writer?: () => boolean;
	/**
	 * A delivery GitHub's webhook recorded refused the person at `before`, on this process's clock,
	 * and the refusal still stands: what was minted here on their word by then ends too.
	 */
	onRevoked?: (userId: string, before: Date) => void;
	/**
	 * A push to a repository's default branch changed what its bases are made from (`basePush`): it
	 * is kept for the writer to build its bases again, on any process. Resolves with 1 where this
	 * delivery kept it, 0 where it was kept before or no Planner uses the repository's bases, and
	 * `undefined` where base builds are off.
	 */
	onBaseChanged?: (
		repository: { id: string; owner: string; name: string },
		head: string,
	) => Promise<
		number | undefined
	>;
	/** `WEBHOOK_READ_MS` and `WEBHOOK_ANSWER_MS`, unless given. */
	readMs?: number;
	answerMs?: number;
};

/** Whether `err` is GitHub or storage not answering, which says nothing either way. */
function unavailable(err: unknown): boolean {
	return (err instanceof StorageError && err.failure === "unavailable")
		|| err instanceof GitHubError;
}

function json(value: unknown, status: number, headers: Record<string, string> = {}): Response {
	return Response.json(value, {
		status,
		headers: { "cache-control": "no-store", "x-content-type-options": "nosniff", ...headers },
	});
}

/**
 * The request's body; `too-large` once it is longer than `WEBHOOK_MAX_BYTES`, by its stated length
 * or as it streams, and `too-slow` when all of it hasn't arrived within `readMs`.
 */
async function bounded(
	request: Request,
	readMs: number,
): Promise<Uint8Array | "too-large" | "too-slow"> {
	let declared = request.headers.get("content-length");
	if (declared !== null && Number(declared) > WEBHOOK_MAX_BYTES) return "too-large";
	if (!request.body) return new Uint8Array();
	let reader = request.body.getReader();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let late = new Promise<"too-slow">(resolve => {
		timer = setTimeout(() => resolve("too-slow"), readMs);
	});
	let chunks: Uint8Array[] = [];
	let total = 0;
	try {
		while (true) {
			let read = await Promise.race([reader.read(), late]);
			if (read === "too-slow") return read;
			if (read.done || !read.value) break;
			total += read.value.byteLength;
			if (total > WEBHOOK_MAX_BYTES) return "too-large";
			chunks.push(read.value);
		}
	} finally {
		clearTimeout(timer);
		// Whatever is left of it is never read, nor waited for.
		void reader.cancel().catch(() => {});
	}
	let body = new Uint8Array(total);
	let offset = 0;
	for (let chunk of chunks) {
		body.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return body;
}

/** Whether `header` is GitHub's `X-Hub-Signature-256` of `body` under `secret`. */
export function signedBy(secret: string, body: Uint8Array, header: string | null): boolean {
	let presented = header && SIGNATURE.exec(header)?.[1];
	if (!presented) return false;
	let expected = createHmac("sha256", secret).update(body).digest();
	return timingSafeEqual(expected, Buffer.from(presented, "hex"));
}

/** The GitHub user ID (`node_id`) of the person a `github_app_authorization` revocation names. */
function revokedBy(body: Uint8Array): string | undefined {
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return undefined;
	}
	if (!payload || typeof payload !== "object") return undefined;
	let { action, sender } = payload as { action?: unknown; sender?: unknown };
	if (action !== "revoked" || !sender || typeof sender !== "object") return undefined;
	let id = (sender as { node_id?: unknown }).node_id;
	return typeof id === "string" && id ? id : undefined;
}

/** The most commits GitHub lists in a push delivery: one with as many may list them only in part. */
export const PUSH_COMMITS_LISTED = 2048;

/** A push GitHub delivered, as `basePush` reads it. */
export type BasePush = {
	repository: { id: string; owner: string; name: string };
	/**
	 * The push, by the commits the branch pointed at before and after it and the time GitHub gives it
	 * (`before..after@pushed_at`), from the signed body: the same push delivered again has the same,
	 * and a push back to an earlier commit, or the same change pushed again later, doesn't.
	 */
	push: string;
	/** Whether it changes what the repository's bases are made from, as far as the delivery says. */
	changesBase: boolean;
};

/**
 * The repository a `push` delivery names, and whether the push changed what its bases are made from:
 * a push to its default branch that adds, changes or removes a blueprint or a lockfile
 * (`changesBase`), or whose changed files the delivery doesn't list whole (a forced push, a branch
 * created, or `PUSH_COMMITS_LISTED` commits). A push to any other branch or tag, or one that deletes
 * a branch, changes nothing. Undefined for a body that isn't a push GitHub sends.
 */
export function basePush(body: Uint8Array): BasePush | undefined {
	let payload: unknown;
	try {
		payload = JSON.parse(new TextDecoder().decode(body));
	} catch {
		return undefined;
	}
	if (!payload || typeof payload !== "object") return undefined;
	let { ref, before, after, deleted, forced, created, commits, repository } = payload as Record<
		string,
		unknown
	>;
	if (
		typeof ref !== "string" || typeof before !== "string" || !COMMIT.test(before)
		|| typeof after !== "string" || !COMMIT.test(after) || !repository
		|| typeof repository !== "object"
	) return undefined;
	let { node_id: id, name, owner, default_branch: branch, pushed_at: pushedAt } =
		repository as Record<string, unknown>;
	let login = owner && typeof owner === "object" ? (owner as { login?: unknown }).login : undefined;
	if (
		typeof id !== "string" || !id || typeof name !== "string" || !name || typeof login !== "string"
		|| !login || typeof branch !== "string" || !branch || typeof pushedAt !== "number"
		|| !Number.isSafeInteger(pushedAt) || pushedAt < 0
	) return undefined;
	let found = { repository: { id, owner: login, name }, push: `${before}..${after}@${pushedAt}` };
	if (deleted === true || ref !== `refs/heads/${branch}`) return { ...found, changesBase: false };
	if (
		forced === true || created === true || !Array.isArray(commits)
		|| commits.length >= PUSH_COMMITS_LISTED
	) return { ...found, changesBase: true };
	let changed = commits.some(commit =>
		!!commit && typeof commit === "object"
		&& ["added", "removed", "modified"].some(list => {
			let paths = (commit as Record<string, unknown>)[list];
			return Array.isArray(paths)
				&& paths.some(path => typeof path === "string" && changesBase(path));
		})
	);
	return { ...found, changesBase: changed };
}

/**
 * `POST /api/github/webhook`: the GitHub App's webhook. Every delivery's signature is checked
 * before anything in it is read. GitHub saying a person revoked the App (`github_app_authorization`,
 * `revoked`) is taken once per delivery, with the refusal it records in the same write, which ends
 * their connected apps' grants; then every sign-in of theirs here that began by then ends. The body
 * GitHub signs carries no time, and the delivery's ID isn't signed, so a delivery is taken as stale,
 * refusing nothing, while GitHub still takes a token of theirs this process holds: they authorized
 * the App again since, or the delivery was replayed. Any other event or action is answered and
 * ignored.
 */
export function registerGitHubWebhook(router: Router, dependencies: Dependencies): void {
	let { secret, storage, sessions } = dependencies;
	let readMs = dependencies.readMs ?? WEBHOOK_READ_MS;
	let answerMs = dependencies.answerMs ?? WEBHOOK_ANSWER_MS;
	let reading = 0;
	/** Verified pushes being acted on; one more is answered 503 untaken. */
	let pushing = 0;

	/**
	 * GitHub's word that `person` revoked the App, which Chopin couldn't confirm as asked at `at`
	 * (GitHub or storage didn't answer, a sign-in storage keeps can't be opened, or one changed while
	 * GitHub was asked): held as their pending refusal, so nothing new is minted on their word, and
	 * the writer's pending sweep asks GitHub again until it can say. Taken, not confirmed.
	 */
	async function unconfirmed(person: string, at: Date): Promise<Response> {
		if (!await sessions.revokedUnconfirmed(person, at)) {
			return json({ error: "this process no longer holds the writer lease" }, 503, {
				"retry-after": "1",
			});
		}
		// Nothing is held where they signed in, or GitHub took their authorization, after it was asked,
		// or a refusal of them stands already.
		let status = await storage.githubRefusals.status(person);
		if (status.refusedAt) return json({ result: "already handled" }, 200);
		if (!status.pending) return json({ result: "stale" }, 202);
		console.info(
			"[github] a person revoked the GitHub App, which GitHub couldn't confirm yet: held pending",
		);
		return json({ result: "pending" }, 202);
	}

	/** Acts on a verified revocation of `person`, as delivery `delivery`, to its answer. */
	async function act(
		person: string,
		delivery: string,
		taking: { recorded: boolean },
	): Promise<Response> {
		try {
			if (!await storage.users.get(person)) return json({ result: "ignored" }, 202);
			let first = false;
			let taken: GitHubRevocation | undefined = await storage.githubRefusals.revocation(delivery);
			if (!taken) {
				// Taken as of now, before GitHub is asked, on the clock refusals are ordered by: a sign-in
				// while it answers began after it.
				let now = await sessions.stamp();
				let checked: Awaited<ReturnType<Sessions["authorization"]>>;
				try {
					checked = await sessions.authorization(person);
				} catch (err) {
					if (!unavailable(err)) throw err;
					return await unconfirmed(person, now);
				}
				// GitHub took a token of theirs as asked from `now`: what an earlier, unconfirmed try held
				// pending before then ends here, without waiting for the pending sweep, before the stale
				// delivery is kept, so one that couldn't end it is taken again when redelivered.
				if (checked.stands && !await sessions.revocationStale(person, now)) {
					return json({ error: "this process no longer holds the writer lease" }, 503, {
						"retry-after": "1",
					});
				}
				let revoked = await storage.githubRefusals.revoked(
					person,
					delivery,
					now,
					checked.stands,
					checked.kept,
				);
				if (!revoked) return json({ result: "ignored" }, 202);
				// A sign-in of theirs was refreshed, or begun, after GitHub was asked: its no says
				// nothing of that.
				if (revoked === "changed") return await unconfirmed(person, now);
				first = revoked.first;
				taken = revoked;
			}
			// An ID GitHub gave another person's revocation: not this delivery.
			if (taken.userId !== person) return json({ result: "ignored" }, 202);
			if (!taken.refused) return json({ result: "stale" }, 202);
			taking.recorded = true;
			// A sign-in since the refusal rests on a new authorization: nothing of theirs is ended.
			if (!await storage.githubRefusals.refusedAt(person)) {
				return json({ result: "already handled" }, 200);
			}
			// What this delivery ends stops at its own time, even while a newer refusal stands: what
			// came after is that refusal's to end (Sessions' recheck), not this delivery's. What was
			// minted here is timed on this process's clock.
			let before = await sessions.onThisClock(taken.at);
			dependencies.onRevoked?.(person, before);
			await sessions.revokedAtGitHub(person, before, taken.at);
			// Past its lease, a process only let go of what it held; the writer may hold sign-ins of
			// theirs, which a redelivery of this delivery ends.
			if (dependencies.writer?.() === false) {
				return json({ error: "this process no longer holds the writer lease" }, 503, {
					"retry-after": "1",
				});
			}
			if (first) {
				console.info(
					"[github] a person revoked the GitHub App: their refusal is recorded and their sign-ins here ended",
				);
			}
			return json({ result: first ? "refused" : "already handled" }, 200);
		} catch (err) {
			let answerless = unavailable(err);
			console.error(
				`[github] could not act on a webhook delivery - ${
					err instanceof GitHubError
						? "GitHub couldn't check a token"
						: answerless
						? "storage is unavailable"
						: "it failed"
				}`,
			);
			return json(
				{ error: answerless ? "unavailable" : "delivery failed" },
				answerless ? 503 : 500,
				answerless ? { "retry-after": "1" } : {},
			);
		}
	}

	/**
	 * A verified `push` delivery: a push that changed what a repository's bases are made from is kept
	 * for the writer to build them again. Anything else is answered and ignored.
	 */
	async function pushed(push: BasePush, onBaseChanged: NonNullable<Dependencies["onBaseChanged"]>) {
		try {
			let asked = await onBaseChanged(push.repository, push.push);
			return json({ result: asked ? "rebuilding" : "ignored" }, 202);
		} catch (err) {
			let answerless = unavailable(err);
			console.error(
				`[github] could not ask for a repository's bases after a push - ${
					answerless ? "storage is unavailable" : "it failed"
				}`,
			);
			return json(
				{ error: answerless ? "unavailable" : "delivery failed" },
				answerless ? 503 : 500,
				answerless ? { "retry-after": "1" } : {},
			);
		}
	}

	router.on("POST", "/api/github/webhook", async request => {
		let answerBy = performance.now() + answerMs;
		let signature = request.headers.get("x-hub-signature-256");
		if (!signature || !SIGNATURE.test(signature)) {
			return json({ error: "signature does not match" }, 401);
		}
		let event = request.headers.get("x-github-event");
		let delivery = request.headers.get("x-github-delivery");
		if (!event || !EVENT.test(event) || !delivery || !DELIVERY.test(delivery)) {
			return json({ error: "delivery is missing its event or ID" }, 400);
		}
		if (reading >= WEBHOOK_READS_AT_ONCE) {
			return json({ error: "too many deliveries at once" }, 503, { "retry-after": "1" });
		}
		reading++;
		let body: Awaited<ReturnType<typeof bounded>>;
		try {
			body = await bounded(request, readMs);
		} finally {
			reading--;
		}
		if (body === "too-large") return json({ error: "delivery is too large" }, 413);
		if (body === "too-slow") return json({ error: "delivery took too long to arrive" }, 408);
		if (!signedBy(secret, body, signature)) {
			return json({ error: "signature does not match" }, 401);
		}
		// What it has come to once the delivery is taken, which the answer then says.
		let taking = { recorded: false };
		let acting: Promise<Response>;
		if (event === "push") {
			let push = basePush(body);
			let onBaseChanged = dependencies.onBaseChanged;
			if (!push?.changesBase || !onBaseChanged) return json({ result: "ignored" }, 202);
			if (pushing >= WEBHOOK_READS_AT_ONCE) {
				return json({ error: "too many deliveries at once" }, 503, { "retry-after": "1" });
			}
			pushing++;
			acting = pushed(push, onBaseChanged).finally(() => pushing--);
		} else {
			let person = event === "github_app_authorization" ? revokedBy(body) : undefined;
			if (!person) return json({ result: "ignored" }, 202);
			acting = act(person, delivery, taking);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		let answer = await Promise.race([
			acting,
			new Promise<undefined>(resolve => {
				timer = setTimeout(() => resolve(undefined), Math.max(0, answerBy - performance.now()));
			}),
		]).finally(() => clearTimeout(timer));
		if (answer) return answer;
		// GitHub's wait is nearly over: what is under way goes on, and a redelivery confirms it.
		return json(
			{
				error: taking.recorded
					? "the refusal is recorded, and its sign-ins are still ending"
					: "the delivery is still being taken",
			},
			503,
			{ "retry-after": "1" },
		);
	});
}
