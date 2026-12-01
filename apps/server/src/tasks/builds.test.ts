import { expect, test } from "bun:test";
import { openPlan } from "../testing/plan";
import * as Plan from "../plan/service";
import { applyPlanState, implementationGraphs } from "./plan-graphs";
import { pickBuild, queueBuild, reportBuild, restoreBuilds } from "./builds";

let task = {
	id: "first",
	title: "First task",
	context: "Launcher tracer",
	goal: "Prove the handoff",
	acceptance: ["Starts locally", "Reports to Chopin"],
	dependsOn: [],
};
let checkout = { repository: "owner/repository", branch: "main", commit: "a".repeat(40) };

async function prepared() {
	let context = await openPlan("# Settled plan\n");
	await implementationGraphs().revise(context.plan, {
		planRevision: 0,
		graphRevision: 0,
		operations: [{ op: "add", task }],
	});
	return context;
}

test("approval queues the reviewed graph once and pickup survives reopening", async () => {
	let { plan, backend, server } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	let first = await queueBuild(plan, input);
	expect(first.state).toBe("queued");
	expect(await queueBuild(plan, input)).toEqual(first);
	expect(await pickBuild(plan, "U_other", "laptop")).toBeUndefined();
	expect(await pickBuild(plan, "U_test", "other")).toBeUndefined();
	expect((await pickBuild(plan, "U_test", "laptop"))?.state).toBe("starting");
	expect(await pickBuild(plan, "U_test", "laptop")).toBeUndefined();
	let id = plan.id;
	await Plan.close(plan);
	let reopened = await Plan.open(id, backend, server);
	expect(reopened.builds[0].id).toBe(first.id);
	expect(reopened.builds[0].machineId).toBe("M_laptop");
	expect(await pickBuild(reopened, "U_test", "laptop")).toBeUndefined();
	await Plan.close(reopened);
});

test("a build keeps the plan source it started from across a reopen, and one recorded since its press is refused", async () => {
	let { plan, backend, server } = await prepared();
	let planSource = { revision: 0, branch: "plans/one", commit: "c".repeat(40) };
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout: {
			repository: checkout.repository,
			branch: planSource.branch,
			commit: planSource.commit,
		},
	};
	plan.planSources = [planSource];
	// The press was checked before the Planner recorded it: that press is refused.
	await expect(queueBuild(plan, { ...input, checkout })).rejects.toThrow("plan source has changed");
	let queued = await queueBuild(plan, { ...input, planSource });
	expect(queued.planSource).toEqual(planSource);
	let id = plan.id;
	await Plan.close(plan);
	let reopened = await Plan.open(id, backend, server);
	expect(reopened.planSources).toEqual([planSource]);
	expect(reopened.builds[0]!.planSource).toEqual(planSource);
	await Plan.close(reopened);
});

test("a stale graph approval or an accepted comment cannot queue a build", async () => {
	let { plan } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 2,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	await expect(queueBuild(plan, input)).rejects.toThrow("reviewed graph has changed");
	plan.threads.set("accepted", { id: "accepted", status: "accepted", notes: [] } as never);
	await expect(queueBuild(plan, { ...input, graphRevision: 1 }))
		.rejects.toThrow("accepted comments awaiting plan changes");
	expect(plan.graph?.versions[0].state).toBe("draft");
	expect(plan.builds).toEqual([]);
	plan.threads.clear();
	await Plan.close(plan);
});

test("a draft plan can't queue a build in the step that commits it, and its mark survives a reopen", async () => {
	let { plan, backend, server } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	let member = { kind: "member" as const, id: "U_ana", login: "ana" };
	// Ready when Build was pressed; a member converts it to a draft before the build commits.
	await Plan.exclusive(
		plan,
		() =>
			applyPlanState(plan, {
				state: "ready",
				revision: 0,
				reason: "Spec is in",
				by: member,
				key: "a",
			}),
	);
	await Plan.exclusive(
		plan,
		() =>
			applyPlanState(plan, {
				state: "draft",
				reason: "Needs the refund rule",
				by: member,
				key: "b",
			}),
	);
	await expect(queueBuild(plan, input)).rejects.toThrow(
		"The plan is a draft: Needs the refund rule",
	);
	expect(plan.builds).toEqual([]);
	let id = plan.id;
	await Plan.close(plan);
	let reopened = await Plan.open(id, backend, server);
	expect(reopened.planState).toMatchObject({
		state: "draft",
		revision: 0,
		seq: 2,
		keys: ["a", "b"],
	});
	await Plan.exclusive(
		reopened,
		() =>
			applyPlanState(reopened, {
				state: "ready",
				revision: 0,
				reason: "Settled",
				by: member,
				key: "c",
			}),
	);
	expect((await queueBuild(reopened, input)).state).toBe("queued");
	await Plan.close(reopened);
});

