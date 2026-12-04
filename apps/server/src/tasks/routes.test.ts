import { expect, setSystemTime, spyOn, test } from "bun:test";
import { MICROVMS } from "../testing/microvms";
import { Machines } from "../auth/machines";
import { Sessions } from "../auth/session";
import { Admission } from "../auth/admission";
import { Router } from "../http/router";
import { openPlan, openSiblingPlan } from "../testing/plan";
import * as Plan from "../plan/service";
import { CONNECTOR_PROTOCOL_HEADER, resourcesHeaders } from "@chopin/protocol/connector";
import { CONNECTOR_PROTOCOLS, registerExperimentRoutes } from "../experiments/routes";
import { implementationGraphs } from "./plan-graphs";
import { registerImplementationRoutes } from "./routes";
import { queueRebuild, requestBuild } from "./builds";
import { announceImplementation, implementationStatus } from "./notifications";
import { buildNotices } from "./build-notices";
import { LiveSyncCoordinator } from "./live-sync";
import { checkoutOf, serves } from "../experiments/connections";
import { ExperimentError } from "@chopin/experiment";
import { ARCHIVED, DISCONNECTED, MACHINE_GONE } from "./connector";
import { testLease } from "../storage/contract-support";
import { POOL_OWNER } from "../experiments/connections";
import { noCapableMessage } from "../experiments/routes";
import { MACHINE_LOST, NO_CAPABLE, NO_ROOM } from "./build-reasons";
import { CONNECTOR_CAPABILITIES_HEADER, POOL_CHOICE } from "@chopin/protocol/connector";
import type { RepositoryStores } from "../machine-store/repositories";
import type { GitHubApp } from "../github/app";
import { machineUser } from "../storage/model";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "../chat/provider-secrets.test-fixtures";
import type { GitHub } from "../github/client";
import type { HostedAuth } from "../auth/routes";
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

