/**
 * Where an MCP `invoke_planner` instruction runs.
 *
 * A root document's instruction runs on its own Chat. A child has no Chat, so
 * its instruction runs on its root's, with the child as the turn's focus. The
 * child's parentage and repository are asked of storage again first; a child
 * that no longer belongs to a live root in the caller's repository is refused.
 *
 * A system invocation is an automatic follow-up nobody typed: Chat shows a
 * notice naming the caller instead of their message. Only the root's creator,
 * or the account whose client holds its Planner, may start one, and each root
 * takes a bounded number an hour.
 *
 * A call made under an idempotency key settles the key against the root's Chat after the caller's
 * authorization and before the hourly limit, which a follow-up whose notice is already posted does
 * not count again; see `IdempotentInvocations`.
 */
import { createHash } from "node:crypto";

import { ulid } from "@chopin/dialect";
import { PLANNER_NAME } from "@chopin/protocol/address";

import { resolveChild } from "../chat/children";
import * as Chat from "../chat/service";
import { signedOutSince } from "../auth/session";

import type { HostedAuth } from "../auth/routes";
import type { KeptCaller } from "../chat/service";
import type { InvokePlanner, InvokePlannerError } from "../mcp";
import type {
	Lease,
	McpInvocation,
	McpInvocationScope,
	McpInvokePlannerResult,
} from "../storage/model";
import type { ChannelStore, McpInvocationStore } from "../storage/port";
import type { PlannerInvocation } from "./hosted";
import { MAX_WAITING_SYSTEM_INSTRUCTIONS } from "./system-instructions";
import type { PendingSystemInstructions } from "./system-instructions";

export type InvocationRoute = {
	channels: Pick<ChannelStore, "get">;
	deleting: (channelId: string) => boolean;
	/** Serializes the work with the root's archive, restore and delete. */
	transition: <T>(channelId: string, action: () => Promise<T>) => Promise<T>;
	/** Opens the root's room and its Chat for this caller; `release` lets the room go. */
	open: (
		rootId: string,
		input: PlannerInvocation,
	) => Promise<{ context: Chat.Room; release: () => void }>;
	/** The account whose client holds the document's Planner, if one does. */
	plannerAccount: (rootId: string) => string | undefined;
	systemTurns: SystemTurns;
	systemInstructions?: Pick<PendingSystemInstructions, "seen" | "waiting" | "keep">;
};

export const MAX_SYSTEM_TURNS_PER_HOUR = 10;

/** What a caller refused `system-turn-forbidden` is told: on a child, its parent decides. */
export const SYSTEM_TURN_FORBIDDEN = "Only the creator of this document, or of its parent for a "
	+ "child document, or the account whose client holds that document's Planner, can send an "
	+ 'automatic follow-up. Send it without as: "system" to post it as your own message.';

/** What a caller refused `system-turn-limited` is told: why, and when to send it again. */
export const SYSTEM_TURNS_LIMITED = "A document and its child documents share their automatic "
	+ `follow-ups: ${MAX_SYSTEM_TURNS_PER_HOUR} were sent in the last hour, or `
	+ `${MAX_WAITING_SYSTEM_INSTRUCTIONS} already wait for their sleeping Planner. Send it again `
	+ "after the hour, or after a work request lets the waiting ones run.";
const HOUR_MS = 60 * 60_000;

/** When each root's recent system turns were accepted, for its hourly limit. */
export class SystemTurns {
	#accepted = new Map<string, number[]>();
	#now: () => number;

	constructor(now: () => number = Date.now) {
		this.#now = now;
	}

