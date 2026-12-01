import { expect, test } from "bun:test";
import {
	changedSinceReady,
	markPlanState,
	planStateBlocker,
	planStateNotice,
	planStateReady,
	restorePlanState,
} from "./plan-state";

import type { PlanState, PlanStateMark } from "./plan-state";

let at = () => new Date("2026-12-01T10:00:00.000Z");
let planner = { kind: "planner" as const };
let ana = { kind: "member" as const, id: "u1", login: "ana" };

/** Apply `mark` and return the mark held after it, failing the test if it was refused. */
function held(current: PlanState | undefined, mark: PlanStateMark, revision: number): PlanState {
	let outcome = markPlanState(current, mark, revision, at);
	if (outcome.kind !== "recorded") throw new Error(`refused: ${outcome.kind}`);
	return outcome.state;
}

test("a plan never marked builds as before marks existed", () => {
	expect(planStateReady(undefined, 7)).toBe(true);
	expect(planStateBlocker(undefined, 7)).toBeUndefined();
});

test("a draft holds Build with the Planner's reason", () => {
	let outcome = markPlanState(
		undefined,
		{ state: "draft", revision: 3, reason: "  Writing the formal files  ", by: planner, key: "k1" },
		3,
		at,
	);
	expect(outcome).toEqual({
		kind: "recorded",
		changed: true,
		state: {
			state: "draft",
			revision: 3,
			reason: "Writing the formal files",
			by: planner,
			at: "2026-12-01T10:00:00.000Z",
			seq: 1,
			keys: ["k1"],
		},
	});
	let state = outcome.kind === "recorded" ? outcome.state : undefined;
	expect(planStateReady(state, 3)).toBe(false);
	expect(planStateBlocker(state, 3)).toBe("The plan is a draft: Writing the formal files");
});

test("ready belongs to the revision it was marked on: any later edit makes it a draft again", () => {
	let state = held(
		undefined,
		{ state: "ready", revision: 5, reason: "Spec and tests are in", by: planner, key: "k1" },
		5,
	);
	expect(planStateReady(state, 5)).toBe(true);
	expect(planStateBlocker(state, 5)).toBeUndefined();
	expect(changedSinceReady(state, 5)).toBe(false);
	expect(planStateReady(state, 6)).toBe(false);
	expect(changedSinceReady(state, 6)).toBe(true);
	expect(planStateBlocker(state, 6)).toBe(
		"The plan changed after it was marked ready at revision 5; it is a draft until the Planner "
			+ "checks revision 6.",
	);
});

test("ready is accepted only for the document's current revision, and stored for it", () => {
	let mark = { state: "ready" as const, reason: "ok", by: planner, key: "k" };
	expect(markPlanState(undefined, { ...mark, revision: 4 }, 6)).toEqual({
		kind: "stale-revision",
		revision: 6,
	});
	expect(markPlanState(undefined, { ...mark, revision: 7 }, 6)).toEqual({
		kind: "revision-conflict",
		revision: 6,
	});
	expect(markPlanState(undefined, { ...mark, state: "draft", revision: 7 }, 6)).toEqual({
		kind: "revision-conflict",
		revision: 6,
	});
	expect(held(undefined, { ...mark, revision: 6 }, 6).revision).toBe(6);
});

test("a late mark for an older revision never undoes a newer one", () => {
	let ready = held(undefined, {
		state: "ready",
		revision: 8,
		reason: "Published",
		by: planner,
		key: "a",
	}, 8);
	// A run that started at revision 6 ends late and says the plan is a draft.
	expect(
		markPlanState(ready, {
			state: "draft",
			revision: 6,
			reason: "Run blocked",
			by: planner,
			key: "b",
		}, 8),
	).toEqual({ kind: "stale-revision", revision: 8 });
	// At the same revision the later mark wins: a member converts it back to a draft.
	let draft = held(ready, {
		state: "draft",
		revision: 8,
		reason: "Needs the refund rule",
		by: ana,
		key: "c",
	}, 8);
	expect(draft.state).toBe("draft");
	expect(draft.by).toEqual(ana);
	expect(draft.seq).toBe(2);
});

