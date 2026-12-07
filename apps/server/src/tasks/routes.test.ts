import { expect, setSystemTime, spyOn, test } from "bun:test";
import { MICROVMS } from "../testing/microvms";
import { roomRefusal } from "@chopin/protocol/agent-failure";
import { NO_ROOM as CONNECTOR_NO_ROOM } from "../../../connector/src/told-chopin";
import { Machines } from "../auth/machines";
import { Sessions, signedOutSince, signOutGeneration } from "../auth/session";
import { Admission } from "../auth/admission";
import { Router } from "../http/router";
import { openPlan, openSiblingPlan } from "../testing/plan";
import * as Plan from "../plan/service";
import { CONNECTOR_PROTOCOL_HEADER, resourcesHeaders } from "@chopin/protocol/connector";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "../experiments/routes";
import { implementationGraphs } from "./plan-graphs";
import { registerImplementationRoutes } from "./routes";
import { queueRebuild, requestBuild } from "./builds";
import { buildHolds } from "./build-holds";
import { announceImplementation, implementationStatus } from "./notifications";
import { buildNotices } from "./build-notices";
import { ExperimentError } from "@chopin/experiment";
import { ARCHIVED } from "./connector";
import { testLease } from "../storage/contract-support";
import { StorageUnreachable } from "../storage/errors";
import { POOL_OWNER } from "../experiments/connections";
import { noCapableMessage, POOL_RUNNER_RELEASE_MS } from "../experiments/routes";
import { POOL_RUNNER_RECOVERY_MS } from "../experiments/runner-machine";
import { MACHINE_LOST, NO_CAPABLE } from "./build-reasons";
import { RUN_REASONS } from "@chopin/protocol/reasons";
import { CONNECTOR_CAPABILITIES_HEADER, POOL_CHOICE } from "@chopin/protocol/connector";
import type { RepositoryStores } from "../machine-store/repositories";
import type { GitHubApp } from "../github/app";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "../chat/provider-secrets.test-fixtures";
import type { GitHub } from "../github/client";
import type { HostedAuth } from "../auth/routes";
import type { StorageAdapter } from "../storage/port";
import type { BuildNotice } from "./build-notices";
import type { PlanState } from "./plan-state";

let checkout = { repository: "owner/repository", branch: "main", commit: "a".repeat(40) };
/** The head of the repository's default branch on GitHub, where it differs from any checkout. */
const GITHUB_HEAD = "f".repeat(40);

/** A stored decision nobody has answered yet, or one somebody reopened. */
function decision(id: string, status: "open" | "reopened" = "open") {
	return {
		id,
		status,
		origin: "planner",
		definition: {
			questions: [{
				id: `${id}-question`,
				header: "Rollout",
				question: "How should we deploy?",
				multiple: false,
				options: [
					{ id: `${id}-canary`, label: "Canary", description: "" },
					{ id: `${id}-rolling`, label: "Rolling", description: "" },
				],
			}],
		},
		history: [],
		optionOrigins: {},
		editors: [],
	} as never;
}

test("a request storage can't serve answers 503, to ask again in 5 s", async () => {
	let context = await setup();
	context.storage.channels.get = () => {
		throw new StorageUnreachable("cannot reach storage", "connection refused", undefined);
	};
	let response = await context.call(context.path);
	expect([response.status, response.headers.get("retry-after")]).toEqual([503, "5"]);
	expect(await response.json()).toEqual({ error: "storage is unavailable" });
});

test("Build names required investigations and refuses to queue until they are resolved", async () => {
	let context = await setup();
	try {
		await paired(context);
		let optional = await context.experiments.service.create(
			context.plan.id,
			"U_test",
			"Explore UI",
		);
		let value = await context.experiments.service.create(
			context.plan.id,
			"U_test",
			"Measure startup",
			crypto.randomUUID(),
			undefined,
			"Choose a startup approach from measured evidence",
		);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildReady).toBe(false);
		expect(snapshot.buildInvestigations).toEqual([{
			id: value.id,
			brief: "Measure startup",
			reason: "Choose a startup approach from measured evidence",
		}]);
		expect(snapshot.buildInvestigations.some((item: { id: string }) => item.id === optional.id))
			.toBe(false);
		let response = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(response.status).toBe(409);
		expect((await response.json()).error).toContain("required investigations");
		expect(context.plan.builds).toHaveLength(0);
		await context.experiments.service.stop(value.id, "failed", "Disconnected");
		expect((await (await context.call(context.path)).json()).buildReady).toBe(false);
		await context.experiments.service.stop(optional.id, "cancelled");
	} finally {
		await Plan.close(context.plan);
	}
});
/**
 * Build plan presses kept while the document's Planner sleeps, around the real build starter: `press`
 * keeps one under the browser login `cookie` names (the setup's own by default), and `attach` lets the
 * Planner run, which starts the build each kept press asked for. The database's clock is `ahead` of
 * this process's (behind, where negative), and moves on a second with each read.
 */
async function keptPresses(context: Awaited<ReturnType<typeof setup>>, ahead: number) {
	let database = Date.now() + ahead;
	let adapter: StorageAdapter = context.storage;
	adapter.now = async () => new Date(database += 1_000);
	let attached = false;
	let notices: string[] = [];
	/** Told after each read of the presser's sign-out everywhere once the build has started. */
	let hooks: { readAfterStart?: (count: number) => Promise<void> } = {};
	let started = false;
	let reads = 0;
	let holds = buildHolds({
		store: context.storage.buildHolds,
		lease: () => context.lease,
		now: () => new Date(),
		storedNow: () => adapter.now!(),
		attached: async () => attached,
		ask: async () => {},
		writes: async () => true,
		sessionLive: async sessionId => context.auth.sessions.isLive(sessionId),
		// As the server asks it.
		signedOutEverywhere: async (userId, asked, generation) => {
			let signedOut = await signedOutSince(context.storage, userId, asked, generation);
			if (started) await hooks.readAfterStart?.(++reads);
			return signedOut;
		},
		signOutGeneration: userId => signOutGeneration(context.storage, userId),
		channel: id => context.storage.channels.get(id),
		start: input => {
			started = true;
			return context.implementations.startPlanBuild(input);
		},
		built: async () => false,
		forget: async () => "forgotten",
		busy: () => undefined,
		withdraw: async () => {},
		notice: async (_channelId, text) => void notices.push(text),
		changed: () => {},
	});
	let channelId = context.plan.id;
	/**
	 * Keeps a press as the server does: made as of now (`pressedAt`), then its browser's sign-in is
	 * checked, then `between` runs, then it is admitted under that sign-in.
	 */
	let press = async (cookie = context.cookie, between?: () => Promise<void>) => {
		let pressed = await holds.pressedAt("U_test");
		let session = await context.auth.sessions.authenticate(
			new Request(`${context.auth.config.origin}/`, {
				headers: { cookie: cookie.split(";")[0]! },
			}),
		);
		await between?.();
		return holds.admit({
			press: {
				channelId,
				id: crypto.randomUUID(),
				userId: "U_test",
				handle: "test",
				repository: {
					id: "R_test",
					owner: "owner",
					name: "repository",
					defaultBranch: "main",
				},
				planRevision: context.plan.revision,
				options: { retry: true, ...pressed },
			},
			current: () => context.plan.revision,
			ask: async () => {},
			refusal: async () => ({ reason: "waiting", message: "Waiting for a machine." }),
			sessionId: session!.session.id,
		});
	};
	return {
		press,
		attach: async () => {
			attached = true;
			await holds.run(channelId);
			return context.plan.builds.at(-1)!;
		},
		notices,
		hooks,
		/** Lets every look at the kept press already under way end, the Planner still asleep. */
		settle: () => holds.run(channelId),
		/** Moves the database's clock by `ms`, back where negative. */
		step: (ms: number) => {
			database += ms;
		},
	};
}

