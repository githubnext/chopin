import { expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";
import { openPlan } from "../testing/plan";
import * as Plan from "../plan/service";
import { applyPlanState, implementationGraphs } from "./plan-graphs";
import { pickBuild, queueBuild, reportBuild, restoreBuilds } from "./builds";
import { signedOutSince } from "../auth/session";

let task = {
	id: "first",
	title: "First task",
	context: "Launcher tracer",
	goal: "Check the handoff",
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

test("a build's start is kept no later than the database's clock says, which sign out everywhere is stamped on", async () => {
	let { plan, backend } = await prepared();
	// This server's clock runs two hours ahead of the database's.
	let database = new Date(Date.now() - 2 * 60 * 60_000);
	backend.storage.now = async () => database;
	await backend.storage.users.put({ id: "U_test", login: "mona", avatarUrl: "", now: database });
	let build = await queueBuild(plan, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	});
	expect(build.createdAt).toBe(database.toISOString());
	// Signed out everywhere a minute later by the database's clock: the build began before that.
	await backend.storage.sessions.deleteForUser("U_test", new Date(database.getTime() + 60_000));
	expect(await signedOutSince(backend.storage, "U_test", Date.parse(build.createdAt))).toBe(true);
});

test("a build counts from when it was asked for, on the database's clock, before its person's standing was read", async () => {
	let { plan } = await prepared();
	let asked = new Date(Date.now() - 60 * 60_000);
	let build = await queueBuild(plan, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout,
	}, asked);
	expect(build.createdAt).toBe(asked.toISOString());
});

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

test("a draft waits for a running build to end, whoever asks, while Mark ready and a replayed key go through", async () => {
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
	let member = { kind: "member" as const, id: "U_ana", login: "ana" };
	let mark = (value: Parameters<typeof applyPlanState>[1]) =>
		Plan.exclusive(plan, () => applyPlanState(plan, value));
	let ready = {
		state: "ready" as const,
		revision: 0,
		reason: "Spec is in",
		by: { kind: "planner" as const },
		key: "ready",
	};
	let draft = {
		state: "draft" as const,
		reason: "Needs the refund rule",
		by: member,
		key: "draft",
	};
	try {
		expect(await mark(ready)).toMatchObject({ kind: "recorded", changed: true });
		let build = await queueBuild(plan, input);
		// Queued, starting and running alike: neither a member's draft nor the Planner's lands.
		expect(await mark(draft)).toEqual({ kind: "building" });
		await pickBuild(plan, input.user, input.connectionId);
		expect(await mark({ ...draft, by: { kind: "planner" }, key: "planner-draft" }))
			.toEqual({ kind: "building" });
		await reportBuild(plan, input.user, input.connectionId, build.id, { state: "running" });
		expect(await mark({ ...draft, revision: 0 })).toEqual({ kind: "building" });
		expect(plan.planState).toMatchObject({ state: "ready", seq: 1, keys: ["ready"] });
		// A key already applied answers as it did, and Mark ready is never held.
		expect(await mark(ready)).toMatchObject({ kind: "recorded", changed: false });
		expect(await mark({ ...ready, reason: "Checked again", by: member, key: "again" }))
			.toMatchObject({ kind: "recorded", changed: true, state: { state: "ready", seq: 2 } });
		// Once the build ends the same draft lands: a refused key was never applied.
		await reportBuild(plan, input.user, input.connectionId, build.id, { state: "stopped" });
		expect(await mark(draft)).toMatchObject({
			kind: "recorded",
			changed: true,
			state: { state: "draft", seq: 3, heldBy: { login: "ana" } },
		});
	} finally {
		await Plan.close(plan);
	}
});

/** Holds the commit `holds` picks until released, as a slow store does, while its step locks. */
function slowed(context: Awaited<ReturnType<typeof prepared>>, holds: () => boolean) {
	let { storage } = context;
	let commit = storage.collaboration.commit;
	let reached = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	storage.collaboration.commit = async (...args: Parameters<typeof commit>) => {
		if (holds()) {
			reached.resolve();
			await release.promise;
		}
		return commit.apply(storage.collaboration, args);
	};
	return {
		reached: reached.promise,
		release() {
			storage.collaboration.commit = commit;
			release.resolve();
		},
	};
}

/** Whether a promise has settled yet, read later. */
function settled(promise: Promise<unknown>): () => boolean {
	let done = false;
	void promise.then(() => (done = true), () => (done = true));
	return () => done;
}

test("a draft and a build take the plan's lock in turn, so whichever comes second sees the first", async () => {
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
	let draft = {
		state: "draft" as const,
		reason: "Needs the refund rule",
		by: { kind: "member" as const, id: "U_ana", login: "ana" },
		key: "draft",
	};
	// A build commits first: the draft waits for its step, then finds it queued.
	let first = await prepared();
	try {
		let store = slowed(first, () => first.plan.builds.length > 0);
		let queued = queueBuild(first.plan, input);
		await store.reached;
		let marked = Plan.exclusive(first.plan, () => applyPlanState(first.plan, draft));
		let done = settled(marked);
		await Bun.sleep(20);
		expect(done()).toBe(false);
		store.release();
		expect((await queued).state).toBe("queued");
		expect(await marked).toEqual({ kind: "building" });
		expect(first.plan.planState).toBeUndefined();
	} finally {
		await Plan.close(first.plan);
	}

	// A draft commits first: Build waits for its step, then refuses the draft plan.
	let second = await prepared();
	try {
		let store = slowed(second, () => second.plan.planState?.state === "draft");
		let marked = Plan.exclusive(second.plan, () => applyPlanState(second.plan, draft));
		await store.reached;
		let queued = queueBuild(second.plan, input);
		let done = settled(queued);
		await Bun.sleep(20);
		expect(done()).toBe(false);
		store.release();
		expect(await marked).toMatchObject({ kind: "recorded", changed: true });
		await expect(queued).rejects.toThrow("The plan is a draft: Needs the refund rule");
		expect(second.plan.builds).toEqual([]);
	} finally {
		await Plan.close(second.plan);
	}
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
			error: chopinWords("Agent could not start"),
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