test("a key applied before changes nothing, however many marks came since", () => {
	let start = {
		state: "draft" as const,
		revision: 2,
		reason: "Writing",
		by: planner,
		key: "run-1:start",
	};
	let first = held(undefined, start, 2);
	let failed = held(first, { ...start, reason: "Couldn't publish", key: "run-1:end" }, 2);
	let marked = held(failed, {
		state: "ready",
		revision: 2,
		reason: "Looks right",
		by: ana,
		key: "m1",
	}, 2);
	// The run's first call arrives again after both: the member's Ready stands.
	expect(markPlanState(marked, start, 2, at)).toEqual({
		kind: "recorded",
		state: marked,
		changed: false,
	});
	expect(marked.keys).toEqual(["run-1:start", "run-1:end", "m1"]);
});

test("only the newest 256 keys are kept", () => {
	let state: PlanState | undefined;
	for (let index = 0; index < 300; index++) {
		state = held(state, {
			state: "draft",
			revision: 1,
			reason: "Writing",
			by: planner,
			key: `k${index}`,
		}, 1);
	}
	expect(state!.keys).toHaveLength(256);
	expect(state!.keys[0]).toBe("k44");
	expect(state!.seq).toBe(300);
});

test("a ready based on a mark that has moved is refused with the mark held now", () => {
	let published = held(undefined, {
		state: "draft",
		revision: 1,
		reason: "Writing",
		by: planner,
		key: "a",
	}, 1);
	expect(published.seq).toBe(1);
	// The Planner read seq 1 and decides the plan is ready; a member converts it to a draft first.
	let converted = held(
		published,
		{ state: "draft", revision: 1, reason: "Hold on", by: ana, key: "b" },
		1,
	);
	expect(
		markPlanState(
			converted,
			{ state: "ready", revision: 1, reason: "Published", by: planner, key: "c", basedOn: 1 },
			1,
		),
	).toEqual({ kind: "conflict", state: converted });
	// Based on what it reads now, it is accepted.
	let ready = held(
		converted,
		{
			state: "ready",
			revision: 1,
			reason: "Published",
			by: planner,
			key: "d",
			basedOn: 2,
			requestedAt: Date.parse("2026-12-01T10:00:00.000Z"),
		},
		1,
	);
	expect(ready.state).toBe("ready");
	// A plan never marked is based on 0.
	expect(
		markPlanState(undefined, {
			state: "ready",
			revision: 0,
			reason: "ok",
			by: planner,
			key: "e",
			basedOn: 3,
		}, 0),
	).toEqual({ kind: "conflict", state: undefined });
	expect(
		held(undefined, {
			state: "ready",
			revision: 0,
			reason: "ok",
			by: planner,
			key: "f",
			basedOn: 0,
		}, 0).seq,
	).toBe(1);
});