test("a Build plan press whose presser is signed out everywhere between the press and its admission is never kept, and builds nothing", async () => {
	let context = await setup();
	try {
		await paired(context);
		let kept = await keptPresses(context, 0);
		// Its time is read, then its browser's sign-in checked, then the sign-out everywhere lands.
		let admitted = await kept.press(context.cookie, async () => {
			await context.auth.sessions.signOutEverywhere("U_test");
		});
		expect(admitted).toEqual({ kind: "signed-out" });
		expect(await kept.attach()).toBeUndefined();
		expect(context.plan.builds).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build plan press kept while the Planner slept, whose presser was then signed out everywhere, starts no build once its Planner attaches, and Chat says why", async () => {
	let context = await setup();
	try {
		await paired(context);
		// This process's clock runs ten minutes ahead of the database's.
		let kept = await keptPresses(context, -10 * 60_000);
		expect(await kept.press()).toMatchObject({ kind: "held" });
		await context.auth.sessions.signOutEverywhere("U_test");
		expect(await kept.attach()).toBeUndefined();
		expect(context.plan.builds).toEqual([]);
		expect(kept.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build plan press kept while the Planner slept starts no build when its presser is signed out everywhere after the last check before it is recorded", async () => {
	let context = await setup();
	try {
		await paired(context);
		let kept = await keptPresses(context, 0);
		expect(await kept.press()).toMatchObject({ kind: "held" });
		// The second read once its build started is the last before the build is recorded: the
		// sign-out lands just after it, before the record.
		kept.hooks.readAfterStart = async count => {
			if (count === 2) await context.auth.sessions.signOutEverywhere("U_test");
		};
		expect(await kept.attach()).toBeUndefined();
		expect(context.plan.builds).toEqual([]);
		expect(kept.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build plan press kept while the Planner slept starts no build after its presser is signed out everywhere, though the database's clock stepped back before that sign-out", async () => {
	let context = await setup();
	try {
		await paired(context);
		let kept = await keptPresses(context, 0);
		expect(await kept.press()).toMatchObject({ kind: "held" });
		await kept.settle();
		// As after a failover to a primary whose clock is behind: the sign-out's time is an hour
		// before the press's, and only the sign-out generation the press kept tells them apart.
		kept.step(-60 * 60_000);
		await context.auth.sessions.signOutEverywhere("U_test");
		// Finished, so it is no longer refused for being pending: only its generation refuses it.
		for (let i = 0; i < 200; i++) {
			if ((await context.storage.sessions.signOutStanding("U_test")).at !== "pending") break;
			await Bun.sleep(5);
		}
		let standing = await context.storage.sessions.signOutStanding("U_test");
		expect(standing.at).toBeInstanceOf(Date);
		expect(await kept.attach()).toBeUndefined();
		expect(context.plan.builds).toEqual([]);
		expect(kept.notices).toEqual([
			"This build didn't start because you signed out everywhere after pressing Build. "
			+ "Press Build again to start it.",
		]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build plan press kept while the Planner slept still builds after its presser signs out of one browser", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let kept = await keptPresses(context, 0);
		expect(await kept.press()).toMatchObject({ kind: "held" });
		// Signed out of the browser that pressed, as its Sign out does: the person keeps their access.
		expect(
			await context.auth.sessions.revoke(
				new Request(`${context.auth.config.origin}/auth/logout`, {
					headers: { cookie: context.cookie.split(";")[0]! },
				}),
			),
		).toBeDefined();
		let built = await kept.attach();
		expect(built).toBeDefined();
		expect(kept.notices).toEqual([]);
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		let running = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect(running.isError).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build plan press made after its presser signed in again builds, though this process's clock is behind the database's", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let kept = await keptPresses(context, 10 * 60_000);
		await context.auth.sessions.signOutEverywhere("U_test");
		let again = await context.auth.sessions.issue("U_test", {
			accessToken: "test",
			accessExpiresIn: 28_800,
			refreshToken: "refresh",
			refreshExpiresIn: 15_897_600,
		});
		expect(await kept.press(again.cookie)).toMatchObject({ kind: "held" });
		let built = await kept.attach();
		expect(await signedOutSince(context.storage, "U_test", Date.parse(built.createdAt))).toBe(
			false,
		);
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		let running = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect(running.isError).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("a browser's Build counts from before its sign-in was read: signing its person out everywhere after that refuses it", async () => {
	let context = await setup();
	try {
		await paired(context);
		// The database's clock, an hour behind this server's, moves on with each read.
		let at = Date.now() - 60 * 60_000;
		let adapter: StorageAdapter = context.storage;
		adapter.now = async () => new Date(at += 1_000);
		// Their sign-in answers the Build, then they are signed out everywhere before it is queued.
		let access = context.auth.github.repositoryAccess.bind(context.auth.github);
		let signedOut = false;
		context.auth.github.repositoryAccess = async (...args) => {
			let repository = await access(...args);
			if (!signedOut) {
				signedOut = true;
				await context.auth.sessions.signOutEverywhere("U_test");
			}
			return repository;
		};
		let response = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(response.status).toBe(200);
		let build = await response.json();
		expect(await signedOutSince(context.storage, "U_test", Date.parse(build.createdAt))).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});
test("a Build or rebuild asked without a sign-in is refused before the database's clock is read", async () => {
	let context = await setup();
	try {
		let reads = 0;
		let adapter: StorageAdapter = context.storage;
		adapter.now = async () => {
			reads++;
			return new Date();
		};
		let build = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
		for (let path of [context.path, `${context.path}/rebuild`]) {
			let response = await context.call(path, build, undefined, undefined, "");
			expect(response.status).toBe(401);
		}
		expect(reads).toBe(0);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a browser's rebuild counts from before its sign-in was read, as a Build does", async () => {
	let { context } = await deliveredLive();
	try {
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		let at = Date.now() - 60 * 60_000;
		let adapter: StorageAdapter = context.storage;
		adapter.now = async () => new Date(at += 1_000);
		let access = context.auth.github.repositoryAccess.bind(context.auth.github);
		let signedOut = false;
		context.auth.github.repositoryAccess = async (...args) => {
			let repository = await access(...args);
			if (!signedOut) {
				signedOut = true;
				await context.auth.sessions.signOutEverywhere("U_test");
			}
			return repository;
		};
		let response = await context.call(
			`/api/channels/${context.plan.id}/implementation/rebuild`,
			{},
		);
		expect(response.status).toBe(200);
		let rebuild = await response.json();
		expect(rebuild.kind).toBe("rebuild");
		expect(await signedOutSince(context.storage, "U_test", Date.parse(rebuild.createdAt))).toBe(
			true,
		);
	} finally {
		await Plan.close(context.plan);
	}
});
test("a browser's Build asked for before its person was signed out everywhere goes no further, though the database's clock read earlier when the sign-out finished", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let database = Date.now();
		let adapter: StorageAdapter = context.storage;
		adapter.now = async () => new Date(database);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		// The database's clock steps back an hour, as after a failover, before they are signed out
		// everywhere: the sign-out's time is earlier than the build's.
		database -= 60 * 60_000;
		await context.auth.sessions.signOutEverywhere("U_test");
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		expect(claim.isError).toBe(true);
		expect(claim.content[0].text).toStartWith(
			"invalid-state: @test was signed out of Chopin everywhere, so this run goes no further.",
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a member marks the plan a draft or ready, and Build waits while it is a draft", async () => {
	let marked: string[] = [];
	let context = await setup({
		planStateMarked: (_id, state) =>
			marked.push(`${state.by.kind} ${state.state}@${state.revision}`),
		planStateChecking: (_id, revision) => revision === 1,
	});
	let mark = (value: unknown) => context.call(`/api/channels/${context.plan.id}/plan-state`, value);
	try {
		await paired(context);
		let before = await (await context.call(context.path)).json();
		expect(before.planState).toBeUndefined();
		expect(before.buildReady).toBe(true);

		let draft = await mark({ state: "draft", revision: 0, reason: "Writing the plan files" });
		expect(draft.status).toBe(200);
		expect((await draft.json()).planState).toMatchObject({
			state: "draft",
			reason: "Writing the plan files",
			revision: 0,
			by: { kind: "member", login: "test" },
			seq: 1,
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildReady).toBe(false);
		expect(snapshot.blockers).toEqual(["The plan is a draft: Writing the plan files"]);
		let build = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(build.status).toBe(409);
		expect((await build.json()).error).toBe("The plan is a draft: Writing the plan files");
		expect(context.plan.builds).toHaveLength(0);

		let ahead = await mark({ state: "ready", revision: 1 });
		expect(ahead.status).toBe(409);
		expect(await ahead.json()).toEqual({ error: "revision-conflict", revision: 0 });
		let ready = await mark({ state: "ready", revision: 0 });
		expect((await ready.json()).planState).toMatchObject({
			state: "ready",
			reason: "Marked ready by @test",
			seq: 2,
		});
		snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildReady).toBe(true);
		expect(snapshot.blockers).toEqual([]);
		expect(marked).toEqual(["member draft@0", "member ready@0"]);

		// Any later edit makes it a draft again until it is checked on the new revision.
		expect((await edit(context.plan, "A later paragraph.")).ok).toBe(true);
		snapshot = await (await context.call(context.path)).json();
		expect(snapshot.planState).toMatchObject({
			state: "ready",
			revision: 0,
			changedSince: { readyRevision: 0, currentRevision: 1 },
			checking: true,
		});
		expect(snapshot.blockers).toContain(
			"The plan changed after it was marked ready at revision 0; it is a draft until the Planner "
				+ "checks revision 1.",
		);
		let stale = await mark({ state: "ready", revision: 0 });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toEqual({ error: "stale-revision", revision: 1 });

		let invalid = await mark({ state: "ready", revision: 1, basedOn: 2 });
		expect(invalid.status).toBe(400);
	} finally {
		await Plan.close(context.plan);
	}
});

test("while a build runs, a member's Convert to draft is refused with why until it ends, and Mark ready goes through", async () => {
	let marked: string[] = [];
	let context = await setup({
		planStateMarked: (_id, state) =>
			marked.push(`${state.by.kind} ${state.state}@${state.revision}`),
	});
	let mark = (value: unknown) => context.call(`/api/channels/${context.plan.id}/plan-state`, value);
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		// One press, retried with its key.
		let draft = { state: "draft", revision: 0, idempotencyKey: "press" };
		let queued = await mark(draft);
		expect(queued.status).toBe(409);
		expect(await queued.json()).toEqual({
			error: "building",
			message: "A build of this plan is running, so the plan can't be converted to a draft until "
				+ "it ends. Only the person who started the build can stop it, in Build; otherwise wait "
				+ "for it to finish.",
		});
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		let running = await mark(draft);
		expect(running.status).toBe(409);
		expect((await running.json()).error).toBe("building");
		expect(context.plan.planState).toBeUndefined();
		expect((await mark({ state: "ready", revision: 0 })).status).toBe(200);

		expect((await context.call(`${context.path}/stop`, { id: built.id })).status).toBe(200);
		let converted = await mark(draft);
		expect(converted.status).toBe(200);
		expect((await converted.json()).planState).toMatchObject({
			state: "draft",
			by: { kind: "member", login: "test" },
			seq: 2,
		});
		expect(marked).toEqual(["member ready@0", "member draft@0"]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build its person was signed out everywhere since goes no further: a running report is refused, and its end is still told", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		// Signed out everywhere after the build was asked for, by the clock builds keep their time by.
		await context.storage.sessions.deleteForUser("U_test", new Date(Date.now() + 1), context.lease);
		let words =
			"invalid-state: @test was signed out of Chopin everywhere, so this run goes no further.";
		let running = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect(running.isError).toBe(true);
		expect(running.content[0].text).toStartWith(words);
		let renewed = await tool(context, connection.token, "renew_implementation_build", {
			id: built.id,
		});
		expect(renewed.content[0].text).toStartWith(words);
		let failed = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped.",
		});
		expect(failed.isError).toBeUndefined();
		expect(context.plan.builds.find(build => build.id === built.id)?.state).toBe("failed");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a rebuild that runs holds Convert to draft as a first build does", async () => {
	let { context, rebuild } = await rebuilding();
	let mark = () =>
		context.call(`/api/channels/${context.plan.id}/plan-state`, {
			state: "draft",
			revision: context.plan.revision,
		});
	try {
		let refused = await mark();
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("building");
		expect((await context.call(`${context.path}/stop`, { id: rebuild.build.id })).status).toBe(200);
		expect((await mark()).status).toBe(200);
	} finally {
		await Plan.close(context.plan);
	}
});

test("only someone who can push may mark the plan", async () => {
	let context = await setup();
	try {
		let readonly = await context.auth.sessions.issue("U_test", {
			accessToken: "readonly",
			accessExpiresIn: 28_800,
			refreshToken: "refresh",
			refreshExpiresIn: 15_897_600,
		});
		let response = await context.call(
			`/api/channels/${context.plan.id}/plan-state`,
			{ state: "ready", revision: 0 },
			undefined,
			undefined,
			readonly.cookie,
		);
		expect(response.status).toBe(403);
		expect(context.plan.planState).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

async function prepare(plan: Plan.Plan) {
	await implementationGraphs().revise(plan, {
		planRevision: 0,
		graphRevision: 0,
		operations: [{
			op: "add",
			task: {
				id: "first",
				title: "First",
				context: "Tracer",
				goal: "Launch",
				acceptance: ["Starts", "Reports"],
				dependsOn: [],
			},
		}],
	});
}

async function setup(
	options: {
		/** While set, reading the stored machine choices fails, as a locked table does. */
		unreadable?: { locked: boolean };
		/** How long after a restart a build's machine may come back and carry it on. */
		resumeMs?: number;
		/** Builds start from what the server reads on GitHub, where these commits are. */
		github?: { commits: Set<string> };
		planStateMarked?: (channelId: string, state: PlanState) => void;
		planStateChecking?: (channelId: string, revision: number) => boolean;
		/** The GitHub App, which reads a repository for the pool. */
		app?: GitHubApp;
		/** Launches' logins to their repositories' databases, as a fake ends them. */
		repositoryStores?: Pick<RepositoryStores, "endSlot" | "withdrawn">;
		/** GITHUB_APP_WORKFLOW_REPOSITORIES: whose builds may change `.github/workflows`. */
		workflowRepositories?: ReadonlySet<string>;
	} = {},
) {
	let context = await openPlan("# Launcher plan\n");
	let github = {
		async user(token: string) {
			return { id: token === "other" ? "U_other" : "U_test", login: "test", avatarUrl: "" };
		},
		async repository(token: string) {
			return {
				id: "R_test",
				owner: "owner",
				name: "repository",
				fullName: checkout.repository,
				defaultBranch: "main",
				private: true,
				url: "https://github.test",
				permissions: { pull: true, push: token !== "readonly", admin: false },
			};
		},
		async repositoryAccess(token: string) {
			return github.repository(token, "owner", "repository");
		},
		...(options.github
			? {
				async branchHead() {
					return "b".repeat(40);
				},
				async hasCommit(_token: string, _owner: string, _name: string, sha: string) {
					return options.github!.commits.has(sha);
				},
			}
			: {}),
	} as unknown as GitHub;
	let config = {
		origin: "https://chopin.test",
		appSlug: "chopin",
		clientId: "test",
		clientSecret: "test",
		encryptionKey: new Uint8Array(32).fill(4),
		operators: new Set(["test"]),
		...(options.workflowRepositories ? { workflowRepositories: options.workflowRepositories } : {}),
	};
	let sessions = new Sessions(context.storage, true, () => context.now);
	await context.storage.users.put({
		id: "U_other",
		login: "other",
		avatarUrl: "",
		now: context.now,
	});
	let other = await sessions.issue("U_other", {
		accessToken: "other",
		accessExpiresIn: 28_800,
		refreshToken: "refresh",
		refreshExpiresIn: 15_897_600,
	});
	let issued = await sessions.issue("U_test", {
		accessToken: "test",
		accessExpiresIn: 28_800,
		refreshToken: "refresh",
		refreshExpiresIn: 15_897_600,
	});
	let auth: HostedAuth = {
		config,
		github,
		sessions,
		storage: context.storage,
		admission: new Admission(config, github, () => context.now.getTime()),
		clock: () => context.now,
		machines: new Machines(context.storage, () => new Date(), {
			lease: () => context.lease,
		}),
	};
	let plans = new Map([[context.plan.id, context.plan]]);
	let router!: Router;
	let implementations!: ReturnType<typeof registerImplementationRoutes>;
	let experiments!: ReturnType<typeof registerExperimentRoutes>;
	// Connections, run tokens and build assignments live in the process: a restart starts anew
	// over the same storage and documents.
	let start = () => {
		router = new Router();
		let current = registerExperimentRoutes(router, auth, {
			lease: () => context.lease,
			// The test's clock, which also times its runners' waits: only the test moves it.
			monotonic: () => context.now.getTime(),
			changed: () => {},
			context: async () => ({ source: "# Launcher plan", revision: 0 }),
			implementations: () => implementations,
			app: options.app ?? readerApp,
			...(options.repositoryStores
				? { repositoryStores: options.repositoryStores as RepositoryStores }
				: {}),
		});
		experiments = current;
		implementations = registerImplementationRoutes(router, auth, {
			...(options.resumeMs === undefined ? {} : { resumeMs: options.resumeMs }),
			...(options.planStateMarked ? { planStateMarked: options.planStateMarked } : {}),
			...(options.planStateChecking ? { planStateChecking: options.planStateChecking } : {}),
			connections: current.connections,
			takers: current.takers,
			mayTake: current.mayTake,
			pool: current.pool,
			launchRead: current.launchRead,
			sourceFor: options.github ? current.sourceFor : async (_connection, documentId, plan) => {
				// No GitHub here: work starts from a commit standing in for the default branch's head.
				let channel = await context.storage.channels.get(documentId);
				if (!channel) throw new ExperimentError("no-workspace", "no-workspace");
				let source = { ...checkout, repositoryId: channel.repositoryId, commit: GITHUB_HEAD };
				if (plan) return { ...source, commit: plan.commit, branch: plan.branch };
				return source;
			},
			busy: async connectionId =>
				(await current.service.store.active()).some(item =>
					item.connectionId === connectionId && ["running", "publishing"].includes(item.state)
				),
			withPlan: async (id, action) => {
				let plan = plans.get(id);
				if (!plan) throw new Error("document is unavailable");
				return action(plan);
			},
		});
	};
	start();
	await prepare(context.plan);
	let path = `/api/channels/${context.plan.id}/implementation`;
	let call = async (
		url: string,
		value?: unknown,
		token?: string,
		origin = config.origin,
		cookie = issued.cookie,
		/** The connector protocol the caller speaks; null sends none, as a coding agent does. */
		protocol: number | null = CONNECTOR_PROTOCOLS.max,
		/** Other headers, such as what a connector reports of its machine. */
		extra: Record<string, string> = {},
	) => {
		let response = await router.handle(
			new Request(config.origin + url, {
				method: value ? "POST" : "GET",
				headers: {
					origin,
					cookie: cookie.split(";")[0],
					...(token ? { authorization: `Bearer ${token}` } : {}),
					// What a current connector sends; browser routes ignore it.
					...(protocol === null ? {} : { [CONNECTOR_PROTOCOL_HEADER]: String(protocol) }),
					...MICROVMS,
					...extra,
				},
				...(value ? { body: JSON.stringify(value) } : {}),
			}),
		);
		if (!response) throw new Error("missing route");
		return response;
	};
	return {
		...context,
		auth,
		get router() {
			return router;
		},
		path,
		call,
		cookie: issued.cookie,
		otherCookie: other.cookie,
		get implementations() {
			return implementations;
		},
		get experiments() {
			return experiments;
		},
		plans,
		/** The server restarts: everything it kept in memory is gone. */
		restart: start,
	};
}

/**
 * A machine the pool runs builds on: paired by an operator, owned by nobody, connected as a pool
 * VM's connector does. `machineToken` registers it again (`reconnect`).
 */
async function paired(context: Awaited<ReturnType<typeof setup>>, label = "pool-1") {
	let { token, machine } = await context.auth.machines.pairPool(label);
	let opened = await (await context.call(
		"/api/connector/connections",
		{ label, checkouts: [] },
		token,
		undefined,
		undefined,
		undefined,
		{ [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
	)).json();
	return { ...opened, id: machine.id, machineToken: token };
}
/**
 * A pool machine that left with nothing of its document started is waited for, as it may only be
 * changing connections (a boot's one-shot connection hands over to its service's): it stays away
 * past `POOL_RUNNER_RECOVERY_MS`, and the pool's next read finds it gone.
 */
async function stayedAway(context: Awaited<ReturnType<typeof setup>>) {
	await context.call("/api/pool/demand");
	context.now.setTime(context.now.getTime() + POOL_RUNNER_RECOVERY_MS + 1_000);
	await context.call("/api/pool/demand");
}
/** The pool machine registers again with its machine token, as the connector does after a drop. */
async function reconnect(
	context: Awaited<ReturnType<typeof setup>>,
	machine: string,
	label = "pool-1",
) {
	return (await context.call(
		"/api/connector/connections",
		{ label, checkouts: [] },
		machine,
		undefined,
		undefined,
		undefined,
		{ [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
	)).json();
}
function implementationPath(id: string) {
	return `/api/channels/${id}/implementation`;
}

/**
 * The limits the last `wait_for_work` answer told its pool machine's agents run under. Every answer
 * to a pool machine carries them, so `tool` keeps them here, apart from what it answers.
 */
let told: unknown;

async function tool(
	context: Awaited<ReturnType<typeof setup>>,
	token: string,
	name: string,
	args: unknown = {},
	protocol?: number | null,
	headers?: Record<string, string>,
) {
	let response = await context.call(
		"/connector/mcp",
		{
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name, arguments: args },
		},
		token,
		undefined,
		undefined,
		protocol,
		headers,
	);
	let text = await response.text();
	let body = JSON.parse(text);
	// A refusal before the tool runs, such as an unknown credential, is the HTTP answer itself.
	if (!body.result) return { status: response.status, ...body };
	let result = body.result;
	if (result.isError) return result;
	let answer = JSON.parse(result.content[0].text);
	if (name !== "wait_for_work") return answer;
	let { resources, ...answered } = answer;
	told = resources;
	return answered;
}

test("the build owner can stop from the browser without losing reported pull requests", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	await tool(context, claim.runToken, "start_task", {
		taskId: "first",
		idempotencyKey: "start-first",
	});
	await tool(context, claim.runToken, "report_pr", {
		taskId: "first",
		idempotencyKey: "pr-first",
		url: "https://github.com/owner/repository/pull/7",
		state: "open",
	});
	let path = `${context.path}/stop`;
	expect((await context.call(path, { id: built.id }, undefined, "https://untrusted.test")).status)
		.toBe(403);
	expect(
		(await context.call(path, { id: built.id }, undefined, undefined, context.otherCookie)).status,
	)
		.toBe(403);
	let readonly = await context.auth.sessions.issue("U_other", {
		accessToken: "readonly",
		accessExpiresIn: 28_800,
		refreshToken: "refresh",
		refreshExpiresIn: 15_897_600,
	});
	expect((await context.call(path, { id: built.id }, undefined, undefined, readonly.cookie)).status)
		.toBe(403);
	expect((await context.call(path, { id: crypto.randomUUID() })).status).toBe(409);
	expect((await context.call(path, { id: built.id })).status).toBe(200);
	expect((await context.call(path, { id: built.id })).status).toBe(200);
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot.build).toMatchObject({ state: "failed", error: "Stopped in Chopin." });
	expect(context.experiments.connections.heldBy(connection.id)).toEqual([]);
	expect(context.plan.live).toBeUndefined();
	// The stop ends the run the build claimed, which keeps what it reported and opens the document.
	expect(Plan.implementationActive(context.plan)).toBe(false);
	expect(snapshot.lifecycle.execution.state).toBe("idle");
	expect(snapshot.lifecycle.history.at(-1).progress.tasks[0].pullRequest.url)
		.toBe("https://github.com/owner/repository/pull/7");
	expect(
		(await tool(context, connection.token, "renew_implementation_build", { id: built.id })).isError,
	)
		.toBe(true);
	expect(
		(await tool(context, claim.runToken, "complete_task", {
			taskId: "first",
			idempotencyKey: "late-complete",
			summary: "Finished after stop",
		})).isError,
	).toBe(true);
	await Plan.close(context.plan);
});

test("a person's Stop names who stopped the build to its machine, its run record and Chat", async () => {
	let context = await setup();
	try {
		let { connection, built } = await running(context);
		expect((await context.call(`${context.path}/stop`, { id: built.id })).status).toBe(200);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.build).toMatchObject({ state: "failed", stoppedBy: "test" });
		expect(snapshot.lifecycle.history.at(-1).outcome).toEqual({
			kind: "revision_requested",
			reason: "Stopped in Chopin by @test.",
		});
		// The machine's next heartbeat hears that a person stopped it, not that it was refused.
		let refused = await tool(context, connection.token, "renew_implementation_build", {
			id: built.id,
			documentId: context.plan.id,
		});
		expect(refused.isError).toBe(true);
		expect(refused.content[0].text).toBe("build-stopped: Stopped in Chopin by @test.");
		expect(buildNotices(context.plan).at(-1)?.text).toBe("Build stopped by @test.");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build that failed on its model provider's wait keeps when it can run again, wherever it ends", async () => {
	let context = await setup();
	try {
		let { connection, built, claim } = await running(context);
		// The claim says this Chopin takes the time, so a connector sends it apart from its words.
		expect(claim.takesRetryAt).toBe(true);
		let retryAt = Date.now() + 1_200_000;
		let error =
			"Its AI provider's rate limit was reached (HTTP 429, github-copilot/claude-opus-5.5).";
		// Only a failed build has a time to try again.
		let refused = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
			retryAt,
		});
		expect(refused.isError).toBe(true);
		let ended = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error,
			retryAt,
		});
		expect(ended).toEqual({ accepted: true, ending: { kind: "failed", error, retryAt } });
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.build).toMatchObject({ state: "failed", error, retryAt });
		// Its run, which began, is returned to planning with the build's reason: the shape the web's
		// Build plan holds on until the wait ends (`planBlocker`).
		expect(snapshot.lifecycle.execution).toEqual({ state: "idle" });
		expect(snapshot.lifecycle.history.at(-1)).toMatchObject({
			run: { id: built.id },
			outcome: { kind: "revision_requested", reason: error },
		});
		expect(buildNotices(context.plan).at(-1)).toMatchObject({
			text: `Build failed: ${error.replace(/\.$/, "")}.`,
			retryAt,
			handoff: { kind: "failed", reason: error, retryAt },
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build whose agent never started may say what it last printed, which goes to the server's log alone, never to the build or its Chat", async () => {
	let context = await setup();
	let warned = spyOn(console, "warn").mockImplementation(() => {});
	try {
		let { connection, built, claim } = await running(context);
		// The claim says this Chopin takes them; an older one refuses a report with lines.
		expect(claim.takesLines).toBe(true);
		let lines = [
			{ source: "launcher", text: "bwrap: Can't find source path /work/agent: No such file" },
			{ source: "backend", text: `token ghp_${"A".repeat(36)} was refused` },
		];
		// Only a failed build has them, and only in their shape and bounds.
		for (
			let refused of [
				{ state: "stopped", lines },
				{
					state: "failed",
					error: "Local work failed. Inspect the connector terminal.",
					lines: [{ source: "stderr", text: "x" }],
				},
			]
		) {
			expect(
				(await tool(context, connection.token, "report_implementation_build", {
					id: built.id,
					...refused,
				})).isError,
			).toBe(true);
		}
		let error = "Local work failed. Inspect the connector terminal.";
		let report = {
			id: built.id,
			state: "failed",
			error,
			lines,
			idempotencyKey: crypto.randomUUID(),
		};
		let ended = await tool(context, connection.token, "report_implementation_build", report);
		expect(ended).toEqual({ accepted: true, ending: { kind: "failed", error } });
		// The same report again, after a lost answer, logs nothing more.
		expect(await tool(context, connection.token, "report_implementation_build", report)).toEqual(
			ended,
		);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.build).toMatchObject({ state: "failed", error });
		let shown = JSON.stringify([snapshot, buildNotices(context.plan)]);
		expect(shown).not.toContain("bwrap");
		expect(shown).not.toContain("refused");
		let logged = warned.mock.calls.map(call => call.join(" "))
			.filter(said => said.includes("what it last printed"));
		expect(logged).toHaveLength(1);
		expect(logged[0]).toContain(`build ${built.id} of document ${context.plan.id}`);
		expect(logged[0]).toContain(
			"launcher: bwrap: Can't find source path /work/agent: No such file",
		);
		expect(logged[0]).toContain("backend: token [redacted] was refused");
		expect(logged[0]).not.toContain("ghp_");
	} finally {
		warned.mockRestore();
		await Plan.close(context.plan);
	}
});

test("a connector that reports its agent's words, as one before 0.0.63 can, leaves Chopin only their kind, wherever the build's end shows", async () => {
	for (let [shape, words] of Object.entries(providerWordsWithSecrets())) {
		let context = await setup();
		let warn = spyOn(console, "warn").mockImplementation(() => {});
		try {
			let { connection, built } = await running(context);
			let ended = await tool(context, connection.token, "report_implementation_build", {
				id: built.id,
				state: "failed",
				error: words,
			});
			let said = "Its AI provider refused the sign-in or key it was given.";
			expect({ shape, ended }).toEqual({
				shape,
				ended: { accepted: true, ending: { kind: "failed", error: said } },
			});
			let snapshot = await (await context.call(context.path)).json();
			expect({ shape, error: snapshot.build.error }).toEqual({ shape, error: said });
			let told = JSON.stringify([snapshot, buildNotices(context.plan), context.plan.builds]);
			for (let secret of PROVIDER_SECRETS) {
				expect({ shape, leaked: told.includes(secret) }).toEqual({ shape, leaked: false });
			}
		} finally {
			warn.mockRestore();
			await Plan.close(context.plan);
		}
	}
});

test("a build whose agent blocked a task ends blocked, with its reason, wherever it shows", async () => {
	let context = await setup();
	try {
		let { connection, built, claim } = await running(context);
		await tool(context, claim.runToken, "start_task", { taskId: "first", idempotencyKey: "start" });
		await tool(context, claim.runToken, "block_task", {
			taskId: "first",
			idempotencyKey: "block",
			reason: "Missing source: the plan source files are not in the repository",
		});
		let ended = await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		expect(ended).toEqual({
			accepted: true,
			ending: {
				kind: "blocked",
				task: "First",
				reason: "Missing source: the plan source files are not in the repository",
			},
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.lifecycle.history.at(-1).outcome).toEqual({
			kind: "revision_requested",
			reason: "“First” is blocked: Missing source: the plan source files are not in the repository",
		});
		expect(buildNotices(context.plan).at(-1)?.text).toBe(
			"Build blocked on “First”: Missing source: the plan source files are not in the repository.",
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build whose agent blocked a task is handed to the Planner once, with its whole reason", async () => {
	let context = await setup();
	let handed: BuildNotice[] = [];
	let reopened: Plan.Plan | undefined;
	try {
		context.plan.persistence.onBuildNotice = (_id, notice) => {
			if (notice.handoff) handed.push(notice);
		};
		let { connection, built, claim } = await running(context);
		await tool(context, claim.runToken, "start_task", { taskId: "first", idempotencyKey: "start" });
		let reason = "Check run 7 ended blocked after both reviews: the return-value contract passed "
			+ "(2 passed, 0 failed), but a panic before the return is not ruled out, so the banner "
			+ "can still crash the page when the clock is unreadable; the contract has to say what "
			+ "happens then before the checks can close";
		await tool(context, claim.runToken, "block_task", {
			taskId: "first",
			idempotencyKey: "block",
			reason,
		});
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		expect(handed).toEqual([{
			id: `build-end:${built.id}`,
			text: expect.stringMatching(/^Build blocked on “First”: Check run 7 .*…\.$/),
			handoff: { buildId: built.id, kind: "blocked", task: "First", reason, pullRequests: [] },
		}]);
		// Announcing the same state again, or reopening the document as a restart does, hands over
		// nothing more.
		announceImplementation(context.plan);
		await Plan.persist(context.plan);
		reopened = await Plan.open(context.plan.id, context.backend, context.server);
		reopened.persistence.onBuildNotice = (_id, notice) => {
			if (notice.handoff) handed.push(notice);
		};
		announceImplementation(reopened);
		expect(handed).toHaveLength(1);
	} finally {
		if (reopened) await Plan.close(reopened);
		await Plan.close(context.plan);
	}
});

test("a build its agent ended with tasks left, or returned for changes, is handed to the Planner too", async () => {
	for (let returned of [false, true]) {
		let context = await setup();
		let handed: BuildNotice[] = [];
		try {
			context.plan.persistence.onBuildNotice = (_id, notice) => {
				if (notice.handoff) handed.push(notice);
			};
			let { connection, built, claim } = await running(context);
			let reason =
				"The task needs a contract for an unreadable clock, which the plan doesn't give.";
			if (returned) {
				let asked = await tool(context, claim.runToken, "request_revision", {
					reason,
					idempotencyKey: "revise",
				});
				expect(asked.isError).toBeUndefined();
			}
			await tool(context, connection.token, "report_implementation_build", {
				id: built.id,
				state: "stopped",
			});
			expect(handed.map(notice => notice.handoff)).toEqual([
				returned
					? { buildId: built.id, kind: "returned", reason, pullRequests: [] }
					: {
						buildId: built.id,
						kind: "unfinished",
						reason: "The build stopped before it finished.",
						tasksLeft: ["First"],
						pullRequests: [],
					},
			]);
		} finally {
			await Plan.close(context.plan);
		}
	}
});

test("a build a person stopped, in Chopin or at its machine's terminal, is not handed to the Planner", async () => {
	for (let where of ["chopin", "terminal"] as const) {
		let context = await setup();
		let handed: BuildNotice[] = [];
		try {
			context.plan.persistence.onBuildNotice = (_id, notice) => {
				if (notice.handoff) handed.push(notice);
			};
			let { connection, built } = await running(context);
			if (where === "chopin") {
				expect((await context.call(`${context.path}/stop`, { id: built.id })).status).toBe(200);
				expect(buildNotices(context.plan).at(-1)?.text).toBe("Build stopped by @test.");
			} else {
				// Ctrl-C at the connector's terminal, as it reports it.
				await tool(context, connection.token, "report_implementation_build", {
					id: built.id,
					state: "failed",
					error: "Stopped from the connector terminal.",
				});
				expect(buildNotices(context.plan).at(-1)?.text).toBe(
					"Build stopped: Stopped from the connector terminal.",
				);
			}
			expect(handed).toEqual([]);
		} finally {
			await Plan.close(context.plan);
		}
	}
});

test("a build that delivered tells its machine which pull requests it opened", async () => {
	let context = await setup();
	try {
		let { connection, built, claim } = await running(context);
		let url = "https://github.com/owner/repository/pull/7";
		for (
			let [name, args] of [
				["start_task", { taskId: "first", idempotencyKey: "start" }],
				["report_pr", { taskId: "first", idempotencyKey: "pr", url, state: "open" }],
				["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
				["report_verification", {
					idempotencyKey: "verified",
					passed: true,
					summary: "Reviewed.",
					reviewerMethod: "Ran the suite.",
					evidence: [{ taskId: "first", evidence: ["Suite passed."] }],
					tasksNeedingWork: [],
				}],
			] as const
		) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
		expect(
			await tool(context, connection.token, "report_implementation_build", {
				id: built.id,
				state: "stopped",
			}),
		).toEqual({ accepted: true, ending: { kind: "finished", pullRequests: [url], tasks: 1 } });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a stale Stop rejects a naturally ended build instead of claiming cancellation", async () => {
	for (let state of ["failed", "stopped"] as const) {
		let context = await setup();
		let connection = await paired(context);
		let build = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		await tool(context, connection.token, "claim_implementation_build", { id: build.id });
		await tool(context, connection.token, "report_implementation_build", { id: build.id, state });
		expect(context.plan.builds.at(-1)?.state).toBe(state);
		let stopped = await context.call(`${context.path}/stop`, { id: build.id });
		expect(stopped.status).toBe(409);
		expect(context.plan.builds.at(-1)?.state).toBe(state);
		expect(context.plan.builds.at(-1)?.stoppedAtRevision).toBeUndefined();
		await Plan.close(context.plan);
	}
});

test("build heartbeats persist changed activity without resetting its age on every renewal", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	let heartbeat = { id: built.id, documentId: context.plan.id, progress: "Running server tests" };
	expect((await tool(context, connection.token, "renew_implementation_build", heartbeat)).isError)
		.toBeUndefined();
	let first = (await (await context.call(context.path)).json()).build.activity;
	expect(first.text).toBe("Running server tests");
	expect(Number.isNaN(Date.parse(first.at))).toBe(false);
	await tool(context, connection.token, "renew_implementation_build", heartbeat);
	expect((await (await context.call(context.path)).json()).build.activity).toEqual(first);
	await tool(context, connection.token, "renew_implementation_build", {
		...heartbeat,
		progress: "Opening the pull request",
	});
	await Plan.close(context.plan);
	let stored = await context.storage.collaboration.load(context.plan.id, context.now);
	expect(
		(stored!.sidecar as { builds: Array<{ activity: { text: string } }> }).builds.at(-1)!.activity
			.text,
	)
		.toBe("Opening the pull request");
});

test("a heartbeat's raw shell command never reaches the build's activity", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	// An older connector forwards the agent's tool title, which for a shell tool is the command.
	await tool(context, connection.token, "renew_implementation_build", {
		id: built.id,
		progress: "sleep 900; git -C $CHOPIN_RUN_WORKTREES/rewire status --short",
	});
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot.build.activity.text).toBe("Running a command");
	expect(JSON.stringify(snapshot)).not.toContain("sleep 900");
	await Plan.close(context.plan);
});

test("a paired workspace claims a browser build once and reports through run-scoped MCP", async () => {
	let context = await setup();
	let connection = await paired(context);
	let snapshot = await (await context.call(context.path)).json();
	expect(JSON.stringify(snapshot)).not.toContain("Laptop");
	let review = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	};
	expect((await context.call(context.path, review, undefined, "https://untrusted.test")).status)
		.toBe(403);
	let built = await (await context.call(context.path, review)).json();
	expect(built.state).toBe("queued");
	expect((await (await context.call(context.path, review)).json()).id).toBe(built.id);
	expect((await (await context.call(context.path)).json()).startedBy).toBe("test");
	expect(await tool(context, connection.token, "wait_for_work")).toEqual({
		id: built.id,
		kind: "implementation",
		documentId: context.plan.id,
	});
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	expect(claim.build.id).toBe(built.id);
	expect(claim.live).toBe(false);
	// A pool machine runs everyone's build apart, as a guest launch.
	expect(claim.guest).toBe(true);
	// A claim whose answer was lost comes again: it gets the same claim, not a second run.
	expect(await tool(context, connection.token, "claim_implementation_build", { id: built.id }))
		.toEqual(claim);
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	let read = await tool(context, claim.runToken, "read_implementation");
	expect(read.document.source).toContain("Launcher plan");
	expect(read.graph.number).toBe(1);
	expect(read.run.id).toBe(built.id);
	await tool(context, claim.runToken, "start_task", {
		taskId: "first",
		idempotencyKey: "start-first",
	});
	await tool(context, claim.runToken, "block_task", {
		taskId: "first",
		idempotencyKey: "block-first",
		reason: "Choose the next tracer",
	});
	expect((await tool(context, claim.runToken, "claim_experiment", { id: built.id })).isError).toBe(
		true,
	);
	expect(
		(await tool(context, claim.runToken, "start_task", {
			id: "foreign",
			taskId: "first",
			idempotencyKey: "foreign",
		})).isError,
	).toBe(true);
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "stopped",
	});
	snapshot = await (await context.call(context.path)).json();
	expect(snapshot.build.session).toBe("acp-session");
	expect(snapshot.lifecycle.history.at(-1).progress.tasks[0].blocker).toBe(
		"Choose the next tracer",
	);
	expect((await tool(context, claim.runToken, "read_implementation")).isError).toBe(true);
	await Plan.close(context.plan);
});

test("Build proceeds while decisions are open and hands them to the builder as assumptions", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		context.plan.records.set("deploy", decision("deploy"));
		context.plan.records.set("again", decision("again", "reopened"));
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot).toMatchObject({ buildReady: true, blockers: [] });
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		expect(built.state).toBe("queued");
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		let read = await tool(context, claim.runToken, "read_implementation");
		expect(read.unapprovedDecisions.instructions).toContain("best judgment");
		expect(read.unapprovedDecisions.decisions).toEqual([
			{
				id: "deploy",
				questionId: "deploy-question",
				status: "open",
				prompt: "How should we deploy?",
				options: ["Canary", "Rolling"],
			},
			{
				id: "again",
				questionId: "again-question",
				status: "reopened",
				prompt: "How should we deploy?",
				options: ["Canary", "Rolling"],
			},
		]);
		// What the agent pastes into each pull request's body.
		expect(read.unapprovedDecisions.pullRequestSection).toContain("## Assumed, not yet approved");
		expect(read.unapprovedDecisions.pullRequestSection).toContain(
			"- How should we deploy? (Canary, Rolling)",
		);
		// The decisions stay open and answerable; building closed none of them.
		expect(context.plan.records.get("deploy")?.status).toBe("open");
		expect(context.plan.records.get("again")?.status).toBe("reopened");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a document with no open decision tells the builder nothing to assume", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect(await tool(context, claim.runToken, "read_implementation")).not.toHaveProperty(
			"unapprovedDecisions",
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build whose repository's workflow edits weren't allowed is told to leave them, and how an admin allows them", async () => {
	for (let allowed of [undefined, new Set(["owner/elsewhere"])]) {
		let context = await setup(allowed ? { workflowRepositories: allowed } : {});
		try {
			let connection = await paired(context);
			let built = await (await context.call(context.path, {
				planRevision: 0,
				graphVersion: 1,
				graphRevision: 1,
			})).json();
			let claim = await tool(context, connection.token, "claim_implementation_build", {
				id: built.id,
			});
			await tool(context, connection.token, "report_implementation_build", {
				id: built.id,
				state: "running",
				session: "acp-session",
			});
			let read = await tool(context, claim.runToken, "read_implementation");
			expect(read.workflowEdits).toEqual({
				allowed: false,
				instructions: "Leave every file under .github/workflows unchanged: GitHub refuses a push "
					+ "from this build that adds or changes one. If a task needs a workflow change, don't "
					+ "retry the push: call block_task for it with workflowEdits.blocked as the reason.",
				blocked: "Workflow edits are off for owner/repository, so Chopin's builds can't change "
					+ "files under .github/workflows. To allow them, a repository admin asks whoever runs "
					+ "this Chopin to add owner/repository to GITHUB_APP_WORKFLOW_REPOSITORIES.",
			});
		} finally {
			await Plan.close(context.plan);
		}
	}
});

test("a build whose repository's workflow edits were allowed is told nothing of them", async () => {
	let context = await setup({ workflowRepositories: new Set(["owner/repository"]) });
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect(await tool(context, claim.runToken, "read_implementation")).not.toHaveProperty(
			"workflowEdits",
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("each build's claim carries the model and thinking level chosen in its own document's Chat, however it was started", async () => {
	let context = await setup();
	let [second, third] = await siblings(context, 2);
	// Each document's build runs on a pool machine of its own.
	let machines = [
		await paired(context, "pool-1"),
		await paired(context, "pool-2"),
		await paired(context, "pool-3"),
	];
	let choose = (channelId: string, choice: { model?: string; thinkingLevel?: string }) =>
		context.storage.plannerModelChoices.put(context.lease, {
			channelId,
			...choice,
			userId: "U_test",
			updatedAt: context.now,
		});
	try {
		await choose(context.plan.id, {
			model: "github-copilot/claude-opus-5.5",
			thinkingLevel: "high",
		});
		// Build in the browser, then the shared start that Build plan, `build_plan` and `orchestrate`
		// `build` use for the others.
		let builds = [
			await (await context.call(context.path, {
				planRevision: 0,
				graphVersion: 1,
				graphRevision: 1,
			})).json(),
		];
		for (let plan of [second!, third!]) {
			let started = await context.implementations.startPlanBuild({
				channel: (await context.storage.channels.get(plan.id))!,
				repository: { id: "R_test", owner: "owner", name: "repository", defaultBranch: "main" },
				user: { id: "U_test", login: "test" },
				draftIfNeeded: false,
			});
			expect(started.status).toBe("started");
			builds.push((started as { build: { id: string } }).build);
		}
		// Chosen after Build was pressed: the build runs what is chosen when it starts.
		await choose(second!.id, { thinkingLevel: "low" });
		let claims = [];
		for (let [at, plan] of [context.plan, second!, third!].entries()) {
			let placed = plan.builds.at(-1)!.connectionId;
			let machine = machines.find(value => value.connection.id === placed)!;
			claims.push(
				await tool(context, machine.token, "claim_implementation_build", {
					id: builds[at]!.id,
					documentId: plan.id,
				}),
			);
		}
		expect(claims.map(claim => claim.modelChoice)).toEqual([
			{ model: "github-copilot/claude-opus-5.5", thinkingLevel: "high" },
			{ thinkingLevel: "low" },
			{},
		]);
	} finally {
		await Plan.close(second!);
		await Plan.close(third!);
		await Plan.close(context.plan);
	}
});

test("a run's parallel lifecycle batch lands in order and refusals say what to do next", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	let pr = "https://github.com/owner/repository/pull/7";
	// The agent sends the whole batch at once; complete_task arrives before report_pr.
	let results = await Promise.all([
		tool(context, claim.runToken, "complete_task", {
			taskId: "first",
			summary: "Done.",
			idempotencyKey: "complete-first",
		}),
		tool(context, claim.runToken, "report_pr", {
			taskId: "first",
			url: pr,
			state: "open",
			idempotencyKey: "pr-first",
		}),
		tool(context, claim.runToken, "start_task", { taskId: "first", idempotencyKey: "start-first" }),
	]);
	expect(results.map(result => result.isError)).toEqual([undefined, undefined, undefined]);
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot.lifecycle.activity.tasks[0]).toMatchObject({ state: "completed" });
	let refused = await tool(context, claim.runToken, "start_task", {
		taskId: "first",
		idempotencyKey: "start-again",
	});
	expect(refused.content[0].text).toContain(
		"task-state: The task is already in progress or completed",
	);
	// Completing a completed task again is not order-dependent, so it answers at once.
	let started = Date.now();
	let again = await tool(context, claim.runToken, "complete_task", {
		taskId: "first",
		summary: "Done again.",
		idempotencyKey: "complete-again",
	});
	expect(again.isError).toBe(true);
	expect(again.content[0].text).toContain("already-complete: The task is already complete.");
	expect(Date.now() - started).toBeLessThan(200);
	// A refusal with no advice for the agent passes through unchanged.
	let foreign = await tool(context, claim.runToken, "report_pr", {
		taskId: "first",
		url: "https://github.com/someone/else/pull/1",
		state: "open",
		idempotencyKey: "pr-foreign",
	});
	expect(foreign.isError).toBe(true);
	expect(foreign.content[0].text).toBe("repository: repository");
	await Plan.close(context.plan);
});

test("complete_task records a task that needed no change, and its dependent starts", async () => {
	let context = await setup();
	await implementationGraphs().revise(context.plan, {
		planRevision: 0,
		graphRevision: 1,
		operations: [{
			op: "add",
			task: {
				id: "second",
				title: "Second",
				context: "Follows the tracer",
				goal: "Build on it",
				acceptance: ["Builds", "Reports"],
				dependsOn: ["first"],
			},
		}],
	});
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 2,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	let listed = await (await context.call("/connector/mcp", {
		jsonrpc: "2.0",
		id: 1,
		method: "tools/list",
	}, claim.runToken)).json();
	let schema = listed.result.tools.find((item: { name: string }) => item.name === "complete_task")
		.inputSchema;
	expect(schema.required).not.toContain("noChange");
	expect(schema.properties.noChange.required).toEqual(["reason", "evidence"]);
	expect(schema.properties.noChange.description).toContain("no pull request");
	await tool(context, claim.runToken, "start_task", { taskId: "first", idempotencyKey: "start-1" });
	let noChange = {
		reason: "The behaviour already exists on the base commit.",
		evidence: "Ran the focused suite in run 42: **12 passed**, 0 failed.",
	};
	let oversize = await tool(context, claim.runToken, "complete_task", {
		taskId: "first",
		summary: "Verified.",
		noChange: { ...noChange, evidence: "x".repeat(5001) },
		idempotencyKey: "complete-oversize",
	});
	expect(oversize.isError).toBe(true);
	let long = await tool(context, claim.runToken, "complete_task", {
		taskId: "first",
		summary: "Verified.",
		noChange: { ...noChange, reason: "x".repeat(1001) },
		idempotencyKey: "complete-long-reason",
	});
	expect(long.isError).toBe(true);
	let done = await tool(context, claim.runToken, "complete_task", {
		taskId: "first",
		summary: "Verified; nothing to change.",
		noChange,
		idempotencyKey: "complete-1",
	});
	expect(done.isError).toBeUndefined();
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot.lifecycle.activity.tasks[0]).toEqual({
		id: "first",
		state: "completed",
		summary: "Verified; nothing to change.",
		noChange,
	});
	// The dependent may start at once, and a task with a pull request cannot claim no change.
	expect(
		(await tool(context, claim.runToken, "start_task", {
			taskId: "second",
			idempotencyKey: "start-2",
		})).isError,
	).toBeUndefined();
	await tool(context, claim.runToken, "report_pr", {
		taskId: "second",
		url: "https://github.com/owner/repository/pull/8",
		state: "open",
		idempotencyKey: "pr-2",
	});
	let refused = await tool(context, claim.runToken, "complete_task", {
		taskId: "second",
		summary: "Nothing to do.",
		noChange,
		idempotencyKey: "complete-2-no-change",
	});
	expect(refused.isError).toBe(true);
	expect(refused.content[0].text).toContain("no-change-pull-request: The task has a pull request");
	await Plan.close(context.plan);
});

test("a build is refused while no machine could take it, runs where the line placed it, and records who started it", async () => {
	let context = await setup();
	let review = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	};
	let refused = await context.call(context.path, review);
	expect(refused.status).toBe(409);
	expect((await refused.json()).error).toBe("no-workspace");
	expect(context.plan.builds).toEqual([]);
	expect(context.plan.graph?.versions[0].state).toBe("draft");
	let pool = await paired(context);
	expect((await context.call(context.path, { ...review, planRevision: 1 })).status).toBe(409);
	let built = await (await context.call(context.path, review)).json();
	expect(built.connectionId).toBe(pool.connection.id);
	expect(built.user).toBe("U_test");
	// It starts from the repository's head, as the App reads it, never a machine's checkout.
	expect(built.checkout).toEqual({ ...checkout, commit: GITHUB_HEAD });
	// Any other machine, even one that could have taken it, never claims it once it is placed.
	let foreign = await paired(context, "pool-2");
	expect(
		(await tool(context, foreign.token, "claim_implementation_build", { id: built.id })).isError,
	)
		.toBe(true);
	await Plan.close(context.plan);
});

test("a one-click build request outlives a reload until its build starts or is cancelled", async () => {
	let context = await setup();
	let cancel = () =>
		context.router.handle(
			new Request(`${context.auth.config.origin}${context.path}/request`, {
				method: "DELETE",
				headers: { origin: context.auth.config.origin, cookie: context.cookie.split(";")[0] },
			}),
		);
	try {
		expect((await (await context.call(context.path)).json()).buildRequested).toBeUndefined();
		requestBuild(context.plan, "U_test");
		expect((await (await context.call(context.path)).json()).buildRequested).toEqual({
			by: "U_test",
			revision: context.plan.revision,
		});
		expect((await cancel())!.status).toBe(200);
		expect(context.plan.buildRequested).toBeUndefined();
		requestBuild(context.plan, "U_test");
		await paired(context);
		let built = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(built.status).toBe(200);
		expect((await (await context.call(context.path)).json()).buildRequested).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("investigations and implementations cannot execute on the same workspace together", async () => {
	let context = await setup({ github: { commits: new Set() } });
	let connection = await paired(context);
	let investigation = await (await context.call(`/api/documents/${context.plan.id}/experiments`, {
		id: crypto.randomUUID(),
		brief: "Inspect a fixture",
	})).json();
	await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
	// The machine's poll takes the investigation from the line.
	expect(await tool(context, connection.token, "wait_for_work")).toMatchObject({
		id: investigation.id,
		kind: "experiment",
	});
	let build = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	// The investigation runs alone on the machine, so the build waits in the line meanwhile.
	expect(build).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
	expect(
		(await tool(context, connection.token, "claim_implementation_build", { id: build.id })).isError,
	).toBe(true);
	let claimed = await tool(context, connection.token, "claim_experiment", { id: investigation.id });
	expect(claimed.generation).toBe(1);
	await tool(context, connection.token, "fail_experiment", {
		id: investigation.id,
		generation: 1,
		error: "Stopped before session",
	});
	// Once it ends, the machine takes the build.
	expect(await tool(context, connection.token, "wait_for_work")).toEqual({
		id: build.id,
		kind: "implementation",
		documentId: context.plan.id,
	});
	expect(
		(await tool(context, connection.token, "claim_implementation_build", { id: build.id })).build
			.state,
	).toBe("starting");
	await Plan.close(context.plan);
});

test("a queued build whose machine disconnects goes back in the line, and another machine takes it", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	expect(built.connectionId).toBe(connection.connection.id);
	await tool(context, connection.token, "disconnect_workspace");
	await context.implementations.sweep();
	// It hadn't started it, so the machine is waited for: the build stays its own.
	expect(context.plan.builds[0]).toMatchObject({
		state: "queued",
		connectionId: connection.connection.id,
	});
	await stayedAway(context);
	await context.implementations.sweep();
	expect(context.plan.builds[0]).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
	// The pool machine that left is spent; a fresh one takes the build.
	let fresh = await paired(context, "pool-2");
	expect(await tool(context, fresh.token, "wait_for_work")).toEqual({
		id: built.id,
		kind: "implementation",
		documentId: context.plan.id,
	});
	await Plan.close(context.plan);
});

test("a queued build whose machine stays away waits in the line for one, and is never replayed", async () => {
	let context = await setup({ resumeMs: 0 });
	let connection = await paired(context);
	await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	});
	await tool(context, connection.token, "disconnect_workspace");
	// Waited for while it may only be changing connections, then found gone.
	expect(context.plan.builds[0]).toMatchObject({
		state: "queued",
		connectionId: connection.connection.id,
	});
	await stayedAway(context);
	await context.implementations.sweep();
	await context.implementations.sweep();
	expect(context.plan.builds).toHaveLength(1);
	expect(context.plan.builds[0]).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
	expect(context.plan.execution).toBeUndefined();
	await Plan.close(context.plan);
});

test("disconnecting fails a running build at once and announces it after persisting", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	let publish = context.server.publish.bind(context.server);
	let stored: Array<Promise<unknown>> = [];
	context.server.publish = ((topic: string, data: string) => {
		let frame = JSON.parse(data);
		if (frame.kind === "plan:implementation") {
			stored.push(context.storage.collaboration.load(context.plan.id, context.now));
		}
		return publish(topic, data);
	}) as typeof context.server.publish;
	await tool(context, connection.token, "disconnect_workspace");
	// No sweep: the connector said it was leaving, and a pool machine that leaves is lost.
	expect(context.plan.builds.at(-1)).toMatchObject({
		id: built.id,
		state: "failed",
		error:
			"The machine running this build stopped. Its branch may have commits; try again to continue.",
	});
	expect(stored.length).toBeGreaterThan(0);
	expect(((await stored[0]) as { sidecar: { builds: unknown[] } }).sidecar.builds.at(-1))
		.toMatchObject({ id: built.id, state: "failed" });
	await Plan.close(context.plan);
});

test.each([false, true])("a reconnect keeps its build running (hint: %s)", async hinted => {
	let clock = Date.now();
	setSystemTime(new Date(clock));
	let context = await setup();
	try {
		let first = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		let claim = await tool(context, first.token, "claim_implementation_build", { id: built.id });
		await tool(context, first.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		let heartbeat = first.token;
		// The connector renews every 10 seconds; the server sweeps as it does in production.
		let run = async (minutes: number) => {
			for (let beat = 0; beat < minutes * 6; beat++) {
				// The process renews its writer lease as time passes, as in production.
				await context.storage.leases.renew(context.lease, 60_000);
				clock += 10_000;
				setSystemTime(new Date(clock));
				expect(
					await tool(context, heartbeat, "renew_implementation_build", {
						id: built.id,
						...(hinted ? { documentId: context.plan.id } : {}),
						progress: "Working",
					}),
				).toEqual({ accepted: true });
				await context.implementations.sweep();
			}
		};
		await run(55);
		await tool(context, claim.runToken, "start_task", { taskId: "first", idempotencyKey: "s" });
		// The Planner poll's long poll is cut; the connector drops that connection and registers the
		// machine again, so the run's next heartbeat arrives on a new connection.
		let second = await reconnect(context, first.machineToken);
		expect(second.connection.id).not.toBe(first.connection.id);
		heartbeat = second.token;
		// Past the old connection's expiry, and on to more than an hour in all.
		await run(10);
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
		// The agent's own run credential still reports.
		expect(
			await tool(context, claim.runToken, "report_pr", {
				taskId: "first",
				idempotencyKey: "pr",
				url: "https://github.com/owner/repository/pull/7",
				state: "open",
			}),
		).toEqual({ state: "accepted" });
		// No other machine can report into it.
		for (let other of [await paired(context, "pool-2"), await paired(context, "pool-3")]) {
			let refused = await tool(context, other.token, "renew_implementation_build", {
				id: built.id,
			});
			expect(refused.content[0].text).toMatch(/^build-forbidden:/);
		}
		expect(
			await tool(context, claim.runToken, "complete_task", {
				taskId: "first",
				idempotencyKey: "done",
				summary: "Done",
			}),
		).toEqual({ state: "accepted" });
		await tool(context, heartbeat, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "stopped" });
		expect(context.plan.builds.at(-1)!.error).toBeUndefined();
	} finally {
		setSystemTime();
		await Plan.close(context.plan);
	}
});

/**
 * A clock the test moves on, as time passes in production: the process renews its writer lease as
 * it goes.
 */
function clockFor(context: Awaited<ReturnType<typeof setup>>, start = Date.now()) {
	let now = start;
	setSystemTime(new Date(now));
	return {
		get now() {
			return now;
		},
		async advance(ms: number) {
			for (let left = ms; left > 0; left -= 10_000) {
				await context.storage.leases.renew(context.lease, 60_000);
				now += Math.min(left, 10_000);
				setSystemTime(new Date(now));
			}
			await context.storage.leases.renew(context.lease, 60_000);
		},
	};
}

/** A build claimed and running on a newly paired machine. */
async function running(context: Awaited<ReturnType<typeof setup>>) {
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(
		context,
		connection.token,
		"claim_implementation_build",
		{ id: built.id },
	);
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "acp-session",
	});
	return { connection, built, claim };
}

/** Documents beside the test plan, each ready to build. */
async function siblings(context: Awaited<ReturnType<typeof setup>>, count: number) {
	let opened = [];
	for (let at = 0; at < count; at++) {
		let plan = await openSiblingPlan(context, `# Sibling plan ${at}\n`);
		await prepare(plan);
		context.plans.set(plan.id, plan);
		opened.push(plan);
	}
	return opened;
}

test("a build a machine holds moves to its new connection, and what waits in the line keeps its order", async () => {
	let context = await setup();
	let [second, third] = await siblings(context, 2);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let first = await (await context.call(context.path, review)).json();
		await (await context.call(implementationPath(second!.id), review)).json();
		await (await context.call(implementationPath(third!.id), review)).json();
		// The connector registers again, as after a dropped request, before claiming anything.
		let again = await reconnect(context, connection.machineToken);
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "queued",
			connectionId: again.connection.id,
		});
		for (let plan of [second!, third!]) {
			expect(plan.builds.at(-1)).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
		}
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		let ahead = async (id: string) =>
			(await (await context.call(implementationPath(id))).json()).waitingForDocument?.ahead;
		expect([await ahead(second!.id), await ahead(third!.id)]).toEqual([0, 1]);
		expect(await tool(context, again.token, "wait_for_work")).toEqual({
			id: first.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		// The connection it left is offered nothing, and can't claim the build that moved.
		context.experiments.connections.stopWaiting();
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({ waiting: true });
		expect(
			(await tool(context, connection.token, "claim_implementation_build", { id: first.id }))
				.isError,
		).toBe(true);
	} finally {
		await Plan.close(second!);
		await Plan.close(third!);
		await Plan.close(context.plan);
	}
});

test("a build carries on across a server restart once its machine comes back", async () => {
	let context = await setup();
	let clock = clockFor(context);
	try {
		let { connection, built, claim } = await running(context);
		// The coding agent calls Chopin with only its run credential, and no connector protocol.
		let agent = (name: string, args: Record<string, unknown>) =>
			tool(context, claim.runToken, name, args, null);
		expect(await agent("start_task", { taskId: "first", idempotencyKey: "start" }))
			.toEqual({ state: "accepted" });
		// The deploy takes two minutes, longer than a heartbeat keeps a build alive.
		await clock.advance(120_000);
		context.restart();
		let pr = {
			taskId: "first",
			idempotencyKey: "pr",
			url: "https://github.com/owner/repository/pull/7",
			state: "open",
		};
		// The agent reports before its connector is back: it is asked to retry, and nothing ends.
		expect(await agent("report_pr", pr)).toMatchObject({ status: 503, error: "unavailable" });
		let hint = { id: built.id, documentId: context.plan.id };
		expect(await tool(context, connection.token, "renew_implementation_build", hint))
			.toMatchObject({ error: "connection-unavailable" });
		// Another machine of the same person, and another person's machine, cannot take it over.
		for (let other of [await paired(context, "pool-2"), await paired(context, "pool-3")]) {
			let refused = await tool(context, other.token, "renew_implementation_build", hint);
			expect(refused.content[0].text).toMatch(/^build-forbidden:/);
		}
		// The connector registers its machine again and its heartbeat carries on with the build.
		let second = await reconnect(context, connection.machineToken);
		expect(
			await tool(context, second.token, "renew_implementation_build", {
				...hint,
				progress: "Working",
			}),
		).toEqual({ accepted: true });
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
		expect(await agent("report_pr", pr)).toEqual({ state: "accepted" });
		expect(
			await agent("complete_task", { taskId: "first", idempotencyKey: "done", summary: "Done" }),
		).toEqual({ state: "accepted" });
		expect(
			await tool(context, second.token, "report_implementation_build", {
				...hint,
				state: "stopped",
			}),
		).toEqual({ accepted: true, ending: { kind: "unfinished" } });
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "stopped" });
		expect(context.plan.builds.at(-1)!.error).toBeUndefined();
		// Its run credential ended with the build.
		let late = await agent("start_task", { taskId: "first", idempotencyKey: "again" });
		expect(late.content[0].text).toMatch(/^build-inactive:/);
	} finally {
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a run credential Chopin did not issue is refused after a restart", async () => {
	let context = await setup();
	try {
		let { claim } = await running(context);
		context.restart();
		await context.call(context.path);
		let forged = claim.runToken.slice(0, -2) + (claim.runToken.endsWith("AA") ? "BB" : "AA");
		for (let protocol of [null, undefined]) {
			let refused = await tool(context, forged, "start_task", {
				taskId: "first",
				idempotencyKey: "start",
			}, protocol);
			expect(refused.status).toBe(409);
			expect(refused.error).toBe(
				protocol === null ? "connector-update-required" : "connection-unavailable",
			);
		}
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.lifecycle.activity.tasks[0].state).toBe("queued");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build that ended before a restart stays ended", async () => {
	let context = await setup();
	try {
		let { connection, built, claim } = await running(context);
		expect((await context.call(`${context.path}/stop`, { id: built.id })).status).toBe(200);
		context.restart();
		let second = await reconnect(context, connection.machineToken);
		let renewed = await tool(context, second.token, "renew_implementation_build", {
			id: built.id,
			documentId: context.plan.id,
		});
		// Its machine hears who stopped it, after the restart too.
		expect(renewed.content[0].text).toBe("build-stopped: Stopped in Chopin by @test.");
		let agent = await tool(context, claim.runToken, "start_task", {
			taskId: "first",
			idempotencyKey: "start",
		}, null);
		expect(agent.content?.[0].text ?? agent.error).toMatch(/^build-inactive/);
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "failed",
			error: "Stopped in Chopin.",
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build carries on after a five-minute outage once its machine comes back", async () => {
	let context = await setup();
	let clock = clockFor(context);
	try {
		let { connection, built, claim } = await running(context);
		context.restart();
		// Someone opens the document, so Chopin looks at its build again while the machine is away.
		await context.call(context.path);
		let hint = { id: built.id, documentId: context.plan.id };
		for (let minute = 1; minute <= 5; minute++) {
			await clock.advance(60_000);
			await context.implementations.sweep();
			expect(context.plan.builds.at(-1)).toMatchObject({ state: "running" });
			// The agent is still asked to retry, not told its build is over.
			expect(
				await tool(context, claim.runToken, "start_task", {
					taskId: "first",
					idempotencyKey: "start",
				}, null),
			).toMatchObject({ status: 503, error: "unavailable" });
		}
		let second = await reconnect(context, connection.machineToken);
		expect(await tool(context, second.token, "renew_implementation_build", hint))
			.toEqual({ accepted: true });
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
		expect(
			await tool(context, claim.runToken, "start_task", {
				taskId: "first",
				idempotencyKey: "start",
			}, null),
		).toEqual({ state: "accepted" });
	} finally {
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test.each([
	["the default window", undefined, 600_000],
	["a configured window", 120_000, 120_000],
])(
	"a build whose machine never comes back after a restart ends as disconnected after %s",
	async (_name, resumeMs, window) => {
		let context = await setup({ resumeMs });
		let clocks = clocksFor(context);
		try {
			let { claim } = await running(context);
			context.restart();
			await context.call(context.path);
			let after = async (ms: number) => {
				await clocks.advance(ms);
				await context.implementations.sweep();
				return context.plan.builds.at(-1)!;
			};
			expect(await after(window - 10_000)).toMatchObject({ state: "running" });
			expect(await after(10_000)).toMatchObject({
				state: "failed",
				error: "Your local agent disconnected.",
			});
			let late = await tool(context, claim.runToken, "start_task", {
				taskId: "first",
				idempotencyKey: "start",
			}, null);
			expect(late.content?.[0].text ?? late.error).toMatch(/^build-inactive/);
		} finally {
			clocks.restore();
			setSystemTime();
			await Plan.close(context.plan);
		}
	},
);

test("a build whose machine comes back without it after a restart ends as stopped responding", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let { connection } = await running(context);
		context.restart();
		await context.call(context.path);
		let after = async (ms: number) => {
			await clocks.advance(ms);
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		expect(await after(120_000)).toMatchObject({ state: "running" });
		// A connector whose agent stopped meanwhile registers its machine but never renews the build.
		// One still running it renews within seconds, so this one gets a heartbeat's allowance, a
		// minute, rather than the rest of the window.
		await reconnect(context, connection.machineToken);
		expect(await after(50_000)).toMatchObject({ state: "running" });
		expect(await after(10_000)).toMatchObject({
			state: "failed",
			error: "Your local agent stopped responding.",
		});
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a build its machine was starting as Chopin restarted waits out the window for that machine, as a running one does", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "starting", resumable: true });
		context.restart();
		await context.call(context.path);
		await clocks.advance(120_000);
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "starting" });
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a step of the wall clock after a restart neither ends the window a build's machine may come back in, nor its allowance once it has", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let { connection } = await running(context);
		context.restart();
		await context.call(context.path);
		let sweep = async () => {
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		// The wall clock alone steps 20 minutes on, past the whole window, two minutes after the
		// restart: the build's machine may still come back.
		await clocks.advance(120_000);
		await clocks.step(20 * 60_000);
		expect(await sweep()).toMatchObject({ state: "running" });
		// It comes back, and the wall clock steps a minute on five seconds later: by the wall clock its
		// connector has had its allowance, and by the clock that only moves forward it hasn't.
		await reconnect(context, connection.machineToken);
		await clocks.advance(5_000);
		await clocks.step(60_000);
		expect(await sweep()).toMatchObject({ state: "running" });
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

/**
 * This process's clocks, which only the test moves: the wall clock (`clockFor`) and the one that
 * only moves forward (`performance.now`), together unless a test steps the wall clock alone.
 */
function clocksFor(context: Awaited<ReturnType<typeof setup>>) {
	let wall = clockFor(context);
	// Whole milliseconds, so an age read off it is exactly what the test moved it by, and days in, so
	// a time read off it is a difference of two reads, never one read.
	let base = 10 * 24 * 60 * 60_000;
	let elapsed = 0;
	let spy = spyOn(performance, "now").mockImplementation(() => base + elapsed);
	return {
		async advance(ms: number) {
			elapsed += ms;
			await wall.advance(ms);
		},
		/** The wall clock alone steps, as an operator's or NTP's correction does. */
		async step(ms: number) {
			await wall.advance(ms);
		},
		restore: () => spy.mockRestore(),
	};
}

test("a running build whose connector starts again without it, as after a crash, ends once its old connection has gone quiet and its machine has been back a heartbeat's allowance, saying the machine running it stopped, not after the whole window", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let { connection } = await running(context);
		let second: Awaited<ReturnType<typeof reconnect>> | undefined;
		context.experiments.connections.stopWaiting();
		let after = async (ms: number) => {
			await clocks.advance(ms);
			// The new process asks for work all along, on its own connection.
			if (second) await tool(context, second.token, "wait_for_work");
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		expect(await after(5_000)).toMatchObject({ state: "running" });
		// Its connector was killed and its service started it again: a new process registers the
		// machine on a connection of its own, and has no build to renew.
		second = await reconnect(context, connection.machineToken);
		// Its old connection still counts until it has gone unheard for 90 seconds.
		expect(await after(80_000)).toMatchObject({ state: "running" });
		expect(await after(10_000)).toMatchObject({
			state: "failed",
			error: MACHINE_LOST,
		});
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test.each([
	["renews it just inside a heartbeat's allowance carries on", true],
	["never renews it ends just past a heartbeat's allowance", false],
])(
	"a running build whose old connection has gone quiet, on a machine that reconnects and %s",
	async (_name, renews) => {
		let context = await setup();
		let clocks = clocksFor(context);
		try {
			let { connection, built } = await running(context);
			let hint = { id: built.id, documentId: context.plan.id };
			await clocks.advance(40_000);
			let second = await reconnect(context, connection.machineToken);
			let after = async (ms: number) => {
				await clocks.advance(ms);
				await context.implementations.sweep();
				return context.plan.builds.at(-1)!;
			};
			// Its old connection has gone unheard for 90 seconds 50 seconds after the machine connected
			// again; the first renewal on the new one comes 59 seconds on, later than a connector's
			// 10-second heartbeat and its retries ever leave it.
			expect(await after(59_000)).toMatchObject({ state: "running" });
			if (renews) {
				expect(await tool(context, second.token, "renew_implementation_build", hint))
					.toEqual({ accepted: true });
				expect(await after(30_000)).toMatchObject({
					state: "running",
					connectionId: second.connection.id,
				});
			} else {
				expect(await after(1_000)).toMatchObject({ state: "failed", error: MACHINE_LOST });
			}
		} finally {
			clocks.restore();
			setSystemTime();
			await Plan.close(context.plan);
		}
	},
);

test("a step of the wall clock as a machine reconnects never ends a build its connector hasn't had a heartbeat's allowance to renew", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let { connection } = await running(context);
		await clocks.advance(5_000);
		let second = await reconnect(context, connection.machineToken);
		context.experiments.connections.stopWaiting();
		let sweep = async () => {
			// Its machine is heard from all along, on its new connection.
			await tool(context, second.token, "wait_for_work");
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		await clocks.advance(5_000);
		expect(await sweep()).toMatchObject({ state: "running" });
		// The wall clock alone steps 80 seconds on: by it, the build's own connection has gone
		// unheard for 90 seconds, and the machine's new one has been open 85, past a heartbeat's
		// allowance. Neither is so on the clock that only moves forward, which both count on.
		await clocks.step(80_000);
		expect(await sweep()).toMatchObject({ state: "running" });
		// On that clock, the build's own connection, last heard as it was claimed, has gone unheard
		// 85 seconds 75 seconds on, and 95, past its life, 10 seconds later.
		await clocks.advance(75_000);
		expect(await sweep()).toMatchObject({ state: "running" });
		await clocks.advance(10_000);
		expect(await sweep()).toMatchObject({ state: "failed", error: MACHINE_LOST });
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a running build whose connection goes quiet while an older connection of its machine stays live is kept for the whole window, as no newer one came", async () => {
	let context = await setup();
	let clocks = clocksFor(context);
	try {
		let { connection, built } = await running(context);
		let hint = { id: built.id, documentId: context.plan.id };
		await clocks.advance(5_000);
		// A second process of the machine takes the build over on a connection of its own; the first
		// still asks for work on the older one.
		let second = await reconnect(context, connection.machineToken);
		expect(await tool(context, second.token, "renew_implementation_build", hint))
			.toEqual({ accepted: true });
		context.experiments.connections.stopWaiting();
		let after = async (ms: number) => {
			await clocks.advance(ms);
			await tool(context, connection.token, "wait_for_work");
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		// The build's connection goes quiet: unheard for 90 seconds by 90 seconds on.
		expect(await after(60_000)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
		expect(await after(60_000)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a running build its connector renews on the machine's new connection carries on, however long its old one still counts", async () => {
	let context = await setup();
	let clock = clockFor(context);
	try {
		let { connection, built } = await running(context);
		let second = await reconnect(context, connection.machineToken);
		let hint = { id: built.id, documentId: context.plan.id };
		for (let beat = 0; beat < 6; beat++) {
			await clock.advance(30_000);
			expect(await tool(context, second.token, "renew_implementation_build", hint))
				.toEqual({ accepted: true });
			await context.implementations.sweep();
		}
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "running",
			connectionId: second.connection.id,
		});
	} finally {
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a running build whose machine never comes back from a blip ends as disconnected once the window has passed", async () => {
	let context = await setup({ resumeMs: 120_000 });
	let clocks = clocksFor(context);
	try {
		await running(context);
		let after = async (ms: number) => {
			await clocks.advance(ms);
			await context.implementations.sweep();
			return context.plan.builds.at(-1)!;
		};
		// Its last heartbeat set it to expire a minute on; the window runs two minutes past that.
		expect(await after(170_000)).toMatchObject({ state: "running" });
		expect(await after(20_000)).toMatchObject({
			state: "failed",
			error: "Your local agent disconnected.",
		});
	} finally {
		clocks.restore();
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a build whose heartbeat stops while its machine stays connected says the agent stopped responding, once the whole window has passed without one", async () => {
	let context = await setup({ resumeMs: 120_000 });
	let clock = clockFor(context);
	try {
		let { connection } = await running(context);
		context.experiments.connections.stopWaiting();
		let after = async (ms: number) => {
			for (let left = ms; left > 0; left -= 30_000) {
				await clock.advance(Math.min(left, 30_000));
				// Its machine is heard from all along.
				await tool(context, connection.token, "wait_for_work");
				await context.implementations.sweep();
			}
			return context.plan.builds.at(-1)!;
		};
		// Its last heartbeat set it to expire a minute on; the window runs two minutes past that.
		expect(await after(170_000)).toMatchObject({ state: "running" });
		expect(await after(20_000)).toMatchObject({
			state: "failed",
			error: "Your local agent stopped responding.",
		});
	} finally {
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a build whose machine is heard from after a blip before its heartbeat is renewed is never ended for it, whichever the sweep sees first", async () => {
	for (let first of ["poll", "agent"] as const) {
		for (let sweepFirst of [true, false]) {
			let context = await setup();
			let clock = clockFor(context);
			let which = `${first}, sweep ${sweepFirst ? "first" : "last"}`;
			try {
				let { connection, built, claim } = await running(context);
				context.experiments.connections.stopWaiting();
				// Out of reach for 70 seconds: the build's heartbeat lapsed and its connection went quiet.
				await clock.advance(70_000);
				// The first request back, on the connection it left, renews nothing of the build's.
				if (first === "poll") await tool(context, connection.token, "wait_for_work");
				else {
					expect(
						await tool(context, claim.runToken, "start_task", {
							taskId: "first",
							idempotencyKey: "start",
						}, null),
						which,
					).toEqual({ state: "accepted" });
				}
				let heartbeat = async () =>
					expect(
						await tool(context, connection.token, "renew_implementation_build", {
							id: built.id,
							documentId: context.plan.id,
						}),
						which,
					).toEqual({ accepted: true });
				if (!sweepFirst) await heartbeat();
				await context.implementations.sweep();
				expect(context.plan.builds.at(-1), which).toMatchObject({ state: "running" });
				if (sweepFirst) await heartbeat();
				expect(context.plan.builds.at(-1), which).toMatchObject({ state: "running" });
			} finally {
				setSystemTime();
				await Plan.close(context.plan);
			}
		}
	}
});

test("a build report retried after its answer was lost lands once, and an invalid one is still refused", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	let running = {
		id: built.id,
		state: "running",
		session: "acp-session",
		idempotencyKey: crypto.randomUUID(),
	};
	expect(await tool(context, connection.token, "report_implementation_build", running)).toEqual({
		accepted: true,
	});
	// The connector never saw that answer, so it sends the same report again.
	expect(await tool(context, connection.token, "report_implementation_build", running)).toEqual({
		accepted: true,
	});
	expect(context.plan.builds.at(-1)).toMatchObject({ state: "running", session: "acp-session" });
	// A different running report is a second start, not a retry.
	let second = await tool(context, connection.token, "report_implementation_build", {
		...running,
		idempotencyKey: crypto.randomUUID(),
	});
	expect(second.isError && second.content[0].text).toMatch(/^invalid-state:/);
	let stopped = { id: built.id, state: "stopped", idempotencyKey: crypto.randomUUID() };
	await tool(context, connection.token, "report_implementation_build", stopped);
	expect(await tool(context, connection.token, "report_implementation_build", stopped)).toEqual({
		accepted: true,
		ending: { kind: "unfinished" },
	});
	expect(context.plan.builds.at(-1)!.state).toBe("stopped");
	// The run's earlier report no longer describes the build, so its key no longer passes.
	expect((await tool(context, connection.token, "report_implementation_build", running)).isError)
		.toBe(true);
	expect(
		(await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "late",
			idempotencyKey: crypto.randomUUID(),
		})).isError,
	).toBe(true);
	expect(context.plan.builds.at(-1)!.state).toBe("stopped");
	await Plan.close(context.plan);
});

test("a deleted document cannot block implementation recovery sweeps", async () => {
	let context = await setup();
	let connection = await paired(context);
	await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	});
	context.experiments.connections.revoke(connection.connection.id);
	await Plan.close(context.plan);
	await context.storage.channels.delete({
		id: context.plan.id,
		lease: await testLease(context.storage),
	});
	await expect(context.implementations.sweep()).resolves.toBeUndefined();
	await expect(context.implementations.sweep()).resolves.toBeUndefined();
});

test("a protocol 2 to 5 connector's unhinted calls resolve the build's document, and a call naming a document whose build waits is refused", async () => {
	let context = await setup();
	let second = await openSiblingPlan(context, "# Second plan\n");
	await prepare(second);
	context.plans.set(second.id, second);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	try {
		let first = await paired(context);
		let built = await (await context.call(context.path, review)).json();
		await tool(context, first.token, "claim_implementation_build", { id: built.id });
		// Another document's build waits in the line, as the machine's only slot is taken.
		let waiting = await (await context.call(`/api/channels/${second.id}/implementation`, review))
			.json();
		expect(waiting.connectionId).toBe(POOL_CHOICE);
		expect(await tool(context, first.token, "renew_implementation_build", { id: built.id }))
			.toEqual({ accepted: true });
		let hinted = await tool(context, first.token, "renew_implementation_build", {
			id: waiting.id,
			documentId: second.id,
		});
		expect(hinted.content[0].text).toMatch(/^build-forbidden:/);
		let claimed = await tool(context, first.token, "claim_implementation_build", {
			id: waiting.id,
			documentId: second.id,
		});
		expect(claimed.isError).toBe(true);
		expect(second.builds.at(-1)).toMatchObject({ state: "queued" });
	} finally {
		await Plan.close(second);
		await Plan.close(context.plan);
	}
});

test("a build in the line says when it waits for its document's Planner to give it room", async () => {
	let context = await setup({ github: { commits: new Set() } });
	let connection = await paired(context);
	let investigation = await (await context.call(`/api/documents/${context.plan.id}/experiments`, {
		id: crypto.randomUUID(),
		brief: "Inspect a fixture",
	})).json();
	await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
	await tool(context, connection.token, "wait_for_work");
	await tool(context, connection.token, "claim_experiment", { id: investigation.id });
	let build = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	expect(build).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
	expect(await (await context.call(context.path)).json()).not.toHaveProperty("waitingForPlanner");
	// The pool says only its document's Planner, keeping files it hasn't saved, holds its room.
	let planner = spyOn(context.experiments.pool, "waitingForPlanner").mockImplementation(id =>
		id === build.id ? { unsaved: true } : undefined
	);
	try {
		expect(await (await context.call(context.path)).json()).toMatchObject({
			build: { id: build.id },
			waitingForDocument: { ahead: 0 },
			waitingForPlanner: { unsaved: true },
		});
	} finally {
		planner.mockRestore();
	}
});

test("Build waits in the line while its only machine runs an investigation, and starts once it finishes", async () => {
	let context = await setup({ github: { commits: new Set() } });
	let connection = await paired(context);
	let investigation = await (await context.call(`/api/documents/${context.plan.id}/experiments`, {
		id: crypto.randomUUID(),
		brief: "Inspect a fixture",
	})).json();
	await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
	expect(await tool(context, connection.token, "wait_for_work")).toMatchObject({
		id: investigation.id,
	});
	await tool(context, connection.token, "claim_experiment", { id: investigation.id });
	let response = await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	});
	expect(response.status).toBe(200);
	let build = await response.json();
	expect(build).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot).toMatchObject({ build: { id: build.id }, waitingForDocument: { ahead: 0 } });
	expect(await tool(context, connection.token, "claim_implementation_build", { id: build.id }))
		.toMatchObject({ isError: true });
	// An investigation outlasting the pickup window keeps the build in the line rather than failing it.
	context.plan.builds = [{ ...context.plan.builds.at(-1)!, expiresAt: Date.now() - 1 }];
	await context.implementations.sweep();
	expect(context.plan.builds.at(-1)).toMatchObject({
		id: build.id,
		state: "queued",
		connectionId: POOL_CHOICE,
	});
	await context.experiments.service.stop(investigation.id, "interrupted", "Finished.");
	expect(await tool(context, connection.token, "wait_for_work"))
		.toEqual({ id: build.id, kind: "implementation", documentId: context.plan.id });
	expect(
		(await tool(context, connection.token, "claim_implementation_build", { id: build.id })).build,
	).toMatchObject({ id: build.id, state: "starting" });
	await Plan.close(context.plan);
});

/** Report that the connector of `connection` runs `builds` builds at once. */
function reportBuilds(
	context: Awaited<ReturnType<typeof setup>>,
	connection: { connection: { id: string } },
	builds: number,
) {
	let live = context.experiments.connections.get(connection.connection.id)!;
	live.about = {
		...live.about,
		resources: {
			host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
			applied: {
				cpus: 16,
				memoryMib: 59_392,
				capped: true,
				agentProcessors: 8,
				agentMemoryMib: 16_384,
				builds,
			},
		},
	};
	context.experiments.connections.resized(live.id);
	return live;
}

test("fewer builds at once put the latest builds not claimed yet back at the head of the line", async () => {
	let context = await setup();
	let [second, third] = await siblings(context, 2);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	let live = reportBuilds(context, connection, 2);
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		await (await context.call(implementationPath(third!.id), review)).json();
		await tool(context, connection.token, "claim_implementation_build", {
			id: first.id,
			documentId: context.plan.id,
		});
		expect(third!.builds.at(-1)).toMatchObject({ connectionId: POOL_CHOICE });
		reportBuilds(context, connection, 1);
		// The claimed build keeps its slot; the one not claimed goes back in the line as the machine
		// next takes from it, ahead of the newer one.
		expect(context.experiments.connections.heldBy(live.id)).toEqual([context.plan.id]);
		await context.experiments.pool.admitNow();
		expect(second!.builds.at(-1)).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
		let ahead = async (id: string) =>
			(await (await context.call(implementationPath(id))).json()).waitingForDocument?.ahead;
		expect([await ahead(second!.id), await ahead(third!.id)]).toEqual([0, 1]);
		let refused = await tool(context, connection.token, "claim_implementation_build", {
			id: next.id,
			documentId: second!.id,
		});
		expect(refused.isError).toBe(true);
		expect(second!.builds.at(-1)).toMatchObject({ state: "queued" });
	} finally {
		await Plan.close(second!);
		await Plan.close(third!);
		await Plan.close(context.plan);
	}
});

test("a claim that comes again for a build its machine already claimed answers the same claim", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let built = await (await context.call(context.path, review)).json();
		let args = { id: built.id, documentId: context.plan.id };
		let first = await tool(context, connection.token, "claim_implementation_build", args);
		expect(first.build).toMatchObject({ id: built.id, state: "starting" });
		expect(await tool(context, connection.token, "claim_implementation_build", args))
			.toEqual(first);
		// The answer was lost and the connector registered again: the claim moves with it.
		let again = await reconnect(context, connection.machineToken);
		let moved = await tool(context, again.token, "claim_implementation_build", args);
		expect(moved).toMatchObject({
			documentId: context.plan.id,
			runToken: first.runToken,
			build: { id: built.id, state: "starting", connectionId: again.connection.id },
		});
		expect(context.plan.builds.at(-1)).toMatchObject({ connectionId: again.connection.id });
		// Another machine can't claim it.
		let theirs = await paired(context, "pool-2");
		expect((await tool(context, theirs.token, "claim_implementation_build", args)).isError)
			.toBe(true);
		await tool(context, again.token, "report_implementation_build", {
			...args,
			state: "running",
			session: "acp-session",
		});
		let late = await tool(context, again.token, "claim_implementation_build", args);
		expect(late.content[0].text).toMatch(/^build-already-claimed:/);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a document archived after its build was offered never starts it, and frees its slot", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let built = await (await context.call(context.path, review)).json();
		expect(await tool(context, connection.token, "wait_for_work")).toMatchObject({ id: built.id });
		await context.storage.channels.archive({
			id: context.plan.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		let refused = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
			documentId: context.plan.id,
		});
		expect(refused.content[0].text).toBe(`invalid-state: ${ARCHIVED}`);
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "failed", error: ARCHIVED });
		// Its slot is free.
		expect(context.experiments.connections.heldBy(connection.connection.id)).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build waiting behind another repository's build names no title", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	let elsewhere = crypto.randomUUID();
	await context.storage.channels.create({
		id: elsewhere,
		repositoryId: "R_elsewhere",
		repositoryOwner: "owner",
		repositoryName: "elsewhere",
		title: "Private roadmap",
		createdBy: "U_other",
		now: context.now,
	});
	try {
		// A teammate's build in another repository runs in the machine's only slot.
		context.experiments.connections.hold(connection.connection.id, elsewhere);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(POOL_CHOICE);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.waitingForDocument).toEqual({ ahead: 0 });
		expect(JSON.stringify(snapshot)).not.toContain("Private roadmap");
	} finally {
		await Plan.close(context.plan);
	}
});

test("one document the sweep can't read never keeps it from the others", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	// Each document's build runs on a pool machine of its own.
	let connection = await paired(context, "pool-1");
	let other = await paired(context, "pool-2");
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		expect(first.connectionId).toBe(connection.connection.id);
		expect(next.connectionId).toBe(other.connection.id);
		// The first document can't be read; the second's build expired while the sweep was late.
		context.plans.delete(context.plan.id);
		second!.builds = [{ ...second!.builds.at(-1)!, expiresAt: Date.now() - 1 }];
		await context.implementations.sweep();
		expect(second!.builds.at(-1)).toMatchObject({ id: next.id, state: "queued" });
		expect(second!.builds.at(-1)!.expiresAt).toBeGreaterThan(Date.now());
		// A build that expired while it waited is still claimed when its connector asks.
		context.plans.set(context.plan.id, context.plan);
		await tool(context, connection.token, "claim_implementation_build", { id: first.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: first.id,
			state: "failed",
			error: "Stopped before session",
		});
		expect(await tool(context, other.token, "wait_for_work")).toMatchObject({ id: next.id });
		second!.builds = [{ ...second!.builds.at(-1)!, expiresAt: Date.now() - 1 }];
		let claim = await tool(context, other.token, "claim_implementation_build", {
			id: next.id,
			documentId: second!.id,
		});
		expect(claim.build).toMatchObject({ id: next.id, state: "starting" });
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

/** The headers a connector that runs `builds` builds at once reports its machine with. */
function runsAtOnce(builds: number) {
	return resourcesHeaders({
		host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
		applied: {
			cpus: 16,
			memoryMib: 59_392,
			capped: true,
			agentProcessors: 8,
			agentMemoryMib: 16_384,
			builds,
		},
	});
}

test("a late refusal for an archived build ends only that build, never a newer one", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let built = await (await context.call(context.path, review)).json();
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Startup failed",
		});
		let retried = await (await context.call(context.path, { ...review, retryOf: built.id })).json();
		// A refusal of the first build's claim arrives late, for a document that is not archived now.
		await context.implementations.refused(context.plan.id, built.id, "archived", ARCHIVED);
		await context.implementations.refused(context.plan.id, retried.id, "archived", ARCHIVED);
		expect(context.plan.builds.at(-1)).toMatchObject({ id: retried.id, state: "queued" });
	} finally {
		await Plan.close(context.plan);
	}
});