test("open decisions do not stop a build from queueing, and stay open", async () => {
	let { plan } = await prepared();
	let record = { id: "open", status: "open" } as never;
	plan.records.set("open", record);
	plan.records.set("again", { id: "again", status: "reopened" } as never);
	let queued = await queueBuild(plan, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	});
	expect(queued.state).toBe("queued");
	expect(plan.graph?.versions[0].state).toBe("approved");
	// Building never answers or closes a decision.
	expect(plan.records.get("open")).toBe(record);
	expect(plan.records.get("again")?.status).toBe("reopened");
	plan.records.clear();
	await Plan.close(plan);
});

test("a failed durable commit publishes neither approval nor a build", async () => {
	let { plan, storage } = await prepared();
	let frames: unknown[] = [];
	plan.server = {
		publish: (_topic: string, frame: string) => frames.push(JSON.parse(frame)),
	} as never;
	let commit = storage.collaboration.commit;
	storage.collaboration.commit = async () => {
		throw new Error("offline");
	};
	await expect(
		queueBuild(plan, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
			user: "U_test",
			connectionId: "laptop",
			machineId: "M_laptop",
			repositoryId: "R_test",
			checkout,
		}),
	)
		.rejects.toThrow("offline");
	expect(plan.graph?.versions[0].state).toBe("draft");
	expect(plan.builds).toEqual([]);
	expect(frames).toEqual([]);
	storage.collaboration.commit = commit;
	await Plan.close(plan);
});

test("failed pickup requires an explicit idempotent retry of the reviewed build", async () => {
	let { plan } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	try {
		let first = await queueBuild(plan, input);
		await pickBuild(plan, input.user, input.connectionId);
		await reportBuild(plan, input.user, input.connectionId, first.id, {
			state: "failed",
			error: "Agent could not start",
		});
		expect(Plan.implementationActive(plan)).toBe(false);
		expect((await queueBuild(plan, input)).id).toBe(first.id);
		let retry = { ...input, retryOf: first.id };
		let second = await queueBuild(plan, retry);
		expect(second.id).not.toBe(first.id);
		expect(second.retryOf).toBe(first.id);
		expect((await queueBuild(plan, retry)).id).toBe(second.id);
		expect(plan.builds).toHaveLength(2);
		expect(Plan.implementationActive(plan)).toBe(true);
	} finally {
		await Plan.close(plan);
	}
});

test("a duplicate review cannot silently select another owner or checkout", async () => {
	let { plan } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	try {
		let first = await queueBuild(plan, input);
		await expect(queueBuild(plan, { ...input, user: "other", connectionId: "other" }))
			.rejects.toThrow("review the existing build");
		await expect(queueBuild(plan, { ...input, checkout: { ...checkout, commit: "b".repeat(40) } }))
			.rejects.toThrow("review the existing build");
		await expect(queueBuild(plan, { ...input, retryOf: first.id }))
			.rejects.toThrow("review the existing build");
		expect(plan.builds).toHaveLength(1);
	} finally {
		await Plan.close(plan);
	}
});

test("a build records when it finished, apart from when it was asked for", async () => {
	let { plan } = await prepared();
	let input = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	};
	try {
		let first = await queueBuild(plan, input);
		// Asked for an hour before it finishes.
		plan.builds[0] = {
			...plan.builds[0]!,
			createdAt: new Date(Date.now() - 3_600_000).toISOString(),
		};
		await pickBuild(plan, input.user, input.connectionId);
		await reportBuild(plan, input.user, input.connectionId, first.id, { state: "running" });
		expect(plan.builds[0]?.finishedAt).toBeUndefined();
		let before = Date.now();
		await reportBuild(plan, input.user, input.connectionId, first.id, { state: "stopped" });
		let finishedAt = plan.builds[0]?.finishedAt;
		expect(finishedAt).toBeDefined();
		expect(Date.parse(finishedAt!)).toBeGreaterThanOrEqual(before - 1);
		// The same report again, as a retried connector request, keeps the first time.
		await reportBuild(plan, input.user, input.connectionId, first.id, { state: "stopped" });
		expect(plan.builds[0]?.finishedAt).toBe(finishedAt);
	} finally {
		await Plan.close(plan);
	}
});

test("a build stored before machines were recorded still restores, with no machine", () => {
	let legacy = {
		id: crypto.randomUUID(),
		user: "U_test",
		connectionId: "laptop",
		repositoryId: "R_test",
		checkout,
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		createdAt: new Date().toISOString(),
		expiresAt: 0,
		state: "stopped",
	};
	let [restored] = restoreBuilds([legacy], "R_test");
	expect(restored).toEqual(legacy as typeof restored);
	expect(restored?.machineId).toBeUndefined();
});
