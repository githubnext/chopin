/**
 * Which client is each document's remote Planner.
 *
 * Attaching makes the client's account the document's Planner owner through
 * the same generation-guarded storage claim a browser owner takes elsewhere.
 * The owner is the account's live browser login, because Chopin's repository
 * tools act with that login's GitHub App token, never with the link's bearer.
 * A detached link, or one that dropped with nothing to keep, keeps its ownership
 * for a grace period, so the same account can reattach without losing it; then
 * the ownership is cleared. A link that dropped unexpectedly while its client had
 * open questions to resume keeps its ownership with no deadline:
 * the work waits for the client, however long that takes, and only something
 * explicit ends it. Ending that login, resetting the document's Planner, choosing
 * another machine for it, archiving or deleting the document, or any other
 * release of the stored ownership closes the link and frees the document at once.
 *
 * A pool machine's Planner owns through a login delegated from its
 * requester's sign-in instead; it ends when the machine is revoked or spent,
 * and with that sign-in.
 */

import { LINK_CLOSE } from "@chopin/agent-link";

import { GitHubError } from "../../github/client";
import { forgetHandedTurn, HandedTurn, handedTurn, registerHandedTurn } from "./handed-turns";
import { AgentLink, type RejoinHost } from "./link";
import { attachLink } from "./registry";
import { refusal } from "@chopin/protocol/reasons";

import type { Session } from "@chopin/protocol";
import type { Refusal } from "@chopin/protocol/reasons";
import type { Admission } from "../../auth/admission";
import type { AuthConfig } from "../../auth/config";
import type { AuthenticatedSession, Sessions } from "../../auth/session";
import type { MachineMay } from "../../experiments/machine-may";
import type { GitHub } from "../../github/client";
import type { PlannerHeldTurn, PlannerLinkHold, StoredPlannerLinkHold } from "../../storage/model";
import type { StorageAdapter } from "../../storage/port";

export type AttachmentAuth = {
	config: Pick<AuthConfig, "origin">;
	storage: Pick<StorageAdapter, "channels"> & Partial<Pick<StorageAdapter, "machines">>;
	github: Pick<GitHub, "repositoryAccess">;
	admission: Pick<Admission, "allowed">;
	sessions: Pick<Sessions, "forUser" | "resolve" | "use" | "signedIn">;
	clock: () => Date;
};

export type AttachRequest = {
	channelId: string;
	repository: { id: string; owner: string; name: string };
	user: { id: string; login: string };
	/**
	 * The login to own the document through instead of the account's browser sign-in: a paired
	 * machine's delegated login, with the machine's label for what its links are told.
	 */
	login?: string;
	machine?: string;
	/** That machine's id, so choosing another machine for the document can stop its Planner. */
	machineId?: string;
	/**
	 * The caller's own authority beyond its sign-in, such as the OAuth grant a Chopin-issued token
	 * rests on: asked inside the document's queue as the last wait before this request displaces
	 * another link or becomes the Planner, and its refusal given instead. Only a caller that owns
	 * through a browser sign-in has one; a machine owns through its own login.
	 */
	authority?: () => Promise<AttachRefusal | undefined>;
};

export type AttachRefusal = {
	ok: false;
	code:
		| "planner-attached"
		| "sign-in-required"
		| "repository-forbidden"
		| "access-revoked"
		| "document-archived"
		| "unavailable";
	message: string;
};

export type AttachGrant = {
	ok: true;
	/** Lets go of the attachment; `suspended` keeps the link's sessions for the next link to resume. */
	detach: (suspended?: boolean) => void;
	/** Takes the sessions the account's earlier link kept while it was disconnected, where it kept any. */
	claim?: () => AgentLink | undefined;
	/** Its link said what it takes back of them, and that is answered: it is ready from then. */
	settled?: () => void;
	/** The link that dropped with work kept has none left, so its hold runs a grace period. */
	lapse: () => void;
	/**
	 * Writes the hold's row from the armed turns (`turn-reattach`) its live link keeps now, or removes
	 * the row once none is left. Says whether the row is as the link keeps it.
	 */
	keep?: () => Promise<boolean>;
	/**
	 * Present when the account's earlier link still counted as attached: the grant stands for
	 * nothing until the client's first message, a resume naming a session that earlier link
	 * holds, shows its connection is gone. Then the earlier link is closed as the unexpected
	 * drop it is, its work parked, and `takeover` gives the grant that takes it. It is present
	 * too for a hold a restart rebuilt whose owner's browser has not come back yet: `names` is
	 * undefined when the client's first message is not a resume.
	 */
	takeover?: (
		names: Array<{ session: string; requests: string[] }> | undefined,
	) => Promise<AttachGrant | AttachRefusal>;
};

/**
 * Where a hold is kept so the process that takes over can rebuild it. Absent under
 * `AUTH_MODE=local`, which is never handed over: its holds stay in memory.
 */
export type HoldStore = {
	put(hold: PlannerLinkHold): Promise<void>;
	/** Optional fenced batch replacement; callers fall back per-row on error to isolate failures. */
	putMany?(holds: readonly PlannerLinkHold[]): Promise<void>;
	delete(channelId: string): Promise<void>;
};

export type PlannerAttachmentOptions = {
	store?: HoldStore;
	/** Heard when a hand-over window ends without the client back, with what was missing. */
	missed?: (channelId: string, cause: "login" | "client") => void;
	/**
	 * Opens a document, and keeps it open until the returned function is called, for a question
	 * the client of a hold a restart rebuilt asks while nobody has the document open.
	 */
	openDocument?: (channelId: string) => Promise<() => void>;
	/** Ends an AI launch a rebuilt hold's session kept, once nothing will take it back. */
	endAi?: (launchId: string) => void;
	/** Hears that a rebuilt hold's session holds an AI launch, or no longer does. */
	aiHeld?: (launchId: string, holding: boolean) => void;
	/**
	 * The one gate every credential a machine is handed, and every use of a live one, passes
	 * (`MachineMay`): a hold rebuilt on a machine that may no longer hold its Planner is stale.
	 */
	machineMay: MachineMay;
	/** How long a request's `authority` may hold the document's queue (`AUTHORITY_TIMEOUT_MS`). */
	authorityTimeoutMs?: number;
};

/**
 * How long a request's own authority may take to answer inside the document's queue, which waits
 * behind it, before the request is refused as unavailable.
 */
const AUTHORITY_TIMEOUT_MS = 10_000;

/** A request whose authority couldn't be read in time, or whose link ended while it waited. */
const AUTHORITY_UNAVAILABLE = {
	ok: false,
	code: "unavailable",
	message: "Chopin couldn't check this connection's sign-in in time.",
} as const;
const LINK_ENDED = {
	ok: false,
	code: "unavailable",
	message: "The connection ended before it took the document.",
} as const;

/** What a document's members are told about its Planner: only the holder's login and state. */
export type PlannerAttachment = Session.PlannerAttachment;

type AttachmentListener = (channelId: string, planner: PlannerAttachment) => void;

type Hold = {
	channelId: string;
	userId: string;
	login: string;
	ownerSessionId: string;
	generation: number;
	/** The paired machine whose delegated login owns the document, by label and id. */
	machine?: string;
	machineId?: string;
	link?: AgentLink;
	/** A dropped link that kept its sessions, for the account's next link to resume or something explicit to end. */
	parked?: AgentLink;
	forget?: () => void;
	timer?: ReturnType<typeof setTimeout>;
	releaseAt?: Date;
	/** Rebuilt after a restart and not yet taken back by a link. */
	restored?: boolean;
	/** Until then a hold whose link a cut closed is shown as attached, as it is when it returns. */
	handoverUntil?: Date;
	handoverTimer?: ReturnType<typeof setTimeout>;
	/** Whether storage holds a row for it that something must remove. */
	persisted?: boolean;
	/**
	 * Its row holds the armed turns of its live link (`keepLive`): rewritten as they change, and
	 * removed once none is left.
	 */
	armedRow?: boolean;
};

type PendingAttach = {
	login: string;
	machine?: string;
	held?: Hold;
	sessionIds: Set<string>;
	invalidated?: AttachRefusal;
};

/**
 * What `@chopin` and `invoke_planner` are refused with when no Planner is attached to the
 * document, in plain words that name none of Chopin's own terms, and never ask a person to connect
 * a machine. With `machines`, when Chopin runs Planners on its pool's machines, that none will
 * start it and who adds one, as the session's strip says it (`no-machine`); otherwise how to attach
 * an agent client (`no-client`).
 */
export function notAttachedRefusal(url: string, repository: string, machines = false): Refusal {
	return machines ? refusal("no-machine") : refusal("no-client", url, repository);
}

/**
 * What `@chopin` and `invoke_planner` are refused with when the Planner the pool is starting is not
 * ready: its place in the line while it waits for a machine with room, still connecting, or, once
 * its backend has failed to start more than once, that it can't start and why, as the machine
 * reported it. What was tried is never counted for a person: it connects, or it can't, and why.
 * Held back by the pool's start breaker (`pool-start-paused`), that the message wasn't sent, to
 * send once the session starts.
 */
