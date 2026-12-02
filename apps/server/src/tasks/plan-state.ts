import { z } from "zod";

import type { PlanStateView } from "@chopin/protocol/implementation";

/**
 * Whether a document's plan is still a draft or ready to build, as a pull request is a draft or
 * ready for review. The Planner marks it by its own judgment and a member with edit rights can
 * mark it either way. Readiness belongs to the revision it was marked on: any later edit makes
 * the plan a draft again until it is marked ready on the new revision. A document whose plan was
 * never marked has no state and builds as it always did.
 */
export type PlanState = {
	state: "draft" | "ready";
	revision: number;
	reason: string;
	by: { kind: "planner" } | { kind: "member"; id: string; login: string };
	at: string;
	/** Counts the document's marks from 1: a Planner's ready names the one it read as `basedOn`. */
	seq: number;
	/** The keys of the marks applied so far, oldest first: the same key again changes nothing. */
	keys: string[];
	/**
	 * The member who converted the plan to a draft: it stays one until a member marks it ready, or
	 * the Planner does in a turn a member asked for. A Planner's own draft keeps the hold.
	 */
	heldBy?: { id: string; login: string; at: string };
};

export type PlanStateMark = Pick<PlanState, "state" | "revision" | "reason" | "by"> & {
	key: string;
	/** The `seq` of the mark the caller read, 0 for none: any other mark held refuses this one. */
	basedOn?: number;
	/**
	 * When the member's request the Planner's turn acts on was made, in server milliseconds: a
	 * request made at or after a member's draft lets the Planner's ready lift it.
	 */
	requestedAt?: number;
	at?: string;
};

/** The longest reason a mark may carry. */
export const PLAN_STATE_REASON_MAX = 500;

/** How many applied keys a document keeps, far more than one run's retries can reach back. */
export const PLAN_STATE_KEYS = 256;

const reason = z.string().trim().min(1).max(PLAN_STATE_REASON_MAX);

export let planStateSchema = z.object({
	state: z.enum(["draft", "ready"]),
	revision: z.number().int().nonnegative(),
	reason,
	by: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("planner") }).strict(),
		z.object({
			kind: z.literal("member"),
			id: z.string().min(1),
			login: z.string().min(1),
		}).strict(),
	]),
	at: z.string().datetime(),
	seq: z.number().int().positive(),
	keys: z.array(z.string().min(1).max(128)).min(1).max(PLAN_STATE_KEYS),
	heldBy: z.object({
		id: z.string().min(1),
		login: z.string().min(1),
		at: z.string().datetime(),
	}).strict().optional(),
}).strict();

/** Restore a stored mark, which can't be for a revision the document hasn't reached. */
export function restorePlanState(value: unknown, revision: number): PlanState | undefined {
	if (value === undefined) return undefined;
	let state = planStateSchema.parse(value);
	if (state.revision > revision) throw new Error("invalid plan state");
	return state;
}

export type PlanStateOutcome =
	| { kind: "recorded"; state: PlanState; changed: boolean }
	| { kind: "stale-revision"; revision: number }
	| { kind: "revision-conflict"; revision: number }
	| { kind: "conflict"; state: PlanState | undefined }
	| { kind: "member-draft"; state: PlanState }
	/** A build of the plan is queued, starting or running: a draft waits until it ends. */
	| { kind: "building" };

/** Why a draft is refused while a build of the plan runs, and what to do. */
export const PLAN_STATE_BUILDING = "A build of this plan is running, so the plan can't be "
	+ "converted to a draft until it ends. Only the person who started the build can stop it, "
	+ "in Build; otherwise wait for it to finish.";

/**
 * Apply a mark to the plan's current one, in the order the server receives them. A key already
 * applied changes nothing, however many marks came since. Ready is accepted only for the
 * document's current revision. A mark for an older revision than the one held counts for nothing,
 * so a late call never undoes a newer mark; at the same revision the later mark wins, unless it
 * was based on a mark that is no longer the one held. A member's draft holds against the Planner:
 * its ready is refused until a member marks the plan ready, or asks it to in a request made at or
 * after their draft.
 */
