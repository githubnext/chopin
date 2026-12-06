import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";

import { Admission } from "../auth/admission";
import { Machines } from "../auth/machines";
import { Sessions, signedOutSince } from "../auth/session";
import { Connections, POOL_OWNER } from "../experiments/connections";
import { Experiments } from "../experiments/service";
import { GitHubError } from "../github/client";
import { handler } from "../mcp";
import * as edit from "../plan/edit";
import * as Plan from "../plan/service";
import * as Questions from "../questions/service";
import * as Rooms from "../rooms";
import { reportBuild } from "../tasks/builds";
import { implementationConnector } from "../tasks/connector";
import { restore as restoreGraph } from "../tasks/graphs";
import { implementationGraphs } from "../tasks/plan-graphs";
import { buildHolds, builtAfter } from "../tasks/build-holds";
import {
	BUILD_ACTIVE,
	BUILD_CANCELLED,
	createBuildStarter,
	DOCUMENT_CHANGED,
	NO_TASKS,
} from "../tasks/start-build";
import { openPlan } from "../testing/plan";
import { hosted } from "./hosted";
import { POOL_CHOICE } from "@chopin/protocol/connector";

import type { HostedAuth } from "../auth/routes";
import type { OAuthServer } from "../oauth/server";
import { SCOPES } from "../oauth/scopes";
import type { Connection } from "../experiments/connections";
import type {
	GitHub,
	GitHubTokenGrant,
	GitHubUser,
	InstallationPage,
	Repository,
	RepositoryPage,
} from "../github/client";
import type { DraftBuildStarter, DraftedBuild } from "../tasks/start-build";
import type { WaitingForPlanner } from "@chopin/protocol/implementation";

const NOW = new Date("2026-11-20T12:00:00.000Z");
const HEAD = "0123456789abcdef0123456789abcdef01234567";

const SAMPLE_TASK = {
	id: "ship-api",
	title: "Ship the API",
	context: "Add the endpoint.",
	goal: "Expose the endpoint cleanly.",
	acceptance: ["Endpoint responds 200.", "Tests pass."],
	dependsOn: [],
};

class FakeGitHub implements GitHub {
	push = true;
	repositoryValue: Repository = {
		id: "R_score",
		owner: "octo-org",
		name: "score",
		fullName: "octo-org/score",
		private: true,
		url: "https://github.test/octo-org/score",
		defaultBranch: "main",
		permissions: { pull: true, push: true, admin: false },
	};

	authorize(): string {
		return "";
	}
	async exchange(): Promise<GitHubTokenGrant> {
		return {
			accessToken: "t",
			accessExpiresIn: 28_800,
			refreshToken: "r",
			refreshExpiresIn: 15_897_600,
		};
	}
	async refresh(): Promise<GitHubTokenGrant> {
		return {
			accessToken: "t",
			accessExpiresIn: 28_800,
			refreshToken: "r",
			refreshExpiresIn: 15_897_600,
		};
	}
	async user(token: string): Promise<GitHubUser> {
		if (token === "denied") throw new GitHubError("bad credentials", 401);
		return { id: `U_${token}`, login: token, avatarUrl: "https://github.test/avatar" };
	}
	async organizationMembership() {
		return undefined;
	}
	async teamMembership() {
		return undefined;
	}
	async repositories(): Promise<RepositoryPage> {
		return { repositories: [], nextPage: undefined };
	}
	async installations(): Promise<InstallationPage> {
		return { installations: [], nextPage: undefined };
	}
	async installationRepositories(): Promise<RepositoryPage> {
		return this.repositories();
	}
	async repository(_token: string, owner: string, name: string): Promise<Repository> {
		return {
			...this.repositoryValue,
			owner,
			name,
			fullName: `${owner}/${name}`,
			permissions: { pull: true, push: this.push, admin: false },
		};
	}
	async repositoryAccess(token: string, owner: string, name: string) {
		return this.repository(token, owner, name);
	}
	async installationRepositoryAccess() {
		return undefined;
	}
	invalidate(): void {}
}

let roomsToClear: Rooms.Room[] = [];
let plansToClose: Plan.Plan[] = [];

afterEach(async () => {
	for (let room of roomsToClear.splice(0)) Rooms.forget(room);
	for (let plan of plansToClose.splice(0)) await Plan.close(plan);
});

async function setupBuildFixture(options: {
	draftBuild?: DraftBuildStarter;
	connectAgent?: boolean;
	/** How long a build may wait for its machine after the server started (`CHOPIN_BUILD_RESUME_MS`). */
	resumeMs?: number;
	/** Holds every checkout lookup until it settles. */
	lookup?: Promise<void>;
	/**
	 * Keeps a request whose session isn't running until it runs, as the server does; `attached`
	 * says whether the document's Planner is attached.
	 */
	sleeping?: { attached: () => boolean };
	/** Chopin's OAuth server, for a caller with a Chopin token. */
	oauth?: OAuthServer;
} = {}) {
	/** What Chat was told: a refused one-click Build, and members' plan marks. */
	let notices: string[] = [];
	/** Whether the Planner's turn its launch token names still runs. */
	let turn = { live: true };

	let opened = await openPlan("# Shipping plan\n\nBuild the feature.\n");
	plansToClose.push(opened.plan);
	let storage = opened.storage;
	let channel = (await storage.channels.get(opened.channel.id))!;
	let held = Rooms.hold(channel.id);
	held.room.plan = opened.plan;
	roomsToClear.push(held.room);

	let github = new FakeGitHub();
	github.repositoryValue = {
		...github.repositoryValue,
		id: channel.repositoryId,
		owner: channel.repositoryOwner,
		name: channel.repositoryName,
		fullName: `${channel.repositoryOwner}/${channel.repositoryName}`,
	};
	let clock = () => NOW;
	let config = {
		origin: "https://chopin.test",
		encryptionKey: new Uint8Array(32).fill(7),
		clientId: "client-id",
		clientSecret: "client-secret",
		appSlug: "chopin-test",
	};
	let auth: HostedAuth = {
		config,
		storage,
		github,
		sessions: new Sessions(storage, true, clock),
		machines: new Machines(storage, clock, {}),
		admission: new Admission(config, github, () => clock().getTime()),
		clock,
		...(options.oauth ? { oauth: options.oauth } : {}),
	};

	let connections = new Connections();
	/**
	 * The pool's line, as `takers` gives it: builds wait there for a pool machine. `ahead` is how
	 * many wait in front of the next one asked for.
	 */
	let pool: Connection = {
		id: POOL_CHOICE,
		owner: POOL_OWNER,
		login: "Chopin pool",
		machineId: POOL_CHOICE,
		label: "Chopin pool",
		checkouts: [],
		anyRepository: true,
		about: { guests: true },
	};
	let line = {
		ahead: 0,
		places: new Map<string, number>(),
		/** The builds that wait only for their document's Planner's room on its runner. */
		planner: new Map<string, WaitingForPlanner>(),
	};

	/** The documents builds reach, by id: this one, and any a test adds. */
	let plans = new Map([[channel.id, opened.plan]]);
	let withPlan = async <T>(id: string, action: (plan: Plan.Plan) => Promise<T>): Promise<T> => {
		let plan = plans.get(id);
		if (!plan) throw new Error("document is unavailable");
		return action(plan);
	};
	let connector = implementationConnector(
		withPlan,
		connections,
		async id => `https://chopin.test/channels/${id}`,
		async id => plans.has(id),
		undefined,
		options.resumeMs === undefined ? {} : { resumeMs: options.resumeMs },
	);
	let starter = createBuildStarter({
		withPlan,
		connections,
		connector,
		takers: async () => options.connectAgent === false ? [] : [pool],
		// The App reads the repository's head, or the plan's pushed files.
		sourceFor: async (_connection, _documentId, plan) => {
			await options.lookup;
			return {
				repositoryId: channel.repositoryId,
				repository: `${channel.repositoryOwner}/${channel.repositoryName}`,
				branch: plan?.branch ?? "main",
				commit: plan?.commit ?? HEAD,
			};
		},
		pool: {
			asked: async build => {
				if (!line.ahead) return undefined;
				line.places.set(build.id, line.ahead + 1);
				return line.ahead + 1;
			},
			position: id => line.places.get(id),
			waitingForPlanner: id => line.planner.get(id),
		},
		draftBuild: options.draftBuild,
		refusedNotice: async (_id, text) => {
			notices.push(text);
		},
	});
	let sleeping = options.sleeping;
	/** The kept requests' timers, and the clock a draft's silence is timed on, moved by `pass`. */
	let timers: Array<{ at: number; action: () => void; stopped: boolean }> = [];
	let mono = { now: 0 };
	/** Draft turns the server stopped, with why. */
	let stopped: string[] = [];
	let holds = sleeping
		? buildHolds({
			store: storage.buildHolds,
			lease: () => opened.lease,
			now: clock,
			attached: async () => sleeping.attached(),
			ask: async () => {},
			writes: async () => true,
			sessionLive: async () => true,
			channel: id => storage.channels.get(id),
			start: input => starter.startPlanBuild(input),
			built: async hold => builtAfter(opened.plan.builds, hold.afterBuild),
			forget: async hold => {
				if (builtAfter(opened.plan.builds, hold.afterBuild)) return "built";
				if (opened.plan.buildRequested?.by === hold.userId) opened.plan.buildRequested = undefined;
				return "forgotten";
			},
			busy: () => undefined,
			withdraw: async () => {},
			notice: async (_id, text) => void notices.push(text),
			changed: () => {},
			stopDraft: (_id, draftId, cause) => void stopped.push(`${draftId}: ${cause}`),
			monotonic: () => mono.now,
			after: (ms, action) => {
				let timer = { at: mono.now + ms, action, stopped: false };
				timers.push(timer);
				return () => {
					timer.stopped = true;
				};
			},
		})
		: undefined;
	/** Moves the kept requests' clock on by `ms`, firing their timers due by then. */
	let pass = async (ms: number) => {
		mono.now += ms;
		for (let timer of timers.splice(0)) {
			if (timer.stopped) continue;
			if (timer.at <= mono.now) timer.action();
			else timers.push(timer);
		}
		for (let i = 0; i < 20; i++) await Bun.sleep(1);
	};
	let mcp = handler(
		hosted(auth, { lease: () => opened.lease }, {
			startBuild: input =>
				holds
					? holds.startOrKeep(
						// Alice asks signed in to Chopin in a browser, as the hosted route finds her.
						{ ...input, session: input.session ?? { session: { id: "login-alice" } } as never },
						{
							read: async () => ({
								revision: opened.plan.revision,
								...(opened.plan.builds.length ? { lastBuild: opened.plan.builds.at(-1)!.id } : {}),
							}),
							refusal: async () => ({
								reason: "still-starting",
								message: "This session is still starting, so this message wasn't sent.",
							}),
						},
					)
					: starter.startPlanBuild(input),
			...(holds ? { heldBuild: (id: string) => holds!.view(id) } : {}),
			buildWaiting: id => starter.waiting(id),
			// A launch's MCP token: the Planner's own agent, for alice's machine, or one of another
			// document's launches, which reaches none of this one.
			launchCaller: async token =>
				token === "chopin_mcp_planner" || token === "chopin_mcp_elsewhere"
					? {
						oauthToken: "alice",
						user: await github.user("alice"),
						launch: {
							repository: (owner, name) => github.repository("alice", owner, name),
							hasCommit: async () => true,
							allows: () => token === "chopin_mcp_planner",
							// Made as nobody once the turn it named has ended.
							...(turn.live ? {} : { unpaid: true as const }),
						},
					}
					: undefined,
			planStateMarked: (_id, state) => notices.push(`${state.by.kind} ${state.state}`),
		}),
	);

	let tool = async (name: string, args: Record<string, unknown>, token = "alice") => {
		let res = await mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: args },
				}),
			}),
		);
		return await res.json() as {
			result?: { structuredContent?: Record<string, unknown>; isError?: boolean };
			error?: { code: number; message: string };
		};
	};

	let call = async (args: Record<string, unknown>, token = "alice") => {
		let res = await mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: `Bearer ${token}`,
					"content-type": "application/json",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name: "build_plan", arguments: args },
				}),
			}),
		);
		return await res.json() as {
			result?: {
				structuredContent?: Record<string, unknown>;
				isError?: boolean;
			};
			error?: { code: number; message: string };
		};
	};

	let draftGraph = async (planRevision = opened.plan.revision) => {
		let version = opened.plan.graph?.versions.at(-1);
		let res = await implementationGraphs().revise(opened.plan, {
			planRevision,
			graphRevision: version?.revision ?? 0,
			operations: version
				? [{ op: "replace", id: SAMPLE_TASK.id, task: SAMPLE_TASK }]
				: [{ op: "add", task: SAMPLE_TASK }],
		});
		if (!res.ok) throw new Error(`could not draft graph: ${res.reason}`);
	};

	return {
		opened,
		channel,
		storage,
		sessions: auth.sessions,
		github,
		connections,
		line,
		plans,
		connector,
		starter,
		holds,
		call,
		tool,
		notices,
		draftGraph,
		pass,
		stopped,
		turn,
	};
}

