import { STOPPED_IN_CHOPIN } from "./build-reasons";
import { documentPath } from "@chopin/protocol/document-url";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { POOL_OWNER } from "../experiments/connections";
import { retryLater, storageUnavailable } from "../http/unavailable";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import { z } from "zod";
import { liveSnapshot, reportBuild, requestBuild, runner } from "./builds";
import { implementationLifecycle } from "./lifecycle";
import { applyPlanState, planningReadiness, reportImplementationLifecycle } from "./plan-graphs";
import { PLAN_STATE_BUILDING, PLAN_STATE_REASON_MAX, planStateView } from "./plan-state";
import { createBuildStarter, MachineRefused, POOL_LABEL } from "./start-build";
import type { DraftBuildStarter } from "./start-build";
import { drain, exclusive } from "../plan/service";
import { GitHubError } from "../github/client";
import type { GitHubReferenceSource } from "../github/client";
import type { PullRequestState } from "./builds";
import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { implementationConnector } from "./connector";
import type { Connection, Connections } from "../experiments/connections";
import type { Source } from "@chopin/experiment";
import { signOutGeneration } from "../auth/session";
import type { HostedAuth } from "../auth/routes";
import type { Plan } from "../plan/service";
import type { PlanState, PlanStateMarked } from "./plan-state";
import type { RouteHandler, Router } from "../http/router";
import type {
	BuildMachine,
	BuildRequest,
	HeldBuild,
	ImplementationSnapshot,
	PlanSource,
	WaitingForPlanner,
} from "@chopin/protocol/implementation";

type Options = {
	withPlan<T>(id: string, action: (plan: Plan) => Promise<T>): Promise<T>;
	connections: Connections;
	/** Whether an investigation is executing on a connection, in any document. */
	busy?: (connectionId: string) => Promise<boolean>;
	/** CHOPIN_BUILD_RESUME_MS: how long after a restart a build's machine may come back to it. */
	resumeMs?: number;
	/**
	 * Where the work `owner` asks for on a document waits: the line, while some machine could ever
	 * take it. Without it, their own live connections.
	 */
	takers?: (owner: string, repositoryId: string, documentId: string) => Promise<Connection[]>;
	/** Whether a connection may take work on a document now, as `takers` decides. */
	mayTake?: (connection: Connection, documentId: string) => Promise<boolean>;
	/** The GitHub name and noreply email of a person a launch token was issued for, when known. */
	identity?: (userId: string) => { name: string; email: string } | undefined;
	/**
	 * The checkout a connection's build of a document starts from: the plan source's commit when
	 * there is one, checked on GitHub (else `plan-source-unavailable`). Without it, only a checkout
	 * the connection said it has, at the plan source's commit when there is one.
	 */
	sourceFor?: (
		connection: Connection,
		documentId: string,
		plan?: PlanSource,
		requester?: string,
	) => Promise<Source>;
	/**
	 * One GitHub read of `owner/name` for a launch, with the App's reader: no machine holds a GitHub
	 * authorization of its own. Without it, nothing is read.
	 */
	launchRead?: <T>(
		owner: string,
		name: string,
		operation: (token: string) => Promise<T>,
	) => Promise<T | undefined>;
	/** Starts a Planner task-drafting turn when programmatic `build_plan` needs a current graph. */
	draftBuild?: DraftBuildStarter;
	/** Says in the document's Chat why a one-click Build its draft led to didn't start. */
	refusedNotice?: (channelId: string, text: string) => Promise<void>;
	/** Whether the document's Planner was asked to check `revision` after its ready plan changed. */
	planStateChecking?: (channelId: string, revision: number) => boolean;
	/** A member marked the plan draft or ready: Chat says so. */
	planStateMarked?: (channelId: string, state: PlanState, about: PlanStateMarked) => void;
	/**
	 * Build plan presses kept until their document's Planner runs: the snapshot shows the
	 * document's, and cancelling the one-click request cancels it.
	 */
	holds?: {
		view(channelId: string): Promise<HeldBuild | undefined>;
		cancel(channelId: string, login: string): Promise<"cancelled" | "built" | "none">;
	};
	/** The pool's line, which a build asked for on the pool waits in. */
	pool?: {
		asked(build: BuildRequest, documentId: string): Promise<number | undefined>;
		waiting(build: BuildRequest, documentId: string): Promise<void>;
		running(build: BuildRequest, documentId: string): Promise<void>;
		handBack(build: BuildRequest, documentId: string): Promise<ClassifiedReason | undefined>;
		admitNow?(): Promise<void>;
		endCopy(build: BuildRequest, documentId: string): Promise<boolean>;
		requeue(buildId: string): void;
		position(id: string): number | undefined;
		waitingForPlanner?(id: string): WaitingForPlanner | undefined;
	};
};
let planStateSchema = z.object({
	state: z.enum(["draft", "ready"]),
	revision: z.number().int().nonnegative(),
	reason: z.string().trim().min(1).max(PLAN_STATE_REASON_MAX).optional(),
	idempotencyKey: z.string().min(1).max(128).optional(),
}).strict();
let buildSchema = z.object({
	retryOf: z.string().uuid().optional(),
	planRevision: z.number().int().nonnegative(),
	graphVersion: z.number().int().positive(),
	graphRevision: z.number().int().positive(),
}).strict();