export function markPlanState(
	current: PlanState | undefined,
	mark: PlanStateMark,
	documentRevision: number,
	now: () => Date = () => new Date(),
): PlanStateOutcome {
	if (current?.keys.includes(mark.key)) {
		return { kind: "recorded", state: current, changed: false };
	}
	if (mark.revision > documentRevision) {
		return { kind: "revision-conflict", revision: documentRevision };
	}
	if (mark.state === "ready" && mark.revision !== documentRevision) {
		return { kind: "stale-revision", revision: documentRevision };
	}
	if (current && mark.revision < current.revision) {
		return { kind: "stale-revision", revision: documentRevision };
	}
	if (mark.basedOn !== undefined && mark.basedOn !== (current?.seq ?? 0)) {
		return { kind: "conflict", state: current };
	}
	if (
		mark.state === "ready" && mark.by.kind === "planner" && current?.heldBy
		&& !(mark.requestedAt !== undefined && mark.requestedAt >= Date.parse(current.heldBy.at))
	) {
		return { kind: "member-draft", state: current };
	}
	let at = mark.at ?? now().toISOString();
	let heldBy = mark.state === "ready"
		? undefined
		: mark.by.kind === "member"
		? { id: mark.by.id, login: mark.by.login, at }
		: current?.heldBy;
	let state: PlanState = {
		state: mark.state,
		revision: mark.revision,
		reason: mark.reason.trim(),
		by: mark.by,
		at,
		seq: (current?.seq ?? 0) + 1,
		keys: [...(current?.keys ?? []), mark.key].slice(-PLAN_STATE_KEYS),
		...(heldBy ? { heldBy } : {}),
	};
	return { kind: "recorded", state, changed: true };
}

/** Ready to build: never marked (as before marks existed), or marked ready on this revision. */
export function planStateReady(state: PlanState | undefined, documentRevision: number): boolean {
	return !state || state.state === "ready" && state.revision === documentRevision;
}

/** Whether the plan was ready and an edit since then has made it a draft again. */
export function changedSinceReady(
	state: PlanState | undefined,
	documentRevision: number,
): state is PlanState & { state: "ready" } {
	return state?.state === "ready" && state.revision < documentRevision;
}

/** What holds Build back while the plan is a draft, or nothing while it may be built. */
export function planStateBlocker(
	state: PlanState | undefined,
	documentRevision: number,
): string | undefined {
	if (planStateReady(state, documentRevision)) return undefined;
	if (changedSinceReady(state, documentRevision)) {
		return `The plan changed after it was marked ready at revision ${state.revision}; it is a `
			+ `draft until the Planner checks revision ${documentRevision}.`;
	}
	return `The plan is a draft: ${state!.reason}`;
}

/** What `set_plan_state` does, for the Planner's tool and the MCP tool alike. */
export const SET_PLAN_STATE_DESCRIPTION = "Mark this document's plan Draft or Ready, as a pull "
	+ "request is a draft or ready for review. While the plan is a Draft, Build plan, build_plan "
	+ "and orchestrate build refuse to start, with the reason you give. Mark it ready when "
	+ "everything a build needs is in the plan and its files are published; open decisions never "
	+ "keep it a draft. Ready holds only for the revision you pass: any later edit makes the plan "
	+ "a Draft again. To mark it ready, pass the current `revision` and `basedOn`, the `seq` of "
	+ "the plan state you read with read_plan, read_implementation_graph or read_document (0 "
	+ "if it was never marked). If someone marked it since, the call is refused with the mark "
	+ "now held: read it again and decide. A member's Convert to draft stands until a member "
	+ "marks it ready or asks you to in this turn; until then your ready is refused with "
	+ "`member-draft`. While a build of the plan is queued, starting or running, a draft is "
	+ "refused with `building` and the plan stays as it is. You can't stop a build: only the "
	+ "person who started it can, so tell the members why if it matters, and mark the plan a "
	+ "draft once the build ends. "
	+ "Give each call a new `idempotencyKey`; reuse a key "
	+ "only to retry that call. `reason` is one plain sentence people see beside the state, such "
	+ 'as "Writing the formal files" or "Spec and tests are in and published". Mark it ready '
	+ "on a member's behalf only when a member asked in this turn, and say so in the reason. A "
	+ "plan that was never marked builds as before.";