	/** Counts one against `rootId`'s limit, or returns false when the limit is spent. */
	take(rootId: string): boolean {
		let now = this.#now();
		let recent = (this.#accepted.get(rootId) ?? []).filter(at => now - at < HOUR_MS);
		if (recent.length >= MAX_SYSTEM_TURNS_PER_HOUR) {
			this.#accepted.set(rootId, recent);
			return false;
		}
		recent.push(now);
		this.#accepted.set(rootId, recent);
		return true;
	}

	/** Gives back the latest one taken, for a turn that was refused after all. */
	refund(rootId: string): void {
		let recent = this.#accepted.get(rootId);
		recent?.pop();
		if (recent?.length === 0) this.#accepted.delete(rootId);
	}
}

export function mayInvokeSystem(
	creator: string,
	holder: string | undefined,
	requester: string,
): boolean {
	return requester === creator || requester === holder;
}

/**
 * Whether the caller of an instruction kept while a machine started its Planner still stands as
 * it starts (`KeptCaller`): the very Chopin login it was sent from is signed in, the OAuth grant it
 * came through still names them, and nothing signed them out everywhere since the call began, by
 * the sign-out generation read then. `undefined` where that can't be told now: storage doesn't
 * answer, or storage still keeps that login signed in but this process hasn't opened it, as a login
 * Key Vault couldn't open yet (`Sessions.restoreSealed`); it is asked about again later.
 */
export function keptCallerStands(
	auth: Pick<HostedAuth, "sessions" | "oauth" | "storage" | "clock">,
) {
	/**
	 * Whether that very login is signed in as storage keeps it: ended where storage has it deleted,
	 * expired, another person's or signed out of by its browser.
	 */
	let stored = async (userId: string, sessionId: string) => {
		let found = await auth.storage.sessions.get(sessionId, auth.clock());
		return !!found && found.userId === userId && !found.signedOutAt;
	};
	/**
	 * Whether that very login's browser still reaches it here, read with nothing awaited: signed in
	 * where it is open here and its browser reaches it (`Sessions.browsing`); ended where it is open
	 * here only for work resting on it, or signing out; and not to be told where this process hasn't
	 * opened it, as storage still keeps it signed in.
	 */
	let browsing = (sessionId: string) =>
		auth.sessions.browsing(sessionId) ? true : auth.sessions.isLive(sessionId) ? false : undefined;
	return async (
		userId: string,
		sessionId: string | undefined,
		caller: KeptCaller,
	): Promise<boolean | undefined> => {
		if (sessionId === undefined || !await stored(userId, sessionId)) return false;
		if (browsing(sessionId) !== true) return browsing(sessionId);
		if ((await auth.sessions.resolve(sessionId))?.user.id !== userId) {
			return await stored(userId, sessionId) ? undefined : false;
		}
		// Its person's sign-outs everywhere since the call began, and that login as storage keeps it,
		// once more ...
		if (await signedOutSince(auth.storage, userId, new Date(caller.asked), caller.generation)) {
			return false;
		}
		if (!await stored(userId, sessionId)) return false;
		// ... then the grant, the last thing awaited, as a client disconnected meanwhile ends it alone ...
		let oauth = auth.oauth;
		if (!oauth || (await oauth.current(caller.grant, oauth.resource))?.user.id !== userId) {
			return false;
		}
		// ... and, with nothing awaited after, whether that login's browser still reaches it here.
		return browsing(sessionId);
	};
}

/**
 * What a caller is told for `Chat.invoke`'s refusal: a stopping server's `planner-restarting`, which
 * nothing kept, is `planner-unavailable`, for the caller to send it again.
 */
export function refusalOf(
	answer: NonNullable<Awaited<ReturnType<typeof Chat.invoke>>>,
): InvokePlannerError {
	return answer === "planner-restarting" ? "planner-unavailable" : answer;
}

export async function invokeRouted(
	route: InvocationRoute,
	input: PlannerInvocation,
): Promise<InvokePlannerError | undefined> {
	let target = await route.channels.get(input.channel.id);
	if (!target || route.deleting(target.id)) return "document-unavailable";
	let rootId = target.parentChannelId ?? target.id;
	// A child call holds the root's transition; child tools recheck under the child's own.
	return route.transition(rootId, async () => {
		let root = await route.channels.get(rootId);
		if (!root || route.deleting(rootId)) return "document-unavailable";
		if (root.archivedAt || target.archivedAt) return "document-archived";
		let focus: Chat.Instruction["focus"];
		if (target.parentChannelId) {
			let child = await resolveChild(route.channels, rootId, input.repository.id, target.id);
			if (!child) return "document-unavailable";
			focus = { channelId: child.id, title: child.title };
		}
		if (
			input.system && !mayInvokeSystem(root.createdBy, route.plannerAccount(rootId), input.user.id)
		) {
			console.warn(`[mcp] @${input.user.login} may not start a system turn on ${rootId}`);
			return "system-turn-forbidden";
		}
		let { context, release } = await route.open(rootId, input);
		let posted = (entryId: string) => context.chat.entries.some(entry => entry.id === entryId);
		let pending = async (entryId: string) =>
			!!input.system && !!await route.systemInstructions?.seen(rootId, entryId);
		let instruction = {
			userId: input.user.id,
			handle: input.user.login,
			text: input.instruction,
			...(focus ? { focus } : {}),
		};
		let delivery: Chat.InvokedEntry = { entryId: ulid() };
		let charged = false;
		let code: InvokePlannerError | undefined;
		try {
			let reconciled = await input.keyed?.reconcile(async entryId =>
				posted(entryId) || await pending(entryId)
			);
			if (reconciled === "idempotency-conflict") code = reconciled;
			else if (reconciled) delivery = reconciled;
			if (!code && input.keyed && await pending(delivery.entryId)) {
				delivery.delivered?.("reached");
				release();
				return undefined;
			}
			// The same instruction kept without a key, still waiting for the Planner, is this one.
			if (
				!code && input.system && !input.keyed
				&& await route.systemInstructions?.waiting(rootId, instruction)
			) {
				release();
				return undefined;
			}
			if (!code && input.system && !posted(delivery.entryId)) {
				charged = route.systemTurns.take(rootId);
				if (!charged) {
					console.warn(`[mcp] system turns on ${rootId} are limited; @${input.user.login} refused`);
					code = "system-turn-limited";
				}
			}
			// Released once the invoked turn itself ends, even when it waits behind others.
			let answer = code ? undefined : await Chat.invoke(
				context,
				input.user,
				input.instruction,
				input.checkout,
				focus,
				release,
				input.system ? `Automatic follow-up requested by @${input.user.login}.` : undefined,
				{
					...delivery,
					...(input.orchestrated ? { orchestrated: input.orchestrated } : {}),
					...(input.keep ? { keep: input.keep } : {}),
				},
			);
			// A server on its way out starts no turn. An automatic follow-up that any other server would
			// have started now, for a remote Planner, is kept let through, so the server that takes over
			// delivers it as soon as that Planner can take it: an MCP caller does not ask again. Without
			// a remote Planner nothing could deliver it later, so it is refused as before.
			let handedOver = answer === "planner-restarting" && !!context.plannerNotAttached
				&& !!route.systemInstructions;
			if (answer && !handedOver) code = refusalOf(answer);
			if (
				(code === "planner-not-attached" || handedOver) && input.system && route.systemInstructions
			) {
				let kept = await route.systemInstructions.keep(
					{
						channelId: rootId,
						id: delivery.entryId,
						instruction,
					},
					!!input.keyed,
					handedOver,
				);
				if (kept === "kept") {
					delivery.delivered?.("reached");
					release();
					return undefined;
				}
				code = kept === "full" ? "system-turn-limited" : "document-unavailable";
			}
		} catch (err) {
			release();
			if (charged && !posted(delivery.entryId)) route.systemTurns.refund(rootId);
			throw err;
		}
		if (!code) {
			if (input.system) {
				console.info(`[mcp] @${input.user.login} started a system turn on ${rootId}`);
			}
			return undefined;
		}
		release();
		if (!posted(delivery.entryId)) {
			if (charged) route.systemTurns.refund(rootId);
			if (code !== "idempotency-conflict") await input.keyed?.unused();
		}
		return code;
	});
}

/** What a call is told whose instruction a running turn's session did not confirm taking. */
export const UNCONFIRMED = `${PLANNER_NAME}'s machine did not confirm it received this `
	+ "instruction, so it may already have been read. It is in the document's Chat, and it is not "
	+ "sent again under this key.";

/** How long a caller's idempotency key keeps its first `invoke_planner` call's result. */
export const INVOCATION_KEY_MS = 7 * 24 * 60 * 60_000;

type Invoked = Awaited<ReturnType<InvokePlanner<unknown>["invoke"]>>;

/** What makes two calls under one key the same request: their instruction, `as` and focus. */
export function invocationFingerprint(
	request: { instruction: string; as?: "system" },
	focus: string,
): string {
	return createHash("sha256")
		.update(JSON.stringify({ instruction: request.instruction, as: request.as ?? null, focus }))
		.digest("hex");
}

/** An `invoke_planner` call's idempotency key, as its route settles it against the root's Chat. */
export type KeyedInvocation = {
	/**
	 * Settles the key against the Chat, whose `posted` says whether it holds an entry: the delivery
	 * this call makes, or a conflict when the key holds a different request whose entry is posted.
	 */
	reconcile(
		posted: (entryId: string) => boolean | Promise<boolean>,
	): Promise<Chat.InvokedEntry | "idempotency-conflict">;
	/** Frees the key: this call was refused, and Chat holds nothing it posted. */
	unused(): Promise<void>;
};

/**
 * `invoke_planner` calls made under an idempotency key, so a caller that lost a reply can ask
 * again and post nothing more, and start no second turn.
 *
 * The first call claims the key before anything is posted, naming the Chat entry its instruction
 * will be and the result it answers. The call waits, past the Chat's sending queue and the
 * document's transition, to hear whether the instruction reached a turn: its own turn started, or
 * the person's turn running took it. Only then is the claim marked invoked and the call answered,
 * so a claim marked invoked is evidence the instruction reached a turn, every later call with the
 * same request is given the claim's result, and a different one is refused. An instruction posted
 * that reached none (the turn it was given to ended first, or a stopping process or a closing Chat
 * let go of the turn waiting behind a job) is refused with `planner-unavailable`, and its claim is
 * left for a retry. One given to a running turn whose session did not confirm taking it may have
 * been read: its claim is marked uncertain, and it and every retry are refused with
 * `planner-unavailable` and `UNCONFIRMED`, so it is never delivered twice.
 *
 * A claim not marked invoked says nothing alone: the root's Chat does. When it holds the entry, an
 * earlier call saved it and started no turn, or started one whose start it could not record. A
 * retry starts that turn without posting again, unless this process remembers starting it, when
 * it only records the start. When the Chat does not hold the entry, nothing was kept: a retry posts
 * it, and a different request takes the key. A refusal that kept nothing frees the key, and one
 * that could not is freed by the next call.
 *
 * So a process that stops after the instruction reached a turn, or was given to one without a
 * confirmation, and before that was recorded, or after recording it failed, leaves a claim whose
 * retry, in the next process, delivers it again.
 * Calls with one key run one at a time in this process, the only one holding the writer lease.
 */
export class IdempotentInvocations {
	#running = new Map<string, Promise<unknown>>();
	/** Each key's claim whose delivery this process could not record, and how it went. */
	#unrecorded = new Map<string, { entryId: string; outcome: "reached" | "unknown" }>();