test("builds asked for while a starting process looks for the earlier ones wait behind them", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let older = await (await context.call(context.path, review)).json();
		context.restart();
		context.experiments.connections.recovering();
		let again = await reconnect(context, connection.machineToken);
		// Asked for now, with the machine's only slot free: it waits in the line all the same.
		let newer = await (await context.call(implementationPath(second!.id), review)).json();
		expect(newer).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([]);
		// Asked for in the same millisecond as the one before the restart, which still goes first.
		context.plan.builds = [{ ...context.plan.builds.at(-1)!, createdAt: newer.createdAt }];
		await context.implementations.recover([{ id: context.plan.id, machineId: connection.machine }]);
		context.experiments.connections.recovered();
		await context.experiments.pool.admitNow();
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		expect(second!.builds.at(-1)).toMatchObject({ state: "queued", connectionId: POOL_CHOICE });
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: older.id,
			connectionId: again.connection.id,
		});
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

test("a connector that reports nothing runs one build at a time, and claims without naming the document", async () => {
	let context = await setup();
	let second = await openSiblingPlan(context, "# Second plan\n");
	await prepare(second);
	context.plans.set(second.id, second);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(`/api/channels/${second.id}/implementation`, review))
			.json();
		expect(context.experiments.connections.heldBy(connection.connection.id)).toEqual([
			context.plan.id,
		]);
		expect(next.connectionId).toBe(POOL_CHOICE);
		expect(
			(await tool(context, connection.token, "claim_implementation_build", { id: first.id })).build,
		).toMatchObject({ id: first.id, state: "starting" });
		expect(
			(await tool(context, connection.token, "claim_implementation_build", { id: next.id }))
				.isError,
		).toBe(true);
		expect(second.builds.at(-1)).toMatchObject({ state: "queued" });
	} finally {
		await Plan.close(second);
		await Plan.close(context.plan);
	}
});