function json(value: unknown, status = 200) {
	return Response.json(value, {
		status,
		headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
	});
}

async function body<T>(request: Request, schema: z.ZodType<T>): Promise<T> {
	let reader = request.body?.getReader();
	if (!reader) throw new GitHubError("request body is required", 400);
	let size = 0;
	let chunks: Uint8Array[] = [];
	try {
		while (true) {
			let { done, value } = await reader.read();
			if (done || !value) break;
			size += value.byteLength;
			if (size > 8192) {
				await reader.cancel();
				throw new GitHubError("request too large", 413);
			}
			chunks.push(value);
		}
		return schema.parse(JSON.parse(Buffer.concat(chunks).toString("utf8")));
	} catch (error) {
		if (error instanceof GitHubError) throw error;
		throw new GitHubError("invalid request", 400);
	} finally {
		reader.releaseLock();
	}
}

/**
 * The state on GitHub of each of `urls` in the build's repository, read with the App's reader
 * (`launchRead`). A pull request whose state can't be read is left out: unknown.
 */
async function pullRequestStates(
	auth: HostedAuth,
	build: BuildRequest,
	urls: readonly string[],
	launchRead?: Options["launchRead"],
): Promise<ReadonlyMap<string, PullRequestState>> {
	let states = new Map<string, PullRequestState>();
	let github = auth.github as Partial<GitHubReferenceSource>;
	if (!github.pullRequest || !launchRead) return states;
	let [owner, name] = build.checkout.repository.split("/");
	let prefix = `https://github.com/${build.checkout.repository}/pull/`.toLowerCase();
	await Promise.all(urls.map(async url => {
		let number = Number(url.toLowerCase().startsWith(prefix) ? url.slice(prefix.length) : NaN);
		if (!owner || !name || !Number.isSafeInteger(number) || number <= 0) return;
		try {
			let read = (token: string) => github.pullRequest!(token, owner!, name!, number);
			let found = await launchRead(owner!, name!, read);
			if (found && "state" in found) states.set(url, found.state);
		} catch {
			// Unknown: the agent checks the pull request itself before it pushes.
		}
	}));
	return states;
}

/**
 * A browser build waits in the line every machine takes from, and runs on the machine that takes
 * it: one of the clicker's own, a pool machine, or someone else's whose owner can push there.
 */