test("opening an archived document cannot start a new readiness review", async () => {
	let assessments = 0;
	let context = await setup({ assess: () => assessments++ });
	try {
		await context.call(context.path);
		expect(assessments).toBe(1);
		await context.storage.channels.archive({
			id: context.plan.id,
			now: context.now,
			lease: await testLease(context.storage),
		});
		await context.call(context.path);
		expect(assessments).toBe(1);
	} finally {
		await Plan.close(context.plan);
	}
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

		let draft = await mark({ state: "draft", revision: 0, reason: "Writing the formal files" });
		expect(draft.status).toBe(200);
		expect((await draft.json()).planState).toMatchObject({
			state: "draft",
			reason: "Writing the formal files",
			revision: 0,
			by: { kind: "member", login: "test" },
			seq: 1,
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildReady).toBe(false);
		expect(snapshot.blockers).toEqual(["The plan is a draft: Writing the formal files"]);
		let build = await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(build.status).toBe(409);
		expect((await build.json()).error).toBe("The plan is a draft: Writing the formal files");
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
		assess?: (id: string, revision: number) => void;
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
	} = {},
) {
	let context = await openPlan("# Launcher plan\n");
	let unreadable = options.unreadable;
	if (unreadable) {
		let machines = context.storage.machines;
		let read = machines.choices.bind(machines);
		machines.choices = async () => {
			if (unreadable.locked) throw new Error("canceling statement due to statement timeout");
			return read();
		};
	}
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
			origin: "https://chopin.test",
			clientId: "test",
			lease: () => context.lease,
		}),
		pairings: {},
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
			changed: () => {},
			context: async () => ({ source: "# Launcher plan", revision: 0 }),
			implementations: () => implementations,
			...(options.app ? { app: options.app } : {}),
			...(options.repositoryStores
				? { repositoryStores: options.repositoryStores as RepositoryStores }
				: {}),
		});
		experiments = current;
		implementations = registerImplementationRoutes(router, auth, {
			assess: options.assess,
			...(options.resumeMs === undefined ? {} : { resumeMs: options.resumeMs }),
			...(options.planStateMarked ? { planStateMarked: options.planStateMarked } : {}),
			...(options.planStateChecking ? { planStateChecking: options.planStateChecking } : {}),
			connections: current.connections,
			refuseOffline: current.refuseOffline,
			takers: current.takers,
			mayTake: current.mayTake,
			pool: current.pool,
			machineChoices: current.machineChoices,
			sourceFor: options.github ? current.sourceFor : async (
				connection,
				documentId,
				plan,
				requester = connection.owner,
			) => {
				// No GitHub here: the owner's work starts from their machine's checkout, and a teammate's
				// from a commit standing in for the default branch's head, never the owner's checkout.
				let channel = await context.storage.channels.get(documentId);
				let source = channel && checkoutOf(connection, channel.repositoryId);
				if (!source) throw new ExperimentError("no-workspace", "no-workspace");
				if (plan) return { ...source, commit: plan.commit, branch: plan.branch };
				return requester === connection.owner ? source : { ...source, commit: GITHUB_HEAD };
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

async function paired(
	context: Awaited<ReturnType<typeof setup>>,
	cookie?: string,
	autoRun?: boolean,
) {
	let pairing =
		await (await context.call("/api/connector/pairings", { ...checkout, label: "Laptop" })).json();
	await context.call(
		`/api/connector/pairings/${pairing.id}/approve`,
		autoRun === undefined ? {} : { autoRun },
		undefined,
		undefined,
		cookie,
	);
	let machine = await (await context.call(`/api/connector/pairings/${pairing.id}/claim`, {
		secret: pairing.secret,
	})).json();
	// `chopin connect` registers the checkout with the machine token.
	let connection = await reconnect(context, machine.token, cookie);
	return { ...connection, machineToken: machine.token as string };
}
/** The paired machine registers again with its machine token, as the connector does after a drop. */
async function reconnect(
	context: Awaited<ReturnType<typeof setup>>,
	machine: string,
	cookie?: string,
) {
	return (await context.call(
		"/api/connector/connections",
		{ ...checkout, label: "Laptop" },
		machine,
		undefined,
		cookie,
	)).json();
}
function implementationPath(id: string) {
	return `/api/channels/${id}/implementation`;
}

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
	return result.isError ? result : JSON.parse(result.content[0].text);
}

test("the build owner can stop from the browser without losing reported pull requests", async () => {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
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
			reason: "Missing source: the formal files are not in the repository",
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
				reason: "Missing source: the formal files are not in the repository",
			},
		});
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.lifecycle.history.at(-1).outcome).toEqual({
			kind: "revision_requested",
			reason: "“First” is blocked: Missing source: the formal files are not in the repository",
		});
		expect(buildNotices(context.plan).at(-1)?.text).toBe(
			"Build blocked on “First”: Missing source: the formal files are not in the repository.",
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
		let reason = "Proof run 7 ended blocked after both reviews: the return-value contract verified "
			+ "(2 verified, 0 errors), but a panic before the return is not ruled out, so the banner "
			+ "can still crash the page when the clock is unreadable; the contract has to say what "
			+ "happens then before the proof can close";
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
			text: expect.stringMatching(/^Build blocked on “First”: Proof run 7 .*…\.$/),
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
	expect(snapshot.localAgent).toBe(true);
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
	// The owner's own build is no guest.
	expect(claim.guest).toBeUndefined();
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

test("each build's claim carries the model and thinking level chosen in its own document's Chat, however it was started", async () => {
	let context = await setup();
	let [second, third] = await siblings(context, 2);
	let connection = await paired(context);
	let live = context.experiments.connections.get(connection.connection.id)!;
	live.about = {
		...live.about,
		resources: {
			host: { processors: 16, memoryMib: 65_536, multiVcpu: true },
			applied: {
				cpus: 16,
				memoryMib: 59_392,
				capped: true,
				agentProcessors: 4,
				agentMemoryMib: 8_192,
				builds: 3,
			},
		},
	};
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
			claims.push(
				await tool(context, connection.token, "claim_implementation_build", {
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

test("a build runs only on the clicker's own connection and records who started it", async () => {
	let context = await setup();
	let foreign = await paired(context, context.otherCookie);
	let review = {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	};
	let refused = await context.call(context.path, review);
	expect(refused.status).toBe(409);
	expect((await refused.json()).error).toBe("no-workspace");
	expect((await (await context.call(context.path)).json()).localAgent).toBe(false);
	expect(context.plan.builds).toEqual([]);
	expect(context.plan.graph?.versions[0].state).toBe("draft");
	let own = await paired(context);
	expect((await context.call(context.path, { ...review, planRevision: 1 })).status).toBe(409);
	let built = await (await context.call(context.path, review)).json();
	expect(built.connectionId).toBe(own.connection.id);
	expect(built.connectionId).not.toBe(foreign.connection.id);
	expect(built.user).toBe("U_test");
	expect(built.checkout).toEqual(checkout);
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
	let context = await setup();
	let connection = await paired(context);
	let investigation = await (await context.call(`/api/documents/${context.plan.id}/experiments`, {
		id: crypto.randomUUID(),
		brief: "Inspect a fixture",
	})).json();
	await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
	let build = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "claim_implementation_build", { id: build.id });
	expect(
		(await tool(context, connection.token, "claim_experiment", { id: investigation.id })).isError,
	).toBe(true);
	await tool(context, connection.token, "report_implementation_build", {
		id: build.id,
		state: "failed",
		error: "Stopped before session",
	});
	expect(
		(await tool(context, connection.token, "claim_experiment", { id: investigation.id }))
			.generation,
	).toBe(1);
	await Plan.close(context.plan);
});

test("a queued build waits for its machine to connect again after a disconnect, and moves to it", async () => {
	let context = await setup();
	let connection = await paired(context);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	await tool(context, connection.token, "disconnect_workspace");
	await context.implementations.sweep();
	expect(context.plan.builds[0]).toMatchObject({
		state: "queued",
		connectionId: connection.connection.id,
	});
	let again = await reconnect(context, connection.machineToken);
	expect(context.plan.builds[0]).toMatchObject({
		state: "queued",
		connectionId: again.connection.id,
	});
	expect(await tool(context, again.token, "wait_for_work")).toEqual({
		id: built.id,
		kind: "implementation",
		documentId: context.plan.id,
	});
	await Plan.close(context.plan);
});

test("a queued build whose machine stays away ends without automatic replay", async () => {
	let context = await setup({ resumeMs: 0 });
	let connection = await paired(context);
	await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	});
	await tool(context, connection.token, "disconnect_workspace");
	await context.implementations.sweep();
	expect(context.plan.builds[0]).toMatchObject({ state: "failed", error: DISCONNECTED });
	await context.implementations.sweep();
	expect(context.plan.builds[0].state).toBe("failed");
	expect(Plan.implementationActive(context.plan)).toBe(false);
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
	// No sweep: the connector said it was leaving.
	expect(context.plan.builds.at(-1)).toMatchObject({
		id: built.id,
		state: "failed",
		error: "Your local agent disconnected.",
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
		// Another machine of the same owner, and another owner's machine, still cannot report into it.
		for (let other of [await paired(context), await paired(context, context.otherCookie)]) {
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

test.each([false, true])(
	"a reconnect after session end keeps its build (hint: %s)",
	async hinted => {
		let context = await setup();
		try {
			let first = await paired(context);
			let built = await (await context.call(context.path, {
				planRevision: 0,
				graphVersion: 1,
				graphRevision: 1,
			})).json();
			await tool(context, first.token, "claim_implementation_build", { id: built.id });
			await tool(context, first.token, "report_implementation_build", {
				id: built.id,
				state: "running",
				session: "acp-session",
			});
			let ended = await context.router.handle(
				new Request(`${context.auth.config.origin}/connector/mcp`, {
					method: "DELETE",
					headers: {
						authorization: `Bearer ${first.token}`,
						[CONNECTOR_PROTOCOL_HEADER]: String(CONNECTOR_PROTOCOLS.max),
					},
				}),
			);
			expect(ended?.status).toBe(204);
			expect(context.experiments.connections.heldBy(first.connection.id)).toEqual([]);
			expect(context.plan.builds.at(-1)).toMatchObject({ state: "running" });
			let second = await reconnect(context, first.machineToken);
			let args = { id: built.id, ...(hinted ? { documentId: context.plan.id } : {}) };
			expect(await tool(context, second.token, "renew_implementation_build", args))
				.toEqual({ accepted: true });
			expect(context.experiments.connections.heldBy(second.connection.id)).toEqual([
				context.plan.id,
			]);
			expect(context.plan.builds.at(-1)).toMatchObject({
				state: "running",
				connectionId: second.connection.id,
			});
			expect(await tool(context, second.token, "renew_implementation_build", args))
				.toEqual({ accepted: true });
			expect(
				await tool(context, second.token, "report_implementation_build", {
					...args,
					state: "stopped",
				}),
			).toEqual({ accepted: true, ending: { kind: "unfinished" } });
			expect(context.plan.builds.at(-1)).toMatchObject({ state: "stopped" });
		} finally {
			await Plan.close(context.plan);
		}
	},
);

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

test("builds waiting on a machine move to its new connection in the order they were asked for", async () => {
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
		for (let plan of [context.plan, second!, third!]) {
			expect(plan.builds.at(-1)).toMatchObject({
				state: "queued",
				connectionId: again.connection.id,
			});
		}
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(again.connection.id))
			.toEqual([second!.id, third!.id]);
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

test("after a restart, a running build keeps its slot and one still waiting moves to its machine as it registers", async () => {
	let context = await setup();
	let [second, third] = await siblings(context, 2);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	try {
		let { connection, built } = await running(context);
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		context.restart();
		// A starting process watches every document whose build is still going.
		for (let id of [context.plan.id, second!.id]) {
			context.implementations.track(id, connection.machine);
		}
		let again = await reconnect(context, connection.machineToken);
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(again.connection.id)).toEqual([second!.id]);
		// A request made now waits behind the one asked for before the restart.
		let later = await (await context.call(implementationPath(third!.id), review)).json();
		expect(later).toMatchObject({ state: "queued" });
		expect(context.experiments.connections.queued(again.connection.id))
			.toEqual([second!.id, third!.id]);
		expect(second!.builds.at(-1)).toMatchObject({
			id: next.id,
			state: "queued",
			connectionId: again.connection.id,
		});
		// The running build carries on; once it ends, the one that waited is offered.
		let hint = { id: built.id, documentId: context.plan.id };
		expect(await tool(context, again.token, "renew_implementation_build", hint))
			.toEqual({ accepted: true });
		expect(
			await tool(context, again.token, "report_implementation_build", {
				...hint,
				state: "failed",
				error: "Tests failed",
			}),
		).toMatchObject({ accepted: true });
		expect(await tool(context, again.token, "wait_for_work")).toEqual({
			id: next.id,
			kind: "implementation",
			documentId: second!.id,
		});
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
		for (let other of [await paired(context), await paired(context, context.otherCookie)]) {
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
		let clock = clockFor(context);
		try {
			let { claim } = await running(context);
			context.restart();
			await context.call(context.path);
			let after = async (ms: number) => {
				await clock.advance(ms);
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
			setSystemTime();
			await Plan.close(context.plan);
		}
	},
);

test("a build whose machine comes back without it after a restart ends as stopped responding", async () => {
	let context = await setup();
	let clock = clockFor(context);
	try {
		let { connection } = await running(context);
		context.restart();
		await context.call(context.path);
		let after = async (ms: number) => {
			await clock.advance(ms);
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
		setSystemTime();
		await Plan.close(context.plan);
	}
});

test("a running build outlives a network blip: its machine takes it over on a new connection within the window", async () => {
	let context = await setup();
	let clock = clockFor(context);
	try {
		let { connection, built, claim } = await running(context);
		let hint = { id: built.id, documentId: context.plan.id };
		// The machine drops off for five minutes: its connection expires and its heartbeats stop.
		for (let minute = 1; minute <= 5; minute++) {
			await clock.advance(60_000);
			await context.implementations.sweep();
			expect(context.plan.builds.at(-1)).toMatchObject({ state: "running" });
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

test("a running build whose machine never comes back from a blip ends as disconnected once the window has passed", async () => {
	let context = await setup({ resumeMs: 120_000 });
	let clock = clockFor(context);
	try {
		await running(context);
		let after = async (ms: number) => {
			await clock.advance(ms);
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
		// Another document's build waits for the machine's only slot.
		let waiting = await (await context.call(`/api/channels/${second.id}/implementation`, review))
			.json();
		expect(context.experiments.connections.queued(first.connection.id)).toEqual([second.id]);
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
		expect(claimed.content[0].text).toMatch(/^workspace-busy:/);
		expect(second.builds.at(-1)).toMatchObject({ state: "queued" });
	} finally {
		await Plan.close(second);
		await Plan.close(context.plan);
	}
});

test("Build queues behind a running prototype and starts once it finishes", async () => {
	let context = await setup();
	let connection = await paired(context);
	let investigation = await (await context.call(`/api/documents/${context.plan.id}/experiments`, {
		id: crypto.randomUUID(),
		brief: "Inspect a fixture",
	})).json();
	await context.call(`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`, {});
	await tool(context, connection.token, "claim_experiment", { id: investigation.id });
	let response = await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	});
	expect(response.status).toBe(200);
	let build = await response.json();
	expect(build.state).toBe("queued");
	let snapshot = await (await context.call(context.path)).json();
	expect(snapshot).toMatchObject({ build: { id: build.id }, waitingForPrototype: true });
	expect(await tool(context, connection.token, "claim_implementation_build", { id: build.id }))
		.toMatchObject({ isError: true });
	// A prototype outlasting the pickup window keeps the build queued rather than failing it.
	context.plan.builds = [{ ...context.plan.builds.at(-1)!, expiresAt: Date.now() - 1 }];
	await context.implementations.sweep();
	expect(context.plan.builds.at(-1)).toMatchObject({ id: build.id, state: "queued" });
	expect(context.plan.builds.at(-1)!.expiresAt).toBeGreaterThan(Date.now());
	await context.experiments.service.stop(investigation.id, "interrupted", "Finished.");
	expect((await (await context.call(context.path)).json()).waitingForPrototype).toBeUndefined();
	expect(await tool(context, connection.token, "wait_for_work"))
		.toEqual({ id: build.id, kind: "implementation", documentId: context.plan.id });
	expect(
		(await tool(context, connection.token, "claim_implementation_build", { id: build.id })).build,
	).toMatchObject({ id: build.id, state: "starting" });
	await Plan.close(context.plan);
});

test("a machine runs as many builds at once as its connector reports, and the next waiting one starts as one finishes", async () => {
	let context = await setup();
	let documents = [context.plan];
	for (let title of ["# Second plan\n", "# Third plan\n"]) {
		let opened = await openSiblingPlan(context, title);
		await prepare(opened);
		context.plans.set(opened.id, opened);
		documents.push(opened);
	}
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	// The connector reports it runs two builds at once.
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
				builds: 2,
			},
		},
	};
	try {
		let builds = [];
		for (let plan of documents) {
			let response = await context.call(implementationPath(plan.id), review);
			expect(response.status).toBe(200);
			builds.push(await response.json());
		}
		expect(builds.map(build => build.state)).toEqual(["queued", "queued", "queued"]);
		expect(context.experiments.connections.heldBy(connection.connection.id))
			.toEqual([documents[0]!.id, documents[1]!.id]);
		expect(
			(await (await context.call(implementationPath(documents[2]!.id))).json()).waitingForDocument,
		)
			.toEqual({ ahead: 0, running: 2 });
		// Both builds that hold a slot are claimed and run at once.
		for (let [at, build] of builds.slice(0, 2).entries()) {
			expect(await tool(context, connection.token, "wait_for_work")).toEqual({
				id: build.id,
				kind: "implementation",
				documentId: documents[at]!.id,
			});
			let claim = await tool(context, connection.token, "claim_implementation_build", {
				id: build.id,
				documentId: documents[at]!.id,
			});
			expect(claim.build).toMatchObject({ id: build.id, state: "starting" });
			await tool(context, connection.token, "report_implementation_build", {
				id: build.id,
				documentId: documents[at]!.id,
				state: "running",
				session: `session-${at}`,
			});
		}
		// The third waits: it is never offered, and claiming it is refused.
		let third = builds[2]!;
		expect(
			(await tool(context, connection.token, "claim_implementation_build", {
				id: third.id,
				documentId: documents[2]!.id,
			})).isError,
		).toBe(true);
		// Waiting renews it instead of letting it expire.
		documents[2]!.builds = [{ ...documents[2]!.builds.at(-1)!, expiresAt: Date.now() - 1 }];
		await context.implementations.sweep();
		expect(documents[2]!.builds.at(-1)).toMatchObject({ id: third.id, state: "queued" });
		// The first one finishing gives its slot to the third at once.
		await tool(context, connection.token, "report_implementation_build", {
			id: builds[0]!.id,
			documentId: documents[0]!.id,
			state: "failed",
			error: "Startup failed",
		});
		expect(context.experiments.connections.heldBy(connection.connection.id))
			.toEqual([documents[1]!.id, documents[2]!.id]);
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: third.id,
			kind: "implementation",
			documentId: documents[2]!.id,
		});
		expect(
			(await (await context.call(implementationPath(documents[2]!.id))).json()).waitingForDocument,
		)
			.toBeUndefined();
	} finally {
		for (let plan of documents.slice(1)) await Plan.close(plan);
		await Plan.close(context.plan);
	}
});

test("a machine whose owner lowered builds at once is offered nothing until a running build ends", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	let live = context.experiments.connections.get(connection.connection.id)!;
	let report = (builds: number) => {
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
	};
	report(2);
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		await tool(context, connection.token, "claim_implementation_build", {
			id: first.id,
			documentId: context.plan.id,
		});
		// Both hold a slot; then the owner lowers the count to the one already running, and the one
		// not claimed yet waits again.
		report(1);
		expect(context.experiments.connections.heldBy(live.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(live.id)).toEqual([second!.id]);
		expect(await context.implementations.offers(live)).toEqual([]);
		await tool(context, connection.token, "report_implementation_build", {
			id: first.id,
			documentId: context.plan.id,
			state: "failed",
			error: "Startup failed",
		});
		expect(await context.implementations.offers(live)).toEqual([{
			id: next.id,
			kind: "implementation",
			documentId: second!.id,
		}]);
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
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
		reportBuilds(context, connection, 1);
		// The claimed build keeps its slot; the one not claimed waits again, ahead of the newer one.
		expect(context.experiments.connections.heldBy(live.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(live.id)).toEqual([second!.id, third!.id]);
		let refused = await tool(context, connection.token, "claim_implementation_build", {
			id: next.id,
			documentId: second!.id,
		});
		expect(refused.content[0].text).toMatch(/^workspace-busy:/);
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
		// Another person's machine can't claim it.
		let theirs = await paired(context, context.otherCookie);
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
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let built = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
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
		expect(context.experiments.connections.heldBy(connection.connection.id)).toEqual([second!.id]);
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: next.id,
			kind: "implementation",
			documentId: second!.id,
		});
	} finally {
		await Plan.close(second!);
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
		await (await context.call(context.path, review)).json();
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.waitingForDocument).toEqual({ ahead: 0, running: 1 });
		expect(JSON.stringify(snapshot)).not.toContain("Private roadmap");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine disconnected from Chopin ends its running build at once, even one whose connection a blip had ended", async () => {
	for (let how of ["its owner", "Chopin itself"] as const) {
		let context = await setup();
		let clock = clockFor(context);
		try {
			let { connection } = await running(context);
			// A blip outlasts the connection, not the build's window.
			await clock.advance(120_000);
			await context.implementations.sweep();
			expect(context.plan.builds.at(-1), how).toMatchObject({ state: "running" });
			if (how === "its owner") {
				let revoked = await context.call(
					`/api/connector/machines/${connection.machine}/revoke`,
					{},
				);
				expect(revoked.status, how).toBe(200);
			} else {
				// As when its owner is no longer admitted: Chopin revokes it without a request of theirs.
				let machine = await context.storage.machines.get(connection.machine);
				await context.auth.machines.revoke(connection.machine, machineUser(machine!)!);
			}
			for (let i = 0; i < 50 && context.plan.builds.at(-1)!.state === "running"; i++) {
				await Bun.sleep(5);
			}
			expect(context.plan.builds.at(-1), how).toMatchObject({
				state: "failed",
				error: DISCONNECTED,
			});
		} finally {
			setSystemTime();
			await Plan.close(context.plan);
		}
	}
});

test("a machine disconnected from Chopin ends the builds that waited for it at once", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let first = await (await context.call(context.path, review)).json();
		await (await context.call(implementationPath(second!.id), review)).json();
		await tool(context, connection.token, "claim_implementation_build", { id: first.id });
		let revoked = await context.call(`/api/connector/machines/${connection.machine}/revoke`, {});
		expect(revoked.status).toBe(200);
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "failed", error: DISCONNECTED });
		expect(second!.builds.at(-1)).toMatchObject({ state: "failed", error: MACHINE_GONE });
		expect(Plan.implementationActive(second!)).toBe(false);
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

test("one document the sweep can't read never keeps it from the others", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		// The first document can't be read; the second's build expired while the sweep was late.
		context.plans.delete(context.plan.id);
		second!.builds = [{ ...second!.builds.at(-1)!, expiresAt: Date.now() - 1 }];
		await context.implementations.sweep();
		expect(second!.builds.at(-1)).toMatchObject({ id: next.id, state: "queued" });
		expect(second!.builds.at(-1)!.expiresAt).toBeGreaterThan(Date.now());
		// A build that expired while it waited is still claimed when its connector asks.
		second!.builds = [{ ...second!.builds.at(-1)!, expiresAt: Date.now() - 1 }];
		context.plans.set(context.plan.id, context.plan);
		context.experiments.connections.release(context.plan.id);
		let claim = await tool(context, connection.token, "claim_implementation_build", {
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

test("a lower builds at once a connector reports waits for a claim already under way, and applies after it", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	reportBuilds(context, connection, 2);
	let store = context.experiments.service.store;
	let active = store.active.bind(store);
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		await tool(context, connection.token, "claim_implementation_build", {
			id: first.id,
			documentId: context.plan.id,
		});
		// The second claim pauses on its last check of the machine's work.
		let paused = Promise.withResolvers<void>();
		let resume = Promise.withResolvers<void>();
		store.active = async () => {
			paused.resolve();
			await resume.promise;
			store.active = active;
			return active();
		};
		let order: string[] = [];
		let claiming = tool(context, connection.token, "claim_implementation_build", {
			id: next.id,
			documentId: second!.id,
		}).then(value => {
			order.push("claim");
			return value;
		});
		await paused.promise;
		// The owner lowered the count to one: the connector says so on its next request.
		let reporting = tool(
			context,
			connection.token,
			"renew_implementation_build",
			{
				id: first.id,
				documentId: context.plan.id,
			},
			undefined,
			runsAtOnce(1),
		).then(() => order.push("report"));
		await Bun.sleep(20);
		expect(order).toEqual([]);
		resume.resolve();
		expect((await claiming).build).toMatchObject({ id: next.id, state: "starting" });
		await reporting;
		expect(order).toEqual(["claim", "report"]);
		// Both were claimed before the lower count, so both run; no third one is offered.
		expect(context.experiments.connections.capacity(connection.machine)).toBe(1);
		let live = context.experiments.connections.get(connection.connection.id)!;
		expect(await context.implementations.offers(live)).toEqual([]);
	} finally {
		store.active = active;
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

test("a claim that comes again after its machine lowered builds at once still answers the same claim", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	reportBuilds(context, connection, 2);
	try {
		let first = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		await tool(context, connection.token, "claim_implementation_build", {
			id: first.id,
			documentId: context.plan.id,
		});
		let args = { id: next.id, documentId: second!.id };
		let lost = await tool(context, connection.token, "claim_implementation_build", args);
		// Its answer was lost; the connector registers again, now reporting one at a time.
		let again = await reconnect(context, connection.machineToken);
		expect(context.experiments.connections.capacity(connection.machine)).toBe(1);
		let replayed = await tool(context, again.token, "claim_implementation_build", args);
		expect(replayed).toMatchObject({
			runToken: lost.runToken,
			build: { id: next.id, state: "starting", connectionId: again.connection.id },
		});
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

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
		// Asked for now, with the machine's only slot free: it waits all the same.
		let newer = await (await context.call(implementationPath(second!.id), review)).json();
		expect(newer).toMatchObject({ state: "queued" });
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([]);
		// Asked for in the same millisecond as the one before the restart, which still goes first.
		context.plan.builds = [{ ...context.plan.builds.at(-1)!, createdAt: newer.createdAt }];
		await context.implementations.recover([{ id: context.plan.id, machineId: connection.machine }]);
		context.experiments.connections.recovered();
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(again.connection.id)).toEqual([second!.id]);
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: older.id,
			connectionId: again.connection.id,
		});
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

test("builds a starting process couldn't look up in time come back once it can, ahead of newer ones", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let older = await (await context.call(context.path, review)).json();
		context.restart();
		context.experiments.connections.recovering();
		let again = await reconnect(context, connection.machineToken);
		let newer = await (await context.call(implementationPath(second!.id), review)).json();
		// Storage fails the lookup three times: builds start again before it succeeds.
		let tries = 0;
		let started = false;
		await context.implementations.restore(async () => {
			tries++;
			if (tries === 3) {
				started = context.experiments.connections.heldBy(again.connection.id).length > 0;
			}
			if (tries < 4) throw new Error("canceling statement due to statement timeout");
			return [{ id: context.plan.id, machineId: connection.machine }];
		}, { holdMs: 0, retryMs: 0, backoff: [0], sleep: () => Bun.sleep(1) });
		expect(tries).toBe(4);
		expect(started).toBe(true);
		// The build asked for before the restart is back, ahead of the one asked for since.
		expect(context.experiments.connections.heldBy(again.connection.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.queued(again.connection.id)).toEqual([second!.id]);
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: older.id,
			state: "queued",
			connectionId: again.connection.id,
		});
		expect(second!.builds.at(-1)).toMatchObject({ id: newer.id, state: "queued" });
	} finally {
		await Plan.close(second!);
		await Plan.close(context.plan);
	}
});

test("a stale list of a machine's builds never moves a document's newer build off another machine", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let laptop = await paired(context);
	try {
		let built = await (await context.call(context.path, review)).json();
		let going = await context.implementations.going(laptop.machine);
		expect(going).toEqual([expect.objectContaining({ id: context.plan.id, build: built.id })]);
		// The build ends, and its retry goes to another machine of the same person.
		await tool(context, laptop.token, "claim_implementation_build", { id: built.id });
		await tool(context, laptop.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Startup failed",
		});
		let desktop = await paired(context);
		context.experiments.connections.choose(context.plan.id, "U_test", desktop.machine);
		let retried = await (await context.call(context.path, { ...review, retryOf: built.id })).json();
		expect(retried.connectionId).toBe(desktop.connection.id);
		// The laptop's connection opens with the list read before.
		let live = context.experiments.connections.get(laptop.connection.id)!;
		await context.implementations.place(live, going);
		expect(context.experiments.connections.heldBy(laptop.connection.id)).toEqual([]);
		expect(context.experiments.connections.heldBy(desktop.connection.id)).toEqual([
			context.plan.id,
		]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("disconnecting a machine waits for an admission to it already under way", async () => {
	let context = await setup();
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		// An admission to the machine is under way.
		let admitted = Promise.withResolvers<void>();
		let admission = context.experiments.connections.admitting(
			connection.machine,
			() => admitted.promise,
		);
		let done = false;
		let revoking = context.call(`/api/connector/machines/${connection.machine}/revoke`, {})
			.then(response => {
				done = true;
				return response;
			});
		await Bun.sleep(20);
		expect(done).toBe(false);
		admitted.resolve();
		await admission;
		expect((await revoking).status).toBe(200);
		// Its connection is gone, so a build asked for now has nowhere to go.
		expect((await context.call(context.path, review)).status).not.toBe(200);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a claim refused because the machine's owner can no longer push ends that build and frees its slot", async () => {
	let context = await setup();
	let [second] = await siblings(context, 1);
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	let github = context.auth.github;
	let access = github.repositoryAccess;
	try {
		let built = await (await context.call(context.path, review)).json();
		let next = await (await context.call(implementationPath(second!.id), review)).json();
		github.repositoryAccess = async (token, owner, name) => {
			let repository = await access.call(github, token, owner, name);
			return repository && {
				...repository,
				permissions: { pull: true, push: false, admin: false },
			};
		};
		let refused = await tool(context, connection.token, "claim_implementation_build", {
			id: built.id,
			documentId: context.plan.id,
		});
		let why = "This machine's owner can no longer push to owner/repository.";
		expect(refused.content[0].text).toBe(`invalid-state: ${why}`);
		expect(context.plan.builds.at(-1)).toMatchObject({ state: "failed", error: why });
		github.repositoryAccess = access;
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: next.id,
			kind: "implementation",
			documentId: second!.id,
		});
	} finally {
		github.repositoryAccess = access;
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
		expect(context.experiments.connections.queued(connection.connection.id)).toEqual([second.id]);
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
	let context = await setup();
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
		let built = await (await context.call(context.path, review)).json();
		// A build holds the slot now, so the second still waits, and the build is offered.
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		expect(
			(await tool(context, connection.token, "claim_experiment", { id: second.id })).isError,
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

test("a second document queues behind the first on one connection, which a finished or deleted build never strands", async () => {
	let context = await setup();
	let second = await openSiblingPlan(context, "# Second plan\n");
	await prepare(second);
	context.plans.set(second.id, second);
	let secondPath = `/api/channels/${second.id}/implementation`;
	let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
	let connection = await paired(context);
	try {
		let first = await (await context.call(context.path, review)).json();
		// The agent holds the first document's build, so the second queues behind it.
		let waiting = await context.call(secondPath, review);
		expect(waiting.status).toBe(200);
		let next = await waiting.json();
		expect(next).toMatchObject({ state: "queued", connectionId: connection.connection.id });
		expect((await context.call(secondPath, review)).status).toBe(200);
		expect(second.builds).toHaveLength(1);
		let title = (await context.storage.channels.get(context.plan.id))!.title;
		expect((await (await context.call(secondPath)).json()).waitingForDocument)
			.toEqual({ title, ahead: 0, running: 1 });
		// Waiting behind another build renews the queued one instead of expiring it.
		second.builds = [{ ...second.builds[0]!, expiresAt: Date.now() - 1 }];
		await context.implementations.sweep();
		expect(second.builds.at(-1)).toMatchObject({ state: "queued" });
		expect(second.builds.at(-1)!.expiresAt).toBeGreaterThan(Date.now());
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: first.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		await tool(context, connection.token, "claim_implementation_build", { id: first.id });
		await tool(context, connection.token, "report_implementation_build", {
			id: first.id,
			state: "failed",
			error: "Startup failed",
		});
		expect(second.builds.at(-1)?.id).toBe(next.id);
		expect(context.plan.builds).toHaveLength(1);
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: next.id,
			kind: "implementation",
			documentId: second.id,
		});
		expect((await (await context.call(secondPath)).json()).waitingForDocument).toBeUndefined();
		let claim = await tool(context, connection.token, "claim_implementation_build", {
			id: next.id,
		});
		expect(claim.documentId).toBe(second.id);
		await tool(context, connection.token, "report_implementation_build", {
			id: next.id,
			state: "running",
			session: "acp-session",
		});
		expect((await tool(context, claim.runToken, "read_implementation")).document.id).toBe(
			second.id,
		);

		// Deleting the document under a queued build must not break pickup or a new build.
		await tool(context, connection.token, "report_implementation_build", {
			id: next.id,
			state: "stopped",
		});
		let third = await openSiblingPlan(context, "# Third plan\n");
		await prepare(third);
		context.plans.set(third.id, third);
		let thirdPath = `/api/channels/${third.id}/implementation`;
		let queued = await (await context.call(thirdPath, review)).json();
		expect(queued.state).toBe("queued");
		await Plan.close(third);
		context.plans.delete(third.id);
		await context.storage.channels.delete({
			id: third.id,
			lease: await testLease(context.storage),
		});
		let snapshot = await context.call(context.path);
		expect(snapshot.status).toBe(200);
		expect((await snapshot.json()).localAgent).toBe(true);
		let investigation = await (await context.call(
			`/api/documents/${context.plan.id}/experiments`,
			{ id: crypto.randomUUID(), brief: "Still reachable" },
		)).json();
		let run = await context.call(
			`/api/documents/${context.plan.id}/experiments/${investigation.id}/run`,
			{},
		);
		expect(run.status).toBe(200);
		expect((await run.json()).connectionId).toBe(connection.connection.id);
		expect(await tool(context, connection.token, "wait_for_work")).toEqual({
			id: investigation.id,
			kind: "experiment",
		});
	} finally {
		await Plan.close(second);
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

/** Deliver a live build of the document's first revision. */
async function deliveredLive(autoRun = false) {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
	let stopped: string[] = [];
	context.plan.persistence.onBuildStopped = id => stopped.push(id);
	let connection = await paired(context, undefined, autoRun);
	let built = await (await context.call(context.path, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
	})).json();
	let claim = await tool(context, connection.token, "claim_implementation_build", { id: built.id });
	// The connector gives a living document's first build a prompt that ends at complete_task.
	expect(claim.live).toBe(true);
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
		] as const
	) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
	await tool(context, connection.token, "report_implementation_build", {
		id: built.id,
		state: "stopped",
	});
	return { context, connection, built, claim, stopped };
}

/** Deliver a live build, edit the document, then queue and start a rebuild of that edit. */
async function rebuilding(autoRun = false) {
	let { context, connection, built, claim, stopped } = await deliveredLive(autoRun);
	let builtSource = context.plan.live!.baseSource;
	expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
	let target = Plan.source(context.plan);
	let queued = await queueRebuild(context.plan, context.experiments.connections);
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

test("Stop cancels an automatic rebuild deferred by edits until a new edit arrives", async () => {
	let { context, rebuild } = await rebuilding(true);
	let plan = context.plan;
	let coordinator = new LiveSyncCoordinator({
		withPlan: async (_id, action) => action(plan),
		connections: context.experiments.connections,
	});
	plan.persistence.onBuildStopped = id => coordinator.stopped(id);
	try {
		expect((await edit(plan, "An edit while the rebuild runs.")).ok).toBe(true);
		await coordinator.check(plan.id);
		expect((await context.call(`${context.path}/stop`, { id: rebuild.build.id })).status).toBe(200);
		await coordinator.check(plan.id);
		expect(plan.builds).toHaveLength(2);
		expect(plan.builds.at(-1)!.state).toBe("failed");
		await coordinator.check(plan.id);
		expect(plan.builds).toHaveLength(2);
		expect((await edit(plan, "A new edit after Stop.")).ok).toBe(true);
		await coordinator.check(plan.id);
		expect(plan.builds).toHaveLength(3);
		expect(plan.builds.at(-1)!.state).toBe("queued");
	} finally {
		coordinator.close();
		await Plan.close(plan);
	}
});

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
		// The machine's own GitHub sign-in reads it; this test's machines hold none.
		context.auth.machines.use = async (_machine, read) => read("test") as never;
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
	let { context, connection, rebuild, target, stopped } = await rebuilding();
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
		expect(stopped).toEqual([plan.id, plan.id]);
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
			builderConnected: true,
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
			{ ...context.backend, liveBuild: true },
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
			{ ...context.backend, liveBuild: true },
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
				expect((await queueRebuild(context.plan, context.experiments.connections)).kind)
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

test("a landed rebuild's controller no-op still checks identities and repository access", async () => {
	let { context, connection, rebuild } = await rebuilding();
	try {
		await tool(context, rebuild.runToken, "report_rebuild", {
			summary: "Rendered the rebuilt paragraph.",
			commits: [],
			tasks: [],
		});
		await context.implementations.sweep();
		let identity = { id: rebuild.build.id, documentId: rebuild.documentId };
		let otherConnection = await paired(context);
		let otherOwner = await paired(context, context.otherCookie);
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
		let build = context.plan.builds.at(-1)!;
		let user = build.user;
		build.user = "U_other";
		expect((await tool(context, connection.token, "renew_implementation_build", identity)).isError)
			.toBe(true);
		build.user = user;
		let access = context.auth.github.repositoryAccess;
		context.auth.github.repositoryAccess = async (...args) => {
			let repository = await access(...args);
			return repository
				&& { ...repository, permissions: { pull: true, push: false, admin: false } };
		};
		expect((await tool(context, connection.token, "renew_implementation_build", identity)).isError)
			.toBe(true);
		context.auth.github.repositoryAccess = access;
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
		let again = await queueRebuild(context.plan, context.experiments.connections);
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
		let next = await queueRebuild(context.plan, context.experiments.connections);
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

test("only the builder's own opted-in connection takes an automatic rebuild", async () => {
	let { context, rebuild } = await rebuilding();
	try {
		await tool(context, rebuild.runToken, "report_rebuild", {
			summary: "No change needed.",
			commits: [],
			tasks: [],
		});
		expect((await edit(context.plan, "A later edit.")).ok).toBe(true);
		let own = context.plan.builds.at(-1)!.connectionId;
		let real = context.experiments.connections;
		let base = real.get(own)!;
		let only = (connection: typeof base) => ({
			get: () => undefined,
			list: (repositoryId: string, owner?: string) =>
				[connection].filter(item => serves(item, repositoryId) && (!owner || item.owner === owner)),
			take: () => {},
			room: () => true,
			holding: () => false,
		});
		// Another person's laptop, or the builder's laptop for another repository, never runs it.
		expect(
			(await queueRebuild(context.plan, only({ ...base, owner: "U_other" }), {
				automatic: true,
			})).kind,
		).toBe("unavailable");
		expect(
			(await queueRebuild(
				context.plan,
				only({
					...base,
					checkouts: [{ ...base.checkouts[0]!, repositoryId: "R_elsewhere" }],
				}),
				{ automatic: true },
			)).kind,
		).toBe("unavailable");
		// The builder's laptop paired without consent takes no automatic rebuild, only a pressed one.
		expect(
			(await queueRebuild(context.plan, only({ ...base, autoRun: false }), {
				automatic: true,
			})).kind,
		).toBe("unavailable");
		expect(
			(await queueRebuild(context.plan, only({ ...base, autoRun: true }), {
				automatic: true,
			})).kind,
		).toBe("queued");
	} finally {
		await Plan.close(context.plan);
	}
});

test("pairing records automatic-work consent, off unless asked for", async () => {
	let context = await setup();
	try {
		let off = await paired(context);
		let on = await paired(context, undefined, true);
		expect(context.experiments.connections.get(off.connection.id)?.autoRun).toBe(false);
		expect(context.experiments.connections.get(on.connection.id)?.autoRun).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("everyone who sees a build sees its machine; only its starter sees whether it is online", async () => {
	let context = await setup();
	try {
		await paired(context);
		let [machine] = await context.storage.machines.list("U_test");
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		expect(built.machineId).toBe(machine!.id);
		expect(context.plan.builds[0]?.machineId).toBe(machine!.id);
		let mine = await (await context.call(context.path)).json();
		expect(mine.buildMachines).toEqual({
			[built.id]: { label: "Laptop", service: false, connected: true },
		});
		let theirs = await (await context.call(
			context.path,
			undefined,
			undefined,
			undefined,
			context.otherCookie,
		)).json();
		expect(theirs.build.id).toBe(built.id);
		expect(theirs.buildMachines).toEqual({ [built.id]: { label: "Laptop", service: false } });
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
		expect(other.buildMachines[built.id]).toEqual({ label: "Laptop", service: false });
		expect(other.buildMachines[rebuild.build.id]).toEqual({ label: "Laptop", service: false });
		expect(other.live.builderConnected).toBeUndefined();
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

test("only the builder sees their checkout, connection and whether their agent is online", async () => {
	let { context, rebuild } = await rebuilding();
	try {
		let own = await (await context.call(context.path)).json();
		expect(own.live.checkout).toEqual(checkout);
		expect(own.live.builderConnected).toBe(true);
		expect(own.live.rebuild.connectionId).toBe(rebuild.build.connectionId);
		let other = await (await context.call(
			context.path,
			undefined,
			undefined,
			undefined,
			context.otherCookie,
		)).json();
		expect(other.live.checkout).toBeUndefined();
		expect(other.live.builderConnected).toBeUndefined();
		expect(other.live.rebuild.state).toBe("running");
		expect(other.live.rebuild.connectionId).toBeUndefined();
		expect(other.live.rebuild.checkout).toBeUndefined();
		expect(other.live.rebuild.session).toBeUndefined();
		expect(other.localAgent).toBe(false);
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

test("a pressed rebuild waits for a slot on the builder's agent while it builds another document", async () => {
	let { context, connection, rebuild } = await delivered();
	let second = await openSiblingPlan(context, "# Second plan\n");
	try {
		await prepare(second);
		context.plans.set(second.id, second);
		let other = await context.call(`/api/channels/${second.id}/implementation`, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		});
		expect(other.status).toBe(200);
		let waiting = await context.call(rebuild, {});
		expect(waiting.status).toBe(200);
		expect(await waiting.json()).toMatchObject({
			kind: "rebuild",
			state: "queued",
			connectionId: connection.connection.id,
		});
		expect(context.experiments.connections.queued(connection.connection.id))
			.toEqual([context.plan.id]);
		let title = (await context.storage.channels.get(second.id))!.title;
		expect((await (await context.call(context.path)).json()).waitingForDocument)
			.toEqual({ title, ahead: 0, running: 1 });
	} finally {
		await Plan.close(second);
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

test("a collaborator's Build runs on their own agent", async () => {
	let { context, rebuild } = await delivered();
	try {
		// A collaborator's press runs on the collaborator's own agent.
		let theirs = await paired(context, context.otherCookie);
		let pressed = await context.call(rebuild, {}, undefined, undefined, context.otherCookie);
		expect(pressed.status).toBe(200);
		expect(await pressed.json()).toMatchObject({
			kind: "rebuild",
			user: "U_other",
			connectionId: theirs.connection.id,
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
	context.plan.persistence.liveBuild = true;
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
			error: "Your local agent disconnected.",
		});
		expect(context.plan.live?.baseRevision).toBe(live?.baseRevision);
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build uses the machine the person chose for the document, never another", async () => {
	let context = await setup();
	try {
		let first = await paired(context);
		let chosen = await paired(context);
		await context.call(`/api/connector/machines/${chosen.machine}/label`, { label: "build-box" });
		let choose = (machine: string | null) =>
			context.call(`/api/documents/${context.plan.id}/machine`, { machine });
		expect((await choose(chosen.machine)).status).toBe(200);
		let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
		// The first machine was paired first and is idle, but the person chose build-box.
		await tool(context, chosen.token, "disconnect_workspace");
		let offline = await context.call(context.path, review);
		expect(offline.status).toBe(409);
		expect(await offline.json()).toEqual({
			error: "machine-offline",
			message: "build-box is offline. Start chopin connect on it, or choose another machine.",
		});
		expect(context.plan.builds).toEqual([]);
		// Back to automatic, the first machine takes it.
		expect((await choose(null)).status).toBe(200);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(first.connection.id);
	} finally {
		await Plan.close(context.plan);
	}
});

/**
 * other shares a paired machine named desk with teammates, and the document's person (test) chose
 * it. With `own`, test has a machine of their own too, which is not the one chosen.
 */
async function shared(
	context: Awaited<ReturnType<typeof setup>>,
	own = false,
	/** Its owner also let Chopin start work on it by itself. */
	autoRun = false,
) {
	let mine = own ? await paired(context) : undefined;
	let theirs = await paired(context, context.otherCookie, autoRun);
	let owner = (url: string, value: unknown) =>
		context.call(url, value, undefined, undefined, context.otherCookie);
	await owner(`/api/connector/machines/${theirs.machine}/label`, { label: "desk" });
	await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: true });
	let choose = (machine: string | null, cookie?: string) =>
		context.call(
			`/api/documents/${context.plan.id}/machine`,
			{ machine },
			undefined,
			undefined,
			cookie,
		);
	expect((await choose(theirs.machine)).status).toBe(200);
	return { mine, theirs, choose, owner };
}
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
			{ [CONNECTOR_CAPABILITIES_HEADER]: "os:linux,arch:x64" },
		)).json();
		let built = await (await context.call(context.path, review)).json();
		expect(built).toMatchObject({
			user: "U_test",
			machineOwner: POOL_OWNER,
			connectionId: POOL_CHOICE,
			state: "queued",
		});
		expect(built.machineId).toBeUndefined();
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.buildMachines[built.id]).toMatchObject({ label: "Chopin pool" });
		// The pool machine's poll admits it there, offers it, and its claim says whose it is.
		expect(await tool(context, pool.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		expect(context.plan.builds.at(-1)).toMatchObject({
			connectionId: pool.connection.id,
			machineId: pool.machine,
		});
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
		{ [CONNECTOR_CAPABILITIES_HEADER]: `os:linux,arch:x64${more ? `,${more}` : ""}`, ...headers },
	)).json();
	return { id: machine.id, token: opened.token as string, connectionId: opened.connection.id };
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
		await tool(context, first.token, "disconnect_workspace");
		// Never "Workspace disconnected.": it waits in the pool's line again.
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
		// Its document now needs tool:verus, which only a machine away has: back in line, not withdrawn.
		let { machine: verus } = await context.auth.machines.pairPool("pool-verus");
		await context.storage.machines.reportCapabilities(verus.id, ["os:linux", "tool:verus"]);
		let needs = await context.router.handle(
			new Request(`https://chopin.test/api/documents/${context.plan.id}/needs`, {
				method: "PUT",
				headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
				body: JSON.stringify({ needs: ["tool:verus"] }),
			}),
		);
		expect(needs!.status).toBe(200);
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: POOL_CHOICE,
		});
		// It waits needing what its document needs now.
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.unplaceable).toEqual([expect.objectContaining({
			needs: ["os:linux", "tool:verus"],
			kind: "run",
			count: 1,
		})]);
		// Given to the machine that has it, whose document then needs what no pool machine has: it ends
		// saying so.
		let capable = await poolMachine(context, "pool-verus-2", "tool:verus");
		expect((await tool(context, capable.token, "wait_for_work")).id).toBe(built.id);
		await context.storage.channels.setNeeds({ id: context.plan.id, needs: ["tool:lean"] });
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

test("a teammate's build its shared machine had no room to start waits there again; the owner's own ends, saying only that", async () => {
	let context = await setup();
	try {
		let { theirs } = await shared(context);
		let built = await (await context.call(context.path, review)).json();
		expect(built.machineId).toBe(theirs.machine);
		await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(
			await tool(context, theirs.token, "report_implementation_build", {
				id: built.id,
				state: "failed",
				error: NOT_RUN_FOR_ROOM,
			}),
		).toEqual({ accepted: true });
		expect(context.plan.builds.at(-1)).toMatchObject({
			id: built.id,
			state: "queued",
			connectionId: theirs.connection.id,
			machineId: theirs.machine,
		});
		expect(context.experiments.connections.heldBy(theirs.connection.id)).toEqual([context.plan.id]);
	} finally {
		await Plan.close(context.plan);
	}
	let own = await setup();
	try {
		let connection = await paired(own);
		let built = await (await own.call(own.path, review)).json();
		await tool(own, connection.token, "claim_implementation_build", { id: built.id });
		await tool(own, connection.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: NOT_RUN_FOR_ROOM,
		});
		// The owner's own machine is theirs to make room on; what runs there is never repeated.
		expect(own.plan.builds.at(-1)).toMatchObject({ id: built.id, state: "failed", error: NO_ROOM });
	} finally {
		await Plan.close(own.plan);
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
		await context.storage.machines.reportCapabilities(machine.id, ["os:linux", "tool:verus"]);
		expect((await (await context.call(context.path, review)).json()).state).toBe("queued");
		let needs = await context.router.handle(
			new Request(`https://chopin.test/api/documents/${context.plan.id}/needs`, {
				method: "PUT",
				headers: { cookie: context.cookie.split(";")[0]!, origin: "https://chopin.test" },
				body: JSON.stringify({ needs: ["tool:verus"] }),
			}),
		);
		expect(needs!.status).toBe(200);
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.unplaceable).toEqual([expect.objectContaining({
			needs: ["os:linux", "tool:verus"],
			count: 1,
		})]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("an investigation waiting in the pool's line keeps its place across a restart", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await poolMachine(context, "pool-1");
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
		for (let tries = 0; tries < 100 && !ends; tries++) await Bun.sleep(10);
		expect((await manage("POST", `/api/pool/machines/${lost.id}/drain`))!.status).toBe(204);
		let busy = await manage("POST", `/api/pool/machines/${lost.id}/retire`);
		expect(busy!.status).toBe(409);
		expect(await busy!.json()).toMatchObject({ running: { runs: 1 } });
		reachable = true;
		await context.call("/api/pool/demand");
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
		// Lost before its connector claimed it: it goes back in the pool's line, for any machine.
		context.experiments.connections.revoke(first.connectionId);
		let back = await settled(context, build => build.connectionId === POOL_CHOICE);
		expect(back).toMatchObject({ id: built.id, state: "queued", connectionId: POOL_CHOICE });
		expect(back.machineId).toBeUndefined();
		let second = await poolMachine(context, "pool-2");
		expect((await tool(context, second.token, "wait_for_work")).id).toBe(built.id);
		await tool(context, second.token, "claim_implementation_build", { id: built.id });
		// Lost while running it: it ends saying so, never silently.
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
		// Retiring it while it isn't draining, or runs a build, is refused.
		let early = await manage("POST", `/api/pool/machines/${pool.id}/retire`);
		expect(early!.status).toBe(409);
		expect((await manage("POST", `/api/pool/machines/${pool.id}/drain`))!.status).toBe(204);
		let busy = await manage("POST", `/api/pool/machines/${pool.id}/retire`);
		expect(busy!.status).toBe(409);
		expect(await busy!.json()).toMatchObject({ error: "machine-busy", running: { runs: 1 } });
		let demand = await (await context.call("/api/pool/demand")).json();
		expect(demand.machines).toEqual([
			expect.objectContaining({ id: pool.id, draining: true, running: { planners: 0, runs: 1 } }),
		]);
		// The build ends: the drained machine holds nothing and is retired, its token refused.
		await tool(context, pool.token, "report_implementation_build", {
			id: built.id,
			state: "failed",
			error: "Stopped in Chopin.",
		});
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

test("a build no pool machine could take is refused up front, naming what none has", async () => {
	let context = await setup({ github: { commits: new Set() }, app: readerApp });
	try {
		await poolMachine(context, "pool-1");
		await context.storage.channels.setNeeds({ id: context.plan.id, needs: ["tool:verus"] });
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "no-capable-machine",
			message: noCapableMessage(["tool:verus", "os:linux"], ["tool:verus"]),
		});
		// A machine that has it, even while it is away, lets the build wait for it; the scaler's
		// demand says what it waits for, and why.
		let { machine } = await context.auth.machines.pairPool("pool-verus");
		await context.storage.machines.reportCapabilities(machine.id, ["os:linux", "tool:verus"]);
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
			unplaceable: [{
				needs: ["os:linux", "tool:verus"],
				kind: "run",
				count: 1,
				reason: "no-capable-connected",
			}],
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("the owner of a shared machine sees what runs on it, and for whom", async () => {
	let context = await setup();
	try {
		let { theirs } = await shared(context);
		let built = await (await context.call(context.path, review)).json();
		expect(built.machineId).toBe(theirs.machine);
		expect(built.id).toEqual(expect.any(String));
		let listed = async (cookie: string) =>
			(await (await context.call(
				"/api/connector/machines",
				undefined,
				undefined,
				undefined,
				cookie,
			))
				.json()).machines as Array<{ id: string; work?: unknown }>;
		let owners = await listed(context.otherCookie);
		expect(owners.find(value => value.id === theirs.machine)?.work).toEqual([{
			kind: "build",
			id: built.id,
			login: "test",
			document: { id: context.plan.id, title: expect.any(String), url: expect.any(String) },
		}]);
		// Once its owner can no longer push to the repository, as GitHub says when next asked, the
		// teammate's document goes unnamed.
		let github = context.auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token === "other" ? undefined : asked(token, owner, name);
		context.now.setTime(context.now.getTime() + 11 * 60_000);
		owners = await listed(context.otherCookie);
		expect(owners.find(value => value.id === theirs.machine)?.work).toEqual([{
			kind: "build",
			id: built.id,
			login: "test",
		}]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build goes to the teammate's shared machine the person chose, and runs there on their behalf", async () => {
	let context = await setup();
	try {
		let { mine, theirs } = await shared(context, true);
		let built = await (await context.call(context.path, review)).json();
		// The person asked; the machine is its owner's. It starts from GitHub, never the owner's
		// checkout on it.
		expect(built).toMatchObject({
			user: "U_test",
			machineOwner: "U_other",
			connectionId: theirs.connection.id,
			machineId: theirs.machine,
			state: "queued",
			checkout: { commit: GITHUB_HEAD },
		});
		expect(context.experiments.connections.heldBy(theirs.connection.id)).toEqual([context.plan.id]);
		expect(context.experiments.connections.heldBy(mine!.connection.id)).toEqual([]);
		// Only the machine it was queued on is offered it, and it claims it.
		expect(await tool(context, theirs.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		let claim = await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(claim.build).toMatchObject({
			state: "starting",
			user: "U_test",
			machineOwner: "U_other",
		});
		// Not the owner's build, so its connector runs it apart from everything of the owner's.
		expect(claim.guest).toBe(true);
		expect(
			(await tool(context, theirs.token, "report_implementation_build", {
				id: built.id,
				state: "running",
				session: "acp-session",
			})).isError,
		).toBeUndefined();
		// The run is recorded as the person's who asked, never the machine owner's.
		expect(context.plan.execution?.user).toBe("U_test");
		// The agent is told whose request it is, to credit them in each pull request it opens: the
		// machine's connector pushes as the GitHub App's bot, not as the machine's owner.
		let read = await tool(context, claim.runToken, "read_implementation");
		expect(read.requestedBy.login).toBe("test");
		expect(read.requestedBy.pullRequestNote).toMatch(
			/^Requested by @test in https:\/\/chopin\.test\/\S+\. Built by a coding agent with Chopin's GitHub App\.$/,
		);
		expect(read.requestedBy.instructions).toContain("pullRequestNote");
		expect(read.requestedBy.instructions).toContain("request a review from test");
		// Everyone who sees the build is told whose machine it ran on.
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.startedBy).toBe("test");
		expect(snapshot.buildMachines[built.id]).toMatchObject({ label: "desk", owner: "other" });
		expect(
			(await tool(context, theirs.token, "renew_implementation_build", { id: built.id })).isError,
		).toBeUndefined();
		// The person who asked can stop it.
		expect((await context.call(`${context.path}/stop`, { id: built.id })).status).toBe(200);
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "failed",
			error: "Stopped in Chopin.",
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a Build pressed by one member on another's shared machine is theirs to launch its agent's AI for, never the machine owner's", async () => {
	let context = await setup();
	try {
		let { theirs } = await shared(context);
		let built = await (await context.call(context.path, review)).json();
		expect(built).toMatchObject({ user: "U_test", machineOwner: "U_other" });
		await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		// What the machine's AI launch is asked for (`/api/connector/ai-launch`, `liveRun`): the
		// build's starter, whose AI accounts its agent runs on, on the machine it runs on.
		expect(await context.implementations.build(context.plan.id, built.id)).toEqual({
			repository: checkout.repository,
			starter: "U_test",
			machineId: theirs.machine,
		});
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build for a teammate is the same build for its owner's own machine: nobody's, in the owner's own document", async () => {
	let context = await setup();
	try {
		let mine = await paired(context);
		let built = await (await context.call(context.path, review)).json();
		expect(built.machineOwner).toBeUndefined();
		expect(built.connectionId).toBe(mine.connection.id);
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build on a chosen shared machine counts the machine as the person's local agent", async () => {
	let context = await setup();
	try {
		await shared(context);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.localAgent).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine that is not the one the build was queued on never claims or reports it", async () => {
	let context = await setup();
	try {
		let { mine, theirs, owner } = await shared(context, true);
		// A second machine of the owner's, shared too, but not the one the person chose.
		let other = await paired(context, context.otherCookie);
		await owner(`/api/connector/machines/${other.machine}/shared`, { shared: true });
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(theirs.connection.id);
		expect(
			context.experiments.connections.chosenShared("R_test", "U_test", context.plan.id).map(value =>
				value.id
			),
		).toEqual([theirs.connection.id]);
		for (let wrong of [mine!, other]) {
			expect(
				(await tool(context, wrong.token, "claim_implementation_build", { id: built.id })).isError,
			)
				.toBe(true);
		}
		expect(context.plan.builds.at(-1)?.state).toBe("queued");
		let claim = await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(claim.build.state).toBe("starting");
		for (let wrong of [mine!, other]) {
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

test("a queued build is not taken by a machine whose owner stopped sharing it, and ends", async () => {
	let context = await setup();
	try {
		let { theirs, owner } = await shared(context);
		let built = await (await context.call(context.path, review)).json();
		let connection = () => context.experiments.connections.get(theirs.connection.id)!;
		expect(await context.implementations.offers(connection())).toEqual([{
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		}]);
		expect(await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: false }))
			.toMatchObject({ status: 200 });
		// It is no longer offered the build, and claiming it is refused.
		expect(await context.implementations.offers(connection())).toEqual([]);
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).isError,
		)
			.toBe(true);
		expect(context.plan.builds.at(-1)?.state).toBe("queued");
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)).toMatchObject({
			state: "failed",
			error: expect.stringContaining("no longer shared"),
		});
		expect(context.experiments.connections.heldBy(theirs.connection.id)).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a queued build is not taken by a machine the person no longer chose", async () => {
	let context = await setup();
	try {
		let { mine, theirs, choose } = await shared(context, true);
		let built = await (await context.call(context.path, review)).json();
		expect((await choose(mine!.machine)).status).toBe(200);
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).isError,
		)
			.toBe(true);
		expect(context.plan.builds.at(-1)?.state).toBe("queued");
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)?.state).toBe("failed");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a build already running on a shared machine finishes when its owner stops sharing it", async () => {
	let context = await setup();
	try {
		let { theirs, owner } = await shared(context);
		let built = await (await context.call(context.path, review)).json();
		await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(
			(await tool(context, theirs.token, "report_implementation_build", {
				id: built.id,
				state: "running",
				session: "acp-session",
			})).isError,
		).toBeUndefined();
		await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: false });
		await context.implementations.sweep();
		expect(context.plan.builds.at(-1)?.state).toBe("running");
		expect(
			(await tool(context, theirs.token, "report_implementation_build", {
				id: built.id,
				state: "stopped",
			})).isError,
		).toBeUndefined();
		expect(context.plan.builds.at(-1)?.state).toBe("stopped");
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build is refused, naming the machine, while the shared machine chosen is offline or no longer takes the work", async () => {
	let context = await setup();
	try {
		let { theirs } = await shared(context);
		await tool(context, theirs.token, "disconnect_workspace");
		let offline = await context.call(context.path, review);
		expect(offline.status).toBe(409);
		expect(await offline.json()).toEqual({
			error: "machine-offline",
			message: "desk is offline. Start chopin connect on it, or choose another machine.",
		});
		// Back online, but its owner can't push to the repository any more.
		await reconnect(context, theirs.machineToken, context.otherCookie);
		let github = context.auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token === "other" ? undefined : asked(token, owner, name);
		context.now.setTime(context.now.getTime() + 11 * 60_000);
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(409);
		expect(await refused.json()).toEqual({
			error: "machine-unavailable",
			message:
				"desk no longer takes this work: its owner stopped sharing it or can't push to this repository. Choose another machine.",
		});
		expect(context.plan.builds).toEqual([]);
		expect(context.experiments.connections.heldBy(theirs.connection.id)).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a shared machine nobody chose never takes anyone's build", async () => {
	let context = await setup();
	try {
		let { theirs, mine, choose } = await shared(context, true);
		expect((await choose(mine!.machine)).status).toBe(200);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(mine!.connection.id);
		expect(built.machineOwner).toBeUndefined();
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).isError,
		)
			.toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine whose sharing is off takes no build even while a choice of it stands", async () => {
	let context = await setup();
	try {
		let { theirs } = await shared(context);
		let connections = context.experiments.connections;
		let connection = () => connections.get(theirs.connection.id)!;
		connections.share(theirs.machine, false);
		expect(connections.chosenShared("R_test", "U_test", context.plan.id)).toEqual([]);
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("machine-unavailable");
		expect(context.plan.builds).toEqual([]);
		// A build queued while it was shared is not taken while it is not, though the choice stands.
		connections.share(theirs.machine, true);
		let built = await (await context.call(context.path, review)).json();
		connections.share(theirs.machine, false);
		expect(await context.experiments.mayTake(connection(), "U_test", context.plan.id)).toBe(false);
		expect(await context.implementations.offers(connection())).toEqual([]);
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).isError,
		).toBe(true);
		connections.share(theirs.machine, true);
		expect(await context.experiments.mayTake(connection(), "U_test", context.plan.id)).toBe(true);
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).build
				.state,
		).toBe("starting");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a shared machine is not the person's until they choose it", async () => {
	let context = await setup();
	try {
		let theirs = await paired(context, context.otherCookie);
		await context.call(
			`/api/connector/machines/${theirs.machine}/shared`,
			{ shared: true },
			undefined,
			undefined,
			context.otherCookie,
		);
		let connections = context.experiments.connections;
		expect(connections.requested("R_test", "U_test", context.plan.id)).toEqual([]);
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(409);
		expect((await refused.json()).error).toBe("no-workspace");
		expect(context.plan.builds).toEqual([]);
		expect(connections.heldBy(theirs.connection.id)).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine that is not shared can't be chosen, so no build goes to it", async () => {
	let context = await setup();
	try {
		let theirs = await paired(context, context.otherCookie);
		let refused = await context.call(
			`/api/documents/${context.plan.id}/machine`,
			{ machine: theirs.machine },
		);
		expect(refused.status).toBe(404);
		// With nothing of their own, the person has nothing to build on.
		let built = await context.call(context.path, review);
		expect(built.status).toBe(409);
		expect((await built.json()).error).toBe("no-workspace");
	} finally {
		await Plan.close(context.plan);
	}
});

/**
 * other shares a paired machine named desk with teammates, and test makes it their favorite
 * without choosing it for the document. With `own`, test has a machine of their own too.
 */
async function favored(context: Awaited<ReturnType<typeof setup>>, own = false) {
	let mine = own ? await paired(context) : undefined;
	let theirs = await paired(context, context.otherCookie);
	let owner = (url: string, value: unknown) =>
		context.call(url, value, undefined, undefined, context.otherCookie);
	await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: true });
	let favor = (machine: string, favorite = true) =>
		context.call(`/api/connector/machines/${machine}/favorite`, { favorite });
	expect((await favor(theirs.machine)).status).toBe(200);
	return { mine, theirs, owner, favor };
}

test("Build on Automatic goes to the teammate's shared machine the person made their favorite, and runs there on their behalf", async () => {
	let context = await setup();
	try {
		let { mine, theirs } = await favored(context, true);
		let built = await (await context.call(context.path, review)).json();
		expect(built).toMatchObject({
			user: "U_test",
			machineOwner: "U_other",
			connectionId: theirs.connection.id,
			machineId: theirs.machine,
			state: "queued",
		});
		expect(context.experiments.connections.heldBy(mine!.connection.id)).toEqual([]);
		expect(await tool(context, theirs.token, "wait_for_work")).toEqual({
			id: built.id,
			kind: "implementation",
			documentId: context.plan.id,
		});
		let claim = await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(claim.build).toMatchObject({
			state: "starting",
			user: "U_test",
			machineOwner: "U_other",
		});
		// The machine they didn't favor never takes it.
		expect(
			(await tool(context, mine!.token, "claim_implementation_build", { id: built.id })).isError,
		).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build on a favorite shared machine counts the machine as the person's local agent", async () => {
	let context = await setup();
	try {
		await favored(context);
		let snapshot = await (await context.call(context.path)).json();
		expect(snapshot.localAgent).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a person's choice for the document beats their favorite, and Build falls back to their own machine where the favorite doesn't take it", async () => {
	let context = await setup();
	try {
		let { mine, theirs, owner } = await favored(context, true);
		// Their own choice for the document comes first.
		let choose = (machine: string | null) =>
			context.call(`/api/documents/${context.plan.id}/machine`, { machine });
		expect((await choose(mine!.machine)).status).toBe(200);
		let chosen = await (await context.call(context.path, review)).json();
		expect(chosen).toMatchObject({ connectionId: mine!.connection.id });
		expect(chosen.machineOwner).toBeUndefined();
		await context.call(`${context.path}/stop`, { id: chosen.id });
		expect((await choose(null)).status).toBe(200);

		// The favorite is offline: Automatic uses their own machine, as it does with no favorite.
		await tool(context, theirs.token, "disconnect_workspace");
		let offline = await (await context.call(context.path, review)).json();
		expect(offline.connectionId).toBe(mine!.connection.id);
		expect(offline.machineOwner).toBeUndefined();
		await context.call(`${context.path}/stop`, { id: offline.id });
		context.experiments.connections.release(context.plan.id);

		// Online again, but its owner stops sharing it: the favorite is gone with the sharing.
		await reconnect(context, theirs.machineToken, context.otherCookie);
		expect(await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: false }))
			.toMatchObject({ status: 200 });
		expect(context.experiments.connections.favorite("U_test")).toBeUndefined();
		let unshared = await (await context.call(context.path, review)).json();
		expect(unshared.connectionId).toBe(mine!.connection.id);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a favorite shared machine whose owner can't push to the repository takes nobody's build", async () => {
	let context = await setup();
	try {
		let { mine, theirs } = await favored(context, true);
		let github = context.auth.github;
		let asked = github.repositoryAccess;
		github.repositoryAccess = async (token, owner, name) =>
			token === "other" ? undefined : asked(token, owner, name);
		context.now.setTime(context.now.getTime() + 11 * 60_000);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(mine!.connection.id);
		expect(built.machineOwner).toBeUndefined();
		expect(
			(await tool(context, theirs.token, "claim_implementation_build", { id: built.id })).isError,
		).toBe(true);
	} finally {
		await Plan.close(context.plan);
	}
});

/**
 * A person's favorite request is held after it stored the favorite and before it published it,
 * while `act` runs: the machine's owner stops sharing it, revokes it, or unpairs it. `act` either
 * goes ahead of the request's publication or waits for it, and the person is left with no
 * favorite, in storage or in memory, whichever it does.
 */
async function favoriteMeetsOwner(
	context: Awaited<ReturnType<typeof setup>>,
	act: (machine: { machine: string; machineToken: string }) => Promise<Response>,
) {
	let { theirs, favor } = await favored(context);
	expect((await favor(theirs.machine, false)).status).toBe(200);
	let machines = context.storage.machines;
	let store = machines.favor.bind(machines);
	let stored = Promise.withResolvers<void>();
	let released = Promise.withResolvers<void>();
	machines.favor = async (...args) => {
		await store(...args);
		stored.resolve();
		await released.promise;
	};
	let request = favor(theirs.machine);
	await stored.promise;
	let acted = act(theirs);
	// Where the owner's change waits for the request, it cannot end first: give it time to try.
	await Promise.race([acted, Bun.sleep(100)]);
	released.resolve();
	expect((await request).status).toBe(200);
	expect((await acted).status).toBe(200);
	expect((await context.storage.machines.favorites()).some(value => value.userId === "U_test"))
		.toBe(false);
	expect(context.experiments.connections.favorite("U_test")).toBeUndefined();
	return theirs;
}

test("a machine's owner stopping sharing it while a person's favorite is being saved leaves them no favorite, even when it is shared again", async () => {
	let context = await setup();
	try {
		let owner = (url: string, value: unknown) =>
			context.call(url, value, undefined, undefined, context.otherCookie);
		let theirs = await favoriteMeetsOwner(
			context,
			machine => owner(`/api/connector/machines/${machine.machine}/shared`, { shared: false }),
		);
		expect(
			(await owner(`/api/connector/machines/${theirs.machine}/shared`, { shared: true })).status,
		).toBe(200);
		expect(context.experiments.connections.favorite("U_test")).toBeUndefined();
		let state = await (await context.call(`/api/documents/${context.plan.id}/machine`)).json();
		expect(state.favorite).toBeNull();
		expect(state.automatic?.id).not.toBe(theirs.machine);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine's owner revoking it while a person's favorite is being saved leaves them no favorite", async () => {
	let context = await setup();
	try {
		await favoriteMeetsOwner(
			context,
			machine =>
				context.call(
					`/api/connector/machines/${machine.machine}/revoke`,
					{},
					undefined,
					undefined,
					context.otherCookie,
				),
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a machine unpairing itself while a person's favorite is being saved leaves them no favorite", async () => {
	let context = await setup();
	try {
		await favoriteMeetsOwner(
			context,
			machine => context.call("/api/connector/machine/revoke", {}, machine.machineToken),
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("a person's rebuild goes to their favorite shared machine, and automatic work still never does", async () => {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
	try {
		let { mine, theirs } = await favored(context, true);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(theirs.connection.id);
		let claim = await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		await tool(context, theirs.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "session",
		});
		for (
			let [name, args] of [
				["start_task", { taskId: "first", idempotencyKey: "start" }],
				["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
				["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
			] as const
		) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
		await tool(context, theirs.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		let connections = context.experiments.connections;
		expect((await queueRebuild(context.plan, connections, { automatic: true })).kind)
			.toBe("unavailable");
		let rebuilt = await context.call(`${context.path}/rebuild`, {});
		expect(rebuilt.status).toBe(200);
		expect(await rebuilt.json()).toMatchObject({
			kind: "rebuild",
			user: "U_test",
			machineOwner: "U_other",
			connectionId: theirs.connection.id,
		});
		expect(connections.heldBy(mine!.connection.id)).toEqual([]);
	} finally {
		await Plan.close(context.plan);
	}
});

/** A first build, claimed on the machine, reports its one task and stops, as a living document's does. */
async function deliver(
	context: Awaited<ReturnType<typeof setup>>,
	machine: { token: string },
	built: { id: string },
) {
	let claim = await tool(context, machine.token, "claim_implementation_build", { id: built.id });
	await tool(context, machine.token, "report_implementation_build", {
		id: built.id,
		state: "running",
		session: "session",
	});
	for (
		let [name, args] of [
			["start_task", { taskId: "first", idempotencyKey: "start" }],
			["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
			["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
		] as const
	) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
	await tool(context, machine.token, "report_implementation_build", {
		id: built.id,
		state: "stopped",
	});
}

test("a person's rebuild goes to the shared machine they made their favorite after the first build ran on their own", async () => {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
	try {
		let { mine, theirs, favor } = await favored(context, true);
		// Their own machine was their favorite when the document was first built.
		expect((await favor(mine!.machine)).status).toBe(200);
		let built = await (await context.call(context.path, review)).json();
		expect(built.connectionId).toBe(mine!.connection.id);
		await deliver(context, mine!, built);
		expect((await favor(theirs.machine)).status).toBe(200);
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		let rebuilt = await context.call(`${context.path}/rebuild`, {});
		expect(rebuilt.status).toBe(200);
		expect(await rebuilt.json()).toMatchObject({
			kind: "rebuild",
			user: "U_test",
			machineOwner: "U_other",
			connectionId: theirs.connection.id,
			machineId: theirs.machine,
		});
		expect(context.experiments.connections.heldBy(theirs.connection.id)).toEqual([context.plan.id]);
		expect((await tool(context, theirs.token, "wait_for_work")).kind).toBe("implementation");
	} finally {
		await Plan.close(context.plan);
	}
});

test("a person's rebuild stays where the first build ran while their shared favorite is offline, and goes to the machine they chose for the document before it", async () => {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
	try {
		let { mine, theirs, favor } = await favored(context, true);
		expect((await favor(mine!.machine)).status).toBe(200);
		let built = await (await context.call(context.path, review)).json();
		await deliver(context, mine!, built);
		expect((await favor(theirs.machine)).status).toBe(200);
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		// The favorite is offline, so the rebuild goes where the first build ran.
		await tool(context, theirs.token, "disconnect_workspace");
		let offline = await (await context.call(`${context.path}/rebuild`, {})).json();
		expect(offline).toMatchObject({ kind: "rebuild", connectionId: mine!.connection.id });
		expect(offline.machineOwner).toBeUndefined();
		await context.call(`${context.path}/stop`, { id: offline.id });
		// Online again, a machine they chose for the document still comes before it.
		await reconnect(context, theirs.machineToken, context.otherCookie);
		let choose = (machine: string | null) =>
			context.call(`/api/documents/${context.plan.id}/machine`, { machine });
		expect((await choose(mine!.machine)).status).toBe(200);
		let chosen = await (await context.call(`${context.path}/rebuild`, {})).json();
		expect(chosen).toMatchObject({ kind: "rebuild", connectionId: mine!.connection.id });
		expect(chosen.machineOwner).toBeUndefined();
	} finally {
		await Plan.close(context.plan);
	}
});

test("a person's rebuild goes to the shared machine they chose, and automatic work never does", async () => {
	let context = await setup();
	context.plan.persistence.liveBuild = true;
	try {
		// Its owner allowed automatic work on it, which is for their own documents' builders only.
		let { theirs } = await shared(context, false, true);
		let built = await (await context.call(context.path, review)).json();
		let claim = await tool(context, theirs.token, "claim_implementation_build", { id: built.id });
		expect(claim.live).toBe(true);
		await tool(context, theirs.token, "report_implementation_build", {
			id: built.id,
			state: "running",
			session: "session",
		});
		for (
			let [name, args] of [
				["start_task", { taskId: "first", idempotencyKey: "start" }],
				["report_pr", { taskId: "first", idempotencyKey: "pr", url: pullRequest, state: "open" }],
				["complete_task", { taskId: "first", idempotencyKey: "done", summary: "Launched" }],
			] as const
		) expect((await tool(context, claim.runToken, name, args)).isError).toBeUndefined();
		await tool(context, theirs.token, "report_implementation_build", {
			id: built.id,
			state: "stopped",
		});
		expect(context.plan.live).toMatchObject({ user: "U_test" });
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		// Chopin's own rebuild runs only on its builder's own machines, whatever they chose.
		let connections = context.experiments.connections;
		expect((await queueRebuild(context.plan, connections, { automatic: true })).kind)
			.toBe("unavailable");
		expect(context.plan.builds.at(-1)?.id).toBe(built.id);
		// Nor does a person's rebuild, while sharing is off or they chose another machine.
		connections.share(theirs.machine, false);
		expect((await queueRebuild(context.plan, connections, { by: "U_test" })).kind)
			.toBe("unavailable");
		connections.share(theirs.machine, true);
		connections.choose(context.plan.id, "U_test", "another-machine");
		expect((await queueRebuild(context.plan, connections, { by: "U_test" })).kind)
			.toBe("unavailable");
		connections.choose(context.plan.id, "U_test", theirs.machine);
		expect(context.plan.builds.at(-1)?.id).toBe(built.id);
		// Their press of Build runs it on the machine they chose.
		let rebuilt = await context.call(`${context.path}/rebuild`, {});
		expect(rebuilt.status).toBe(200);
		expect(await rebuilt.json()).toMatchObject({
			kind: "rebuild",
			user: "U_test",
			machineOwner: "U_other",
			connectionId: theirs.connection.id,
		});
		expect(await tool(context, theirs.token, "wait_for_work")).toMatchObject({
			kind: "implementation",
		});
		let rebuild = await tool(context, theirs.token, "claim_implementation_build", {
			id: context.plan.builds.at(-1)!.id,
		});
		expect(rebuild.build).toMatchObject({ kind: "rebuild", state: "starting" });
		await tool(context, theirs.token, "report_implementation_build", {
			id: rebuild.build.id,
			documentId: rebuild.documentId,
			state: "running",
			session: "rebuild-session",
		});
		let read = await tool(context, rebuild.runToken, "read_rebuild");
		expect(read.requestedBy).toMatchObject({ login: "test" });
	} finally {
		await Plan.close(context.plan);
	}
});

test("an automatic rebuild follows the builder's machine choice", async () => {
	let { context, rebuild } = await rebuilding(true);
	try {
		await tool(context, rebuild.runToken, "report_rebuild", {
			summary: "No change needed.",
			commits: [],
			tasks: [],
		});
		expect((await edit(context.plan, "A later edit.")).ok).toBe(true);
		let connections = context.experiments.connections;
		let own = connections.get(context.plan.builds.at(-1)!.connectionId)!;
		connections.choose(context.plan.id, "U_test", "another-machine");
		expect((await queueRebuild(context.plan, connections, { automatic: true })).kind).toBe(
			"unavailable",
		);
		connections.choose(context.plan.id, "U_test", own.machineId);
		expect((await queueRebuild(context.plan, connections, { automatic: true })).kind).toBe(
			"queued",
		);
	} finally {
		await Plan.close(context.plan);
	}
});

test("Build is refused while the person's machine choice cannot be read, then uses it", async () => {
	let unreadable = { locked: false };
	let context = await setup({ unreadable });
	try {
		let first = await paired(context);
		let chosen = await paired(context);
		await context.call(`/api/connector/machines/${chosen.machine}/label`, { label: "build-box" });
		let path = `/api/documents/${context.plan.id}/machine`;
		expect((await context.call(path, { machine: chosen.machine })).status).toBe(200);
		await tool(context, chosen.token, "disconnect_workspace");
		// The server restarts and machine_choices cannot be read; only the other machine is online.
		unreadable.locked = true;
		context.experiments.connections.unread();
		let review = { planRevision: 0, graphVersion: 1, graphRevision: 1 };
		let refused = await context.call(context.path, review);
		expect(refused.status).toBe(503);
		expect(await refused.json()).toEqual({
			error: "machine-choice-unavailable",
			message: "Can't read your machine choice right now. Try again.",
		});
		expect(context.plan.builds).toEqual([]);
		expect(context.experiments.connections.allows(context.plan.id, first.connection)).toBe(false);
		// Readable again, the choice applies: build-box is offline, so the first machine gets nothing.
		unreadable.locked = false;
		let offline = await context.call(context.path, review);
		expect(offline.status).toBe(409);
		expect((await offline.json()).error).toBe("machine-offline");
		expect(context.plan.builds).toEqual([]);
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

test("a build with no plan source starts from the machine's checkout, as before", async () => {
	let context = await setup({ github: { commits: new Set() } });
	try {
		await paired(context);
		let built = await (await context.call(context.path, {
			planRevision: 0,
			graphVersion: 1,
			graphRevision: 1,
		})).json();
		expect(built.checkout).toEqual(checkout);
		expect(built.planSource).toBeUndefined();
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

test("a rebuild keeps its base unless the plan's files were pushed for a revision since the last build", async () => {
	let { context, connection } = await deliveredLive();
	try {
		let first = context.plan.builds[0]!;
		let base = context.plan.live!.baseRevision;
		// A source recorded for the revision already built is not newer: today's base stands.
		context.plan.planSources = [{ revision: base, branch: "plans/one", commit: "c".repeat(40) }];
		expect((await edit(context.plan, "A rebuilt paragraph.")).ok).toBe(true);
		let kept = await queueRebuild(context.plan, context.experiments.connections);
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
		let moved = await queueRebuild(context.plan, context.experiments.connections, {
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