test("no experiment is offered while a build holds a slot on the machine or another one runs", async () => {
	let context = await setup({ github: { commits: new Set() } });
	let connection = await paired(context);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let investigate = async () => {
		let investigation = await (await context.call(
			`/api/documents/${context.plan.id}/experiments`,
			{ id: crypto.randomUUID(), brief: "Inspect a fixture" },
		)).json();
		await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
		return investigation;
	};
	try {
		let first = await investigate();
		let second = await investigate();
		expect(await tool(context, connection.token, "wait_for_work")).toMatchObject({
			id: first.id,
			kind: "experiment",
		});
		await tool(context, connection.token, "claim_experiment", { id: first.id });
		// The second waits for the first, so a connector with room asking again gets nothing.
		context.experiments.connections.stopWaiting();
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({ waiting: true });
		expect(
			(await tool(context, connection.token, "claim_experiment", { id: second.id })).isError,
		).toBe(true);
		await context.experiments.service.stop(first.id, "interrupted", "Finished.");
		expect(await tool(context, connection.token, "wait_for_work")).toMatchObject({
			id: second.id,
			kind: "experiment",
		});
		await context.experiments.service.stop(second.id, "interrupted", "Finished.");
		let built = await (await context.call(context.path, review)).json();
		let third = await investigate();
		// A build holds the slot now, so the third waits, and the build is offered.
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		expect(
			(await tool(context, connection.token, "claim_experiment", { id: third.id })).isError,
		).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a committed build wakes the waiting connector and a failed pickup can be retried", async () => {
	let context = await setup();
	let connection = await paired(context);
	let abort = new AbortController();
	try {
		let woken = false;
		let waiting = context.experiments.connections.wait(
			context.experiments.connections.get(connection.connection.id)!,
			abort.signal,
		)
			.then(() => woken = true);
		let review = {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		};
		let built = await (await context.call(context.path, review)).json();
		expect(woken).toBe(true);
		await waiting;
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Startup failed",
		});
		let retry = { ...review, retryOf: built.id };
		let next = await (await context.call(context.path, retry)).json();
		expect(next.id).not.toBe(built.id);
		expect(next.state).toBe("queued");
		expect((await (await context.call(context.path, retry)).json()).id).toBe(next.id);
	} finally {
		abort.abort();
		await Plan.close(context.plan);
	}
});