/** The plan's state as the Build view shows it, from what was marked and the current revision. */
export function planStateView(
	state: PlanState | undefined,
	documentRevision: number,
	checking: boolean,
): PlanStateView | undefined {
	if (!state) return undefined;
	let changed = changedSinceReady(state, documentRevision);
	return {
		state: state.state,
		reason: state.reason,
		revision: state.revision,
		by: state.by.kind === "member"
			? { kind: "member", login: state.by.login }
			: { kind: "planner" },
		at: state.at,
		seq: state.seq,
		...(state.heldBy ? { heldBy: { login: state.heldBy.login } } : {}),
		...(changed
			? { changedSince: { readyRevision: state.revision, currentRevision: documentRevision } }
			: {}),
		...(changed && checking ? { checking: true as const } : {}),
	};
}

/** The plan's state as the Planner's reads give it, or nothing while it was never marked. */
export function planStateFacts(state: PlanState | undefined, documentRevision: number) {
	if (!state) return undefined;
	return {
		state: state.state,
		revision: state.revision,
		reason: state.reason,
		seq: state.seq,
		by: state.by.kind === "member"
			? { kind: "member" as const, login: state.by.login }
			: { kind: "planner" as const },
		at: state.at,
		ready: planStateReady(state, documentRevision),
		changed_since_ready: changedSinceReady(state, documentRevision),
		...(state.heldBy ? { held_by: { login: state.heldBy.login } } : {}),
	};
}

/** One line for a read's header: what the plan is now, why, and the `seq` to base a mark on. */
export function planStateLine(
	facts: Pick<
		NonNullable<ReturnType<typeof planStateFacts>>,
		"ready" | "changed_since_ready" | "by" | "revision" | "reason" | "seq" | "held_by"
	>,
): string {
	let now = facts.ready ? "ready" : "draft";
	let by = facts.by.kind === "member" && facts.by.login ? `@${facts.by.login}` : "the Planner";
	let marked = facts.changed_since_ready
		? `changed since ${by} marked it ready at revision ${facts.revision}`
		: `marked by ${by} at revision ${facts.revision}: ${facts.reason}`;
	let held = facts.held_by
		? `; @${facts.held_by.login} holds it a draft until a member marks it ready or asks you to`
		: "";
	return `${now}, ${marked} (seq ${facts.seq})${held}`;
}

/** What a member's mark replaced, and whether they gave their own reason, for its Chat line. */
export type PlanStateMarked = { previous?: PlanState; typed: boolean };

/**
 * The Chat line for a member's mark, with a fixed id so posting it twice keeps one line. It quotes
 * the member's reason only when they gave one, and the Planner's when a Mark ready overrode its
 * draft.
 */
export function planStateNotice(
	channelId: string,
	state: PlanState,
	{ previous, typed }: PlanStateMarked,
): { id: string; text: string } {
	let who = state.by.kind === "member" ? `@${state.by.login}` : "The Planner";
	let did = state.state === "ready"
		? `marked the plan ready at revision ${state.revision}`
		: "converted the plan to a draft";
	let why = typed ? `: ${state.reason}` : "";
	let over = state.state === "ready" && previous?.state === "draft"
			&& previous.by.kind === "planner"
		? ` (the Planner had it as a draft: ${previous.reason})`
		: "";
	let text = `${who} ${did}${why}${over}`;
	return {
		id: `plan-state:${channelId}:${state.seq}`,
		text: /[.!?]$/.test(text) ? text : `${text}.`,
	};
}

/** The plan state and revision a stored document's sidecar holds, or nothing if it holds none. */
export function storedPlanState(
	sidecar: unknown,
): { state?: PlanState; revision: number } | undefined {
	let stored = sidecar as { planState?: unknown; revision?: unknown } | null | undefined;
	if (typeof stored?.revision !== "number") return undefined;
	let state = restorePlanState(stored.planState, stored.revision);
	return { ...(state ? { state } : {}), revision: stored.revision };
}

/** A created document's plan state as `orchestrate list` gives it, or nothing if never marked. */
export function createdPlanState(state: PlanState | undefined, documentRevision: number) {
	if (!state) return undefined;
	return {
		state: state.state,
		reason: state.reason,
		revision: state.revision,
		...(changedSinceReady(state, documentRevision)
			? { changedSince: { readyRevision: state.revision, currentRevision: documentRevision } }
			: {}),
	};
}