/**
 * Chopin's OAuth server as `/mcp` reads it, holding one grant of alice's for `chopin_at_alice`,
 * with every scope, until `end` ends it.
 */
function aliceGrant(user: { id: string; login: string; avatarUrl: string }) {
	let live = true;
	let person = {
		grantId: "G_alice",
		sessionId: "login-alice",
		user,
		githubToken: "alice",
		scopes: [...SCOPES],
	};
	let oauth = {
		resource: "https://chopin.test/mcp",
		accept: async (token: string) => token === "chopin_at_alice" && live ? person : undefined,
		current: async (grantId: string) => grantId === person.grantId && live ? person : undefined,
	} as unknown as OAuthServer;
	return {
		oauth,
		end: () => {
			live = false;
		},
	};
}

describe("MCP build_plan and shared build starter", () => {
	it("starts no build for a caller whose grant ends, as signing them out everywhere ends it, while the call reads its document", async () => {
		let alice = await new FakeGitHub().user("alice");
		let grant = aliceGrant(alice);
		let ctx = await setupBuildFixture({ oauth: grant.oauth });
		await ctx.draftGraph();
		// Signed out everywhere, her grant ending with it, after the call was let in.
		spyOn(ctx.sessions, "forUser").mockImplementationOnce(async () => {
			await ctx.sessions.signOutEverywhere(alice.id);
			grant.end();
			return undefined;
		});
		let refused = await ctx.call({ id: ctx.channel.id }, "chopin_at_alice");
		expect(refused.result?.isError).toBe(true);
		expect(refused.result?.structuredContent).toMatchObject({ code: "sign-in-required" });
		expect(ctx.opened.plan.builds).toEqual([]);
	});

	it("starts no build for a launch whose turn ends while the call reads its document, though its person is still signed in", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		await ctx.storage.users.put({ id: "U_alice", login: "alice", avatarUrl: "", now: NOW });
		await ctx.sessions.issue("U_alice", {
			accessToken: "alice",
			accessExpiresIn: 28_800,
			refreshToken: "r",
			refreshExpiresIn: 15_897_600,
		});
		let forUser = ctx.sessions.forUser.bind(ctx.sessions);
		spyOn(ctx.sessions, "forUser").mockImplementationOnce(async (...args) => {
			ctx.turn.live = false;
			return forUser(...args);
		});
		let refused = await ctx.call({ id: ctx.channel.id }, "chopin_mcp_planner");
		expect(refused.result?.isError).toBe(true);
		expect(refused.result?.structuredContent).toMatchObject({ code: "turn-required" });
		expect(ctx.opened.plan.builds).toEqual([]);
	});

	it("starts no orchestrated build for a launch whose person is signed out, as build_plan starts none", async () => {
		let ctx = await setupBuildFixture();
		// A document its Planner created from this one.
		await ctx.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: ctx.channel.repositoryId,
			repositoryOwner: ctx.channel.repositoryOwner,
			repositoryName: ctx.channel.repositoryName,
			title: "Part",
			createdBy: ctx.channel.createdBy,
			createdFrom: ctx.channel.id,
			now: NOW,
		});
		let built = await ctx.tool(
			"orchestrate",
			{ id: ctx.channel.id, operation: "build" },
			"chopin_mcp_planner",
		);
		expect(built.result?.isError).toBe(true);
		expect(built.result?.structuredContent).toMatchObject({ code: "sign-in-required" });
	});

	it("counts a build_plan call's build from before its caller's sign-in was read: signing them out everywhere then refuses it", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let alice = await ctx.github.user("alice");
		spyOn(ctx.sessions, "forUser").mockImplementationOnce(async () => {
			await ctx.sessions.signOutEverywhere(alice.id);
			return undefined;
		});
		let started = await ctx.call({ id: ctx.channel.id });
		expect(started.result?.isError).toBeUndefined();
		let build = ctx.opened.plan.builds.at(-1)!;
		// It kept the sign-out generation read before the sign-out, so its machine can't claim it and
		// no run of it gets a run token, whatever the times say.
		expect(build.signOutGeneration).toBe(0);
		expect(await signedOutSince(ctx.storage, alice.id, Date.parse(build.createdAt))).toBe(true);
		expect(
			await signedOutSince(
				ctx.storage,
				alice.id,
				Date.now() + 60 * 60_000,
				build.signOutGeneration,
			),
		).toBe(true);
	});

	it("refuses a draft plan with its reason, and records members' and agents' marks over set_plan_state", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let id = ctx.channel.id;

		let draft = await ctx.tool("set_plan_state", {
			id,
			state: "draft",
			reason: "Writing the plan files",
		});
		expect(draft.result?.isError).toBeUndefined();
		expect(draft.result?.structuredContent).toMatchObject({
			recorded: true,
			changed: true,
			planState: { state: "draft", seq: 1, revision: 0, by: { kind: "member", login: "alice" } },
		});
		expect(ctx.notices).toEqual(["member draft"]);
		let refused = await ctx.call({ id });
		expect(refused.result?.isError).toBe(true);
		expect(refused.result?.structuredContent).toMatchObject({
			code: "not-ready",
			blockers: ["The plan is a draft: Writing the plan files"],
		});

		// The Planner's agent names its call and the mark it read.
		let planner = "chopin_mcp_planner";
		let ready = { id, state: "ready", revision: 0, reason: "Spec and tests are in" };
		expect((await ctx.tool("set_plan_state", { ...ready, basedOn: 1 }, planner)).result)
			.toMatchObject({ isError: true, structuredContent: { code: "idempotency-key-required" } });
		expect((await ctx.tool("set_plan_state", { ...ready, idempotencyKey: "r1" }, planner)).result)
			.toMatchObject({ isError: true, structuredContent: { code: "based-on-required" } });
		let moved = await ctx.tool(
			"set_plan_state",
			{ ...ready, idempotencyKey: "r1", basedOn: 0 },
			planner,
		);
		expect(moved.result).toMatchObject({
			isError: true,
			structuredContent: { code: "conflict", planState: { state: "draft", seq: 1 } },
		});
		// alice's draft holds until a member marks it ready or asks the Planner to.
		let held = await ctx.tool(
			"set_plan_state",
			{ ...ready, idempotencyKey: "r1", basedOn: 1 },
			planner,
		);
		expect(held.result).toMatchObject({
			isError: true,
			structuredContent: {
				code: "member-draft",
				planState: { state: "draft", heldBy: { login: "alice" } },
			},
		});
		// Over MCP an agent never lifts it, whatever turn is running: a member marks it ready.
		let member = await ctx.tool("set_plan_state", {
			id,
			state: "ready",
			revision: 0,
			reason: "Go",
		});
		expect(member.result?.structuredContent).toMatchObject({
			planState: { state: "ready", seq: 2, by: { kind: "member", login: "alice" } },
		});
		expect(member.result?.structuredContent).not.toHaveProperty("planState.heldBy");
		let marked = await ctx.tool(
			"set_plan_state",
			{ ...ready, idempotencyKey: "r2", basedOn: 2 },
			planner,
		);
		expect(marked.result?.structuredContent).toMatchObject({
			recorded: true,
			changed: true,
			planState: { state: "ready", seq: 3, by: { kind: "planner" } },
		});
		// Its retry changes nothing; an agent's mark posts no member line.
		expect(
			(await ctx.tool("set_plan_state", { ...ready, idempotencyKey: "r2", basedOn: 2 }, planner))
				.result?.structuredContent,
		).toMatchObject({ recorded: true, changed: false });
		expect(ctx.notices).toEqual(["member draft", "member ready"]);
		let read = await ctx.tool("read_document", { id });
		expect(read.result?.structuredContent?.planState).toMatchObject({ state: "ready", seq: 3 });
		expect(ctx.opened.plan.planState?.keys).toHaveLength(3);

		let started = await ctx.call({ id });
		expect(started.result?.structuredContent).toMatchObject({ status: "started" });
	});

	it("refuses a draft over set_plan_state while a build of the plan runs, from a member or an agent", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let id = ctx.channel.id;
		expect((await ctx.call({ id })).result?.structuredContent).toMatchObject({ status: "started" });
		let draft = { id, state: "draft", reason: "Writing the plan files" };
		let building = {
			isError: true,
			structuredContent: {
				code: "building",
				message: "A build of this plan is running, so the plan can't be converted to a draft "
					+ "until it ends. Only the person who started the build can stop it, in Build; "
					+ "otherwise wait for it to finish.",
			},
		};
		expect((await ctx.tool("set_plan_state", draft)).result).toMatchObject(building);
		expect(
			(await ctx.tool("set_plan_state", { ...draft, idempotencyKey: "d1" }, "chopin_mcp_planner"))
				.result,
		).toMatchObject(building);
		expect(ctx.opened.plan.planState).toBeUndefined();
		// Mark ready is never held by a build.
		let ready = await ctx.tool("set_plan_state", { id, state: "ready", revision: 0, reason: "Go" });
		expect(ready.result?.structuredContent).toMatchObject({
			recorded: true,
			planState: { state: "ready", seq: 1 },
		});
		expect(ctx.notices).toEqual(["member ready"]);
	});

	it("says in Chat why a one-click Build didn't start when the plan became a draft while its tasks were drafted", async () => {
		let draftEnded = Promise.withResolvers<void>();
		let ctx = await setupBuildFixture({
			draftBuild: async ({ planRevision }) => ({
				kind: "drafting",
				planRevision,
				ended: draftEnded.promise,
			}),
		});
		let drafting = await ctx.call({ id: ctx.channel.id });
		expect(drafting.result?.structuredContent).toMatchObject({ status: "drafting" });
		await ctx.draftGraph(ctx.opened.plan.revision);
		await ctx.tool("set_plan_state", { id: ctx.channel.id, state: "draft", reason: "Hold on" });
		draftEnded.resolve();
		for (let i = 0; i < 40 && !ctx.notices.some(n => n.startsWith("Build")); i++) {
			await Bun.sleep(5);
		}
		expect(ctx.opened.plan.builds).toHaveLength(0);
		expect(ctx.opened.plan.buildRequested).toBeUndefined();
		expect(ctx.notices).toEqual([
			"member draft",
			"Build didn’t start: The plan is a draft: Hold on",
		]);
	});

	it("starts a ready graph, records approval provenance, and handles already-building vs implementation-active", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();

		let started = await ctx.call({
			id: ctx.channel.id,
			idempotencyKey: "build-op-1",
			planRevision: ctx.opened.plan.revision,
		});
		expect(started.result?.isError).toBeUndefined();
		expect(started.result?.structuredContent).toMatchObject({
			status: "started",
			build: {
				user: "U_alice",
				state: "queued",
				planRevision: ctx.opened.plan.revision,
			},
		});

		// Approval provenance persisted on the approved graph version and survives restore()!
		let version = ctx.opened.plan.graph?.versions.at(-1);
		expect(version).toMatchObject({
			state: "approved",
			approvedBy: "alice",
			operationKey: "build-op-1",
		});
		expect(restoreGraph(JSON.parse(JSON.stringify(ctx.opened.plan.graph)))).toEqual(
			ctx.opened.plan.graph,
		);

		// Same caller + same revision -> idempotent already-building!
		let repeat = await ctx.call({ id: ctx.channel.id });
		expect(repeat.result?.isError).toBeUndefined();
		expect(repeat.result?.structuredContent).toMatchObject({
			status: "already-building",
			build: { id: (started.result!.structuredContent as { build: { id: string } }).build.id },
		});

		// Same caller + mismatched revision -> implementation-active (active check runs first!)
		let wrongRev = await ctx.call({ id: ctx.channel.id, planRevision: 99 });
		expect(wrongRev.result?.isError).toBe(true);
		expect(wrongRev.result?.structuredContent).toMatchObject({ code: "implementation-active" });

		// Different caller -> implementation-active
		let otherUser = await ctx.call({ id: ctx.channel.id }, "bob");
		expect(otherUser.result?.isError).toBe(true);
		expect(otherUser.result?.structuredContent).toMatchObject({ code: "implementation-active" });
	});

	it("starts no build a launch asks for while its person is signed out, as a turn still finishing on a sign-in they left would ask", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let refused = await ctx.call({ id: ctx.channel.id }, "chopin_mcp_planner");
		expect(refused.result?.isError).toBe(true);
		expect(refused.result?.structuredContent).toMatchObject({
			code: "sign-in-required",
			message: "@alice signed out of Chopin, so no new build starts for them. "
				+ "They can sign in again at https://chopin.test to start new work.",
		});
		expect(ctx.opened.plan.graph?.versions.at(-1)?.state).not.toBe("approved");
		// Signed in again, the same launch's request starts it.
		await ctx.storage.users.put({ id: "U_alice", login: "alice", avatarUrl: "", now: NOW });
		await ctx.sessions.issue("U_alice", {
			accessToken: "alice",
			accessExpiresIn: 28_800,
			refreshToken: "r",
			refreshExpiresIn: 15_897_600,
		});
		let started = await ctx.call({ id: ctx.channel.id }, "chopin_mcp_planner");
		expect(started.result?.structuredContent).toMatchObject({ status: "started" });
	});

	it("queues the build in the pool's line, saying where, while others wait ahead of it", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		ctx.line.ahead = 1;
		let queued = await ctx.call({ id: ctx.channel.id });
		expect(queued.result?.isError).toBeUndefined();
		expect(queued.result?.structuredContent).toMatchObject({
			status: "queued",
			position: 2,
			machine: "Chopin pool",
			build: { state: "queued", connectionId: POOL_CHOICE },
		});
		let repeat = await ctx.call({ id: ctx.channel.id });
		expect(repeat.result?.structuredContent).toMatchObject({
			status: "already-building",
			position: 2,
			machine: "Chopin pool",
		});
	});

	it("keeps a build waiting in the pool's line when build_plan is asked again, however long the server has run", async () => {
		// The server started longer ago than a build may wait for its machine after a restart.
		let ctx = await setupBuildFixture({ resumeMs: 0 });
		await ctx.draftGraph();
		ctx.line.ahead = 1;
		let queued = await ctx.call({ id: ctx.channel.id, idempotencyKey: "build-once" });
		expect(queued.result?.structuredContent).toMatchObject({ status: "queued", position: 2 });
		let buildId = ctx.opened.plan.builds.at(-1)!.id;

		// The caller asks again with the same key, and the sweep runs.
		let repeat = await ctx.call({ id: ctx.channel.id, idempotencyKey: "build-once" });
		expect(repeat.result?.isError).toBeUndefined();
		expect(repeat.result?.structuredContent).toMatchObject({
			status: "already-building",
			position: 2,
			machine: "Chopin pool",
			build: { id: buildId, state: "queued", connectionId: POOL_CHOICE },
		});
		await ctx.connector.sweep();
		expect(ctx.opened.plan.builds.at(-1)).toMatchObject({
			id: buildId,
			state: "queued",
			connectionId: POOL_CHOICE,
		});

		// A pool machine admits it, and it moves there.
		let machine = ctx.connections.open(
			{ id: "pool-vm", owner: POOL_OWNER, login: "Chopin pool", autoRun: true },
			"pool-vm",
			[],
		).connection;
		expect(await ctx.connector.placePool(ctx.channel.id, buildId, machine)).toBe(true);
		expect(ctx.opened.plan.builds.at(-1)).toMatchObject({
			id: buildId,
			state: "queued",
			connectionId: machine.id,
			machineId: "pool-vm",
		});
	});

	it("leaves a running build to its machine when build_plan is asked again after that machine's connection ended", async () => {
		// The server started longer ago than a build may wait for its machine after a restart.
		let ctx = await setupBuildFixture({ resumeMs: 0 });
		await ctx.draftGraph();
		await ctx.call({ id: ctx.channel.id, idempotencyKey: "build-once" });
		let buildId = ctx.opened.plan.builds.at(-1)!.id;
		let machine = ctx.connections.open(
			{ id: "pool-vm", owner: POOL_OWNER, login: "Chopin pool", autoRun: true },
			"pool-vm",
			[],
		).connection;
		expect(await ctx.connector.placePool(ctx.channel.id, buildId, machine)).toBe(true);
		// Its machine claimed it and it runs; then the machine's connection ends.
		ctx.opened.plan.builds = [{ ...ctx.opened.plan.builds.at(-1)!, state: "running" }];
		ctx.connections.revoke(machine.id);

		let repeat = await ctx.call({ id: ctx.channel.id, idempotencyKey: "build-once" });
		expect(repeat.result?.structuredContent).toMatchObject({
			status: "already-building",
			build: { id: buildId, state: "running", connectionId: machine.id },
		});
		expect(ctx.opened.plan.builds.at(-1)).toMatchObject({ id: buildId, state: "running" });
	});

	it("says a build in the pool's line waits for its document's Planner, in build_plan and read_implementation", async () => {
		let ctx = await setupBuildFixture();
		// Made by create_document, which records where it came from: read_implementation needs it.
		ctx.opened.plan.creation = {
			brief: {
				goal: "Build the feature.",
				constraints: [],
				settledDecisions: [],
				openQuestions: [],
				repositoryFindings: [],
			},
			origin: {
				idempotencyKey: "create-1",
				fingerprint: "f".repeat(64),
				repository: `${ctx.channel.repositoryOwner}/${ctx.channel.repositoryName}`,
				baseBranch: "main",
				baseCommit: HEAD,
				title: "Shipping plan",
			},
		};
		await ctx.draftGraph();
		ctx.line.ahead = 1;
		let queued = await ctx.call({ id: ctx.channel.id });
		expect(queued.result?.structuredContent).not.toHaveProperty("waitingForPlanner");
		let buildId = ctx.opened.plan.builds.at(-1)!.id;
		let planner = { unsaved: true as const, closingBy: "2026-11-20T23:40:00.000Z" };
		ctx.line.planner.set(buildId, planner);
		let repeat = await ctx.call({ id: ctx.channel.id });
		expect(repeat.result?.structuredContent).toMatchObject({
			status: "already-building",
			position: 2,
			machine: "Chopin pool",
			waitingForPlanner: planner,
		});
		let read = await ctx.tool("read_implementation", { id: ctx.channel.id });
		expect(read.result?.structuredContent?.waiting).toEqual({
			position: 2,
			machine: "Chopin pool",
			waitingForPlanner: planner,
		});
	});

	it("enforces revision-conflict, optional requireSettledDecisions gate, and readiness blockers", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();

		// Stale planRevision -> revision-conflict
		let stale = await ctx.call({ id: ctx.channel.id, planRevision: 99 });
		expect(stale.result?.isError).toBe(true);
		expect(stale.result?.structuredContent).toEqual({
			code: "revision-conflict",
			revision: ctx.opened.plan.revision,
		});

		// Add an open decision
		await Questions.capture(
			ctx.opened.plan,
			ctx.opened.server,
			ctx.channel.id,
			{
				key: "open-gate-1",
				question: "Use feature flag?",
				block: { index: 1, digest: edit.outline(ctx.opened.plan)[1]!.digest },
			},
			{ revision: ctx.opened.plan.revision },
		);
		await ctx.draftGraph(ctx.opened.plan.revision);

		// requireSettledDecisions: true refuses with open-decisions
		let gated = await ctx.call({
			id: ctx.channel.id,
			requireSettledDecisions: true,
		});
		expect(gated.result?.isError).toBe(true);
		expect(gated.result?.structuredContent).toMatchObject({
			code: "open-decisions",
			openDecisions: [{ status: "open", prompt: "Use feature flag?" }],
		});

		// Required investigation blocks even when requireSettledDecisions is false
		let experiments = new Experiments(ctx.storage.experiments, () => ctx.opened.lease);
		let inv = await experiments.create(
			ctx.channel.id,
			"U_alice",
			"Benchmark latency",
			crypto.randomUUID(),
			undefined,
			"Must confirm p99 under 50ms",
		);
		let blocked = await ctx.call({ id: ctx.channel.id });
		expect(blocked.result?.isError).toBe(true);
		expect(blocked.result?.structuredContent).toMatchObject({
			code: "not-ready",
			blockers: ["required investigations"],
		});

		// Clear blocker -> default requireSettledDecisions: false proceeds to build despite open decision!
		await experiments.setBuildBlocker(ctx.channel.id, inv.id, inv.revision, null);
		let proceeds = await ctx.call({ id: ctx.channel.id });
		expect(proceeds.result?.isError).toBeUndefined();
		expect(proceeds.result?.structuredContent).toMatchObject({ status: "started" });
	});

	it("handles missing/stale graphs: refuses when draftIfNeeded=false or Planner is busy, drafts and auto-queues on save, and clears buildRequested on failure or race", async () => {
		let draftEnded: ReturnType<typeof Promise.withResolvers<void>> | undefined;
		let draftMode: "succeed" | "no-save" | "busy" = "succeed";
		let released = 0;

		let ctx = await setupBuildFixture({
			draftBuild: async ({ planRevision }) => {
				if (draftMode === "busy") {
					return { kind: "planner-busy", message: "Planner is busy" };
				}
				draftEnded = Promise.withResolvers<void>();
				return {
					kind: "drafting",
					planRevision,
					ended: draftEnded.promise,
					release: () => {
						released++;
					},
				};
			},
		});

		// 1. draftIfNeeded: false -> graph-required
		let noDraft = await ctx.call({ id: ctx.channel.id, draftIfNeeded: false });
		expect(noDraft.result?.isError).toBe(true);
		expect(noDraft.result?.structuredContent).toEqual({
			code: "graph-required",
			planRevision: ctx.opened.plan.revision,
		});

		// 2. Planner busy mid-turn -> graph-required with guidance (never deadlocks)
		draftMode = "busy";
		let busy = await ctx.call({ id: ctx.channel.id });
		expect(busy.result?.isError).toBe(true);
		expect(busy.result?.structuredContent).toMatchObject({
			code: "graph-required",
			planRevision: ctx.opened.plan.revision,
		});
		expect((busy.result!.structuredContent as { message?: string }).message).toContain(
			"edit_implementation_graph",
		);
		expect(ctx.opened.plan.buildRequested).toBeUndefined();

		// 3. Draft fails / finishes without saving a graph -> buildRequested cleared cleanly (never orphaned!)
		draftMode = "no-save";
		let draftingFail = await ctx.call({ id: ctx.channel.id });
		expect(draftingFail.result?.structuredContent).toEqual({
			status: "drafting",
			planRevision: ctx.opened.plan.revision,
		});
		expect(ctx.opened.plan.buildRequested).toEqual({
			by: "U_alice",
			revision: ctx.opened.plan.revision,
		});
		draftEnded!.resolve();
		for (let i = 0; i < 40 && ctx.opened.plan.buildRequested; i++) await Bun.sleep(5);
		expect(ctx.opened.plan.buildRequested).toBeUndefined();
		expect(ctx.opened.plan.builds).toHaveLength(0);
		expect(released).toBe(1);

		// 4. Draft saves graph -> server-side auto-queue starts exactly one build and clears buildRequested!
		draftMode = "succeed";
		let draftingOk = await ctx.call({ id: ctx.channel.id, idempotencyKey: "auto-op-1" });
		expect(draftingOk.result?.structuredContent).toEqual({
			status: "drafting",
			planRevision: ctx.opened.plan.revision,
		});
		await ctx.draftGraph(ctx.opened.plan.revision);
		draftEnded!.resolve();
		for (let i = 0; i < 40 && ctx.opened.plan.builds.length === 0; i++) await Bun.sleep(5);
		expect(ctx.opened.plan.builds).toHaveLength(1);
		expect(ctx.opened.plan.builds[0]).toMatchObject({ user: "U_alice", state: "queued" });
		expect(ctx.opened.plan.graph?.versions.at(-1)).toMatchObject({
			state: "approved",
			approvedBy: "alice",
			operationKey: "auto-op-1",
		});
		expect(ctx.opened.plan.buildRequested).toBeUndefined();
		expect(released).toBe(2);
	});

	it("tells a caller that takes it how a drafted one-click Build ended, leaving Chat's words to it", async () => {
		let fixture = async () => {
			let draftEnded = Promise.withResolvers<void>();
			let ctx = await setupBuildFixture({
				draftBuild: async ({ planRevision }) => {
					draftEnded = Promise.withResolvers<void>();
					return { kind: "drafting", planRevision, ended: draftEnded.promise };
				},
			});
			let start = async () => {
				let outcome = Promise.withResolvers<DraftedBuild>();
				let result = await ctx.starter.startPlanBuild({
					channel: ctx.channel,
					repository: {
						id: ctx.channel.repositoryId,
						owner: ctx.channel.repositoryOwner,
						name: ctx.channel.repositoryName,
						defaultBranch: "main",
					},
					user: { id: "U_alice", login: "alice" },
					settled: outcome.resolve,
				});
				expect(result).toMatchObject({ status: "drafting" });
				return { outcome: outcome.promise, end: () => draftEnded.resolve() };
			};
			return { ctx, start };
		};

		// The draft saved no tasks: nothing is queued, and the caller hears why.
		let { ctx, start } = await fixture();
		let empty = await start();
		empty.end();
		expect(await empty.outcome).toEqual({ kind: "ended", reason: NO_TASKS });
		expect(ctx.opened.plan.buildRequested).toBeUndefined();

		// The draft saved tasks: the caller hears of the one build it queued.
		let saved = await start();
		await ctx.draftGraph(ctx.opened.plan.revision);
		saved.end();
		let outcome = await saved.outcome;
		expect(outcome.kind).toBe("queued");
		expect(ctx.opened.plan.builds.map(build => build.id)).toEqual([
			(outcome as Extract<DraftedBuild, { kind: "queued" }>).build.id,
		]);
		expect(ctx.notices).toEqual([]);

		// The plan became a draft meanwhile: the caller says so, and Chat isn't told twice.
		let other = await fixture();
		let held = await other.start();
		await other.ctx.draftGraph(other.ctx.opened.plan.revision);
		await other.ctx.tool("set_plan_state", {
			id: other.ctx.channel.id,
			state: "draft",
			reason: "Hold on",
		});
		held.end();
		expect(await held.outcome).toEqual({ kind: "ended", reason: "The plan is a draft: Hold on" });
		expect(other.ctx.notices).toEqual(["member draft"]);
		expect(other.ctx.opened.plan.builds).toHaveLength(0);
	});

	it("tells a caller that takes it why a drafted one-click Build didn't start, for each reason, queueing nothing", async () => {
		/** A one-click Build drafting for alice; `meanwhile` changes the document before its draft ends. */
		let drafted = async (
			meanwhile: (ctx: Awaited<ReturnType<typeof setupBuildFixture>>) => Promise<void> | void,
			end: (draft: PromiseWithResolvers<string | void>) => void = draft => draft.resolve(),
			options: Parameters<typeof setupBuildFixture>[0] = {},
		) => {
			let draft = Promise.withResolvers<string | void>();
			let ctx = await setupBuildFixture({
				...options,
				draftBuild: async ({ planRevision }) => ({
					kind: "drafting",
					planRevision,
					ended: draft.promise,
				}),
			});
			let outcome = Promise.withResolvers<DraftedBuild>();
			let result = await ctx.starter.startPlanBuild({
				channel: ctx.channel,
				repository: {
					id: ctx.channel.repositoryId,
					owner: ctx.channel.repositoryOwner,
					name: ctx.channel.repositoryName,
					defaultBranch: "main",
				},
				user: { id: "U_alice", login: "alice" },
				settled: outcome.resolve,
			});
			expect(result).toMatchObject({ status: "drafting" });
			await meanwhile(ctx);
			end(draft);
			return { outcome: await outcome.promise, plan: ctx.opened.plan };
		};
		let tasks = (ctx: Awaited<ReturnType<typeof setupBuildFixture>>) =>
			ctx.draftGraph(ctx.opened.plan.revision);
		let cases: Array<[string, Awaited<ReturnType<typeof drafted>>, string]> = [
			[
				"cancelled",
				await drafted(async ctx => {
					await tasks(ctx);
					ctx.opened.plan.buildRequested = undefined;
				}),
				BUILD_CANCELLED,
			],
			[
				"someone else's now",
				await drafted(async ctx => {
					await tasks(ctx);
					ctx.opened.plan.buildRequested = { by: "U_bob", revision: ctx.opened.plan.revision };
				}),
				BUILD_CANCELLED,
			],
			[
				"another build running",
				await drafted(async ctx => {
					await tasks(ctx);
					ctx.opened.plan.builds = [{ id: "running", state: "running" } as never];
				}),
				BUILD_ACTIVE,
			],
			[
				"the document changed",
				await drafted(async ctx => {
					await tasks(ctx);
					let request = ctx.opened.plan.buildRequested!;
					ctx.opened.plan.buildRequested = { ...request, revision: request.revision + 1 };
				}),
				DOCUMENT_CHANGED,
			],
			[
				"the draft failed",
				await drafted(
					() => {},
					draft => draft.resolve("The model provider refused it. Try later."),
				),
				"chopin couldn’t draft the tasks: the model provider refused it. Try later",
			],
			[
				"the draft broke",
				await drafted(() => {}, draft => draft.reject(new Error("lost"))),
				NO_TASKS,
			],
			[
				"no machine to take it",
				await drafted(tasks, undefined, { connectAgent: false }),
				"no machine can take this document’s build. Ask whoever runs this Chopin server to add runners",
			],
		];
		for (let [why, { outcome, plan }, reason] of cases) {
			expect({ why, outcome, builds: plan.builds.filter(build => build.id !== "running").length })
				.toEqual({ why, outcome: { kind: "ended", reason }, builds: 0 });
		}
	});

	it("asks a rebuild's caller once whether the person may start it: refused when it says no or can't read it", async () => {
		let rebuildFor = async (allowed: boolean | undefined) => {
			let ctx = await setupBuildFixture();
			await ctx.draftGraph();
			let started = await ctx.call({ id: ctx.channel.id });
			let build = (started.result!.structuredContent as { build: { id: string } }).build;
			ctx.opened.plan.live = {
				buildId: build.id,
				user: "U_alice",
				repositoryId: ctx.channel.repositoryId,
				checkout: {
					repository: `${ctx.channel.repositoryOwner}/${ctx.channel.repositoryName}`,
					branch: "main",
					commit: HEAD,
				},
				baseRevision: ctx.opened.plan.revision,
				baseSource: Plan.source(ctx.opened.plan),
				pullRequests: ["https://github.com/octo-org/score/pull/1"],
			};
			ctx.opened.plan.builds = ctx.opened.plan.builds.map(value => ({ ...value, state: "failed" }));
			await Plan.rewrite(
				ctx.opened.plan,
				"# Shipping plan\n\nBuild the updated feature.\n",
				undefined,
			);
			let asked = 0;
			let result = await ctx.starter.startPlanBuild({
				channel: ctx.channel,
				repository: {
					id: ctx.channel.repositoryId,
					owner: ctx.channel.repositoryOwner,
					name: ctx.channel.repositoryName,
					defaultBranch: "main",
				},
				user: { id: "U_alice", login: "alice" },
				rebuild: true,
				mayQueue: async () => {
					asked++;
					return allowed;
				},
			});
			return { result, asked };
		};
		expect(await rebuildFor(false)).toMatchObject({
			result: { status: "refused", code: "build-not-allowed" },
			asked: 1,
		});
		expect(await rebuildFor(undefined)).toMatchObject({
			result: { status: "refused", code: "build-access-unchecked" },
			asked: 1,
		});
		expect(await rebuildFor(true)).toMatchObject({ result: { status: "rebuilding" }, asked: 1 });
	});

	it("stores neither a kept rebuild nor its target when its person is signed out everywhere after the last check, before it is recorded", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let started = await ctx.call({ id: ctx.channel.id });
		let build = (started.result!.structuredContent as { build: { id: string } }).build;
		ctx.opened.plan.live = {
			buildId: build.id,
			user: "U_alice",
			repositoryId: ctx.channel.repositoryId,
			checkout: {
				repository: `${ctx.channel.repositoryOwner}/${ctx.channel.repositoryName}`,
				branch: "main",
				commit: HEAD,
			},
			baseRevision: ctx.opened.plan.revision,
			baseSource: Plan.source(ctx.opened.plan),
			pullRequests: ["https://github.com/octo-org/score/pull/1"],
		};
		ctx.opened.plan.builds = ctx.opened.plan.builds.map(value => ({ ...value, state: "failed" }));
		await Plan.rewrite(
			ctx.opened.plan,
			"# Shipping plan\n\nBuild the updated feature.\n",
			undefined,
		);
		await Plan.persistExclusive(ctx.opened.plan, true);
		let builds = structuredClone(ctx.opened.plan.builds);
		let revision = (await ctx.storage.channels.get(ctx.channel.id))!.revision;
		let result = await ctx.starter.startPlanBuild({
			channel: ctx.channel,
			repository: {
				id: ctx.channel.repositoryId,
				owner: ctx.channel.repositoryOwner,
				name: ctx.channel.repositoryName,
				defaultBranch: "main",
			},
			user: { id: "U_alice", login: "alice" },
			rebuild: true,
			asked: new Date(),
			signOutGeneration: 0,
			// The last check passes, and then the sign-out everywhere lands, before the record.
			mayQueue: async () => {
				await ctx.sessions.signOutEverywhere("U_alice");
				return true;
			},
		});
		expect(result).toMatchObject({ status: "refused", code: "build-not-allowed" });
		expect(ctx.opened.plan.builds).toEqual(builds);
		expect(ctx.opened.plan.live?.target).toBeUndefined();
		expect((await ctx.storage.channels.get(ctx.channel.id))!.revision).toBe(revision);
	});

	it("refuses a build whose reviewed tasks changed since they were read as a revision conflict", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();
		let read = structuredClone(ctx.opened.plan.graph!.versions.at(-1)!);
		// The tasks are revised after they were read: the revision read is now an earlier one.
		await ctx.draftGraph();
		expect(ctx.opened.plan.graph!.versions.at(-1)!.revision).toBeGreaterThan(read.revision);
		let queued = await ctx.starter.queueExplicitBuild({
			documentId: ctx.channel.id,
			repositoryId: ctx.channel.repositoryId,
			userId: "U_alice",
			planRevision: ctx.opened.plan.revision,
			graphVersion: read.number,
			graphRevision: read.revision,
		});
		expect(queued).toMatchObject({ ok: false, code: "revision-conflict" });
	});

	it("asks a caller that takes it whether the person may still start the build, just before it queues", async () => {
		/** A document whose tasks are drafted for a one-click Build that `mayQueue` answers `allowed`. */
		let drafted = async (allowed: boolean | undefined) => {
			let draftEnded = Promise.withResolvers<void>();
			let ctx = await setupBuildFixture({
				draftBuild: async ({ planRevision }) => ({
					kind: "drafting",
					planRevision,
					ended: draftEnded.promise,
				}),
			});
			let outcome = Promise.withResolvers<DraftedBuild>();
			let asked = 0;
			await ctx.starter.startPlanBuild({
				channel: ctx.channel,
				repository: {
					id: ctx.channel.repositoryId,
					owner: ctx.channel.repositoryOwner,
					name: ctx.channel.repositoryName,
					defaultBranch: "main",
				},
				user: { id: "U_alice", login: "alice" },
				settled: outcome.resolve,
				mayQueue: async () => {
					asked++;
					return allowed;
				},
			});
			await ctx.draftGraph(ctx.opened.plan.revision);
			expect(asked).toBe(0);
			draftEnded.resolve();
			let settled = await outcome.promise;
			expect(asked).toBe(1);
			return { settled, plan: ctx.opened.plan };
		};
		for (let [allowed, kind] of [[false, "not-allowed"], [undefined, "unchecked"]] as const) {
			let { settled, plan } = await drafted(allowed);
			expect(settled).toEqual({ kind });
			expect(plan.builds).toHaveLength(0);
			expect(plan.buildRequested).toBeUndefined();
		}
		let { settled, plan } = await drafted(true);
		expect(settled.kind).toBe("queued");
		expect(plan.builds).toHaveLength(1);
	});

	it("asks a caller's mayQueue before a build whose tasks are ready, too", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph(ctx.opened.plan.revision);
		let start = async (allowed: boolean | undefined) => {
			let asked = 0;
			let result = await ctx.starter.startPlanBuild({
				channel: ctx.channel,
				repository: {
					id: ctx.channel.repositoryId,
					owner: ctx.channel.repositoryOwner,
					name: ctx.channel.repositoryName,
					defaultBranch: "main",
				},
				user: { id: "U_alice", login: "alice" },
				mayQueue: async () => {
					asked++;
					return allowed;
				},
			});
			expect(asked).toBe(1);
			return result;
		};
		expect(await start(false)).toMatchObject({ status: "refused", code: "build-not-allowed" });
		expect(await start(undefined)).toMatchObject({
			status: "refused",
			code: "build-access-unchecked",
		});
		expect(ctx.opened.plan.builds).toHaveLength(0);
		expect((await start(true)).status).toMatch(/^(started|queued)$/);
		expect(ctx.opened.plan.builds).toHaveLength(1);
	});

	it("reads a caller's mayQueue after the checkout lookup, so access lost during it is seen", async () => {
		let lookup = Promise.withResolvers<void>();
		let ctx = await setupBuildFixture({ lookup: lookup.promise });
		await ctx.draftGraph(ctx.opened.plan.revision);
		let allowed = true;
		let started = ctx.starter.startPlanBuild({
			channel: ctx.channel,
			repository: {
				id: ctx.channel.repositoryId,
				owner: ctx.channel.repositoryOwner,
				name: ctx.channel.repositoryName,
				defaultBranch: "main",
			},
			user: { id: "U_alice", login: "alice" },
			mayQueue: async () => allowed,
		});
		await Bun.sleep(5);
		// Access ends while the checkout is looked up.
		allowed = false;
		lookup.resolve();
		expect(await started).toMatchObject({ status: "refused", code: "build-not-allowed" });
		expect(ctx.opened.plan.builds).toHaveLength(0);
	});

	it("reads a strict decisions gate again inside the plan's lock, as the build is recorded", async () => {
		let lookup = Promise.withResolvers<void>();
		let ctx = await setupBuildFixture({ lookup: lookup.promise });
		await ctx.draftGraph(ctx.opened.plan.revision);
		let revision = ctx.opened.plan.revision;
		let started = ctx.starter.startPlanBuild({
			channel: ctx.channel,
			repository: {
				id: ctx.channel.repositoryId,
				owner: ctx.channel.repositoryOwner,
				name: ctx.channel.repositoryName,
				defaultBranch: "main",
			},
			user: { id: "U_alice", login: "alice" },
			requireSettledDecisions: true,
		});
		await Bun.sleep(5);
		// A decision opens while the checkout is looked up, the document's revision unmoved, as a
		// stand-in for any way one can open after the first look.
		ctx.opened.plan.records.set("late-decision", {
			id: "late-decision",
			status: "open",
			definition: {
				questions: [{
					id: "q",
					question: "Use a feature flag?",
					options: [{ id: "a", label: "Yes" }],
				}],
			},
		} as never);
		expect(ctx.opened.plan.revision).toBe(revision);
		lookup.resolve();
		expect(await started).toMatchObject({ status: "refused", code: "open-decisions" });
		expect(ctx.opened.plan.builds).toHaveLength(0);
	});

	it("reads a caller's mayQueue inside the plan's lock, so access lost while the record waits is seen", async () => {
		let lookup = Promise.withResolvers<void>();
		let ctx = await setupBuildFixture({ lookup: lookup.promise });
		await ctx.draftGraph(ctx.opened.plan.revision);
		let allowed = true;
		let asked = 0;
		let started = ctx.starter.startPlanBuild({
			channel: ctx.channel,
			repository: {
				id: ctx.channel.repositoryId,
				owner: ctx.channel.repositoryOwner,
				name: ctx.channel.repositoryName,
				defaultBranch: "main",
			},
			user: { id: "U_alice", login: "alice" },
			mayQueue: async () => {
				asked++;
				return allowed;
			},
		});
		await Bun.sleep(5);
		// Something else of the plan holds its lock as the build comes to be recorded.
		let entered = Promise.withResolvers<void>();
		let release = Promise.withResolvers<void>();
		let holding = Plan.exclusive(ctx.opened.plan, async () => {
			entered.resolve();
			await release.promise;
		});
		await entered.promise;
		lookup.resolve();
		await Bun.sleep(5);
		// Access ends while the record waits for the lock.
		allowed = false;
		release.resolve();
		await holding;
		expect(await started).toMatchObject({ status: "refused", code: "build-not-allowed" });
		expect(asked).toBe(1);
		expect(ctx.opened.plan.builds).toHaveLength(0);
	});

	it("keeps a build_plan whose session is still starting, and read_implementation says how it ends", async () => {
		let attached = false;
		let draftEnded = Promise.withResolvers<string | void>();
		let ctx = await setupBuildFixture({
			sleeping: { attached: () => attached },
			draftBuild: async ({ planRevision }) => {
				if (!attached) {
					return {
						kind: "planner-not-attached",
						message: "This session is still starting, so this message wasn't sent.",
					};
				}
				draftEnded = Promise.withResolvers<string | void>();
				return { kind: "drafting", planRevision, ended: draftEnded.promise };
			},
		});
		let held = await ctx.call({ id: ctx.channel.id, idempotencyKey: "release-build-1" });
		expect(held.result?.isError).toBeFalsy();
		expect(held.result?.structuredContent).toMatchObject({
			status: "held",
			held: { state: "waiting" },
		});
		let id = (held.result!.structuredContent as { held: { id: string } }).held.id;
		// Asked again, the kept request answers without starting anything.
		expect(
			(await ctx.call({ id: ctx.channel.id, idempotencyKey: "release-build-1" })).result
				?.structuredContent,
		).toMatchObject({ status: "held", held: { id } });
		let read = await ctx.tool("read_implementation", { id: ctx.channel.id });
		expect(read.result?.isError).toBe(true);
		expect(read.result?.structuredContent).toMatchObject({
			code: "implementation-unavailable",
			buildHeld: { id, state: "waiting" },
		});

		// The session runs: the kept request drafts, and its draft turn fails for its payer.
		attached = true;
		await ctx.holds!.run(ctx.channel.id);
		expect((await ctx.holds!.view(ctx.channel.id))?.state).toBe("drafting");
		draftEnded.resolve(
			"chopin answers on the GitHub Copilot of whoever asked, and @alice isn't signed in to "
				+ "Chopin now, so it didn't start.",
		);
		for (let i = 0; i < 40 && (await ctx.holds!.view(ctx.channel.id))?.state === "drafting"; i++) {
			await Bun.sleep(5);
		}
		let ended = await ctx.tool("read_implementation", { id: ctx.channel.id });
		expect(ended.result?.structuredContent).toMatchObject({
			code: "implementation-unavailable",
			buildHeld: {
				state: "ended",
				ended: "Build didn’t start: chopin couldn’t draft the tasks: chopin answers on the GitHub "
					+ "Copilot of whoever asked, and @alice isn't signed in to Chopin now, so it didn't start.",
			},
		});
		expect(ctx.opened.plan.builds).toHaveLength(0);

		// Asked again once the session runs: it drafts and builds, and read_implementation says so.
		let again = await ctx.call({ id: ctx.channel.id, idempotencyKey: "release-build-2" });
		expect(again.result?.structuredContent).toMatchObject({ status: "drafting" });
		await ctx.draftGraph(ctx.opened.plan.revision);
		draftEnded.resolve();
		for (let i = 0; i < 40 && ctx.opened.plan.builds.length === 0; i++) await Bun.sleep(5);
		expect(ctx.opened.plan.builds).toHaveLength(1);
	});

	it("ends a request whose session started twice and never answered within 10 minutes, then drafts afresh", async () => {
		let attached = false;
		let drafts: string[] = [];
		let ended: PromiseWithResolvers<string | void> | undefined;
		let ctx = await setupBuildFixture({
			sleeping: { attached: () => attached },
			draftBuild: async ({ planRevision }) => {
				if (!attached) {
					return {
						kind: "planner-not-attached",
						message: "This session is still starting, so this message wasn't sent.",
					};
				}
				let draftId = `draft-${drafts.length + 1}`;
				drafts.push(draftId);
				ended = Promise.withResolvers<string | void>();
				return { kind: "drafting", planRevision, draftId, ended: ended.promise };
			},
		});
		let id = ctx.channel.id;
		// Asked while the session starts: kept. Asked again with the same key: the same, nothing started.
		let first = await ctx.call({ id, idempotencyKey: "release-build-1" });
		expect(first.result?.structuredContent).toMatchObject({
			status: "held",
			held: { state: "waiting" },
		});
		expect((await ctx.call({ id, idempotencyKey: "release-build-1" })).result?.structuredContent)
			.toMatchObject({ status: "held", held: { state: "waiting" } });
		// The session starts twice, the first start dropped: its request drafts once, on the first.
		attached = true;
		await Promise.all([ctx.holds!.run(id), ctx.holds!.run(id)]);
		expect(drafts).toEqual(["draft-1"]);
		expect((await ctx.holds!.view(id))?.state).toBe("drafting");
		// Its draft never says anything: 10 minutes on, it ends, saying why, and its draft is stopped.
		await ctx.pass(10 * 60_000);
		let silent =
			"Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. "
			+ "Select Build plan to try again.";
		expect((await ctx.tool("read_implementation", { id })).result?.structuredContent).toMatchObject(
			{
				code: "implementation-unavailable",
				buildHeld: { state: "ended", ended: silent },
			},
		);
		expect(ctx.stopped).toEqual([
			"draft-1: Chopin stopped this draft: it produced nothing for 10 minutes",
		]);
		// Asked again, it drafts afresh, followed as drafting, and builds once its tasks are drafted.
		let again = await ctx.call({ id, idempotencyKey: "release-build-2" });
		expect(again.result?.structuredContent).toMatchObject({ status: "drafting" });
		expect(drafts).toEqual(["draft-1", "draft-2"]);
		expect((await ctx.tool("read_implementation", { id })).result?.structuredContent).toMatchObject(
			{
				buildHeld: { state: "drafting" },
			},
		);
		await ctx.draftGraph(ctx.opened.plan.revision);
		ended!.resolve();
		for (let i = 0; i < 40 && ctx.opened.plan.builds.length === 0; i++) await Bun.sleep(5);
		expect(ctx.opened.plan.builds).toHaveLength(1);
		for (let i = 0; i < 40 && (await ctx.holds!.view(id))?.state !== "built"; i++) {
			await Bun.sleep(5);
		}
		expect((await ctx.holds!.view(id))?.state).toBe("built");
	});

	it("ends a request whose Planner was running but whose draft never answered, at 10 minutes, saying so", async () => {
		let ctx = await setupBuildFixture({
			sleeping: { attached: () => true },
			draftBuild: async ({ planRevision }) => ({
				kind: "drafting",
				planRevision,
				draftId: "draft-1",
				ended: new Promise(() => {}),
			}),
		});
		let id = ctx.channel.id;
		let answered = await ctx.call({ id, idempotencyKey: "release-build-1" });
		expect(answered.result?.structuredContent).toMatchObject({ status: "drafting" });
		expect((await ctx.tool("read_implementation", { id })).result?.structuredContent).toMatchObject(
			{
				buildHeld: { state: "drafting" },
			},
		);
		await ctx.pass(10 * 60_000 - 1);
		expect((await ctx.holds!.view(id))?.state).toBe("drafting");
		await ctx.pass(1);
		expect((await ctx.tool("read_implementation", { id })).result?.structuredContent).toMatchObject(
			{
				buildHeld: {
					state: "ended",
					ended:
						"Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. "
						+ "Select Build plan to try again.",
				},
			},
		);
		expect(ctx.stopped).toEqual([
			"draft-1: Chopin stopped this draft: it produced nothing for 10 minutes",
		]);
	});

	it("names to its caller only a draft it started, never one it joined", async () => {
		for (let joined of [false, true]) {
			let ctx = await setupBuildFixture({
				draftBuild: async ({ planRevision }) => ({
					kind: "drafting",
					planRevision,
					draftId: "draft-1",
					...(joined ? { joined: true } : {}),
					ended: new Promise(() => {}),
				}),
			});
			let named: string[] = [];
			let result = await ctx.starter.startPlanBuild({
				channel: ctx.channel,
				repository: {
					id: ctx.channel.repositoryId,
					owner: ctx.channel.repositoryOwner,
					name: ctx.channel.repositoryName,
					defaultBranch: "main",
				},
				user: { id: "U_alice", login: "alice" },
				drafting: id => void named.push(id),
			});
			expect(result).toMatchObject({ status: "drafting" });
			expect(named).toEqual(joined ? [] : ["draft-1"]);
		}
	});

	it("never queues two active builds if a manual build races post-draft auto-queue", async () => {
		let draftEnded = Promise.withResolvers<void>();
		let ctx = await setupBuildFixture({
			draftBuild: async ({ planRevision }) => ({
				kind: "drafting",
				planRevision,
				ended: draftEnded.promise,
			}),
		});

		let drafting = await ctx.call({ id: ctx.channel.id });
		expect(drafting.result?.structuredContent).toMatchObject({ status: "drafting" });
		await ctx.draftGraph(ctx.opened.plan.revision);

		// Concurrent manual build_plan succeeds before auto-queue runs!
		let manual = await ctx.call({ id: ctx.channel.id, idempotencyKey: "manual-race" });
		expect(manual.result?.structuredContent).toMatchObject({ status: "started" });
		expect(ctx.opened.plan.builds).toHaveLength(1);

		// Now draft turn ends -> auto-queue sees active build and queues NOTHING!
		draftEnded.resolve();
		await Bun.sleep(30);
		expect(ctx.opened.plan.builds).toHaveLength(1);
		expect(ctx.opened.plan.buildRequested).toBeUndefined();
	});

	it("supports retry: true after a failed build, rebuild: true on a delivered live build, and refuses child/archived/pull-only", async () => {
		let ctx = await setupBuildFixture();
		await ctx.draftGraph();

		let first = await ctx.call({ id: ctx.channel.id });
		let firstBuild =
			(first.result!.structuredContent as { build: { id: string; connectionId: string } })
				.build;
		await reportBuild(
			ctx.opened.plan,
			POOL_OWNER,
			firstBuild.connectionId,
			firstBuild.id,
			{ state: "failed", error: chopinWords("network") },
		);
		ctx.connections.release(ctx.channel.id);

		// Without retry: true -> retry-required
		let needsRetry = await ctx.call({ id: ctx.channel.id });
		expect(needsRetry.result?.isError).toBe(true);
		expect(needsRetry.result?.structuredContent).toMatchObject({ code: "retry-required" });

		// With retry: true -> started with retryOf!
		let retried = await ctx.call({ id: ctx.channel.id, retry: true });
		expect(retried.result?.isError).toBeUndefined();
		expect(retried.result?.structuredContent).toMatchObject({
			status: "started",
			build: { retryOf: firstBuild.id, state: "queued" },
		});

		// Set up a delivered live build to verify rebuild: true
		let secondBuild = (retried.result!.structuredContent as {
			build: { id: string; connectionId: string };
		}).build;
		await reportBuild(
			ctx.opened.plan,
			POOL_OWNER,
			secondBuild.connectionId,
			secondBuild.id,
			{ state: "failed", error: chopinWords("done") },
		);
		ctx.connections.release(ctx.channel.id);
		ctx.opened.plan.live = {
			buildId: secondBuild.id,
			user: "U_alice",
			repositoryId: ctx.channel.repositoryId,
			checkout: {
				repository: `${ctx.channel.repositoryOwner}/${ctx.channel.repositoryName}`,
				branch: "main",
				commit: HEAD,
			},
			baseRevision: ctx.opened.plan.revision,
			baseSource: Plan.source(ctx.opened.plan),
			pullRequests: ["https://github.com/octo-org/score/pull/1"],
		};

		// No edits since baseSource -> nothing-to-build
		let unchanged = await ctx.call({ id: ctx.channel.id, rebuild: true });
		expect(unchanged.result?.isError).toBe(true);
		expect(unchanged.result?.structuredContent).toMatchObject({ code: "nothing-to-build" });

		// Edit document -> rebuild queues cleanly!
		await Plan.rewrite(
			ctx.opened.plan,
			"# Shipping plan\n\nBuild the updated feature.\n",
			undefined,
		);
		let rebuilt = await ctx.call({ id: ctx.channel.id, rebuild: true });
		expect(rebuilt.result?.isError).toBeUndefined();
		expect(rebuilt.result?.structuredContent).toMatchObject({
			status: "rebuilding",
			build: { kind: "rebuild", state: "queued" },
		});

		// Child document -> child-document refusal
		let child = await ctx.storage.channels.create({
			id: crypto.randomUUID(),
			repositoryId: ctx.channel.repositoryId,
			repositoryOwner: ctx.channel.repositoryOwner,
			repositoryName: ctx.channel.repositoryName,
			parentChannelId: ctx.channel.id,
			title: "Research child",
			createdBy: "U_alice",
			now: NOW,
		});
		let childRefused = await ctx.call({ id: child.id });
		expect(childRefused.result?.isError).toBe(true);
		expect(childRefused.result?.structuredContent).toMatchObject({ code: "child-document" });

		// Archived document -> document-archived
		await ctx.storage.channels.archive({ id: ctx.channel.id, now: NOW, lease: ctx.opened.lease });
		let archived = await ctx.call({ id: ctx.channel.id });
		expect(archived.result?.isError).toBe(true);
		expect(archived.result?.structuredContent).toMatchObject({ code: "document-archived" });

		// Pull-only caller -> repository-forbidden
		ctx.github.push = false;
		let pullOnly = await ctx.call({ id: ctx.channel.id });
		expect(pullOnly.result?.isError).toBe(true);
		expect(pullOnly.result?.structuredContent).toMatchObject({ code: "repository-forbidden" });
	});
});