test("a stopped implementation is returned for changes as it stops, durably and once", async () => {
	let context = await setup();
	let connection = await paired(context);
	try {
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "session",
		});
		expect(context.plan.execution?.id).toBe(built.id);
		let input = { buildId: built.id, reason: "Resolve the missing design decision" };
		expect((await context.call(`${context.path}/revise`, input)).status).toBe(409);
		let commit = context.storage.collaboration.commit;
		context.storage.collaboration.commit = async () => {
			throw new Error("offline");
		};
		let stop = { id: built.id, state: "stopped" };
		expect((await tool(context, connection.token, "report_implementation_build", stop)).isError)
			.toBe(true);
		expect(Plan.implementationActive(context.plan)).toBe(true);
		expect(context.plan.execution?.id).toBe(built.id);
		context.storage.collaboration.commit = commit;
		await tool(context, connection.token, "report_implementation_build", stop);
		expect(Plan.implementationActive(context.plan)).toBe(false);
		expect(implementationStatus(context.plan).locked).toBe(false);
		expect(context.plan.execution).toBeUndefined();
		expect(context.plan.graph?.versions.at(-1)?.state).toBe("approved");
		expect(context.plan.lifecycle.history).toHaveLength(1);
		expect(context.plan.lifecycle.history[0].events.at(-1)?.kind).toBe("request_revision");
		// Return to planning from a page that still shows the build as stopped changes nothing more.
		expect(
			(await context.call(`${context.path}/revise`, input, undefined, "https://other.test")).status,
		)
			.toBe(403);
		expect((await context.call(`${context.path}/revise`, input)).status).toBe(200);
		expect(context.plan.lifecycle.history).toHaveLength(1);
	} finally {
		await Plan.close(context.plan);
	}
});