test("a member's draft holds against the Planner until a member marks it ready or asks it to", () => {
	let drafted = held(undefined, {
		state: "draft",
		revision: 3,
		reason: "Hold on",
		by: ana,
		key: "a",
	}, 3);
	let draftedAt = "2026-12-01T10:00:00.000Z";
	expect(drafted.heldBy).toEqual({ id: "u1", login: "ana", at: draftedAt });
	let ready = { state: "ready" as const, revision: 3, reason: "Looks done", by: planner };
	// A turn nobody asked for, such as a check after an edit, can't lift it.
	expect(markPlanState(drafted, { ...ready, key: "b", basedOn: 1 }, 3)).toEqual({
		kind: "member-draft",
		state: drafted,
	});
	// The Planner's own draft keeps the hold.
	let writing = held(drafted, {
		state: "draft",
		revision: 3,
		reason: "Writing",
		by: planner,
		key: "c",
	}, 3);
	expect(writing.heldBy).toEqual({ id: "u1", login: "ana", at: draftedAt });
	expect(markPlanState(writing, { ...ready, key: "d", basedOn: 2 }, 3).kind).toBe("member-draft");
	// A request made before the member's draft, such as a turn already running, can't lift it.
	expect(
		markPlanState(
			writing,
			{ ...ready, key: "d", basedOn: 2, requestedAt: Date.parse(draftedAt) - 1 },
			3,
		).kind,
	).toBe("member-draft");
	// In a turn a member asked for at or after it, it may mark it ready, which lifts the hold.
	let asked = held(
		writing,
		{ ...ready, key: "e", basedOn: 2, requestedAt: Date.parse(draftedAt) },
		3,
	);
	expect(asked.state).toBe("ready");
	expect(asked.heldBy).toBeUndefined();
	// A member's own Mark ready lifts it too, and a later Planner draft holds nothing.
	let again = held(asked, { state: "draft", revision: 3, reason: "Wait", by: ana, key: "f" }, 3);
	let marked = held(again, { state: "ready", revision: 3, reason: "Go", by: ana, key: "g" }, 3);
	expect(marked.heldBy).toBeUndefined();
	expect(
		held(marked, { state: "draft", revision: 3, reason: "Writing", by: planner, key: "h" }, 3)
			.heldBy,
	)
		.toBeUndefined();
});

test("a member's mark says what they did, their reason only when they gave one, and the Planner's draft it overrode", () => {
	let drafted = held(undefined, {
		state: "draft",
		revision: 13,
		reason: "Writing the formal files",
		by: planner,
		key: "a",
	}, 14);
	let ready = held(drafted, {
		state: "ready",
		revision: 14,
		reason: "Marked ready by @ana",
		by: ana,
		key: "b",
	}, 14);
	expect(planStateNotice("d", ready, { previous: drafted, typed: false })).toEqual({
		id: "plan-state:d:2",
		text: "@ana marked the plan ready at revision 14 (the Planner had it as a draft: Writing the "
			+ "formal files).",
	});
	expect(planStateNotice("d", ready, { typed: false }).text)
		.toBe("@ana marked the plan ready at revision 14.");
	let converted = held(ready, {
		state: "draft",
		revision: 14,
		reason: "Converted to draft by @ana",
		by: ana,
		key: "c",
	}, 14);
	expect(planStateNotice("d", converted, { previous: ready, typed: false }).text)
		.toBe("@ana converted the plan to a draft.");
	let typed = held(converted, {
		state: "draft",
		revision: 14,
		reason: "Needs the refund rule",
		by: ana,
		key: "e",
	}, 14);
	expect(planStateNotice("d", typed, { previous: converted, typed: true }).text)
		.toBe("@ana converted the plan to a draft: Needs the refund rule.");
});

test("a stored mark is read back only for a revision the document has", () => {
	let stored = {
		state: "ready",
		revision: 3,
		reason: "Published",
		by: { kind: "member", id: "u1", login: "ana" },
		at: "2026-12-01T10:00:00.000Z",
		seq: 4,
		keys: ["a", "b"],
	};
	expect(restorePlanState(undefined, 3)).toBeUndefined();
	expect(restorePlanState(stored, 3)).toEqual(stored as never);
	let holding = {
		...stored,
		state: "draft",
		heldBy: { id: "u1", login: "ana", at: "2026-12-01T09:00:00.000Z" },
	};
	expect(restorePlanState(holding, 3)).toEqual(holding as never);
	for (
		let bad of [
			{ ...stored, revision: 4 },
			{ ...stored, state: "published" },
			{ ...stored, reason: "" },
			{ ...stored, reason: "x".repeat(501) },
			{ ...stored, by: { kind: "member" } },
			{ ...stored, seq: 0 },
			{ ...stored, keys: [] },
			{ ...stored, keys: Array.from({ length: 257 }, (_, index) => `k${index}`) },
			{ ...stored, extra: true },
			{ ...stored, heldBy: { login: "ana" } },
		]
	) {
		expect(() => restorePlanState(bad, 3)).toThrow();
	}
});