export function startingRefusal(failure?: Session.PlannerStartFailure, waiting?: number): Refusal {
	if (waiting !== undefined) return refusal("waiting", waiting);
	// Held back by the pool's start breaker, sending again changes nothing: it tries by itself.
	if (failure?.code === "pool-start-paused") return refusal("pool-start-paused");
	// A message clears a stall, so sending again tries again.
	if (failure?.code === "start-stalled") return refusal("start-stalled");
	if (failure) return refusal("cant-start", failure.reason);
	return refusal("still-starting");
}

/**
 * How long a Planner request (`@chopin`, a comment to the Planner, `invoke_planner`, a saved answer
 * handed to the Planner) may take, from when it began, before it is answered while the document's
 * Planner is still on its way: a machine is starting it, or it is coming back after a cut. Past
 * this it is refused as still starting (`still-starting`). Well under the 30 s an MCP client
 * commonly gives a call, so the refusal reaches a caller who would otherwise give up first and hear
 * nothing, as every request on a document did after a crash whose Planner never came back.
 */
export const PLANNER_ANSWER_MS = 20_000;

/** What is left of a Planner request's `PLANNER_ANSWER_MS` (or `ms`), begun at `since` (`performance.now()`). */
export function answerBy(since: number, ms = PLANNER_ANSWER_MS): () => number {
	return () => since + ms - performance.now();
}

/**
 * Waits for the document's Planner as a Planner request does, never past what `left` allows, and
 * says whether it finished within it (`false`: it ran out). `ask` asks for the Planner and says
 * whether a machine is starting it; it is handed a signal that aborts at the bound, on which it
 * stops waiting (`undefined`). If a machine is starting it, this waits in what is left for it to
 * attach. A request whose bound is already spent still asks, and waits for none of it.
 */
export async function untilAnswer(
	attachments: Pick<PlannerAttachments, "attachedWithin">,
	channelId: string,
	ask: (signal: AbortSignal) => Promise<boolean | undefined>,
	left: () => number,
): Promise<boolean> {
	let starting = await askWithin(ask, left);
	if (starting === undefined || left() <= 0) return false;
	if (!starting) return true;
	// Not attached by the end of the wait, which is what was left: the request ran out.
	return await attachments.attachedWithin(channelId, left());
}

/**
 * Asks for the document's Planner as a Planner request does (`ask`, which says whether a machine is
 * starting it), never waiting past what `left` allows: `undefined` once that has passed. The ask is
 * handed a signal that aborts then, on which it stops waiting; one that doesn't is not waited for,
 * and goes on by itself.
 */