const pullRequest = "https://github.com/owner/repository/pull/7";

function edit(plan: Plan.Plan, text: string) {
	let next = `${Plan.source(plan).trimEnd()}\n\n${text}\n`;
	return Plan.rewrite(plan, next, (source, revision) => ({
		idempotencyKey: crypto.randomUUID(),
		fingerprint: text,
		fromRevision: plan.revision,
		client: { name: "test", version: "1" },
		document: { source, revision, title: "Launcher plan", url: "https://chopin.test" },
	}));
}

/** A rebuild queued as a person's Build queues one: it waits in the pool's line. */
async function rebuildQueued(
	context: Awaited<ReturnType<typeof setup>>,
	options: Parameters<typeof queueRebuild>[1] = {},
) {
	let queued = await queueRebuild(context.plan, options);
	if (queued.kind === "queued") {
		await context.experiments.pool.asked(queued.build, context.plan.id);
		// Every connected machine takes what it can from the line now, as a Build's press does.
		await context.experiments.pool.admitNow();
	}
	return queued;
}

/** Deliver a verified build of the document's first revision: the document is built from then. */
async function deliveredLive() {
	let context = await setup();
	let stopped: string[] = [];
	context.plan.persistence.onBuildStopped = (id, buildId) => stopped.push(`${id} ${buildId}`);
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	expect(claim.live).toBe(false);
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "session",
	});
	for (
		let [name, args] of [
			["start_task", { taskId: "first", idempotencyKey: "start" }],
			["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
			["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
			["report_verification", {
				idempotencyKey: "verified",
				passed: true,
				summary: "Reviewed.",
				reviewerMethod: "Ran the suite.",
				evidence: [{ taskId: "first", evidence: ["Suite passed."] }],
				tasksNeedingWork: [],
			}],
		] as const
	) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "stopped",
	});
	return { context, connection, built, claim, stopped };
}

/** Deliver a live build, edit the document, then queue and start a rebuild of that edit. */
async function rebuilding() {
	let { context, connection, built, claim, stopped } = await deliveredLive();
	let builtSource = context.plan.live!.baseSource;
	expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
	let target = Plan.source(context.plan);
	let queued = await rebuildQueued(context);
	if (queued.kind !== "queued") throw new Error(`rebuild was ${queued.kind}`);
	expect(await tool(context, connection.token, "wait_for_work")).toEqual({
		id: queued.build.id,
		kind: "implementation",
		documentId: context.plan.id,
	});
	let rebuild = await tool(context, connection.token, "claim_implementation_build", {
		id: queued.build.id,
	});
	expect(rebuild.build.kind).toBe("rebuild");
	expect(rebuild.live).toBe(false);
	expect(
		(await tool(context, connection.token, "report_implementation_build", {
			id: queued.build.id,
			documentId: rebuild.documentId,
			state: "running",
			session: "rebuild-session",
		})).isError,
	).toBeUndefined();
	return { context, connection, built, claim, rebuild, builtSource, target, stopped };
}