describe("MCP set_document_needs", () => {
	it("sets what a document needs of a machine, for a member or its own Planner, and refuses others", async () => {
		let { tool, channel, storage } = await setupBuildFixture();
		let set = (needs: unknown, token?: string) =>
			tool("set_document_needs", { id: channel.id, needs }, token);
		expect((await set(["tool:cuda", "os:windows", "tool:cuda"])).result?.structuredContent)
			.toEqual({ needs: ["tool:cuda", "os:windows"] });
		expect((await storage.channels.get(channel.id))?.needs).toEqual(["tool:cuda", "os:windows"]);
		// Its own Planner's launch token, which reaches only its own document.
		expect((await set([], "chopin_mcp_planner")).result?.structuredContent).toEqual({ needs: [] });
		expect((await set(["os:linux"], "chopin_mcp_elsewhere")).result).toMatchObject({
			isError: true,
			structuredContent: { code: "document-unavailable" },
		});
		expect((await storage.channels.get(channel.id))?.needs ?? []).toEqual([]);
		// Only capability labels.
		expect((await set(["CUDA"])).result).toMatchObject({
			isError: true,
			structuredContent: { code: "invalid-needs", message: expect.stringContaining("os:windows") },
		});
		expect((await set("os:linux")).error?.code).toBe(-32602);
	});

	it("keeps the OS of a document whose Planner has started, refusing another with os-fixed while its other needs change", async () => {
		let { tool, channel, storage } = await setupBuildFixture();
		let set = (needs: unknown) => tool("set_document_needs", { id: channel.id, needs });
		await storage.channels.setNeeds({ id: channel.id, needs: ["os:windows"] });
		await storage.channels.fixOs({ id: channel.id, fallback: ["os:linux"] });
		for (let needs of [["os:linux"], ["os:linux", "tool:cuda"], ["os:windows", "os:linux"]]) {
			expect((await set(needs)).result, needs.join(",")).toMatchObject({
				isError: true,
				structuredContent: {
					code: "os-fixed",
					message: "This Planner runs on Windows. To use Linux, start a new Planner.",
				},
			});
		}
		expect((await storage.channels.get(channel.id))?.needs).toEqual(["os:windows"]);
		// A list naming no OS keeps it; naming its own OS changes nothing of it.
		expect((await set(["tool:cuda"])).result?.structuredContent).toEqual({
			needs: ["tool:cuda", "os:windows"],
		});
		expect((await set(["os:windows"])).result?.structuredContent).toEqual({
			needs: ["os:windows"],
		});
	});
});