export async function askWithin(
	ask: (signal: AbortSignal) => Promise<boolean | undefined>,
	left: () => number,
): Promise<boolean | undefined> {
	let bound = new AbortController();
	let timer = setTimeout(() => bound.abort(), Math.max(0, left()));
	let ranOut = new Promise<undefined>(resolve =>
		bound.signal.addEventListener("abort", () => resolve(undefined), { once: true })
	);
	try {
		return await Promise.race([ask(bound.signal), ranOut]);
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Asks once for the document's Planner, for every request that joins the ask (`PlannerAsks`), and
 * says whether a machine is starting it. A Planner attached, or one a cut closed that comes back
 * before its hand-over window ends, is there: `asked` records the ask, and nothing starts. Otherwise
 * `start` asks the pool, which says whether a machine is starting it.
 *
 * Its wait for a Planner coming back ends with the window, never with one request's bound: each
 * request that joined it stops waiting at its own (`untilAnswer`).
 */
export async function askOnce(
	attachments: Pick<PlannerAttachments, "attached" | "reconnecting" | "resumed">,
	channelId: string,
	asked: () => Promise<void>,
	start: () => Promise<boolean>,
): Promise<boolean> {
	if (attachments.attached(channelId)) {
		await asked();
		return false;
	}
	// A Planner a cut closed is shown as attached through its window and is on its way back: the
	// request waits for it there, never refused for arriving first.
	if (attachments.reconnecting(channelId) && await attachments.resumed(channelId)) {
		await asked();
		return false;
	}
	return await start();
}

/**
 * Asks of documents' Planners under way, one for each `key` at a time. Asking writes the document's
 * OS and may request a runner, under the pool's locks; a request that comes while the same ask runs
 * joins it rather than start another beside it. The key names everything that makes an ask its
 * own, such as who asked and why (an explicit Retry is not an ordinary send), so joining never drops
 * one. A request that stops waiting (`signal`) is let go of at once, and holds nothing of the ask.
 */
export class PlannerAsks {
	#asking = new Map<string, Set<(starting: boolean) => void>>();

	ask(
		key: string,
		start: () => Promise<boolean>,
		signal?: AbortSignal,
	): Promise<boolean | undefined> {
		let waiters = this.#asking.get(key);
		if (!waiters) {
			let started = new Set<(starting: boolean) => void>();
			this.#asking.set(key, started);
			waiters = started;
			// A failed ask starts nothing: the request is refused as if no machine were starting it.
			void start().catch(() => false).then(starting => {
				if (this.#asking.get(key) === started) this.#asking.delete(key);
				for (let wake of started) wake(starting);
				started.clear();
			});
		}
		let joined = waiters;
		return new Promise(resolve => {
			if (signal?.aborted) return resolve(undefined);
			let wake = (starting: boolean) => {
				signal?.removeEventListener("abort", leave);
				resolve(starting);
			};
			let leave = () => {
				joined.delete(wake);
				resolve(undefined);
			};
			joined.add(wake);
			signal?.addEventListener("abort", leave, { once: true });
		});
	}
}

/**
 * Whether one Planner request's wait for the Planner ran out (`starting`, or its asking, `asking`),
 * so its refusal is worded at once from what this process holds, still starting or reconnecting,
 * instead of waiting again on the lookups that would word it (`diagnose`) and that may be what ran
 * it out.
 */
export class RequestWait {
	#ranOut = false;
	/** Whether it only asked (`asking`), waiting for no attach. */
	#asked = false;

	async starting(wait: () => Promise<boolean | void>): Promise<void> {
		this.#ranOut = await wait() === false;
	}

	/**
	 * Asks within what `left` allows (`askWithin`), for a request that waits for no attach: an
	 * answer that comes once `left` is spent ran out too.
	 */
	async asking(
		ask: (signal: AbortSignal) => Promise<boolean | undefined>,
		left: () => number,
	): Promise<void> {
		this.#asked = true;
		this.#ranOut = await askWithin(ask, left) === undefined || left() <= 0;
	}

	/**
	 * One that ran out without a Planner attached is answered at once. So is one that only asked,
	 * even once a link attached: whether that link may serve is for the lookups to confirm, which
	 * it waits for no longer.
	 */
	refusal(
		attachments: Pick<PlannerAttachments, "attached" | "unavailable">,
		channelId: string,
		diagnose: () => Promise<Refusal | undefined>,
	): Promise<Refusal | undefined> {
		if (this.#ranOut && (this.#asked || !attachments.attached(channelId))) {
			return Promise.resolve(attachments.unavailable(channelId) ?? startingRefusal());
		}
		return diagnose();
	}
}

export function forbiddenMessage(repository: string): string {
	return `Connecting to this document needs push or administration access to ${repository}.`;
}

/** How often a resume that waits for the owner's browser sign-in looks for it. */
const LOGIN_POLL_MS = 50;

/**
 * How long after the cut wrote a hold a process may still rebuild it with a window. A hand-over,
 * from the write to the next process taking the lease, takes seconds and minutes at the very
 * worst, and a process never rebuilds a hold for longer than a window; a row older than this was
 * left by a cut that no process was started to follow, and its window is long past.
 */
const HOLD_STALE_MS = 60 * 60_000;

/**
 * Every one of `work` once each has settled, or the first failure, thrown only then: nothing one
 * started is still running when a caller hears that another failed.
 */
async function settled<T>(work: Promise<T>[]): Promise<T[]> {
	let results = await Promise.allSettled(work);
	let failed = results.find(result => result.status === "rejected");
	if (failed) throw failed.reason;
	return results.map(result => (result as PromiseFulfilledResult<T>).value);
}

export class PlannerAttachments {
	#auth: AttachmentAuth;
	#graceMs: number;
	#holds = new Map<string, Hold>();
	#pending = new Map<string, PendingAttach>();
	/** How many times each document ended its Planner, so a link that waited through one is refused. */
	#endings = new Map<string, number>();
	#queues = new Map<string, Promise<void>>();
	#listeners = new Set<AttachmentListener>();
	#options: PlannerAttachmentOptions;
	/** Each document's pending row writes, in order, so a removal never overtakes a save. */
	#rows = new Map<string, Promise<void>>();
	/** The cut has taken the holds' state: nothing more is written, and nothing is announced. */
	#frozen = false;
	/** The server is going down: a link that attaches from now on withdraws nothing either. */
	#stopping = false;
	/** The turns handed over with the holds this process rebuilt, while it holds them. */
	#handedTurns = new Set<HandedTurn>();
	/** Every request waiting on a document's Planner (`#until`), each answered at once by `close`. */
	#waiters = new Set<() => void>();

	/**
	 * Documents whose last link dropped with its latest turn's file changes unsaved
	 * (`AgentLink.unsaved`), until a link attaches for it again. Forgotten with a restart.
	 */
	#unsaved = new Set<string>();
	constructor(auth: AttachmentAuth, graceMs: number, options: PlannerAttachmentOptions) {
		this.#auth = auth;
		this.#graceMs = graceMs;
		this.#options = options;
	}

	/** Whether a hold's link was closed by a cut and its window has not run out. */
	#inWindow(hold: Hold): boolean {
		return hold.link === undefined && hold.handoverUntil !== undefined
			&& hold.handoverUntil > this.#auth.clock();
	}

	/** Whether a client is attached to the document now, not merely holding it through a grace period. */
	attached(channelId: string): boolean {
		return this.#holds.get(channelId)?.link !== undefined;
	}

	/** Whether a hold's link was closed by a cut and its hand-over window is still open. */
	reconnecting(channelId: string): boolean {
		let hold = this.#holds.get(channelId);
		return hold !== undefined && this.#inWindow(hold);
	}

	/**
	 * What a Planner request is refused with while the document's machine is still connecting in its
	 * hand-over window (`reconnecting`), or away (`offline`: disconnected, or stepped away within its
	 * grace period); nothing when it is neither. Nothing is kept for a machine that is away, so each
	 * says the message wasn't sent.
	 */
	unavailable(channelId: string): Refusal | undefined {
		// A returning client is still reconnecting until it has said what it takes back.
		if (this.reconnecting(channelId) || this.#holds.get(channelId)?.link?.settling) {
			return refusal("reconnecting");
		}
		let { state } = this.status(channelId);
		if (state === "disconnected" || state === "held") return refusal("offline");
		return undefined;
	}

	/**
	 * Whether the client attached to the document waits on its members: an open question. So does
	 * one that disconnected, whose work is kept for it.
	 */
	waiting(channelId: string): boolean {
		let hold = this.#holds.get(channelId);
		return hold?.link ? hold.link.waiting : hold?.parked !== undefined;
	}

	/**
	 * Who the document's Planner runs for and on which login: the account, the login it attached
	 * through (a machine's own delegated one, on a paired machine), and the machine. Only for the
	 * server's own bookkeeping.
	 */
	owner(
		channelId: string,
	): { userId: string; login: string; ownerSessionId: string; machineId?: string } | undefined {
		let hold = this.#holds.get(channelId);
		if (!hold) return undefined;
		return {
			userId: hold.userId,
			login: hold.login,
			ownerSessionId: hold.ownerSessionId,
			...(hold.machineId !== undefined ? { machineId: hold.machineId } : {}),
		};
	}

	/**
	 * Whether `turn` of the document's Planner, the turn that rests on a login (`Sessions.rest`), still
	 * runs: its attached client is starting or running it, it asked a question still open, or the
	 * client hasn't said its files are saved (`AgentLink.runs`); or the hold waits in its hand-over
	 * window for its client to come back, which may be running it. A hold whose link dropped outside
	 * that window runs nothing, and neither does any other turn.
	 */
	working(channelId: string, turn: { session: string; turn: string }): boolean {
		let hold = this.#holds.get(channelId);
		if (!hold) return false;
		let link = hold.link;
		if (link) return link.runs(turn);
		return this.#inWindow(hold);
	}

	/**
	 * Whether the client attached to the document is mid-work: replying or asking. A disconnected
	 * client's kept work is mid-work, as nothing says it ended.
	 */
	busy(channelId: string): boolean {
		let hold = this.#holds.get(channelId);
		return hold?.link ? hold.link.busy : hold?.parked !== undefined;
	}

	/** Whether a turn is starting on the client attached to the document (`AgentLink.turnStarting`). */
	starting(channelId: string): boolean {
		return !!this.#holds.get(channelId)?.link?.turnStarting;
	}

	/**
	 * Whether the document's Planner may move to another machine and lose nothing: its attached
	 * client said the turn it ended last was saved, and it is idle (`AgentLink.portable`).
	 */
	portable(channelId: string): boolean {
		return !!this.#holds.get(channelId)?.link?.portable;
	}

	/**
	 * Whether the document's attached client will say whether its Planner's last turn is saved, and
	 * hasn't yet (`AgentLink.saveWordAwaited`).
	 */
	saveWordAwaited(channelId: string): boolean {
		return !!this.#holds.get(channelId)?.link?.saveWordAwaited;
	}

	/**
	 * Whether a Planner turn ran on the document's attached link, or on one that dropped with its
	 * work kept: none ran on one just attached, which has nothing to save.
	 */
	ranTurn(channelId: string): boolean {
		let hold = this.#holds.get(channelId);
		return hold?.link
			? hold.link.ranTurn
			: hold?.parked !== undefined || this.#unsaved.has(channelId);
	}

	/** Whether the document's attached client says whether its turns are saved (`portable-idle`). */
	offersPortable(channelId: string): boolean {
		return !!this.#holds.get(channelId)?.link?.offersPortable;
	}

	/**
	 * Whether the document's Planner's latest turn left file changes only on its machine, as its
	 * client said (`AgentLink.unsaved`), attached or since its link dropped.
	 */
	unsaved(channelId: string): boolean {
		let link = this.#holds.get(channelId)?.link;
		return link ? link.unsaved : this.#unsaved.has(channelId);
	}

	/** What a dropped link said of saving its turn has been told (`unsaved`): it isn't told again. */
	forgetUnsaved(channelId: string): void {
		this.#unsaved.delete(channelId);
	}

	/**
	 * Whether the document's Planner holds work that only an explicit end may take away: its link
	 * is actively replying or waiting on its members, or dropped and left its work kept.
	 */
	keeping(channelId: string): boolean {
		return this.waiting(channelId) || this.busy(channelId);
	}

	/**
	 * Waits, while the document's Planner is in its hand-over window, until it is no longer waited
	 * for there: its client resumed, its window ran out, or its hold ended; whether a client is
	 * attached then. Returns at once outside a window.
	 */
	resumed(channelId: string): Promise<boolean> {
		let hold = this.#holds.get(channelId);
		if (!hold || !this.#inWindow(hold)) return Promise.resolve(this.attached(channelId));
		return this.#until(
			channelId,
			() => this.attached(channelId) || !this.reconnecting(channelId),
			hold.handoverUntil!.getTime() - this.#auth.clock().getTime(),
		);
	}

	/** Waits at most `ms` for a client to attach to the document; whether one is attached then. */
	attachedWithin(channelId: string, ms: number): Promise<boolean> {
		if (this.attached(channelId)) return Promise.resolve(true);
		return this.#until(channelId, () => this.attached(channelId), ms);
	}

	/**
	 * Whether a client is attached to the document once `done` says so after one of its changes, or
	 * once `ms` pass, or once this process closes, whichever comes first.
	 */
	#until(channelId: string, done: () => boolean, ms: number): Promise<boolean> {
		return new Promise(resolve => {
			let finish = () => {
				clearTimeout(timer);
				unsubscribe();
				this.#waiters.delete(finish);
				resolve(this.attached(channelId));
			};
			let unsubscribe = this.onChange(id => {
				if (id === channelId && done()) finish();
			});
			let timer = setTimeout(finish, ms);
			timer.unref?.();
			this.#waiters.add(finish);
		});
	}

	/**
	 * Whether a client is attached and its ownership still stands, checked as
	 * the link's periodic recheck does, and it has said what it takes back of
	 * an earlier link's work (`settling`). A stale attachment is closed and
	 * released here, so a Planner request never proceeds on it.
	 */
	async confirmed(channelId: string): Promise<boolean> {
		let link = this.#holds.get(channelId)?.link;
		// One whose client hasn't yet said what it takes back of an earlier link's work isn't yet.
		return link !== undefined && !link.settling && await this.verify(channelId, link);
	}

	/**
	 * Whether the document's Planner takes a turn now: a client attached and confirmed
	 * (`confirmed`), nothing holding its turns back (`held`, as a pool runner that closes does), and
	 * the same link still attached once `held` is answered, as a link can close while it is asked.
	 */
	async turnReady(
		channelId: string,
		held: () => Promise<boolean>,
	): Promise<"ready" | "held" | "unattached"> {
		// Confirmed as every Planner request is (`confirmed`), its link read first, as it asks.
		let link = this.#holds.get(channelId)?.link;
		if (link === undefined || !await this.confirmed(channelId)) return "unattached";
		if (await held()) return "held";
		return this.#holds.get(channelId)?.link === link ? "ready" : "unattached";
	}

	/** The GitHub login holding the document's Planner, attached or within its grace period. */
	holder(channelId: string): string | undefined {
		return this.#holds.get(channelId)?.login;
	}

	/**
	 * Who holds the document's Planner, attached or within its grace period: the account, and the
	 * paired machine whose Planner backend holds it, if one does. Only for its owner's own views.
	 */
	holding(
		channelId: string,
	):
		| {
			userId: string;
			login: string;
			machineId?: string;
			attached: boolean;
			/** The link dropped and its work is kept for it: a hold nothing but something explicit ends. */
			disconnected: boolean;
		}
		| undefined
	{
		let hold = this.#holds.get(channelId);
		if (!hold) return undefined;
		return {
			userId: hold.userId,
			login: hold.login,
			...(hold.machineId !== undefined ? { machineId: hold.machineId } : {}),
			attached: this.#stateOf(hold).state === "attached",
			disconnected: hold.link === undefined && !this.#inWindow(hold) && hold.parked !== undefined,
		};
	}

	/**
	 * Whether a Planner backend of paired machine `machineId` is attached now, or was a moment ago,
	 * when a deploy cut its link and it is expected back within its window: the machine is running
	 * even if its connector has yet to speak to this process.
	 */
	machineBacked(machineId: string): boolean {
		for (let hold of this.#holds.values()) {
			if (hold.machineId === machineId && (hold.link || this.#inWindow(hold))) return true;
		}
		return false;
	}

	/**
	 * Documents whose Planner hold is parked or restored for paired machine `machineId`, so a
	 * reconnecting connector keeps running their backends even when `inUse` has not seen them yet.
	 */
	parkedForMachine(machineId: string): string[] {
		return this.parkedOnMachines().filter(value => value.machineId === machineId)
			.map(value => value.documentId);
	}

	/** Every document whose Planner hold is parked or restored for a paired machine, and that machine. */
	parkedOnMachines(): Array<{ machineId: string; documentId: string }> {
		let found: Array<{ machineId: string; documentId: string }> = [];
		for (let hold of this.#holds.values()) {
			if (hold.machineId !== undefined && (hold.parked || hold.restored)) {
				found.push({ machineId: hold.machineId, documentId: hold.channelId });
			}
		}
		return found;
	}

	/**
	 * The Planner backend of paired machine `machineId` stops being the document's Planner, as the
	 * line moved it off that machine or the machine disconnected: an attached link is refused with
	 * `message` and closed, and the ownership released without a grace period, ending what a
	 * disconnected link kept as well. A hold through any other login, or one
	 * already in its grace period, is left as it is.
	 */
	stopMachine(channelId: string, machineId: string, message: string): Promise<void> {
		return this.#serialized(channelId, async () => {
			let hold = this.#holds.get(channelId);
			if (!hold || hold.machineId !== machineId) return;
			if (!(hold.link || hold.parked || hold.restored)) return;
			this.#invalidate(hold, { ok: false, code: "access-revoked", message });
			await this.#release(hold);
		});
	}

	/**
	 * Chopin took the document's Planner from paired machine `machineId`, to run it elsewhere or
	 * not at all: whatever hold that machine has of it ends now, an attached link refused with
	 * `message`, and one in its grace period, parked or rebuilt released too, so it never keeps the
	 * next host waiting.
	 */
	endMachine(channelId: string, machineId: string, message: string): Promise<void> {
		return this.#serialized(channelId, async () => {
			let hold = this.#holds.get(channelId);
			if (!hold || hold.machineId !== machineId) return;
			this.#invalidate(hold, { ok: false, code: "access-revoked", message });
			await this.#release(hold);
		});
	}

	/**
	 * Whether the document's Planner is attached, disconnected with its work kept, held through a
	 * grace period, or free, and by whom.
	 */
	status(channelId: string): PlannerAttachment {
		let hold = this.#holds.get(channelId);
		return hold ? this.#stateOf(hold) : { state: "none" };
	}

	/**
	 * A hold's state, the one every reading of it derives from: attached while its link is, or while
	 * it is waited for in its hand-over window; held through its grace period; otherwise away, with
	 * its work kept, or with a window that ran out and is still being settled (`#windowEnded`).
	 */
	#stateOf(hold: Hold): PlannerAttachment {
		if (hold.link || this.#inWindow(hold)) return { state: "attached", login: hold.login };
		if (hold.releaseAt) {
			return { state: "held", login: hold.login, until: hold.releaseAt.toISOString() };
		}
		return { state: "disconnected", login: hold.login };
	}

	/**
	 * Calls `listener` with the new status whenever a document's changes: an attach,
	 * a detach into the grace period, and every release. Returns the unsubscribe.
	 */
	onChange(listener: AttachmentListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	/** Makes `link` the document's Planner and its account the owner, or says why not. */
	attach(request: AttachRequest, link: AgentLink): Promise<AttachGrant | AttachRefusal> {
		return this.#serialized(request.channelId, () => this.#attach(request, link));
	}

	/**
	 * A hold a restart rebuilt for a browser sign-in is taken back only once that sign-in is back,
	 * which the writer restores from storage as it takes the lease (`Sessions.restoreSealed`), or its
	 * browser's cookie restores. The returning client's first message, its `resume`, waits
	 * for it through the hold's window: nothing is refused, the link stays as it is, the document
	 * shows the machine attached, and the sessions are handed back the moment the sign-in is. A
	 * resume still without it when the window is over, or after it, is refused with `unavailable`,
	 * which the client retries, and the hold stays as it is.
	 */
	#awaitingLogin(request: AttachRequest, link: AgentLink, held: Hold): AttachGrant {
		let unavailable = {
			ok: false,
			code: "unavailable",
			message: "Chopin has not restored the sign-in this connection runs under yet.",
		} as const;
		return {
			ok: true,
			detach: () => {},
			lapse: () => {},
			// Waiting outside the document's queue, which the window's own end needs.
			takeover: async names => {
				if (names !== undefined) await this.#awaitLogin(held, link);
				return this.#serialized(request.channelId, async () => {
					if (!link.attached) return unavailable;
					if (this.#holds.get(request.channelId) !== held || held.link) {
						return this.#attach(request, link, true);
					}
					if (names === undefined) return this.#attach(request, link, true);
					if (!await this.#auth.sessions.resolve(held.ownerSessionId)) return unavailable;
					return this.#attach(request, link, true);
				});
			},
		};
	}

	/** Until the owner's sign-in is back, the hold's window is over, or the link is gone. */
	async #awaitLogin(hold: Hold, link: AgentLink): Promise<void> {
		while (
			link.attached && this.#holds.get(hold.channelId) === hold && !hold.link
			&& this.#inWindow(hold) && !await this.#auth.sessions.resolve(hold.ownerSessionId)
		) await new Promise(resolve => setTimeout(resolve, LOGIN_POLL_MS));
	}

	/**
	 * The browser login ended: every document it owns through an attachment is released, and nothing
	 * attaching through it now attaches. A browser that signed out of it while documents' Planner
	 * turns rested on it (`resting`) keeps those documents held until that work ends.
	 */
	async sessionRevoked(sessionId: string, resting?: ReadonlySet<string>): Promise<void> {
		let origin = this.#auth.config.origin;
		for (let pending of this.#pending.values()) {
			if (!pending.sessionIds.has(sessionId)) continue;
			pending.invalidated ??= pending.machine !== undefined
				? machineEndedRefusal(pending.machine, pending.login)
				: pending.held?.ownerSessionId === sessionId
				? signInEndedRefusal(origin, pending.login)
				: signInRefusal(origin, pending.login);
		}
		let held = [...this.#holds.values()].filter(hold =>
			hold.ownerSessionId === sessionId && !resting?.has(hold.channelId)
		);
		for (let hold of held) this.#invalidate(hold, endedRefusal(origin, hold));
		await Promise.all(held.map(hold => this.#release(hold)));
	}

	/**
	 * The document was archived or is being deleted: the Planner it held ends with it, whether
	 * attached or disconnected with work kept, and nothing may attach to it.
	 */
	documentEnded(channelId: string): Promise<void> {
		this.#endings.set(channelId, (this.#endings.get(channelId) ?? 0) + 1);
		return this.#serialized(channelId, async () => {
			let pending = this.#pending.get(channelId);
			let hold = this.#holds.get(channelId);
			if (pending) pending.invalidated ??= documentEndedRefusal();
			if (!hold) return;
			this.#invalidate(hold, documentEndedRefusal(), true);
			await this.#release(hold);
		});
	}

	/** A repository writer reset the document's Planner, which already cleared its stored owner. */
	ownerReset(channelId: string): void {
		let pending = this.#pending.get(channelId);
		if (pending) pending.invalidated ??= resetRefusal(pending.login);
		let hold = this.#holds.get(channelId);
		if (hold) this.#invalidate(hold, resetRefusal(hold.login));
	}

	/**
	 * Whether `link` still holds the document: its login is still live and the
	 * stored owner is still its attachment's login and generation.
	 * Otherwise the link closes and the document is free to attach.
	 */
	async verify(channelId: string, link: AgentLink): Promise<boolean> {
		let hold = this.#holds.get(channelId);
		if (hold?.link !== link) return false;
		let stored = await this.#auth.storage.channels.readAgent(channelId, this.#auth.clock());
		let live = await this.#auth.sessions.resolve(hold.ownerSessionId);
		if (this.#holds.get(channelId) !== hold || hold.link !== link) return false;
		let owned = stored?.agent?.ownerSessionId === hold.ownerSessionId
			&& stored.agent.generation === hold.generation;
		if (live && owned) return true;
		// A server going down ends no hold: the cut hands it to the next process, which checks it again
		// as its client resumes.
		if (this.#stopping) return false;
		if (!live) {
			this.#invalidate(hold, endedRefusal(this.#auth.config.origin, hold));
			await this.#release(hold);
			return false;
		}
		this.#invalidate(hold, {
			ok: false,
			code: "access-revoked",
			message: `This document's connection was released, so ${hold.login} is no longer `
				+ `connected. Connect again to resume.`,
		});
		return false;
	}

	/** A machine was revoked or spent: the hold a restart rebuilt for it ends. */
	async machineEnded(machineId: string): Promise<void> {
		let ended = [...this.#holds.values()].filter(hold =>
			hold.machineId === machineId && hold.link === undefined
		);
		for (let hold of ended) {
			this.#invalidate(hold, machineEndedRefusal(hold.machine ?? "", hold.login));
		}
		await Promise.all(ended.map(hold => this.#release(hold)));
	}

	/**
	 * Rebuilds the holds a process that has since restarted wrote at its cut: each as a suspended
	 * hold whose client's `resume` takes it back. One whose document or paired machine is gone, or
	 * whose stored owner is no longer the login it named, ends and its row with it. Until its
	 * window runs out a hold a cut closed is shown as attached. Only this process is given that
	 * window: its row is rewritten without it, so a process that starts after this one crashed
	 * finds the hold of a link that had already dropped, disconnected. Each document's hold is
	 * rebuilt apart from every other's, and they are rebuilt together, so a process with many is
	 * ready in about one hold's reads.
	 */
	async restore(rows: StoredPlannerLinkHold[]): Promise<void> {
		let now = this.#auth.clock();
		// Every hold is judged, by reads alone, before any is rebuilt: one that can't be judged fails the
		// restore at once, having taken back nothing, not another hold's one-use window or turn for a
		// process that won't serve. Rebuilding does take them back, so a failure there is heard only
		// once every hold's rebuilding has ended.
		let stale = await Promise.all(rows.map(row => this.#stale(row, now)));
		let toConsume: Array<{ index: number; cleaned: PlannerLinkHold }> = [];
		for (let index = 0; index < rows.length; index++) {
			if (stale[index]) continue;
			let row = rows[index]!;
			let sessions = row.sessions.filter(session =>
				session.waiting.length > 0 || session.owed.length > 0 || session.turn !== undefined
			);
			let length = row.handoverUntil
					&& now.getTime() - row.suspendedAt.getTime() <= HOLD_STALE_MS
				? row.handoverUntil.getTime() - row.suspendedAt.getTime()
				: undefined;
			let hasTurns = sessions.some(session => session.turn !== undefined);
			if ((length !== undefined || hasTurns) && this.#options.store) {
				toConsume.push({
					index,
					cleaned: {
						...row,
						sessions: sessions.map(({ turn: _turn, ...session }) => session),
						handoverUntil: undefined,
					},
				});
			}
		}
		let preConsumed: Set<number> | undefined;
		if (toConsume.length > 1 && this.#options.store?.putMany) {
			try {
				await this.#options.store.putMany(toConsume.map(item => item.cleaned));
				preConsumed = new Set(toConsume.map(item => item.index));
			} catch {
				// One row failed (e.g. concurrent machine revocation): fall back to per-row puts so
				// every healthy hold still consumes its window and turns independently.
			}
		}
		await settled(
			rows.map((row, index) =>
				this.#restoreRow(row, stale[index]!, now, preConsumed?.has(index) ?? false)
			),
		);
	}

	/** Whether a hold the cut kept is no longer its client's: its document, machine or owner is gone. */
	async #stale(row: StoredPlannerLinkHold, now: Date): Promise<boolean> {
		let channel = await this.#auth.storage.channels.get(row.channelId);
		let agent = row.ownerSessionId !== undefined
			? (await this.#auth.storage.channels.readAgent(row.channelId, now))?.agent
			: undefined;
		return !channel || !!channel.archivedAt
			|| (row.machineId !== undefined
				&& !await this.#options.machineMay(
					row.machineId,
					"planner-link",
					row.channelId,
					row.userId,
				))
			|| (row.ownerSessionId !== undefined
				&& (agent?.ownerSessionId !== row.ownerSessionId || agent.generation !== row.generation));
	}

	/** One document's hold, as `restore` rebuilds it once every hold is judged (`stale`). */
	async #restoreRow(
		row: StoredPlannerLinkHold,
		stale: boolean,
		now: Date,
		alreadyConsumed = false,
	): Promise<void> {
		let hold: Hold = {
			channelId: row.channelId,
			userId: row.userId,
			login: row.login,
			ownerSessionId: row.ownerSessionId ?? "",
			generation: row.generation,
			...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
			...(row.machine !== undefined ? { machine: row.machine } : {}),
			restored: true,
			persisted: true,
		};
		if (stale) {
			for (let { aiLaunchId } of row.sessions) {
				if (aiLaunchId) this.#options.endAi?.(aiLaunchId);
			}
			// A turn handed over with it is not taken back; Chat still says what its writes came to.
			for (let session of row.sessions) {
				if (session.turn) this.#handed(row, session.id, session.turn, false, now);
			}
			this.#forgetRow(hold);
			return;
		}
		// A session is kept only for a question its client waits on, an answer it has not
		// acknowledged, or a turn its client was told to keep running (`turn-handover`). An earlier
		// release also kept one for a workflow run, which nothing keeps now.
		let sessions = row.sessions.filter(session =>
			session.waiting.length > 0 || session.owed.length > 0 || session.turn !== undefined
		);
		for (let { aiLaunchId } of row.sessions.filter(session => !sessions.includes(session))) {
			if (aiLaunchId) this.#options.endAi?.(aiLaunchId);
		}
		let length = row.handoverUntil
				&& now.getTime() - row.suspendedAt.getTime() <= HOLD_STALE_MS
			? row.handoverUntil.getTime() - row.suspendedAt.getTime()
			: undefined;
		let turns = sessions.filter(session => session.turn !== undefined);
		// Before the hold is shown, so a crash from here on leaves a row with no window, and with no
		// turn to take back: a turn handed over is taken back once, by this process, or by none. A
		// write that fails leaves the row as it was: the window the client was told is still given,
		// but a turn whose row still holds it is only ended, never taken back.
		let consumed = alreadyConsumed;
		if (!consumed && (length !== undefined || turns.length > 0) && this.#options.store) {
			try {
				await this.#options.store.put({
					...row,
					sessions: sessions.map(({ turn: _turn, ...session }) => session),
					handoverUntil: undefined,
				});
				consumed = true;
			} catch (error) {
				console.error("[agent] keeping a remote Planner's link state failed:", error);
			}
		}
		// The turn waits for its client at least as long as the window and as long as the client was
		// told to keep it, counted from here.
		let handed = new Map(turns.map(session => [
			session.id,
			this.#handed(
				row,
				session.id,
				session.turn!,
				consumed,
				new Date(
					this.#auth.clock().getTime() + Math.max(length ?? 0, session.turn!.withinMs),
				),
			),
		]));
		if (sessions.length > 0) {
			let open = this.#options.openDocument;
			hold.parked = AgentLink.rebuilt(row.channelId, sessions, {
				lapse: () => this.#lapsed(hold, hold.parked!),
				...(open ? { open: () => open(row.channelId) } : {}),
				...(this.#options.endAi ? { endAi: this.#options.endAi } : {}),
				...(this.#options.aiHeld ? { aiHeld: this.#options.aiHeld } : {}),
				handed: id => {
					let turn = handed.get(id);
					return turn?.state === "waiting" ? turn : undefined;
				},
			});
		}
		this.#holds.set(row.channelId, hold);
		// The window is the length the cut gave, counted from here: the cut could not know when
		// its lease would be released, and this is after it was, however long the steps between
		// its write and its release took and however late this process took the lease. Only a
		// row older than `HOLD_STALE_MS` is no window's: no process was started to take it back.
		let taken = this.#auth.clock();
		if (length !== undefined) {
			hold.handoverUntil = new Date(taken.getTime() + length);
			hold.handoverTimer = setTimeout(() => void this.#windowEnded(hold), length);
			hold.handoverTimer.unref?.();
		} else if (!hold.parked) {
			// A window that ran out while no process was there, for a client with nothing to resume.
			this.#startGrace(hold);
		}
	}

	/**
	 * A turn the process before handed over with a hold this process rebuilt: registered for Chat to
	 * hold open and its client to take back, if it may be (`adoptable`), until `until`.
	 */
	#handed(
		row: StoredPlannerLinkHold,
		sessionId: string,
		held: PlannerHeldTurn,
		adoptable: boolean,
		until: Date,
	): HandedTurn {
		let turn = new HandedTurn({
			channelId: row.channelId,
			sessionId,
			held,
			userId: row.userId,
			...(row.machineId !== undefined ? { machineId: row.machineId } : {}),
			login: row.login,
			adoptable,
			until,
			signedIn: () => this.#auth.sessions.signedIn(row.userId),
			origin: this.#auth.config.origin,
		});
		// One turn per document is taken back; another, which no Planner of this release hands over,
		// only ends.
		if (handedTurn(row.channelId)?.state === "waiting") turn.end("ended");
		else {
			registerHandedTurn(turn);
			this.#handedTurns.add(turn);
		}
		return turn;
	}

	/**
	 * The room of `channelId` is open: the questions a rebuilt hold's client left open are waited
	 * on again, for it, through `host`.
	 */
	rejoinInputs(channelId: string, host: RejoinHost): void {
		let hold = this.#holds.get(channelId);
		hold?.parked?.rejoinInputs(host);
		hold?.link?.rejoinInputs(host);
	}

	/**
	 * The cut: takes each hold's state for the next process, in the order a window needs, and stops
	 * everything this one does with holds. A hold whose link is live gets a hand-over window, whose
	 * length the next process counts from the moment it rebuilds the hold, which is after the
	 * release; one that was already disconnected keeps its state, because the deploy did not cause
	 * it, and one in its grace period keeps nothing. Every link is shut down first: with its hold
	 * taken, none can tell any more whether its account still holds the document.
	 */
	freeze(windowMs: number): PlannerLinkHold[] {
		this.shutdown();
		this.#frozen = true;
		let now = this.#auth.clock();
		let rows: PlannerLinkHold[] = [];
		for (let hold of this.#holds.values()) {
			let source = hold.link ?? hold.parked;
			if (!source && !hold.restored) continue;
			// The row names each session's AI launch: none changes after it is read, so a renewal under
			// way never sends the client one the row doesn't name.
			source?.freezeAi();
			let sessions = source?.snapshot() ?? [];
			let { ownerSessionId, machineId, machine } = hold;
			let handoverUntil = hold.link
				? new Date(now.getTime() + windowMs)
				: hold.handoverUntil && hold.handoverUntil > now
				? hold.handoverUntil
				: undefined;
			rows.push({
				channelId: hold.channelId,
				userId: hold.userId,
				login: hold.login,
				...(machineId === undefined ? { ownerSessionId } : { machineId, machine: machine! }),
				generation: hold.generation,
				sessions,
				suspendedAt: now,
				...(handoverUntil ? { handoverUntil } : {}),
			});
		}
		this.close();
		return rows;
	}

	/**
	 * Writes what `freeze` took; a hold that cannot be written is missing from the next process. The
	 * row says when it was written and how long the window is. The next process counts the window
	 * from its own rebuild of the hold, so no step between this write and the release, however
	 * slow, takes anything from it; the write time only tells a row from an old cut from this one.
	 */
	async persist(rows: PlannerLinkHold[]): Promise<void> {
		let store = this.#options.store;
		if (!store) return;
		await Promise.all(this.#rows.values());
		if (rows.length === 0) return;
		let written = this.#auth.clock();
		let dated = rows.map(row =>
			row.handoverUntil
				? {
					...row,
					suspendedAt: written,
					handoverUntil: new Date(
						written.getTime() + row.handoverUntil.getTime() - row.suspendedAt.getTime(),
					),
				}
				: row
		);
		if (dated.length > 1 && store.putMany) {
			try {
				await store.putMany(dated);
				return;
			} catch {
				// Preserve per-row isolation if one hold fails (e.g. a concurrently revoked machine):
				// retry row by row so healthy holds still persist while the refused hold is dropped.
			}
		}
		await Promise.all(dated.map(async row => {
			try {
				await store.put(row);
			} catch (error) {
				console.error("[agent] keeping a remote Planner's link state failed:", error);
			}
		}));
	}

	/**
	 * Writes the document's hold now, while this process still serves and holds the writer lease,
	 * with the turn its Planner has just handed over (`turn-handover`): the next process can take the
	 * turn back only from this row, so the lease is never released before it is written. The row has
	 * no hand-over window, which only the cut gives (a process that crashes before its cut leaves the
	 * link's hold disconnected); the cut writes it again. Says whether it was written.
	 */
	async keepHandedTurn(channelId: string): Promise<boolean> {
		let store = this.#options.store;
		let hold = this.#holds.get(channelId);
		let source = hold?.link ?? hold?.parked;
		if (!store || !hold || !source) return false;
		let sessions = source.snapshot();
		if (!sessions.some(session => session.turn)) return false;
		let { ownerSessionId, machineId, machine } = hold;
		let row: PlannerLinkHold = {
			channelId,
			userId: hold.userId,
			login: hold.login,
			...(machineId === undefined ? { ownerSessionId } : { machineId, machine: machine! }),
			generation: hold.generation,
			sessions,
			suspendedAt: this.#auth.clock(),
		};
		let written = (this.#rows.get(channelId) ?? Promise.resolve()).then(() => store.put(row));
		let settled = written.then(() => {}, () => {});
		this.#rows.set(channelId, settled);
		void settled.then(() => {
			if (this.#rows.get(channelId) === settled) this.#rows.delete(channelId);
		});
		try {
			await written;
			hold.persisted = true;
			return true;
		} catch (error) {
			console.error("[agent] keeping a handed-over Planner turn failed:", error);
			return false;
		}
	}

	/** The server is going down: no link withdraws a question it asked on its way out. */
	shutdown(): void {
		this.#stopping = true;
		for (let hold of this.#holds.values()) {
			hold.link?.shutdown();
			hold.parked?.shutdown();
		}
	}

	/** Stops every grace timer. Ownership stays in storage, which startup clears. */
	close(): void {
		this.#frozen = true;
		// What waits to be taken back went with the holds the cut wrote: this process holds none.
		for (let turn of this.#handedTurns) forgetHandedTurn(turn);
		this.#handedTurns.clear();
		for (let hold of this.#holds.values()) {
			clearTimeout(hold.timer);
			clearTimeout(hold.handoverTimer);
			hold.parked?.terminate();
		}
		this.#holds.clear();
		// Nothing waits on a document's Planner here any more: each request is answered now.
		for (let finish of this.#waiters) finish();
	}

	async #attach(
		request: AttachRequest,
		link: AgentLink,
		restoring = false,
	): Promise<AttachGrant | AttachRefusal> {
		let { channelId, user } = request;
		let held = this.#holds.get(channelId);
		if (
			!restoring && held?.restored && !held.link && held.userId === user.id
			&& request.login === undefined && held.machine === undefined
			&& !await this.#auth.sessions.resolve(held.ownerSessionId)
		) return this.#awaitingLogin(request, link, held);
		if (held && (held.link || held.userId !== user.id)) {
			// The same account's client may be returning to a link whose connection died unnoticed:
			// only its first message, a resume naming what that link holds, can say so.
			let earlier = held.link;
			if (
				earlier && held.userId === user.id && link.resumable && earlier.resumable
				&& (request.login ? held.ownerSessionId === request.login : held.machine === undefined)
			) {
				let ending = this.#endings.get(channelId) ?? 0;
				return {
					ok: true,
					detach: () => {},
					lapse: () => {},
					takeover: names => this.#takeover(request, link, earlier, names, ending),
				};
			}
			return attachedRefusal(held);
		}
		let pending: PendingAttach = {
			login: user.login,
			...(request.machine !== undefined ? { machine: request.machine } : {}),
			held,
			sessionIds: new Set(held?.ownerSessionId ? [held.ownerSessionId] : []),
		};
		this.#pending.set(channelId, pending);
		try {
			return await this.#attachPending(request, link, pending);
		} finally {
			if (this.#pending.get(channelId) === pending) this.#pending.delete(channelId);
		}
	}

	/**
	 * The request's own authority, asked in the document's queue and given at most
	 * `authorityTimeoutMs`, so a read that doesn't answer refuses this request rather than holding
	 * up the document's next one.
	 */
	async #authority(request: AttachRequest): Promise<AttachRefusal | undefined> {
		if (!request.authority) return undefined;
		let timer: ReturnType<typeof setTimeout> | undefined;
		let late = new Promise<AttachRefusal>(resolve => {
			timer = setTimeout(
				() => resolve(AUTHORITY_UNAVAILABLE),
				this.#options.authorityTimeoutMs ?? AUTHORITY_TIMEOUT_MS,
			);
		});
		try {
			return await Promise.race([request.authority(), late]);
		} finally {
			clearTimeout(timer);
		}
	}

	/**
	 * A resume that names a session `earlier` holds shows its client left that link: it is closed
	 * as the unexpected drop it is, its work parked, and this link attaches and takes it. Any
	 * other first message, or another link already holding the document, is refused as before.
	 */
	#takeover(
		request: AttachRequest,
		link: AgentLink,
		earlier: AgentLink,
		names: Array<{ session: string; requests: string[] }> | undefined,
		ending: number,
	): Promise<AttachGrant | AttachRefusal> {
		return this.#serialized(request.channelId, async () => {
			let refused = await this.#authority(request);
			if (refused) return refused;
			// A link that ended while its takeover waited, as at its deadline, displaces nothing.
			if (link.ended) return LINK_ENDED;
			// The document archived, or was deleted, while this link waited for its first message.
			if ((this.#endings.get(request.channelId) ?? 0) !== ending) return documentEndedRefusal();
			let current = this.#holds.get(request.channelId);
			if (current?.link) {
				if (current.link !== earlier || !earlier.holds(names ?? [])) {
					return attachedRefusal(current);
				}
				earlier.close(LINK_CLOSE.unresponsive, "superseded");
			}
			let attached = await this.#attach(request, link);
			if (attached.ok && attached.takeover) {
				return attachedRefusal(this.#holds.get(request.channelId)!);
			}
			return attached;
		});
	}

	/**
	 * Takes or keeps the document for `request` while `pending` collects every
	 * reset or ended login that lands during its awaits, so a hold binds only
	 * if nothing released its ownership in the meantime.
	 */
	async #attachPending(
		request: AttachRequest,
		link: AgentLink,
		pending: PendingAttach,
	): Promise<AttachGrant | AttachRefusal> {
		let { channelId, user } = request;
		let login = await this.#eligibleLogin(request, pending);
		if ("ok" in login) return login;
		if (pending.invalidated) return pending.invalidated;
		let now = this.#auth.clock();
		let held = pending.held;
		// A machine that comes back after a restart owns through a login its grant made again: that
		// login takes over the hold the old one named.
		let returning = held?.restored && request.login !== undefined
			&& held.machineId !== undefined && held.machineId === request.machineId;
		// A machine owns through its own login and a browser client through a sign-in; neither
		// keeps a hold that rests on the other's.
		if (
			held && !returning
			&& (request.login ? held.ownerSessionId !== request.login : held.machine !== undefined)
		) {
			// Another's hold, and the work it parked, end only for a request whose authority stands.
			if (this.#holds.get(channelId) === held) {
				let refused = await this.#authority(request);
				if (pending.invalidated) return pending.invalidated;
				if (refused) return refused;
				// A link that ended while its authority was read can't take the document: what the hold
				// parked stays for its own client.
				if (link.ended) return LINK_ENDED;
			}
			if (this.#holds.get(channelId) === held) {
				this.#drop(held);
				await this.#release(held);
			}
			held = undefined;
		}
		if (held && returning && this.#holds.get(channelId) === held) {
			let claimed;
			try {
				claimed = await this.#claim(channelId, login.session.id, now);
			} catch (error) {
				if (pending.invalidated) return pending.invalidated;
				throw error;
			}
			if (pending.invalidated) return pending.invalidated;
			if (!claimed || this.#holds.get(channelId) !== held) {
				throw new Error("The document's agent owner changed while connecting.");
			}
			held.ownerSessionId = login.session.id;
			held.generation = claimed.generation;
			return this.#bind(held, link);
		}
		if (held && this.#holds.get(channelId) === held) {
			let stored = await this.#auth.storage.channels.readAgent(channelId, now);
			let live = await this.#auth.sessions.resolve(held.ownerSessionId);
			let refused = live ? await this.#authority(request) : undefined;
			if (pending.invalidated) return pending.invalidated;
			if (refused) return refused;
			if (
				live && this.#holds.get(channelId) === held
				&& stored?.agent?.ownerSessionId === held.ownerSessionId
				&& stored.agent.generation === held.generation
			) {
				// A link that ended while this waited takes nothing: the hold, and what it parked, stay.
				if (link.ended) return LINK_ENDED;
				return this.#bind(held, link);
			}
			this.#drop(held);
			if (!live) await this.#release(held);
		}
		if (pending.invalidated) return pending.invalidated;
		let claimed;
		try {
			claimed = await this.#claim(channelId, login.session.id, now);
		} catch (error) {
			// Storage refuses a claim for a sign-in that ended after its last check.
			if (pending.invalidated) return pending.invalidated;
			if (!await this.#auth.sessions.resolve(login.session.id)) {
				return request.machine !== undefined
					? machineEndedRefusal(request.machine, user.login)
					: signInRefusal(this.#auth.config.origin, user.login);
			}
			throw error;
		}
		if (!claimed) throw new Error("The document's agent owner changed while connecting.");
		let hold: Hold = {
			channelId,
			userId: user.id,
			login: user.login,
			ownerSessionId: login.session.id,
			generation: claimed.generation,
			...(request.machine !== undefined ? { machine: request.machine } : {}),
			...(request.machineId !== undefined ? { machineId: request.machineId } : {}),
		};
		let live = await this.#auth.sessions.resolve(hold.ownerSessionId);
		let refusal = pending.invalidated
			?? (live ? undefined : endedRefusal(this.#auth.config.origin, hold, false));
		if (!refusal) {
			try {
				refusal = await this.#authority(request);
			} catch (error) {
				await this.#release(hold);
				throw error;
			}
			refusal ??= pending.invalidated ?? (link.ended ? LINK_ENDED : undefined);
		}
		if (refusal) {
			await this.#release(hold);
			return refusal;
		}
		this.#holds.set(channelId, hold);
		return this.#bind(hold, link);
	}

	/**
	 * The caller's browser login, registered with `pending` before its access
	 * checks so that its sign-out during them refuses the attach.
	 */
	async #eligibleLogin(
		request: AttachRequest,
		pending: PendingAttach,
	): Promise<AuthenticatedSession | AttachRefusal> {
		let { repository, user } = request;
		let fullName = `${repository.owner}/${repository.name}`;
		let login = request.login
			? await this.#auth.sessions.resolve(request.login)
			: await this.#auth.sessions.forUser(user.id);
		if (!login) {
			return request.machine !== undefined
				? machineEndedRefusal(request.machine, user.login)
				: signInRefusal(this.#auth.config.origin, user.login);
		}
		pending.sessionIds.add(login.session.id);
		let checked;
		try {
			checked = await this.#auth.sessions.use(
				login,
				token => this.#auth.github.repositoryAccess(token, repository.owner, repository.name),
			);
		} catch (error) {
			if (error instanceof GitHubError && error.status === 401) {
				return request.machine !== undefined
					? machineEndedRefusal(request.machine, user.login)
					: signInRefusal(this.#auth.config.origin, user.login);
			}
			throw error;
		}
		let access = checked.value;
		if (
			!access || access.id !== repository.id
			|| (!access.permissions.push && !access.permissions.admin)
			|| !await this.#auth.admission.allowed(checked.authenticated.access.token, user.id)
		) return { ok: false, code: "repository-forbidden", message: forbiddenMessage(fullName) };
		return checked.authenticated;
	}

	/**
	 * Claims the document for `sessionId`. Under the remote Planner only an
	 * attachment takes ownership, so an owner no attachment holds is stale and
	 * is cleared, guarded by its generation, before claiming again.
	 */
	async #claim(channelId: string, sessionId: string, now: Date) {
		let channels = this.#auth.storage.channels;
		let state = await channels.claimAgentOwner(channelId, sessionId, now);
		if (state.ownerSessionId === sessionId) return state;
		if (state.ownerSessionId) {
			await channels.clearAgentOwner(channelId, state.ownerSessionId, state.generation, now);
		}
		state = await channels.claimAgentOwner(channelId, sessionId, now);
		return state.ownerSessionId === sessionId ? state : undefined;
	}

	#bind(hold: Hold, link: AgentLink): AttachGrant {
		this.#unsaved.delete(hold.channelId);
		clearTimeout(hold.timer);
		clearTimeout(hold.handoverTimer);
		hold.timer = undefined;
		hold.handoverTimer = undefined;
		hold.releaseAt = undefined;
		hold.handoverUntil = undefined;
		hold.restored = false;
		this.#forgetRow(hold);
		hold.link = link;
		// A link that attaches as the server goes down leaves its questions open, as the others do,
		// and answers no resume.
		if (this.#stopping) link.shutdown();
		hold.forget = attachLink(hold.channelId, link);
		// A link that may take back what an earlier one kept is told attached once it has said what it
		// takes (`settled`), so what waits for the Planner wakes when it is ready; any other at once.
		let kept = hold.parked !== undefined;
		if (!kept) this.#changed(hold.channelId);
		return {
			ok: true,
			detach: suspended => this.#detached(hold, link, suspended),
			...kept
				? {
					claim: () => {
						if (hold.link !== link) return undefined;
						let parked = hold.parked;
						hold.parked = undefined;
						return parked;
					},
					settled: () => {
						if (hold.link === link) this.#changed(hold.channelId);
					},
				}
				: {},
			lapse: () => this.#lapsed(hold, link),
			keep: () => this.#keepLive(hold, link),
		};
	}

	/**
	 * Writes the hold's row with the sessions of its live link that hold an armed turn
	 * (`turn-reattach`), while this process serves and holds the writer lease: what a process that
	 * takes over after this one is killed rebuilds to take each turn back. Once none holds one, the
	 * row this wrote is removed, or left to what the link's hold keeps now. Says whether the row is as
	 * the link keeps it.
	 */
	async #keepLive(hold: Hold, link: AgentLink): Promise<boolean> {
		let store = this.#options.store;
		if (!store || this.#frozen || this.#holds.get(hold.channelId) !== hold) return false;
		// A link that dropped and kept its sessions has its row written by the hold (`#saveRow`).
		if (hold.link !== link && hold.parked === link) return true;
		// One that ended while another link backs the hold leaves the row to that link.
		if (hold.link && hold.link !== link) return this.#keepLive(hold, hold.link);
		let sessions = hold.link === link
			? link.snapshot().filter(session => session.turn?.armed)
			: [];
		let write: () => Promise<void>;
		if (sessions.length > 0) {
			let { ownerSessionId, machineId, machine } = hold;
			let row: PlannerLinkHold = {
				channelId: hold.channelId,
				userId: hold.userId,
				login: hold.login,
				...(machineId === undefined ? { ownerSessionId } : { machineId, machine: machine! }),
				generation: hold.generation,
				sessions,
				suspendedAt: this.#auth.clock(),
			};
			write = () => store.put(row);
		} else if (hold.armedRow) {
			if (hold.parked) {
				this.#saveRow(hold, hold.parked);
				return true;
			}
			write = () => store.delete(hold.channelId);
		} else return true;
		let armed = sessions.length > 0;
		// Armed from the moment its write is queued: one that finds no armed turn later removes the
		// row after it, in order, even while it is still being written.
		if (armed) hold.armedRow = true;
		let written = (this.#rows.get(hold.channelId) ?? Promise.resolve()).then(write);
		let settled = written.then(() => {}, () => {});
		this.#rows.set(hold.channelId, settled);
		void settled.then(() => {
			if (this.#rows.get(hold.channelId) === settled) this.#rows.delete(hold.channelId);
		});
		try {
			await written;
			hold.armedRow = armed;
			hold.persisted = armed;
			return true;
		} catch (error) {
			console.error("[agent] keeping a remote Planner's armed turn failed:", error);
			return false;
		}
	}

	/** The disconnected link has nothing left to keep: its account holds the document as a detached one does. */
	#lapsed(hold: Hold, link: AgentLink): void {
		if (hold.parked !== link || this.#holds.get(hold.channelId) !== hold) return;
		hold.parked = undefined;
		if (hold.link) return;
		this.#startGrace(hold);
	}

	#startGrace(hold: Hold): void {
		hold.releaseAt = new Date(this.#auth.clock().getTime() + this.#graceMs);
		hold.timer = setTimeout(() => void this.#expire(hold), this.#graceMs);
		hold.timer.unref?.();
		this.#changed(hold.channelId);
	}

	#detached(hold: Hold, link: AgentLink, suspended = false): void {
		if (hold.link !== link) {
			if (suspended) link.terminate();
			return;
		}
		hold.link = undefined;
		// What its link last said of saving its turn outlives the hold, for a lost machine to tell.
		if (link.unsaved) this.#unsaved.add(hold.channelId);
		else this.#unsaved.delete(hold.channelId);
		hold.forget?.();
		hold.forget = undefined;
		if (this.#holds.get(hold.channelId) !== hold) {
			if (suspended) link.terminate();
			return;
		}
		if (suspended) {
			// Only one earlier link's sessions can wait; a link that dropped before resuming gives
			// way to the one that kept its own. What it kept has no deadline: the account holds the
			// document until its client returns or something explicit ends the hold.
			if (hold.parked && hold.parked !== link) hold.parked.terminate();
			hold.parked = link;
			this.#saveRow(hold, link);
		}
		// A link that came back and dropped again before resuming leaves the earlier one's work
		// waiting, still with no deadline.
		if (hold.parked) {
			this.#changed(hold.channelId);
			return;
		}
		this.#startGrace(hold);
	}

	#expire(hold: Hold): Promise<void> {
		return this.#serialized(hold.channelId, async () => {
			if (this.#holds.get(hold.channelId) !== hold || hold.link) return;
			this.#drop(hold);
			await this.#release(hold);
		});
	}

	/** Forgets the hold before its link closes, so closing starts no grace period. */
	#invalidate(hold: Hold, refusal: AttachRefusal, withdraw = false): void {
		if (this.#holds.get(hold.channelId) !== hold) return;
		this.#drop(hold, withdraw);
		hold.link?.revoke(refusal.code, refusal.message, withdraw);
	}

	async #release(hold: Hold): Promise<void> {
		// A machine's rebuilt hold names no login, and the restart already cleared the owner it had.
		if (!hold.ownerSessionId) return;
		try {
			await this.#auth.storage.channels.clearAgentOwner(
				hold.channelId,
				hold.ownerSessionId,
				hold.generation,
				this.#auth.clock(),
			);
		} catch (error) {
			console.error("[agent] releasing the Planner owner failed:", error);
		}
	}

	#drop(hold: Hold, withdraw = false): void {
		clearTimeout(hold.timer);
		clearTimeout(hold.handoverTimer);
		hold.timer = undefined;
		hold.handoverTimer = undefined;
		if (this.#holds.get(hold.channelId) !== hold) return;
		this.#forgetRow(hold);
		// Whatever a dropped link kept goes with the ownership it rested on.
		hold.parked?.terminate(withdraw);
		hold.parked = undefined;
		this.#holds.delete(hold.channelId);
		this.#changed(hold.channelId);
	}

	/** The rebuilt hold's window ran out with its client not back: it is disconnected from now on. */
	#windowEnded(hold: Hold): Promise<void> {
		return this.#serialized(hold.channelId, async () => {
			if (this.#holds.get(hold.channelId) !== hold || hold.link || !hold.handoverUntil) return;
			hold.handoverUntil = undefined;
			hold.handoverTimer = undefined;
			// Its browser sign-in not back is the owner's tab; otherwise the client did not return.
			let cause =
				hold.machine === undefined && !await this.#auth.sessions.resolve(hold.ownerSessionId)
					? "login" as const
					: "client" as const;
			if (this.#holds.get(hold.channelId) !== hold || hold.link) return;
			console.warn(
				`chopin: remote Planner miss: the hand-over window of ${hold.channelId} ran out with `
					+ `${cause === "login" ? "its owner's sign-in not back" : "its client not back"}`,
			);
			this.#options.missed?.(hold.channelId, cause);
			// Announced once: as the grace period an idle Planner starts, or as disconnected.
			if (!hold.parked) this.#startGrace(hold);
			else this.#changed(hold.channelId);
		});
	}

	/** Keeps what a suspended link holds, for the process that takes over after a crash. */
	#saveRow(hold: Hold, link: AgentLink): void {
		let store = this.#options.store;
		if (!store || this.#frozen) return;
		let { ownerSessionId, machineId, machine } = hold;
		let row: PlannerLinkHold = {
			channelId: hold.channelId,
			userId: hold.userId,
			login: hold.login,
			...(machineId === undefined ? { ownerSessionId } : { machineId, machine: machine! }),
			generation: hold.generation,
			sessions: link.snapshot(),
			suspendedAt: this.#auth.clock(),
		};
		hold.persisted = true;
		hold.armedRow = false;
		this.#writeRow(hold.channelId, () => store.put(row));
	}

	/** Removes the row of a hold that a live link backs again or that ended. */
	#forgetRow(hold: Hold): void {
		let store = this.#options.store;
		if (!store || this.#frozen || !hold.persisted) return;
		hold.persisted = false;
		hold.armedRow = false;
		this.#writeRow(hold.channelId, () => store.delete(hold.channelId));
	}

	#writeRow(channelId: string, write: () => Promise<void>): void {
		let next = (this.#rows.get(channelId) ?? Promise.resolve()).then(write).catch(error =>
			console.error("[agent] keeping a remote Planner's link state failed:", error)
		);
		this.#rows.set(channelId, next);
		void next.then(() => {
			if (this.#rows.get(channelId) === next) this.#rows.delete(channelId);
		});
	}

	#changed(channelId: string): void {
		if (this.#frozen) return;
		let planner = this.status(channelId);
		for (let listener of this.#listeners) {
			try {
				listener(channelId, planner);
			} catch (error) {
				console.error("[agent] reporting the Planner attachment failed:", error);
			}
		}
	}

	#serialized<T>(channelId: string, action: () => Promise<T>): Promise<T> {
		let previous = this.#queues.get(channelId) ?? Promise.resolve();
		let next = previous.then(action);
		let settled = next.then(() => {}, () => {});
		this.#queues.set(channelId, settled);
		void settled.then(() => {
			if (this.#queues.get(channelId) === settled) this.#queues.delete(channelId);
		});
		return next;
	}
}

function resetRefusal(login: string): AttachRefusal {
	return {
		ok: false,
		code: "access-revoked",
		message: `A repository writer reset this document's connection, so ${login} is no longer `
			+ `connected. Connect again to resume.`,
	};
}

function documentEndedRefusal(): AttachRefusal {
	return {
		ok: false,
		code: "document-archived",
		message: "This document was archived or deleted, so its connection was released.",
	};
}

function attachedRefusal(hold: Hold): AttachRefusal {
	let message = hold.link
		? `${hold.login} is connected to this document. A document has one agent connected at a time.`
		: !hold.releaseAt
		? `${hold.login} is connected to this document, and its connection dropped. Its work is kept `
			+ "until it reconnects. A document has one agent connected at a time."
		: `${hold.login} disconnected from this document and keeps it until `
			+ `${hold.releaseAt.toISOString()} unless they connect again. A document has one agent connected at a time.`;
	return { ok: false, code: "planner-attached", message };
}

function signInRefusal(origin: string, login: string): AttachRefusal {
	return {
		ok: false,
		code: "sign-in-required",
		message: `Sign in to Chopin at ${origin} in a browser as ${login}, then connect again. `
			+ `Repository tools act with that sign-in.`,
	};
}

/** Why a hold's login ended: a browser sign-in, or `ended` false when it never began. */
function endedRefusal(origin: string, hold: Hold, ended = true): AttachRefusal {
	if (hold.machine !== undefined) return machineEndedRefusal(hold.machine, hold.login);
	return ended ? signInEndedRefusal(origin, hold.login) : signInRefusal(origin, hold.login);
}

function machineEndedRefusal(machine: string, login: string): AttachRefusal {
	return {
		ok: false,
		code: "access-revoked",
		message: `The machine ${machine} that connected ${login} to this document was disconnected `
			+ "from Chopin, so the connection was released.",
	};
}

function signInEndedRefusal(origin: string, login: string): AttachRefusal {
	return {
		ok: false,
		code: "sign-in-required",
		message: `The Chopin browser sign-in that connected ${login} to this document ended, so the `
			+ `connection was released. Sign in to Chopin at ${origin} in a browser as ${login}, then `
			+ `connect again. An app with its own sign-in to Chopin, which that sign-out ended, signs in `
			+ `again first.`,
	};
}
