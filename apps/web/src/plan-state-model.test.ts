import { describe, expect, it } from "bun:test";

import { planStateLook, planStatePrompt, planStateRefusal } from "./plan-state-model";

import type { PlanStateView } from "@chopin/protocol/implementation";

let now = Date.parse("2026-12-01T10:10:00.000Z");
let draft: PlanStateView = {
	state: "draft",
	reason: "Planning is writing the formal files",
	revision: 14,
	by: { kind: "planner" },
	at: "2026-12-01T10:07:00.000Z",
	seq: 2,
};
let ready: PlanStateView = {
	state: "ready",
	reason: "Spec and SPOTs are in and published",
	revision: 14,
	by: { kind: "planner" },
	at: "2026-12-01T10:04:00.000Z",
	seq: 1,
};

describe("the plan's state in Build", () => {
	it("reads a Planner's draft with its reason, who set it, and Mark ready for a member", () => {
		expect(planStateLook(draft, 14, now, true)).toEqual({
			state: "draft",
			label: "Draft",
			changed: false,
			reason: "Planning is writing the formal files",
			byline: "Marked as draft by chopin at revision 14, 3m ago",
			checking: false,
			action: { state: "ready", label: "Mark ready…" },
		});
	});

	it("offers Convert to draft on a ready plan, and nothing to someone who can't edit", () => {
		expect(planStateLook(ready, 14, now, true)).toMatchObject({
			state: "ready",
			label: "Ready",
			byline: "Marked ready by chopin at revision 14, 6m ago",
			action: { state: "draft", label: "Convert to draft…" },
		});
		expect(planStateLook(ready, 14, now, false).action).toBeUndefined();
	});

	it("greys out Convert to draft while a build runs, saying why and what to do, and leaves Mark ready be", () => {
		expect(planStateLook(ready, 14, now, true, { stoppable: true }).action).toEqual({
			state: "draft",
			label: "Convert to draft…",
			disabled: "A build is running. Stop it first to convert the plan to a draft.",
		});
		// Only whoever started the build can stop it; anyone else waits for it to end.
		expect(planStateLook(ready, 14, now, true, { stoppable: false }).action).toEqual({
			state: "draft",
			label: "Convert to draft…",
			disabled: "A build is running. Convert the plan to a draft once it ends.",
		});
		expect(planStateLook(ready, 14, now, true).action).toEqual({
			state: "draft",
			label: "Convert to draft…",
		});
		// A plan changed since it was marked ready, as a running rebuild leaves it, can still be marked.
		expect(planStateLook({ ...ready, revision: 12 }, 14, now, true, { stoppable: true }).action)
			.toEqual({ state: "ready", label: "Mark ready…" });
		expect(planStateLook(ready, 14, now, false, { stoppable: false }).action).toBeUndefined();
	});

	it("reads a ready mark from an older revision as a draft until it is checked again", () => {
		let look = planStateLook(
			{ ...ready, revision: 12, checking: true },
			14,
			now,
			true,
		);
		expect(look).toMatchObject({
			state: "draft",
			label: "Draft",
			changed: true,
			reason: "The plan changed after it was marked ready at revision 12. "
				+ "It stays a draft until chopin checks revision 14.",
			byline: "Marked ready by chopin at revision 12, 6m ago",
			checking: true,
			action: { state: "ready", label: "Mark ready…" },
		});
		// The server's own word that it changed reads the same.
		expect(planStateLook(
			{ ...ready, revision: 12, changedSince: { readyRevision: 12, currentRevision: 14 } },
			14,
			now,
			true,
		)).toMatchObject({ state: "draft", changed: true, checking: false });
	});

	it("names a member's mark once, in the byline, when they gave no words of their own", () => {
		let marked: PlanStateView = {
			...ready,
			reason: "Marked ready by @mona",
			by: { kind: "member", login: "mona" },
		};
		expect(planStateLook(marked, 14, now, true)).toMatchObject({
			reason: "",
			byline: "Marked ready by @mona at revision 14, 6m ago",
		});
		let converted: PlanStateView = {
			...draft,
			reason: "Converted to draft by @mona",
			by: { kind: "member", login: "mona" },
		};
		expect(planStateLook(converted, 14, now, true)).toMatchObject({
			reason: "",
			byline: "Converted to draft by @mona at revision 14, 3m ago",
		});
		expect(
			planStateLook({ ...converted, reason: "The checkout route needs a rethink" }, 14, now, true),
		)
			.toMatchObject({ reason: "The checkout route needs a rethink" });
	});
	it("says a member's Convert to draft holds the plan until a member marks it ready or asks the Planner to", () => {
		let held: PlanStateView = {
			...draft,
			reason: "Converted to draft by @mona",
			by: { kind: "member", login: "mona" },
			heldBy: { login: "mona" },
		};
		expect(planStateLook(held, 14, now, true)).toMatchObject({
			state: "draft",
			held: "Held as a draft by @mona until a member marks it ready or asks the Planner to.",
			action: { state: "ready", label: "Mark ready…" },
		});
		// Still held through the Planner's own later draft.
		expect(planStateLook({ ...draft, heldBy: { login: "mona" } }, 14, now, true).held)
			.toBe("Held as a draft by @mona until a member marks it ready or asks the Planner to.");
		expect(planStateLook(draft, 14, now, true).held).toBeUndefined();
	});
});

describe("confirming a change of the plan's state", () => {
	it("quotes the draft's reason before a member marks it ready, and says Chat records it", () => {
		expect(planStatePrompt(draft, "ready", 14)).toEqual({
			title: "Mark the plan ready to build?",
			body: "chopin left it a draft: “Planning is writing the formal files”. Marking it ready "
				+ "lets anyone build revision 14 now. Chat records that you marked it.",
			confirm: "Mark ready",
		});
	});

	it("says which revision changed since a ready mark", () => {
		expect(planStatePrompt({ ...ready, revision: 12 }, "ready", 14).body).toBe(
			"It changed after it was marked ready at revision 12, and chopin hasn’t checked revision "
				+ "14 yet. Marking it ready lets anyone build revision 14 now. Chat records that you "
				+ "marked it.",
		);
	});

	it("says a draft holds Build plan until it is marked ready again", () => {
		expect(planStatePrompt(ready, "draft", 14)).toEqual({
			title: "Convert the plan to a draft?",
			body: "Build plan stays off until the plan is marked ready again. "
				+ "Chat records that you converted it.",
			confirm: "Convert to draft",
		});
	});

	it("asks the member to look again when the plan moved meanwhile", () => {
		for (let error of ["stale-revision", "revision-conflict"]) {
			expect(planStateRefusal(error))
				.toBe("The plan changed meanwhile. Check the latest version, then try again.");
		}
		expect(planStateRefusal(undefined))
			.toBe("Couldn’t change the plan’s state. Check your connection, then try again.");
	});

	it("says a build that started while the member was asked holds the draft until it ends", () => {
		expect(planStateRefusal("building"))
			.toBe("A build started meanwhile. Convert the plan to a draft once it ends.");
	});
});