export function registerImplementationRoutes(router: Router, auth: HostedAuth, options: Options) {
	let connector = implementationConnector(
		options.withPlan,
		options.connections,
		async id => {
			let channel = await auth.storage.channels.get(id);
			if (!channel) throw new Error("document is unavailable");
			return new URL(
				documentPath(channel.repositoryOwner, channel.repositoryName, channel.slug),
				auth.config.origin,
			).href;
		},
		async id => !!await auth.storage.channels.get(id),
		options.busy,
		{
			...options.resumeMs === undefined ? {} : { resumeMs: options.resumeMs },
			...options.mayTake ? { mayTake: options.mayTake } : {},
			...options.identity ? { identity: options.identity } : {},
			login: async id => (await auth.storage.users.get(id))?.login,
			earlierUrls: async id => {
				let channel = await auth.storage.channels.get(id);
				if (!channel || channel.parentChannelId) return [];
				return (await auth.storage.channels.earlierSlugs(id)).map(slug =>
					new URL(
						documentPath(channel.repositoryOwner, channel.repositoryName, slug),
						auth.config.origin,
					).href
				);
			},
			pullRequestStates: (build, urls) => pullRequestStates(auth, build, urls, options.launchRead),
			workflowEdits: repository =>
				!!auth.config.workflowRepositories?.has(repository.toLowerCase()),
			...options.pool ? { pool: options.pool } : {},
			archived: async id => !!(await auth.storage.channels.get(id))?.archivedAt,
			modelChoice: async id => {
				let stored = await auth.storage.plannerModelChoices.get(id);
				if (!stored || stored.model === undefined && stored.thinkingLevel === undefined) return;
				return {
					...(stored.model !== undefined ? { model: stored.model } : {}),
					...(stored.thinkingLevel !== undefined ? { thinkingLevel: stored.thinkingLevel } : {}),
				};
			},
		},
	);
	/** Now on the database's clock, which signing a person out everywhere is stamped on. */
	let storedNow = async () => auth.storage.now ? await auth.storage.now() : auth.clock();
	let starter = createBuildStarter({
		withPlan: options.withPlan,
		now: storedNow,
		signOutGeneration: userId => signOutGeneration(auth.storage, userId),
		connections: options.connections,
		connector,
		takers: options.takers,
		sourceFor: options.sourceFor,
		draftBuild: options.draftBuild,
		refusedNotice: options.refusedNotice,
		...options.pool ? { pool: options.pool } : {},
	});
	let safe = (handler: RouteHandler): RouteHandler => async (request, url, params) => {
		try {
			return await handler(request, url, params);
		} catch (error) {
			if (error instanceof MachineRefused) {
				return json({ error: error.code, message: error.message }, error.status);
			}
			if (error instanceof GitHubError) return json({ error: error.message }, error.status);
			if (error instanceof AdmissionDenied) return json({ error: error.message }, 403);
			if (storageUnavailable(error)) {
				return retryLater(json({ error: "storage is unavailable" }, 503));
			}
			console.error("chopin: implementation request failed", error);
			return json({ error: "implementation request failed" }, 500);
		}
	};
	/**
	 * The browser's signed-in person, the document and their access to its repository. With `timed`,
	 * also `asked`: now on the database's clock, read once the cookie is known and before the sign-in
	 * is handed over for the last time, for GitHub, so signing its person out everywhere from then on
	 * refuses what is asked.
	 */
	async function browser(request: Request, id: string, timed = false) {
		let session = await auth.sessions.authenticate(request);
		if (!session) throw new GitHubError("authentication required", 401);
		let asked = timed ? await storedNow() : undefined;
		let generation = timed ? await signOutGeneration(auth.storage, session.user.id) : undefined;
		let channel = await auth.storage.channels.get(id);
		if (!channel || channel.parentChannelId) throw new GitHubError("document not found", 404);
		let { value: repository } = await auth.sessions.use(
			session,
			token => auth.github.repositoryAccess(token, channel.repositoryOwner, channel.repositoryName),
		);
		if (!repository?.permissions.pull || repository.id !== channel.repositoryId) {
			throw new GitHubError("document not found", 404);
		}
		return { session, channel, repository, asked, generation };
	}
	router.on(
		"GET",
		"/api/channels/:id/implementation",
		safe(async (request, _url, { id }) => {
			let { session, channel } = await browser(request, id);
			connector.track(id);
			// Read before the plan lock; the experiment store has its own.
			let queued = await options.withPlan(id, async plan => plan.builds.at(-1));
			let pooled = queued?.state === "queued" && queued.connectionId === POOL_CHOICE
				? options.pool?.position(queued.id)
				: undefined;
			let planner = pooled !== undefined
				? options.pool?.waitingForPlanner?.(queued!.id)
				: undefined;
			let place = pooled !== undefined
				? { held: false, ahead: pooled - 1, holding: [] as string[] }
				: queued?.state === "queued"
				? options.connections.place(queued.connectionId, id)
				: undefined;
			let behind = place?.ahead !== undefined ? place : undefined;
			// Its title only when the other document is in this repository, which the viewer can read:
			// a machine also runs other repositories' builds.
			let only = behind?.holding.length === 1 ? behind.holding[0] : undefined;
			let holder = only ? await auth.storage.channels.get(only) : undefined;
			let aheadTitle = holder?.repositoryId === channel.repositoryId ? holder.title : undefined;
			let waiting = !!place?.held && !!await options.busy?.(queued!.connectionId);
			let held = await options.holds?.view(id);
			let current = await options.withPlan(id, plan =>
				exclusive(plan, async () => {
					let ready = await planningReadiness(plan, plan.revision);
					let planState = planStateView(
						plan.planState,
						plan.revision,
						!!options.planStateChecking?.(id, plan.revision),
					);
					let live = liveSnapshot(plan, session.user.id);
					let snapshot: ImplementationSnapshot = {
						revision: plan.persistence.revision,
						planRevision: plan.revision,
						graph: plan.graph?.versions.at(-1),
						build: plan.builds.findLast(build => {
							let graph = plan.graph?.versions.at(-1);
							return build.graphVersion === graph?.number && build.graphRevision === graph.revision;
						}),
						blockers: ready.blockers,
						buildInvestigations: ready.investigations,
						buildReady: ready.ok,
						...(waiting ? { waitingForPrototype: true as const } : {}),
						...(behind
							? {
								waitingForDocument: {
									...(aheadTitle ? { title: aheadTitle } : {}),
									ahead: behind.ahead!,
									// In the line it is on no machine yet, so nothing runs ahead of it there.
									...(pooled === undefined ? { running: behind.holding.length } : {}),
								},
							}
							: {}),
						...(planner ? { waitingForPlanner: planner } : {}),
						...(plan.buildRequested ? { buildRequested: { ...plan.buildRequested } } : {}),
						...(held ? { buildHeld: held } : {}),
						...(planState ? { planState } : {}),
						lifecycle: plan.graph
							? implementationLifecycle({
								graph: plan.graph,
								execution: plan.execution,
								lifecycle: plan.lifecycle,
							})
							: { execution: { state: "idle" }, history: [] },
						...(live ? { live } : {}),
					};
					// The builds the snapshot names, whose machines everyone who sees them may know.
					let named = [
						snapshot.build,
						live && plan.builds.findLast(build => build.kind === "rebuild"),
						live && plan.builds.find(build => build.id === live.buildId),
					].flatMap(build => build?.machineId ? [structuredClone(build)] : []);
					return { snapshot, named };
				}));
			// Read outside the plan lock; a missing user only loses the attribution.
			let login = current.snapshot.build
				&& (await auth.storage.users.get(current.snapshot.build.user))?.login;
			let builder = current.snapshot.live
				&& (await auth.storage.users.get(current.snapshot.live.user))?.login;
			let buildMachines: Record<string, BuildMachine> = {};
			// One waiting in the line runs on whichever machine takes it, on none yet.
			let pooledBuild = current.snapshot.build;
			if (pooledBuild?.connectionId === POOL_CHOICE && pooledBuild.state === "queued") {
				buildMachines[pooledBuild.id] = { label: POOL_LABEL, service: true, pool: true };
			}
			for (let build of current.named) {
				let machine = await auth.storage.machines.get(build.machineId!);
				if (!machine) continue;
				let pool = build.machineOwner === POOL_OWNER;
				buildMachines[build.id] = {
					label: machine.label,
					...(pool ? { pool: true as const } : {}),
					service: build.machineService === true,
					// Only the starter learns whether their own machine is online.
					...(build.user === session.user.id
						? { connected: options.connections.machine(machine.id).length > 0 }
						: {}),
				};
			}
			return json({
				...current.snapshot,
				...(login ? { startedBy: login } : {}),
				...(builder ? { builtBy: builder } : {}),
				...(Object.keys(buildMachines).length ? { buildMachines } : {}),
			});
		}),
	);
	router.on(
		"POST",
		"/api/channels/:id/implementation",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			// Asked for as of now on the database's clock, before the browser's sign-in is handed over
			// for the last time: signing its person out everywhere from then on refuses the build.
			let { session, channel, repository, asked, generation } = await browser(request, id, true);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			let input = await body(request, buildSchema);
			let result = await starter.queueExplicitBuild({
				documentId: id,
				repositoryId: channel.repositoryId,
				userId: session.user.id,
				approvedBy: session.user.login,
				...input,
				asked,
				...(generation === undefined ? {} : { signOutGeneration: generation }),
			});
			if (!result.ok) {
				if (result.machineRefused) {
					throw new MachineRefused(result.code, result.message, result.httpStatus);
				}
				throw new GitHubError(result.message, result.httpStatus);
			}
			return json(result.build);
		}),
	);
	// A member marks the plan a draft or ready to build, as on a pull request; ready is the override.
	router.on(
		"POST",
		"/api/channels/:id/plan-state",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			let { session, channel, repository } = await browser(request, id);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			let input = await body(request, planStateSchema);
			let login = session.user.login;
			let outcome = await options.withPlan(id, async plan => {
				await drain(plan);
				return exclusive(plan, async () => {
					let previous = plan.planState;
					let result = await applyPlanState(plan, {
						state: input.state,
						revision: input.revision,
						reason: input.reason
							?? (input.state === "ready"
								? `Marked ready by @${login}`
								: `Converted to draft by @${login}`),
						by: { kind: "member", id: session.user.id, login },
						key: input.idempotencyKey ?? `browser:${crypto.randomUUID()}`,
					});
					return result.kind === "recorded"
						? { ...result, previous, view: planStateView(result.state, plan.revision, false)! }
						: result;
				});
			});
			if (outcome.kind === "stale-revision" || outcome.kind === "revision-conflict") {
				return json({ error: outcome.kind, revision: outcome.revision }, 409);
			}
			if (outcome.kind === "building") {
				return json({ error: outcome.kind, message: PLAN_STATE_BUILDING }, 409);
			}
			if (outcome.kind !== "recorded") throw new GitHubError("plan state was not recorded", 409);
			if (outcome.changed) {
				options.planStateMarked?.(id, outcome.state, {
					...(outcome.previous ? { previous: outcome.previous } : {}),
					typed: input.reason !== undefined,
				});
			}
			return json({ planState: outcome.view });
		}),
	);
	// Build the edits since the last build onto its pull requests, on the presser's own agent.
	router.on(
		"POST",
		"/api/channels/:id/implementation/rebuild",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			// As a build's: asked for before the browser's sign-in is handed over for the last time.
			let { session, channel, repository, asked, generation } = await browser(request, id, true);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			let result = await starter.queueExplicitRebuild({
				documentId: id,
				repositoryId: channel.repositoryId,
				userId: session.user.id,
				asked,
				...(generation === undefined ? {} : { signOutGeneration: generation }),
			});
			if (!result.ok) {
				if (result.machineRefused) {
					throw new MachineRefused(result.code, result.message, result.httpStatus);
				}
				throw new GitHubError(result.message, result.httpStatus);
			}
			return json(result.build);
		}),
	);
	router.on(
		"POST",
		"/api/channels/:id/implementation/stop",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			let { session, channel, repository } = await browser(request, id);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			let input = await body(request, z.object({ id: z.string().uuid() }).strict());
			await options.withPlan(id, async plan => {
				let build = plan.builds.at(-1);
				if (build?.id !== input.id) throw new GitHubError("build has changed", 409);
				if (build.user !== session.user.id) {
					throw new GitHubError("only the build owner can stop it", 403);
				}
				if (build.state === "failed" || build.state === "stopped") {
					if (build.stoppedAtRevision !== undefined) return;
					throw new GitHubError("build has already ended", 409);
				}
				try {
					// A human interruption must not publish unfinished work as a delivered live build.
					await reportBuild(plan, runner(build), build.connectionId, build.id, {
						state: "failed",
						error: STOPPED_IN_CHOPIN,
						stoppedBy: session.user.login,
					});
					options.connections.release(id, build.machineId);
				} catch (error) {
					if (
						error instanceof Error && [
							"build is unavailable",
							"build report is out of order",
						].includes(error.message)
					) throw new GitHubError("build has changed", 409);
					throw error;
				}
			});
			return json({ accepted: true });
		}),
	);
	router.on(
		"DELETE",
		"/api/channels/:id/implementation/request",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			let { session, channel, repository } = await browser(request, id);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			// A press kept until the Planner runs is cancelled too, and Chat says who cancelled it; one
			// whose build already started isn't, and says so.
			let held = await options.holds?.cancel(id, session.user.login);
			if (held === "built") {
				return json({ error: "The build already started. Stop it in Build instead." }, 409);
			}
			await options.withPlan(id, async plan => requestBuild(plan, undefined));
			return json({ accepted: true });
		}),
	);
	router.on(
		"POST",
		"/api/channels/:id/implementation/revise",
		safe(async (request, _url, { id }) => {
			if (!ownOrigin(auth.config, request.headers.get("origin"))) {
				throw new GitHubError("origin is not allowed", 403);
			}
			let { channel, repository } = await browser(request, id);
			if (!repository.permissions.push && !repository.permissions.admin || channel.archivedAt) {
				throw new GitHubError("repository write access is required", 403);
			}
			let input = await body(
				request,
				z.object({
					buildId: z.string().uuid(),
					reason: z.string().trim().min(1).max(2000),
				}).strict(),
			);
			return options.withPlan(id, async plan => {
				let build = plan.builds.at(-1);
				if (!build || build.id !== input.buildId || !["stopped", "failed"].includes(build.state)) {
					throw new GitHubError("stop the local agent before returning the plan for changes", 409);
				}
				// A run ends with its build (see releaseEndedRun), so it is usually returned already.
				if (plan.execution?.id !== build.id) {
					if (plan.lifecycle.history.some(item => item.run.id === build.id)) {
						return json({ accepted: true });
					}
					throw new GitHubError("implementation is not awaiting changes", 409);
				}
				let result = await reportImplementationLifecycle(plan, {
					kind: "request_revision",
					runId: build.id,
					idempotencyKey: `browser-review:${build.id}`,
					reason: input.reason,
				});
				if (result.kind === "refused") throw new GitHubError(result.reason, 409);
				return json({ accepted: true });
			});
		}),
	);
	return { ...connector, startPlanBuild: starter.startPlanBuild, waiting: starter.waiting };
}