test("a running rebuild leaves editing open and reads its sealed delta", async () => {
	let { context, rebuild, builtSource, target } = await rebuilding();
	try {
		expect(context.plan.execution).toBeUndefined();
		expect(Plan.implementationActive(context.plan)).toBe(false);
		expect(implementationStatus(context.plan).locked).toBe(false);
		let listed = await (await context.call("/connector/mcp", {
			jsonrpc: "2.0",
			id: 1,
			method: "tools/list",
		}, rebuild.runToken)).json();
		expect(listed.result.tools.map((item: { name: string }) => item.name)).toEqual([
			"read_rebuild",
			"report_rebuild",
		]);
		expect((await edit(context.plan, "An edit during the rebuild.")).ok).toBe(true);
		let read = await tool(context, rebuild.runToken, "read_rebuild");
		expect(read).toEqual({
			document: { url: expect.stringContaining("/documents/"), earlierUrls: [] },
			before: builtSource,
			after: target,
			baseRevision: 0,
			targetRevision: 1,
			pullRequests: [{ url: pullRequest, title: "First" }],
			tasks: [{ title: "First", goal: "Launch", pullRequest, summary: "Launched" }],
			requestedBy: expect.objectContaining({ login: "test" }),
			// A rebuild's token can't change .github/workflows here either, and a rebuild has no
			// block_task: it says what stopped it in its report.
			workflowEdits: {
				allowed: false,
				instructions: "Leave every file under .github/workflows unchanged: GitHub refuses a push "
					+ "from this rebuild that adds or changes one. If the change needs a workflow edit, don't "
					+ "retry the push: in report_rebuild, give each outstanding task it stops the outcome "
					+ "blocked with workflowEdits.blocked as its blocker, and otherwise put "
					+ "workflowEdits.blocked in the summary.",
				blocked: "Workflow edits are off for owner/repository, so Chopin's builds can't change "
					+ "files under .github/workflows. To allow them, a repository admin asks whoever runs "
					+ "this Chopin to add owner/repository to GITHUB_APP_WORKFLOW_REPOSITORIES.",
			},
		});
		expect(read.after).not.toContain("An edit during the rebuild.");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a rebuild never pushes to a pull request a person closed, and names the document's address now", async () => {
	let { context, rebuild } = await rebuilding();
	try {
		let asked: number[] = [];
		(context.auth.github as unknown as Record<string, unknown>).pullRequest = async (
			_token: string,
			_owner: string,
			_name: string,
			number: number,
		) => {
			asked.push(number);
			return { kind: "pull", number, state: "closed" };
		};
		let read = await tool(context, rebuild.runToken, "read_rebuild");
		expect(asked).toEqual([7]);
		expect(read.pullRequests).toEqual([]);
		expect(read.closedPullRequests).toEqual([{
			url: pullRequest,
			title: "First",
			state: "closed",
		}]);
		let channel = (await context.storage.channels.get(context.plan.id))!;
		expect(read.document).toEqual({
			url: `https://chopin.test/documents/owner/repository/${channel.slug}`,
			earlierUrls: [],
		});
		let pushed = await tool(context, rebuild.runToken, "report_rebuild", {
			summary: "Pushed to the closed one.",
			commits: [{ pullRequest, sha: "c".repeat(40), message: "Reopen it" }],
			tasks: [],
		});
		expect(pushed.isError).toBe(true);
		expect(JSON.stringify(pushed)).toContain("closedPullRequests");
		let replacement = "https://github.com/owner/repository/pull/8";
		expect(
			await tool(context, rebuild.runToken, "report_rebuild", {
				summary: "Moved to a new pull request.",
				commits: [{ pullRequest: replacement, sha: "d".repeat(40), message: "Rebuild it" }],
				tasks: [{ title: "Rebuilt paragraph", goal: "Render it", pullRequest: replacement }],
			}),
		).toEqual({ state: "stopped" });
		expect(context.plan.live!.pullRequests).toEqual([replacement]);
		expect(context.plan.live!.closedPullRequests).toMatchObject([{
			url: pullRequest,
			state: "closed",
		}]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("report_rebuild appends a completed version, records commits and advances the base", async () => {
	let { context, connection, built, rebuild, target, stopped } = await rebuilding();
	let closed = false;
	try {
		expect((await edit(context.plan, "An edit during the rebuild.")).ok).toBe(true);
		let report = {
			summary: "Rendered the rebuilt paragraph.",
			commits: [{ pullRequest, sha: "c".repeat(40), message: "Add the rebuilt paragraph" }],
			tasks: [{ title: "Rebuilt paragraph", goal: "Render it", pullRequest }],
		};
		expect(
			(await tool(context, rebuild.runToken, "report_rebuild", {
				...report,
				commits: [{
					...report.commits[0],
					pullRequest: "https://github.com/owner/repository/pull/8",
				}],
			})).isError,
		).toBe(true);
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		let plan = context.plan;
		expect(plan.graph!.versions.map(version => [version.number, version.state])).toEqual([
			[1, "superseded"],
			[2, "approved"],
		]);
		// The version records the sealed target it built, not the edit made while it ran.
		expect(plan.revision).toBeGreaterThan(1);
		expect(plan.graph!.versions[1]).toMatchObject({ planRevision: 1 });
		expect(plan.lifecycle.history.at(-1)).toMatchObject({ live: true, run: { graphVersion: 2 } });
		expect(plan.live).toMatchObject({
			baseRevision: 1,
			baseSource: target,
			commits: [{ ...report.commits[0], revision: 1 }],
		});
		expect(plan.live!.target).toBeUndefined();
		expect(plan.builds.at(-1)!.state).toBe("stopped");
		// Each build's own stop, the build first, then its rebuild.
		expect(stopped).toEqual([`${plan.id} ${built.id}`, `${plan.id} ${rebuild.build.id}`]);
		expect(
			await tool(context, connection.token, "report_implementation_build", {
				id: rebuild.build.id,
				state: "stopped",
			}),
		).toEqual({ accepted: true });
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.live).toMatchObject({
			pullRequests: [pullRequest],
			commits: [{ pullRequest, sha: "c".repeat(40), revision: 1 }],
			rebuild: { id: rebuild.build.id, state: "stopped" },
			outOfSync: true,
		});
		expect(snapshot.live.baseSource).toBeUndefined();
		expect(snapshot.lifecycle.history.at(-1).outcome.kind).toBe("implemented");
		expect(snapshot.live.tasks.at(-1)).toMatchObject({
			id: "rebuild-2-1",
			acceptance: ["Updates pull request #7.", "Matches the document as edited."],
		});
		// A Planner draft started after the build is not built work, so the list ignores it.
		plan.graph!.versions.push({ ...structuredClone(plan.graph!.versions[0]!), number: 3 });
		plan.graph!.versions.at(-1)!.state = "draft";
		let drafted = await (await context.call(context.path)).json();
		expect(drafted.live.tasks).toEqual(snapshot.live.tasks);
		plan.graph!.versions.pop();
		let live = plan.live;
		await Plan.close(plan);
		closed = true;
		let restored = await Plan.open(
			plan.id,
			context.backend,
			context.server,
		);
		expect(restored.live).toEqual(live);
		expect(restored.graph).toEqual(plan.graph);
		await Plan.close(restored);
	} finally {
		if (!closed) await Plan.close(context.plan);
	}
});

test("a rebuild that needed no code change still leaves a trace", async () => {
	let { context, rebuild } = await rebuilding();
	let closed = false;
	try {
		let report = { summary: "The edit only clarified wording.", commits: [], tasks: [] };
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		expect(context.plan.live!.noChange).toEqual([{
			buildId: rebuild.build.id,
			revision: 1,
			summary: report.summary,
			at: expect.any(String),
		}]);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.live.commits).toEqual([]);
		expect(snapshot.live.noChange).toEqual([
			expect.objectContaining({ buildId: rebuild.build.id, summary: report.summary }),
		]);
		let live = context.plan.live;
		await Plan.close(context.plan);
		closed = true;
		let restored = await Plan.open(
			context.plan.id,
			context.backend,
			context.server,
		);
		expect(restored.live).toEqual(live);
		await Plan.close(restored);
	} finally {
		if (!closed) await Plan.close(context.plan);
	}
});

test("a landed rebuild keeps its heartbeat and a retried report harmless", async () => {
	let { context, connection, rebuild } = await rebuilding();
	try {
		let report = {
			summary: "Rendered the rebuilt paragraph.",
			commits: [{ pullRequest, sha: "c".repeat(40), message: "Add the rebuilt paragraph" }],
			tasks: [],
		};
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		let landed = structuredClone({ live: context.plan.live, graph: context.plan.graph });
		expect(
			await tool(context, connection.token, "renew_implementation_build", {
				id: rebuild.build.id,
			}),
		).toEqual({ accepted: true, state: "stopped" });
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		expect({ live: context.plan.live, graph: context.plan.graph }).toEqual(landed);
		expect(context.plan.builds.at(-1)!.state).toBe("stopped");
		expect(
			(await tool(context, rebuild.runToken, "report_rebuild", {
				...report,
				commits: [{ ...report.commits[0], sha: "d".repeat(40) }],
			})).isError,
		).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test.each(["released", "another document", "newer rebuild"])(
	"a landed rebuild accepts its controller's final reports after assignment to %s",
	async assignment => {
		let { context, connection, rebuild } = await rebuilding();
		let second = await openSiblingPlan(context, "# Second plan\n");
		try {
			expect(
				await tool(context, rebuild.runToken, "report_rebuild", {
					summary: "Rendered the rebuilt paragraph.",
					commits: [{ pullRequest, sha: "c".repeat(40), message: "Render paragraph" }],
					tasks: [],
				}),
			).toEqual({ state: "stopped" });
			await context.implementations.sweep();
			expect(context.experiments.connections.heldBy(connection.connection.id)).toEqual([]);
			if (assignment === "another document") {
				await prepare(second);
				context.plans.set(second.id, second);
				expect(
					(await context.call(`/api/channels/${second.id}/implementation`, {
						planRevision: 0,
						graphVersion: 1,
						graphRevision: 1,
					})).status,
				).toBe(200);
			} else if (assignment === "newer rebuild") {
				expect((await edit(context.plan, "Another edit.")).ok).toBe(true);
				expect((await rebuildQueued(context)).kind)
					.toBe("queued");
			}
			let before = structuredClone({
				live: context.plan.live,
				graph: context.plan.graph,
				builds: context.plan.builds,
				execution: context.plan.execution,
				secondBuilds: second.builds,
			});
			let identity = { id: rebuild.build.id, documentId: rebuild.documentId };
			expect(await tool(context, connection.token, "renew_implementation_build", identity))
				.toEqual({ accepted: true, state: "stopped" });
			expect(
				await tool(context, connection.token, "report_implementation_build", {
					...identity,
					state: "stopped",
				}),
			).toEqual({ accepted: true });
			expect({
				live: context.plan.live,
				graph: context.plan.graph,
				builds: context.plan.builds,
				execution: context.plan.execution,
				secondBuilds: second.builds,
			}).toEqual(before);
		} finally {
			await Plan.close(second);
			await Plan.close(context.plan);
		}
	},
);

test("a landed rebuild's controller no-op still checks identities and the repositories its machine serves", async () => {
	let { context, connection, rebuild } = await rebuilding();
	try {
		await tool(context, rebuild.runToken, "report_rebuild", {
			summary: "Rendered the rebuilt paragraph.",
			commits: [],
			tasks: [],
		});
		await context.implementations.sweep();
		let identity = { id: rebuild.build.id, documentId: rebuild.documentId };
		let otherConnection = await paired(context, "pool-2");
		let otherOwner = await paired(context, "pool-3");
		for (let token of [otherConnection.token, otherOwner.token]) {
			expect((await tool(context, token, "renew_implementation_build", identity)).isError)
				.toBe(true);
		}
		for (
			let args of [
				{ ...identity, id: crypto.randomUUID() },
				{ ...identity, documentId: crypto.randomUUID() },
			]
		) {
			expect((await tool(context, connection.token, "renew_implementation_build", args)).isError)
				.toBe(true);
		}
		for (let state of ["running", "failed"]) {
			expect(
				(await tool(context, connection.token, "report_implementation_build", {
					...identity,
					state,
					session: "another-session",
				})).isError,
			).toBe(true);
		}
		let own = context.experiments.connections.get(connection.connection.id)!;
		own.anyRepository = false;
		own.checkouts = [];
		expect((await tool(context, connection.token, "renew_implementation_build", identity)).isError)
			.toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a rebuild that ends without a report fails and leaves the live base alone", async () => {
	let { context, connection, rebuild } = await rebuilding();
	try {
		let live = structuredClone(context.plan.live);
		let graph = structuredClone(context.plan.graph);
		await tool(context, connection.token, "report_implementation_build", {
			id: rebuild.build.id,
			state: "stopped",
		});
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "failed" });
		expect(context.plan.live).toEqual(live!);
		expect(context.plan.graph).toEqual(graph!);
		expect(
			(await tool(context, rebuild.runToken, "report_rebuild", {
				summary: "Too late",
				commits: [],
				tasks: [],
			})).isError,
		).toBe(true);
		await context.implementations.sweep();
		for (let name of ["renew_implementation_build", "report_implementation_build"]) {
			expect(
				(await tool(context, connection.token, name, {
					id: rebuild.build.id,
					documentId: rebuild.documentId,
					...(name === "report_implementation_build" ? { state: "stopped" } : {}),
				})).isError,
			).toBe(true);
		}
		let again = await rebuildQueued(context);
		expect(again.kind).toBe("queued");
	} finally {
		await Plan.close(context.plan);
	}
});

test("run tokens stay in their lane: a rebuild cannot run lifecycle tools, nor a build report_rebuild", async () => {
	let { context, claim, rebuild } = await rebuilding();
	try {
		for (
			let [name, args] of [
				["start_task", { taskId: "first", idempotencyKey: "rebuild-start" }],
				["read_implementation", {}],
				["complete_task", { taskId: "first", idempotencyKey: "rebuild-done", summary: "No" }],
			] as const
		) {
			expect((await tool(context, rebuild.runToken, name, args)).isError).toBe(true);
		}
		let report = { summary: "Not mine", commits: [], tasks: [] };
		expect((await tool(context, claim.runToken, "report_rebuild", report)).isError).toBe(true);
		expect(context.plan.builds.at(-1)).toMatchObject({ kind: "rebuild", state: "running" });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a rebuild report whose commit fails to persist leaves the document's build state untouched", async () => {
	let { context, rebuild } = await rebuilding();
	try {
		let before = structuredClone({
			graph: context.plan.graph,
			lifecycle: context.plan.lifecycle,
			live: context.plan.live,
			builds: context.plan.builds,
		});
		let commit = context.storage.collaboration.commit;
		context.storage.collaboration.commit = async () => {
			throw new Error("offline");
		};
		let report = {
			summary: "Rendered the rebuilt paragraph.",
			commits: [{ pullRequest, sha: "c".repeat(40), message: "Add the rebuilt paragraph" }],
			tasks: [{ title: "Rebuilt paragraph", goal: "Render it", pullRequest }],
		};
		expect((await tool(context, rebuild.runToken, "report_rebuild", report)).isError).toBe(true);
		context.storage.collaboration.commit = commit;
		expect({
			graph: context.plan.graph,
			lifecycle: context.plan.lifecycle,
			live: context.plan.live,
			builds: context.plan.builds,
		}).toEqual(before);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a retried report lands once even after a newer rebuild queued, and names compare loosely", async () => {
	let { context, connection, rebuild } = await rebuilding();
	try {
		let report = {
			summary: "Rendered the rebuilt paragraph.",
			// GitHub names are case-insensitive, and an agent may print the SHA in capitals.
			commits: [{
				pullRequest: "https://github.com/Owner/Repository/pull/7",
				sha: "C".repeat(40),
				message: "Add the rebuilt paragraph",
			}],
			tasks: [],
		};
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		expect(context.plan.live!.commits!.at(-1)!.sha).toBe("c".repeat(40));
		expect((await edit(context.plan, "Another edit.")).ok).toBe(true);
		let next = await rebuildQueued(context);
		expect(next.kind).toBe("queued");
		expect(await tool(context, rebuild.runToken, "report_rebuild", report)).toEqual({
			state: "stopped",
		});
		expect(context.plan.builds.at(-1)).toMatchObject({ kind: "rebuild", state: "queued" });
		void connection;
	} finally {
		await Plan.close(context.plan);
	}
});

test("everyone who sees a build sees its machine; only its starter sees whether it is online", async () => {
	let context = await setup();
	try {
		let machine = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		expect(built.machineId).toBe(machine.id);
		expect(context.plan.builds[0]?.machineId).toBe(machine.id);
		let mine = await (await context.call(context.path)).json();
		expect(mine.buildMachines).toEqual({
			[built.id]: { label: "pool-1", pool: true, service: false, connected: true },
		});
		let theirs = await (await context.call(
			context.path,
			undefined,
			undefined,
			undefined,
			context.otherCookie,
		)).json();
		expect(theirs.build.id).toBe(built.id);
		expect(theirs.buildMachines).toEqual({
			[built.id]: { label: "pool-1", pool: true, service: false },
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a living document's first build and rebuild name their machine to everyone", async () => {
	let { context, built, rebuild } = await rebuilding();
	try {
		let other = await (await context.call(
			context.path,
			undefined,
			undefined,
			undefined,
			context.otherCookie,
		)).json();
		let machine = { label: "pool-1", pool: true, service: false };
		expect(other.buildMachines[built.id]).toEqual(machine);
		expect(other.buildMachines[rebuild.build.id]).toEqual(machine);
		let own = await (await context.call(context.path)).json();
		expect(own.buildMachines[rebuild.build.id].connected).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build stored before machines were recorded shows no machine", async () => {
	let context = await setup();
	try {
		await paired(context);
		await context.call(context.path, { planRevision: 0, graphVersion: 1, graphRevision: 1 });
		let { machineId: _machine, machineService: _service, ...legacy } = context.plan.builds[0]!;
		context.plan.builds = [legacy];
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.build.id).toBe(legacy.id);
		expect(snapshot.buildMachines).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("only the builder sees their checkout and connection", async () => {
	let { context, rebuild } = await rebuilding();
	try {
		let own = await (await context.call(context.path)).json();
		expect(own.live.checkout).toEqual({ ...checkout, commit: GITHUB_HEAD });
		expect(own.live.rebuild.connectionId).toBe(rebuild.build.connectionId);
		let other = await (await context.call(
			context.path,
			undefined,
			undefined,
			undefined,
			context.otherCookie,
		)).json();
		expect(other.live.checkout).toBeUndefined();
		expect(other.live.rebuild.state).toBe("running");
		expect(other.live.rebuild.connectionId).toBeUndefined();
		expect(other.live.rebuild.checkout).toBeUndefined();
		expect(other.live.rebuild.session).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("without LIVE_BUILD a delivered build counts later edits and a person builds them", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		expect(claim.live).toBe(false);
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "session",
		});
		for (
			let [name, args] of [
				["start_task", { taskId: "first", idempotencyKey: "start" }],
				["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
				["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
				["report_verification", {
					idempotencyKey: "verified",
					passed: true,
					summary: "Reviewed.",
					reviewerMethod: "Ran the suite.",
					evidence: [{ taskId: "first", evidence: ["Suite passed."] }],
					tasksNeedingWork: [],
				}],
			] as const
		) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
		// Verification, not the last task, delivers a manual build; then its source is recorded.
		expect(context.plan.live).toMatchObject({ buildId: built.id, pullRequests: [pullRequest] });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.live).toMatchObject({ outOfSync: false, changes: 0 });

		expect((await edit(context.plan, "A paragraph added after the build.")).ok).toBe(true);
		snapshot = await (await context.call(context.path)).json();
		expect(snapshot.live).toMatchObject({ outOfSync: true, changes: 1 });

		let rebuild = `${context.path}/rebuild`;
		expect((await context.call(rebuild, {}, undefined, "https://untrusted.test")).status).toBe(403);
		let queued = await context.call(rebuild, {});
		expect(queued.status).toBe(200);
		expect(await queued.json()).toMatchObject({ kind: "rebuild", user: "U_test", state: "queued" });
		// Persisted before it was answered, and only one at a time.
		expect(context.plan.builds.at(-1)).toMatchObject({ kind: "rebuild", state: "queued" });
		expect(context.plan.live?.target).toBeDefined();
		expect((await context.call(rebuild, {})).status).toBe(409);

		// The rest of the rebuild path runs without LIVE_BUILD too.
		let id = context.plan.builds.at(-1)!.id;
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		let claimed = await tool(context, connection.token, "claim_implementation_build", { id });
		expect(claimed.build.kind).toBe("rebuild");
		await tool(context, connection.token, "report_implementation_build", {
			id,
			state: "running",
			session: "rebuild-session",
		});
		let delta = await tool(context, claimed.runToken, "read_rebuild");
		expect(delta.after).toContain("A paragraph added after the build.");
		expect(delta.before).not.toContain("A paragraph added after the build.");
		expect(
			await tool(context, claimed.runToken, "report_rebuild", {
				summary: "Added the paragraph.",
				commits: [{ pullRequest, sha: "e".repeat(40), message: "Add the paragraph" }],
				tasks: [],
			}),
		).toEqual({ state: "stopped" });
		snapshot = await (await context.call(context.path)).json();
		expect(snapshot.live).toMatchObject({ outOfSync: false, changes: 0 });
		expect(snapshot.live.commits).toHaveLength(1);

		// A pressed Build still waits for accepted comments, but never for a decision.
		expect((await edit(context.plan, "Another paragraph.")).ok).toBe(true);
		context.plan.threads.set(
			"accepted",
			{ id: "accepted", status: "accepted", notes: [] } as never,
		);
		let blocked = await context.call(rebuild, {});
		expect(blocked.status).toBe(409);
		expect((await blocked.json()).error).toBe("accepted comments awaiting plan changes");
		context.plan.threads.delete("accepted");
		context.plan.records.set("open-decision", decision("open-decision"));
		context.plan.records.set("reopened-decision", decision("reopened-decision", "reopened"));
		expect((await (await context.call(context.path)).json()).blockers).toEqual([]);
		let again = await context.call(rebuild, {});
		expect(again.status).toBe(200);
		let next = context.plan.builds.at(-1)!.id;
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: next,
			kind: "implementation",
			documentId: context.plan.id,
		});
		let rerun = await tool(context, connection.token, "claim_implementation_build", { id: next });
		await tool(context, connection.token, "report_implementation_build", {
			id: next,
			state: "running",
			session: "second-session",
		});
		// The builder reads every decision still open, and building answered none of them.
		let changes = await tool(context, rerun.runToken, "read_rebuild");
		expect(changes.unapprovedDecisions.decisions).toMatchObject([
			{ id: "open-decision", status: "open", prompt: "How should we deploy?" },
			{ id: "reopened-decision", status: "reopened", prompt: "How should we deploy?" },
		]);
		expect(changes.unapprovedDecisions.pullRequestSection).toContain("Assumed, not yet approved");
		expect(context.plan.records.get("open-decision")?.status).toBe("open");
		expect(context.plan.records.get("reopened-decision")?.status).toBe("reopened");
	} finally {
		await Plan.close(context.plan);
	}
});

/** Deliver a build without LIVE_BUILD, then edit, so the document has changes to build. */
async function delivered() {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "session",
	});
	for (
		let [name, args] of [
			["start_task", { taskId: "first", idempotencyKey: "start" }],
			["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
			["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
			["report_verification", {
				idempotencyKey: "verified",
				passed: true,
				summary: "Reviewed.",
				reviewerMethod: "Ran the suite.",
				evidence: [{ taskId: "first", evidence: ["Suite passed."] }],
				tasksNeedingWork: [],
			}],
		] as const
	) await tool(context, claim.runToken, name, args);
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "stopped",
	});
	expect((await edit(context.plan, "A paragraph added after the build.")).ok).toBe(true);
	return { context, connection, rebuild: `${context.path}/rebuild` };
}

test("a pressed Build refuses pull-only callers, archived documents and children", async () => {
	let { context, rebuild } = await delivered();
	try {
		let readonly = await context.auth.sessions.issue("U_test", {
			accessToken: "readonly",
			accessExpiresIn: 28_800,
			refreshToken: "refresh",
			refreshExpiresIn: 15_897_600,
		});
		let pullOnly = await context.call(rebuild, {}, undefined, undefined, readonly.cookie);
		expect(pullOnly.status).toBe(403);
		let child = crypto.randomUUID();
		await context.storage.channels.create({
			id: child,
			repositoryId: "R_test",
			repositoryOwner: "owner",
			repositoryName: "repository",
			parentChannelId: context.plan.id,
			title: "Child",
			createdBy: "U_test",
			now: context.now,
		});
		expect((await context.call(`/api/channels/${child}/implementation/rebuild`, {})).status)
			.toBe(404);
		await context.storage.channels.archive({
			id: context.plan.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		expect((await context.call(rebuild, {})).status).toBe(403);
		let cancel = await context.router.handle(
			new Request(`https://chopin.test${context.path}/request`, {
				method: "DELETE",
				headers: { origin: "https://chopin.test", cookie: context.cookie.split(";")[0] },
			}),
		);
		expect(cancel?.status).toBe(403);
		expect(context.plan.builds.at(-1)?.kind).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pressed rebuild goes to the connection its machine's connector polls on now", async () => {
	let { context, connection, rebuild } = await delivered();
	try {
		// The connector registered again; the connection the first build ran on is still live.
		let again = await reconnect(context, connection.machineToken);
		let pressed = await context.call(rebuild, {});
		expect(pressed.status).toBe(200);
		expect(await pressed.json()).toMatchObject({
			kind: "rebuild",
			connectionId: again.connection.id,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a manually rebuilt document reopens with its rebuild and commits intact", async () => {
	let { context, connection, rebuild } = await delivered();
	let closed = false;
	try {
		expect((await context.call(rebuild, {})).status).toBe(200);
		let id = context.plan.builds.at(-1)!.id;
		let claimed = await tool(context, connection.token, "claim_implementation_build", { id });
		await tool(context, connection.token, "report_implementation_build", {
			id,
			state: "running",
			session: "rebuild-session",
		});
		await tool(context, claimed.runToken, "report_rebuild", {
			summary: "Added the paragraph.",
			commits: [{ pullRequest, sha: "e".repeat(40), message: "Add the paragraph" }],
			tasks: [],
		});
		let live = structuredClone(context.plan.live);
		let builds = structuredClone(context.plan.builds);
		await Plan.close(context.plan);
		closed = true;
		let restored = await Plan.open(context.plan.id, context.backend, context.server);
		expect(restored.live).toEqual(live);
		expect(restored.builds).toEqual(builds);
		await Plan.close(restored);
	} finally {
		if (!closed) await Plan.close(context.plan);
	}
});

test("a first build queued but not yet claimed still lists its tasks", async () => {
	let context = await setup();
	try {
		await paired(context);
		let queued = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect((await queued.json()).state).toBe("queued");
		let snapshot = await (await context.call(context.path)).json();
		// Not live yet, so Build reads the approved graph, not the live run's filtered versions.
		expect(snapshot.live).toBeUndefined();
		expect(snapshot.build.state).toBe("queued");
		expect(snapshot.graph.definition.tasks.map((task: { id: string }) => task.id)).toEqual([
			"first",
		]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a connector that disconnects fails its running rebuild at once, without going live again", async () => {
	let { context, connection } = await rebuilding();
	try {
		let live = structuredClone(context.plan.live);
		await tool(context, connection.token, "disconnect_workspace", {});
		expect(context.plan.builds.at(-1)).toMatchObject({
			kind: "rebuild",
			state: "failed",
			error:
				"The machine running this build stopped. Its branch may have commits; try again to continue.",
		});
		expect(context.plan.live?.baseRevision).toBe(live?.baseRevision);
	} finally {
		await Plan.close(context.plan);
	}
});

let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };

/** The GitHub App, installed on every repository, minting a reader of one for the pool. */
let readerApp = {
	installation: async () => ({ id: 1, suspended: false, permissions: { contents: "read" } }),
	token: async () => ({ token: "reader", expiresAt: Date.now() + 3_600_000, permissions: {} }),
	repositoryFor: async (_token: string, owner: string, name: string) => ({
		id: "R_test",
		owner,
		name,
		fullName: checkout.repository,
		defaultBranch: "main",
		private: true,
		url: "https://github.test",
		permissions: { pull: true, push: true, admin: false },
	}),
} as unknown as GitHubApp;

test("Build goes to the pool for someone with no machine, and a pool machine runs it as a guest launch", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		// A pool machine nobody owns, connected; the person has no machine of their own.
		let { token } = await context.auth.machines.pairPool("pool-1");
		let pool = await (await context.call(
			"/api/connector/connections",
			{ label: "pool-1", checkouts: [] },
			token,
			undefined,
			undefined,
			undefined,
			{ [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64,size:8" },
		)).json();
		// The line gives it to the pool machine at once, which has room; its poll offers it, and its
		// claim says whose it is.
		let built = await (await context.call(context.path, review)).json();
		expect(built).toMatchObject({
			user: "U_test",
			machineOwner: POOL_OWNER,
			connectionId: pool.connection.id,
			machineId: pool.machine,
			state: "queued",
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildMachines[built.id]).toEqual({
			label: "pool-1",
			pool: true,
			service: false,
			connected: true,
		});
		expect(await tool(context, pool.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		// The limits of the size it was made at, as every answer to a pool machine says.
		expect(told).toEqual({ cpus: 8, memoryMib: 28_672 });
		let claim = await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		expect(claim.build).toMatchObject({ state: "starting", user: "U_test" });
		expect(claim.guest).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

/** A pool machine, paired and connected, that has os:linux and `more`. */
async function poolMachine(
	context: Awaited<ReturnType<typeof setup>>,
	label: string,
	more = "",
	headers: Record<string, string> = {},
) {
	let { token, machine } = await context.auth.machines.pairPool(label);
	let opened = await (await context.call(
		"/api/connector/connections",
		{ label, checkouts: [] },
		token,
		undefined,
		undefined,
		undefined,
		{
			[CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64,size:8${more ? `,${more}` : ""}`,
			...headers,
		},
	)).json();
	return {
		id: machine.id,
		token: opened.token as string,
		connectionId: opened.connection.id,
		machineToken: token,
	};
}

/** Wait for the document's latest build to be as `done` says, as Chopin settles it meanwhile. */
async function settled(
	context: Awaited<ReturnType<typeof setup>>,
	done: (build: Record<string, unknown>) => boolean,
) {
	for (let tries = 0; tries < 100 && !done(context.plan.builds.at(-1)!); tries++) {
		await Bun.sleep(10);
	}
	return context.plan.builds.at(-1)!;
}

test("an investigation given to a boot's one-shot connection before it ever asked for work waits for the VM's next connection, which takes it", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let fresh = await poolMachine(context, "pool-1");
		// Run while the one-shot connection is there, it is given to it before it ever polls.
		let id = await investigate(context);
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: fresh.connectionId,
		});
		await tool(context, fresh.token, "disconnect_workspace");
		// Waited for: the sweep leaves it, never "Workspace connection expired".
		await context.experiments.sweep();
		expect(await context.experiments.service.store.get(id)).toMatchObject({ state: "queued" });
		// The service's connection takes it, on the VM never spent.
		let service = await reconnect(context, fresh.machineToken);
		expect(await tool(context, service.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
		expect((await (await context.call("/api/pool/demand")).json()).machines[0])
			.toMatchObject({ leased: true, spent: false });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a running investigation whose connection ends without a word ends as its machine lost, at once", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let first = await poolMachine(context, "pool-1");
		let id = await investigate(context);
		expect(await tool(context, first.token, "wait_for_work")).toMatchObject({ id });
		await tool(context, first.token, "claim_experiment", { id });
		// Its connection expires, as the sweep ends one whose connector stopped asking: it began
		// there, so its machine is lost now.
		context.experiments.connections.revoke(first.connectionId);
		for (
			let tries = 0;
			tries < 100 && (await context.experiments.service.store.get(id))?.state === "running";
			tries++
		) await Bun.sleep(10);
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "interrupted",
			progress: RUN_REASONS["machine-lost-investigation"](),
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("an investigation waiting in the pool's line outlasts the sweep, and runs once a machine has room", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let pool = await poolMachine(context, "pool-1");
		// The pool machine runs a build, so an investigation, which runs alone, waits.
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		let id = crypto.randomUUID();
		let experiments = `/api/documents/${context.plan.id}/experiments`;
		expect((await context.call(experiments, { id, brief: "Measure startup" })).status).toBe(200);
		expect((await context.call(`${experiments}/${id}/run`, {})).status).toBe(200);
		await context.experiments.sweep();
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
		expect(await tool(context, pool.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
	} finally {
		await Plan.close(context.plan);
	}
});

/** Ask for an investigation of the document and run it, as its writer does. */
async function investigate(context: Awaited<ReturnType<typeof setup>>) {
	let id = crypto.randomUUID();
	let experiments = `/api/documents/${context.plan.id}/experiments`;
	expect((await context.call(experiments, { id, brief: "Measure startup" })).status).toBe(200);
	expect((await context.call(`${experiments}/${id}/run`, {})).status).toBe(200);
	return id;
}

test("a pool machine whose connector disconnects hands back what it hadn't started, and ends a build it ran as lost", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let first = await poolMachine(context, "pool-1");
		let id = await investigate(context);
		expect(await tool(context, first.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
		let given = (await context.experiments.service.store.get(id))?.connectionId;
		await tool(context, first.token, "disconnect_workspace");
		// It hadn't started it, so the machine is waited for while it may only be changing
		// connections; found gone, never "Workspace disconnected.": it waits in the pool's line again.
		expect((await context.experiments.service.store.get(id))?.connectionId).toBe(given);
		await stayedAway(context);
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		let second = await poolMachine(context, "pool-2");
		expect(await tool(context, second.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
		await tool(context, second.token, "claim_experiment", { id });
		await context.call(`/api/documents/${context.plan.id}/experiments/${id}/cancel`, {});
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, second.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, second.token, "claim_implementation_build", { id: built.id });
		// Claimed, it began there: its machine leaving is lost at once.
		await tool(context, second.token, "disconnect_workspace");
		expect(await settled(context, build => build.state === "failed")).toMatchObject({
			id: built.id,
			error: MACHINE_LOST,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool build its machine can no longer take goes back in the pool's line, or ends saying none has what it needs", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let plain = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, plain.token, "wait_for_work")).id).toBe(built.id);
		// Its document now needs tool:cuda, which only a machine away has: back in line, not withdrawn.
		let { machine: cuda } = await context.auth.machines.pairPool("pool-cuda");
		await context.storage.machines.reportCapabilities(cuda.id, ["os:linux", "tool:cuda"]);
		let needs = await context.router.handle(
			new Request(`https://chopin.test/api/documents/${context.plan.id}/needs`, {
				method: "PUT",
				headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
				body: JSON.stringify({ needs: ["tool:cuda"] }),
			}),
		);
		expect(needs!.status).toBe(200);
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		// It waits needing what its document needs now: its runner, which hasn't it, closed and, with
		// nothing of the document running there, is spent.
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.unplaceable).toEqual([expect.objectContaining({
			needs: ["os:linux", "size:8", "tool:cuda"],
			count: 1,
		})]);
		expect(demand.machines.find((value: { id: string }) => value.id === plain.id))
			.toMatchObject({ leased: true, spent: true });
		// Given to the machine that has it, whose document then needs what no pool machine has: it ends
		// saying so.
		let capable = await poolMachine(context, "pool-cuda-2", "tool:cuda");
		expect((await tool(context, capable.token, "wait_for_work")).id).toBe(built.id);
		await context.storage.channels.setNeeds({ id: context.plan.id, needs: ["tool:docker"] });
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "failed",
			error: NO_CAPABLE,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

/** What a connector reports when its machine's pool had no room for a launch in time. */
const NOT_RUN_FOR_ROOM =
	"Not run: for 10 minutes this machine had no room for another agent's microVM: 2 agents (the build 1a2b3c4d, the Planner of Secret plans) use 30 GiB of its 30 GiB memory limit. Raise the limit on its page in Chopin, or stop one of its agents.";

test("a build its own machine had no room to start goes back in the line, as anyone's does", async () => {
	let context = await setup();
	try {
		let connection = await paired(context);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(connection.connection.id);
		await tool(context, connection.token, "claim_implementation_build", { id: built.id });
		expect(
			await tool(context, connection.token, "report_implementation_build", {
				id: built.id,
				state: "failed",
				error: NOT_RUN_FOR_ROOM,
			}),
		).toEqual({ accepted: true });
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		expect((await tool(context, connection.token, "wait_for_work")).id).toBe(built.id);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build its pool or teammate's machine had no room to start goes back in line at its place", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let pool = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		let report = (token: string) =>
			tool(context, token, "report_implementation_build", {
				id: built.id,
				state: "failed",
				error: NOT_RUN_FOR_ROOM,
			});
		expect(await report(pool.token)).toEqual({ accepted: true });
		// Back in the pool's line, never failed, and offered again.
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		expect(context.plan.builds.at(-1)!.machineId).toBeUndefined();
		expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool build its machine had no room to start goes back in line at its place, whether its connector tells it in Chopin's sentence or its own words", async () => {
	for (
		let error of [
			CONNECTOR_NO_ROOM,
			roomRefusal(10, "2 agents (the build 1a2b3c4d) use 30 GiB of its 30 GiB memory limit"),
		]
	) {
		let context = await setup({ github: { commits: new Set() }, app: readerApp });
		try {
			let pool = await poolMachine(context, "pool-1");
			let built = await (await context.call(context.path, review)).json();
			expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
			await tool(context, pool.token, "claim_implementation_build", { id: built.id });
			expect(
				await tool(context, pool.token, "report_implementation_build", {
					id: built.id,
					state: "failed",
					error,
				}),
			).toEqual({ accepted: true });
			expect(context.plan.builds.at(-1)).toMatchObject({
				id: built.id,
				state: "queued",
				connectionId: POOL_CHOICE,
			});
		} finally {
			await Plan.close(context.plan);
		}
	}
});

test("a pool build its machine had no room to start, whose copy can't be ended yet, waits for that rather than failing", async () => {
	let reachable = false;
	let context = await setup({
		github: { commits: new Set() },
		app: readerApp,
		repositoryStores: {
			endSlot: async () => {
				if (!reachable) throw new Error("the database server is out of reach");
			},
			withdrawn: async () => {},
		},
	});
	try {
		let pool = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		expect(
			await tool(context, pool.token, "report_implementation_build", {
				id: built.id,
				state: "failed",
				error: NOT_RUN_FOR_ROOM,
			}),
		).toEqual({ accepted: true });
		// Its copy there can't be ended: it isn't failed, nor anywhere else.
		expect(context.plan.builds.at(-1)).toMatchObject({ id: built.id, state: "starting" });
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({ id: built.id, state: "starting" });
		// Once it can be, the sweep puts it back in the pool's line at its place.
		reachable = true;
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build waiting in the pool's line needs what its document needs now", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		// Paired, but away: the build waits for it.
		let { machine } = await context.auth.machines.pairPool("pool-1");
		await context.storage.machines.reportCapabilities(machine.id, ["os:linux", "tool:cuda"]);
		expect((await (await context.call(context.path, review)).json()).state).toBe("queued");
		let needs = await context.router.handle(
			new Request(`https://chopin.test/api/documents/${context.plan.id}/needs`, {
				method: "PUT",
				headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
				body: JSON.stringify({ needs: ["tool:cuda"] }),
			}),
		);
		expect(needs!.status).toBe(200);
		let demand = await (await context.call("/api/pool/demand")).json();
		// What a spare must have to take it: what the document needs, its OS and the pool's size.
		expect(demand.unplaceable).toEqual([expect.objectContaining({
			needs: ["os:linux", "size:8", "tool:cuda"],
			count: 1,
		})]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("an investigation waiting in the pool's line keeps its place across a restart", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		// Paired, but away: the investigation waits in the line for it.
		let { machine } = await context.auth.machines.pairPool("pool-1");
		await context.storage.machines.reportCapabilities(machine.id, ["os:linux"]);
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let id = await investigate(context);
		context.restart();
		// As a starting server does: what was going ends, except what waits in the pool's line.
		await context.experiments.service.recover(true);
		await context.experiments.sweep();
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		let again = await poolMachine(context, "pool-2");
		expect(await tool(context, again.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool machine an operator revokes whose build's copy can't be ended yet keeps the build until it can", async () => {
	let ends = 0;
	let reachable = false;
	let context = await setup({
		github: { commits: new Set() },
		app: readerApp,
		repositoryStores: {
			endSlot: async () => {
				ends++;
				if (!reachable) throw new Error("the database server is out of reach");
			},
			withdrawn: async () => {},
		},
	});
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let manage = (method: "POST" | "DELETE", path: string) =>
			context.router.handle(
				new Request(`https://chopin.test${path}`, {
					method,
					headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
					body: "{}",
				}),
			);
		// An investigation given to a machine that is then lost, whose copy there can't be ended: the
		// machine still holds it, so it can't retire.
		let lost = await poolMachine(context, "pool-1");
		let id = await investigate(context);
		expect(await tool(context, lost.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
		context.experiments.connections.revoke(lost.connectionId);
		// It hadn't started it, so it is waited for first, as it may only be changing connections.
		await Bun.sleep(20);
		expect(ends).toBe(0);
		await stayedAway(context);
		for (let tries = 0; tries < 100 && !ends; tries++) await Bun.sleep(10);
		// It stays its document's runner while that copy holds anything live: never drained nor
		// retired, and nothing of its document leases another meanwhile.
		let leased = await manage("POST", `/api/pool/machines/${lost.id}/drain`);
		expect(leased!.status).toBe(409);
		expect(await leased!.json()).toEqual({ error: "machine-leased" });
		let busy = await manage("POST", `/api/pool/machines/${lost.id}/retire`);
		expect(busy!.status).toBe(409);
		expect(await busy!.json()).toMatchObject({ error: "machine-leased" });
		// Once the copy ends, it is spent: drained and retired.
		reachable = true;
		await context.call("/api/pool/demand");
		expect((await manage("POST", `/api/pool/machines/${lost.id}/drain`))!.status).toBe(204);
		expect((await manage("POST", `/api/pool/machines/${lost.id}/retire`))!.status).toBe(204);
		await context.call(`/api/documents/${context.plan.id}/experiments/${id}/cancel`, {});
		// An operator revokes another whose build's copy can't be ended either: it is never ended as
		// its machine gone, and goes back in line once its copy ends.
		reachable = false;
		let revoked = await poolMachine(context, "pool-2");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, revoked.token, "wait_for_work")).id).toBe(built.id);
		let other = await poolMachine(context, "pool-3");
		expect((await manage("POST", `/api/pool/machines/${revoked.id}/revoke`))!.status).toBe(200);
		expect(context.plan.builds.at(-1)).toMatchObject({ id: built.id, state: "queued" });
		expect(context.plan.builds.at(-1)!.connectionId).not.toBe(POOL_CHOICE);
		reachable = true;
		await context.call("/api/pool/demand");
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		expect((await tool(context, other.token, "wait_for_work")).id).toBe(built.id);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool machine that ran work between two reads of the demand has been idle only since it ended", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let builds = runsAtOnce(4);
		let pool = await poolMachine(context, "pool-1", "", builds);
		let poll = () => tool(context, pool.token, "wait_for_work", {}, undefined, builds);
		let demand = async () => (await (await context.call("/api/pool/demand")).json()).machines[0];
		expect(await demand()).toMatchObject({ room: { builds: 4 }, idleMs: 0 });
		context.now.setTime(context.now.getTime() + 10 * 60_000);
		// A build runs there and ends before the next read: idle since it ended, not for ten minutes.
		let built = await (await context.call(context.path, review)).json();
		expect((await poll()).id).toBe(built.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
		expect((await demand()).idleMs).toBe(0);
		// An investigation runs there, alone: no build slot is free beside it.
		let id = await investigate(context);
		expect(await poll()).toMatchObject({ id, kind: "experiment" });
		expect(await demand()).toMatchObject({ room: { builds: 0 }, idleMs: null });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool machine that is lost hands back the build it hadn't claimed, and ends one it ran", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		let first = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, first.token, "wait_for_work")).id).toBe(built.id);
		// Lost before its connector claimed it: waited for, as it may only be changing connections,
		// then back in the pool's line, for any machine.
		context.experiments.connections.revoke(first.connectionId);
		await Bun.sleep(20);
		expect(context.plan.builds.at(-1)!.connectionId).toBe(first.connectionId);
		await stayedAway(context);
		let back = await settled(context, build => build.connectionId === POOL_CHOICE);
		expect(back).toMatchObject({ id: built.id, state: "queued", connectionId: POOL_CHOICE });
		expect(back.machineId).toBeUndefined();
		let second = await poolMachine(context, "pool-2");
		expect((await tool(context, second.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, second.token, "claim_implementation_build", { id: built.id });
		// Lost once it claimed it, which began there: it ends saying so at once, never silently.
		context.experiments.connections.revoke(second.connectionId);
		let ended = await settled(context, build => build.state === "failed");
		expect(ended).toMatchObject({ id: built.id, state: "failed", error: MACHINE_LOST });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a pool machine an operator revokes hands back the build it hadn't claimed, and ends one it ran as lost", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let revoke = async (id: string) =>
			(await context.router.handle(
				new Request(`https://chopin.test/api/pool/machines/${id}/revoke`, {
					method: "POST",
					headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
					body: "{}",
				}),
			))!;
		let first = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, first.token, "wait_for_work")).id).toBe(built.id);
		expect((await revoke(first.id)).status).toBe(200);
		expect(await settled(context, build => build.connectionId === POOL_CHOICE)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		let second = await poolMachine(context, "pool-2");
		expect((await tool(context, second.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, second.token, "claim_implementation_build", { id: built.id });
		expect((await revoke(second.id)).status).toBe(200);
		expect(await settled(context, build => build.state === "failed")).toMatchObject({
			id: built.id,
			state: "failed",
			error: MACHINE_LOST,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a lost pool machine's build goes back in line only once its copy there is ended", async () => {
	// The database server is out of reach at first: the build's login there can't be ended.
	let ends = 0;
	let reachable = false;
	let context = await setup({
		github: { commits: new Set() },
		app: readerApp,
		repositoryStores: {
			endSlot: async () => {
				ends++;
				if (!reachable) throw new Error("the database server is out of reach");
			},
			withdrawn: async () => {},
		},
	});
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let first = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, first.token, "wait_for_work")).id).toBe(built.id);
		context.experiments.connections.revoke(first.connectionId);
		// Waited for first, as it may only be changing connections: nothing of it is ended yet.
		await Bun.sleep(20);
		expect(ends).toBe(0);
		await stayedAway(context);
		for (let tries = 0; tries < 100 && !ends; tries++) await Bun.sleep(10);
		let queued = async () => (await (await context.call("/api/pool/demand")).json()).queued;
		// Asked again before an admission, and still out of reach: it waits for no machine.
		expect(await queued()).toBe(0);
		expect(ends).toBe(2);
		expect(context.plan.builds.at(-1)!.connectionId).not.toBe(POOL_CHOICE);
		// Once its copy ends, it goes back in the pool's line at its place.
		reachable = true;
		expect(await queued()).toBe(1);
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a drained pool machine takes nothing new, and is retired only once it holds nothing", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let pool = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect((await tool(context, pool.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		let manage = (method: "POST" | "DELETE", path: string) =>
			context.router.handle(
				new Request(`https://chopin.test${path}`, {
					method,
					headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
					...(method === "POST" ? { body: "{}" } : {}),
				}),
			);
		// Retiring it while it isn't draining, or runs a build, is refused; and it is the document's
		// runner, which is never drained, as the scaler that read it as a spare a moment before learns.
		let early = await manage("POST", `/api/pool/machines/${pool.id}/retire`);
		expect(early!.status).toBe(409);
		let leased = await manage("POST", `/api/pool/machines/${pool.id}/drain`);
		expect(leased!.status).toBe(409);
		expect(await leased!.json()).toEqual({ error: "machine-leased" });
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.machines).toEqual([
			expect.objectContaining({
				id: pool.id,
				draining: false,
				leased: true,
				closing: false,
				spent: false,
				running: { planners: 0, runs: 1 },
			}),
		]);
		// The build ends, and with nothing of its document to do for 10 minutes the runner is released:
		// spent, it is drained and retired, its token refused.
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
		await context.call("/api/pool/demand");
		context.now.setTime(context.now.getTime() + POOL_RUNNER_RELEASE_MS.windows);
		expect((await (await context.call("/api/pool/demand")).json()).machines).toEqual([
			expect.objectContaining({ id: pool.id, leased: true, spent: true }),
		]);
		expect((await manage("POST", `/api/pool/machines/${pool.id}/drain`))!.status).toBe(204);
		expect((await manage("POST", `/api/pool/machines/${pool.id}/retire`))!.status).toBe(204);
		expect(await context.storage.machines.pool()).toEqual([]);
		// Again, as a scaler that lost the answer asks: retired already.
		expect((await manage("POST", `/api/pool/machines/${pool.id}/retire`))!.status).toBe(204);
		// One drained before a restart and away since: the mark stored is the server's word.
		let { machine: away } = await context.auth.machines.pairPool("pool-away");
		await context.storage.machines.drain(away.id, context.now);
		expect((await manage("POST", `/api/pool/machines/${away.id}/retire`))!.status).toBe(204);
		expect(await context.storage.machines.pool()).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("while a document has a runner, a person's own machine with room gets nothing of it, and what waits runs on the runner", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let pool = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect(built.machineId).toBe(pool.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		// The person's own machine connects, with room. An investigation of the document waits for its
		// runner, which runs the build: their machine, polling first, is given nothing of it.
		let own = await paired(context);
		let id = await investigate(context);
		context.experiments.connections.stopWaiting();
		expect(await tool(context, own.token, "wait_for_work")).toEqual({ waiting: true });
		expect(await context.experiments.service.store.get(id)).toMatchObject({
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
		expect(await tool(context, own.token, "wait_for_work")).toEqual({ waiting: true });
		expect(await tool(context, pool.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a runner keeps its size: after a resize its document's work still runs there, and only a spare of the new size is leased", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let pool = await poolMachine(context, "pool-1");
		let built = await (await context.call(context.path, review)).json();
		expect(built.machineId).toBe(pool.id);
		await tool(context, pool.token, "claim_implementation_build", { id: built.id });
		// An operator makes new Linux VMs at 16 cores: a spare made at 8 takes nothing new.
		let resized = await context.router.handle(
			new Request("https://chopin.test/api/pool/sizes", {
				method: "PUT",
				headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
				body: JSON.stringify({ linux: 16 }),
			}),
		);
		expect(resized!.status).toBe(200);
		let old = await poolMachine(context, "pool-old");
		let id = await investigate(context);
		context.experiments.connections.stopWaiting();
		// The document's investigation waits for its runner, made at 8 cores, and runs there. The spare
		// made at 8 keeps the limits of its own size, never the new one's.
		expect(await tool(context, old.token, "wait_for_work")).toEqual({ waiting: true });
		expect(told).toEqual({ cpus: 8, memoryMib: 28_672 });
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
		expect(await tool(context, pool.token, "wait_for_work")).toMatchObject({
			id,
			kind: "experiment",
		});
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.machines.find((value: { id: string }) => value.id === old.id))
			.toMatchObject({ leased: false, spent: false });
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build no pool machine could take is refused up front, naming what none has", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await poolMachine(context, "pool-1");
		await context.storage.channels.setNeeds({ id: context.plan.id, needs: ["tool:cuda"] });
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "no-capable-machine",
			message: noCapableMessage(["tool:cuda", "os:linux"], ["tool:cuda"]),
		});
		// A machine that has it, even while it is away, lets the build wait for it; the scaler's
		// demand says what it waits for, and why.
		let { machine } = await context.auth.machines.pairPool("pool-cuda");
		await context.storage.machines.reportCapabilities(machine.id, ["os:linux", "tool:cuda"]);
		expect((await (await context.call(context.path, review)).json()).state).toBe("queued");
		await context.storage.users.put({
			id: "U_test",
			login: "test",
			avatarUrl: "",
			now: context.now,
		});
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand).toMatchObject({
			queued: 1,
			// Documents that need a runner, whatever of theirs waits.
			unplaceable: [{
				needs: ["os:linux", "size:8", "tool:cuda"],
				count: 1,
				reason: "no-capable-connected",
			}],
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine that is not the one the build was placed on never claims or reports it", async () => {
	let context = await setup({ app: readerApp });
	try {
		let machines = [
			await paired(context, "pool-1"),
			await paired(context, "pool-2"),
			await paired(context, "pool-3"),
		];
		let built = await (await context.call(context.path, review)).json();
		let placed = machines.find(value => value.connection.id === built.connectionId)!;
		expect(placed).toBeDefined();
		let wrongs = machines.filter(value => value !== placed);
		for (let wrong of wrongs) {
			expect(
				(await tool(context, wrong.token, "claim_implementation_build", { id: built.id })).isError,
			)
				.toBe(true);
		}
		expect(context.plan.builds.at(-1)?.state).toBe("queued");
		let claim = await tool(context, placed.token, "claim_implementation_build", { id: built.id });
		expect(claim.build.state).toBe("starting");
		for (let wrong of wrongs) {
			for (
				let report of [
					{ id: built.id, state: "running", session: "x" },
					{ id: built.id, state: "failed", error: "gone" },
				]
			) {
				expect((await tool(context, wrong.token, "report_implementation_build", report)).isError)
					.toBe(true);
			}
			expect(
				(await tool(context, wrong.token, "renew_implementation_build", { id: built.id })).isError,
			)
				.toBe(true);
		}
		expect(context.plan.builds.at(-1)?.state).toBe("starting");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build of a revision whose plan files were pushed starts from their commit, and its builder reads where", async () => {
	let planned = { revision: 0, branch: "plans/launcher", commit: "c".repeat(40) };
	let context = await setup({ github: { commits: new Set([planned.commit]) } });
	try {
		context.plan.planSources = [planned];
		let connection = await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		expect(built.checkout).toEqual({
			repository: "owner/repository",
			branch: planned.branch,
			commit: planned.commit,
		});
		expect(built.planSource).toEqual(planned);
		expect((await (await context.call(context.path)).json()).build.planSource).toEqual(planned);
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
		});
		expect(claim.source).toMatchObject({ commit: planned.commit, branch: planned.branch });
		await tool(context, connection.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "acp-session",
		});
		expect((await tool(context, claim.runToken, "read_implementation")).planSource).toEqual(
			planned,
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a plan source GitHub doesn't have refuses the build, saying so, and queues nothing", async () => {
	let context = await setup({ github: { commits: new Set() } });
	try {
		context.plan.planSources = [{ revision: 0, branch: "plans/launcher", commit: "d".repeat(40) }];
		await paired(context);
		let response = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(response.status).toBe(409);
		expect((await response.json()).error).toBe("plan-source-unavailable");
		expect(context.plan.builds).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("with the App, a build starts from what is on GitHub, never its machine's local checkout, so any machine may take it", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await paired(context);
		let built = await (await context.call(context.path, review)).json();
		// The default branch's head as GitHub has it, not the checkout's own commit.
		expect(built.checkout).toEqual({
			repository: "owner/repository",
			branch: "main",
			commit: "b".repeat(40),
		});
		expect(built.checkout.commit).not.toBe(checkout.commit);
	} finally {
		await Plan.close(context.plan);
	}
});

test("with the App, a plan source GitHub doesn't have refuses the build, never building the branch's head instead", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		context.plan.planSources = [{ revision: 0, branch: "plans/launcher", commit: "d".repeat(40) }];
		await paired(context);
		let response = await context.call(context.path, review);
		expect(response.status).toBe(409);
		let body = await response.json();
		expect(body.error).toBe("plan-source-unavailable");
		expect(body.message).toContain("Push it, or rebuild the plan.");
		expect(context.plan.builds).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a rebuild keeps its base unless the plan's files were pushed for a revision since the last build", async () => {
	let { context, connection } = await deliveredLive();
	try {
		let first = context.plan.builds[0]!;
		let base = context.plan.live!.baseRevision;
		// A source recorded for the revision already built is not newer: today's base stands.
		context.plan.planSources = [{ revision: base, branch: "plans/one", commit: "c".repeat(40) }];
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		let kept = await rebuildQueued(context);
		if (kept.kind !== "queued") throw new Error(`rebuild was ${kept.kind}`);
		expect(kept.build.checkout).toEqual(first.checkout);
		expect(kept.build.planSource).toBeUndefined();
		await tool(context, connection.token, "claim_implementation_build", { id: kept.build.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: kept.build.id,
			state: "stopped",
		});
		// The Planner pushed the edited revision's files: the next rebuild starts from them.
		let newer = { revision: context.plan.revision, branch: "plans/two", commit: "e".repeat(40) };
		context.plan.planSources = [...context.plan.planSources, newer];
		let moved = await rebuildQueued(context, {
			by: "U_test",
		});
		if (moved.kind !== "queued") throw new Error(`rebuild was ${moved.kind}`);
		expect(moved.build.checkout).toEqual({
			repository: first.checkout.repository,
			branch: newer.branch,
			commit: newer.commit,
		});
		expect(moved.build.planSource).toEqual(newer);
	} finally {
		await Plan.close(context.plan);
	}
});