	constructor(
		private store: McpInvocationStore,
		private lease: () => Lease,
		private clock: () => Date,
	) {}

	run(
		scope: McpInvocationScope,
		fingerprint: string,
		result: McpInvokePlannerResult,
		deliver: (keyed: KeyedInvocation) => Promise<Invoked>,
	): Promise<Invoked> {
		let key = JSON.stringify([scope.userId, scope.channelId, scope.key]);
		let previous = this.#running.get(key) ?? Promise.resolve();
		let operation = previous.then(() => this.#once(key, scope, fingerprint, result, deliver));
		let settled = operation.then(() => {}, () => {});
		this.#running.set(key, settled);
		void settled.then(() => {
			if (this.#running.get(key) === settled) this.#running.delete(key);
		});
		return operation;
	}

	async #once(
		key: string,
		scope: McpInvocationScope,
		fingerprint: string,
		result: McpInvokePlannerResult,
		deliver: (keyed: KeyedInvocation) => Promise<Invoked>,
	): Promise<Invoked> {
		let lease = this.lease();
		let claim = async () => {
			let now = this.clock();
			let claimed = await this.store.claim(lease, {
				...scope,
				fingerprint,
				entryId: ulid(),
				result,
				createdAt: now,
				expiresAt: new Date(now.getTime() + INVOCATION_KEY_MS),
			});
			return claimed.record;
		};
		let record = await claim();
		if (record.invokedAt || record.uncertainAt) {
			if (record.fingerprint !== fingerprint) {
				return { kind: "refused", code: "idempotency-conflict" };
			}
			return record.invokedAt
				? { kind: "invoked", document: (record.result as McpInvokePlannerResult).document }
				: { kind: "refused", code: "planner-unavailable", message: UNCONFIRMED };
		}
		let unrecorded = this.#unrecorded.get(key);
		if (record.fingerprint === fingerprint && unrecorded?.entryId === record.entryId) {
			return this.#record(key, lease, record, unrecorded.outcome);
		}
		let delivered: Promise<Chat.Reached> | undefined;
		let outcome = await deliver({
			reconcile: async posted => {
				if (record.fingerprint !== fingerprint) {
					if (await posted(record.entryId)) return "idempotency-conflict";
					await this.store.release(lease, record);
					record = await claim();
					if (record.invokedAt || record.fingerprint !== fingerprint) {
						return "idempotency-conflict";
					}
				}
				let told = Promise.withResolvers<Chat.Reached>();
				delivered = told.promise;
				return { entryId: record.entryId, delivered: outcome => told.resolve(outcome) };
			},
			unused: async () => {
				await this.store.release(lease, record).catch(err => {
					console.error("[mcp] could not free an idempotency key after a refusal:", err);
				});
			},
		});
		if (outcome.kind !== "invoked") return outcome;
		let reached = await delivered ?? "reached";
		if (reached === "unread") return { kind: "refused", code: "planner-unavailable" };
		let recorded = await this.#record(key, lease, record, reached);
		// The call that kept it waiting for its machine says so; a repeat answers the document alone.
		return outcome.waiting && recorded.kind === "invoked"
			? { ...recorded, waiting: true }
			: recorded;
	}

	/**
	 * Marks `claim` invoked, its instruction having reached a turn, and answers its result; or marks
	 * it uncertain and refuses, its turn not having confirmed taking it. When that can't be saved the
	 * call fails, and this process remembers how the delivery went, so a retry here records it and
	 * delivers nothing.
	 */
	async #record(
		key: string,
		lease: Lease,
		claim: McpInvocation,
		outcome: "reached" | "unknown",
	): Promise<Invoked> {
		try {
			if (outcome === "reached") await this.store.complete(lease, claim, this.clock());
			else await this.store.uncertain(lease, claim, this.clock());
		} catch (err) {
			this.#unrecorded.set(key, { entryId: claim.entryId, outcome });
			throw err;
		}
		if (this.#unrecorded.get(key)?.entryId === claim.entryId) this.#unrecorded.delete(key);
		return outcome === "reached"
			? { kind: "invoked", document: (claim.result as McpInvokePlannerResult).document }
			: { kind: "refused", code: "planner-unavailable", message: UNCONFIRMED };
	}
}
