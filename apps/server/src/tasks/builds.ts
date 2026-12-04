import { z } from "zod";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import { POOL_OWNER } from "../experiments/connections";
import { activityText } from "@chopin/protocol/activity";
import { classifyIncoming } from "../incoming-reasons";
import { BUILD_REASONS } from "./build-reasons";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import { changedBlocks } from "./changes";
import { approveGraph, validate } from "./graphs";
import { unapprovedContext } from "./open-decisions";
import { planningReadiness } from "./plan-graphs";
import {
	claimEligibility,
	historyFor,
	implementationLifecycle,
	progressFor,
	resumeLiveRun,
	transition,
} from "./lifecycle";
import { announceImplementation } from "./notifications";
import { planSourceFor, planSourceSchema } from "./plan-source";
import { endedReason } from "./build-ending";
import { drain, exclusive, persistExclusive, source } from "../plan/service";
import { broadcast } from "../wire";
import type { Plan } from "../plan/service";
import { checkoutOf, serves } from "../experiments/connections";
import type { Connection } from "../experiments/connections";
import type { Lifecycle, LifecycleState, ProgressEvent } from "./lifecycle";
import type { Graph, Run } from "./graphs";
import type {
	BuildRequest,
	CheckoutContext,
	LiveRebuild,
	LiveSnapshot,
	PlanSource,
} from "@chopin/protocol/implementation";

/**
 * How long a build stays claimable before it must be claimed again: a queued build its machine
 * hasn't taken, or renewed while a prototype finishes there first.
 */
export const BUILD_CLAIM_MS = 90_000;

export let checkoutSchema = z.object({
	repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
	branch: z.string().min(1).max(255).optional(),
	commit: z.string().regex(/^[a-f0-9]{40}$/),
}).strict();
let buildSchema = z.object({
	id: z.string().uuid(),
	retryOf: z.string().uuid().optional(),
	user: z.string().min(1).max(128),
	machineOwner: z.string().min(1).max(128).optional(),
	connectionId: z.string().min(1).max(128),
	/** The paired machine it runs on; builds stored before machines were recorded have none. */
	machineId: z.string().min(1).max(128).optional(),
	/** That machine's connection ran as a background service. */
	machineService: z.literal(true).optional(),
	repositoryId: z.string().min(1).max(128),
	checkout: checkoutSchema,
	planSource: planSourceSchema.optional(),
	planRevision: z.number().int().nonnegative(),
	graphVersion: z.number().int().positive(),
	graphRevision: z.number().int().positive(),
	createdAt: z.string().datetime(),
	finishedAt: z.string().datetime().optional(),
	expiresAt: z.number().int().nonnegative(),
	state: z.enum(["queued", "starting", "running", "stopped", "failed"]),
	session: z.string().min(1).max(128).optional(),
	/**
	 * Kept as it is only where it is exactly a reason Chopin writes on a build (`BUILD_REASONS`) or a
	 * connector's: a build saved before Chopin checked what it kept may hold an agent's words.
	 */
	error: z.string().max(2000).transform(text =>
		classifyIncoming(text, { from: "builds", known: BUILD_REASONS })
	).optional(),
	retryAt: z.number().int().positive().optional(),
	stoppedAtRevision: z.number().int().nonnegative().optional(),
	/** The login of the person who pressed Stop in Chopin. */
	stoppedBy: z.string().min(1).max(128).optional(),
	activity: z.object({
		text: z.string().min(1).max(2000),
		at: z.string().datetime(),
	}).strict().optional(),
	reportKey: z.string().uuid().optional(),
	resumable: z.literal(true).optional(),
	kind: z.literal("rebuild").optional(),
	baseRevision: z.number().int().nonnegative().optional(),
	targetRevision: z.number().int().nonnegative().optional(),
}).strict().refine(
	build =>
		build.kind === "rebuild"
			? build.baseRevision !== undefined && build.targetRevision !== undefined
				&& build.baseRevision <= build.targetRevision
			: build.baseRevision === undefined && build.targetRevision === undefined,
	"invalid rebuild revisions",
);

/** Whose connection runs a build: its requester's, or the owner's of the machine the line gave it. */
export function runner(build: Pick<BuildRequest, "user" | "machineOwner">): string {
	return build.machineOwner ?? build.user;
}

/** Whether a build closes document editing. A rebuild works from a sealed delta instead. */
export function locksEditing(build: { state: string; kind?: string }): boolean {
	return build.kind !== "rebuild" && ["queued", "starting", "running"].includes(build.state);
}

/**
 * The run a build's agent claimed ends with that build. Once the build has failed or stopped, its
 * agent can no longer report on the run, so a run left claimed would keep the graph locked and the
 * document read-only with nothing left to release them. It is returned for changes instead.
 */
export function releaseEndedRun(
	state: LifecycleState,
	builds: readonly BuildRequest[],
): LifecycleState {
	let run = state.execution;
	let build = run && builds.find(item => item.id === run.id);
	if (!run || !build || build.kind === "rebuild" || !["failed", "stopped"].includes(build.state)) {
		return state;
	}
	let result = transition(state, {
		kind: "request_revision",
		runId: run.id,
		reason: endedReason(state, build),
		idempotencyKey: `${run.id}:ended`,
	});
	return result.kind === "accepted" ? result.state : state;
}

export function restoreBuilds(value: unknown, repositoryId?: string): BuildRequest[] {
	if (value === undefined) return [];
	let builds = z.array(buildSchema).max(100).parse(value);
	if (
		new Set(builds.map(build => build.id)).size !== builds.length
		|| repositoryId && builds.some(build => build.repositoryId !== repositoryId)
	) {
		throw new Error("invalid implementation builds");
	}
	return builds;
}

let closedPullRequestSchema = z.object({
	url: z.string().url(),
	state: z.enum(["closed", "merged"]),
	at: z.string().datetime(),
}).strict();

/** A live pull request's state on GitHub, when Chopin could read it. */
export type PullRequestState = "open" | "closed" | "merged";

let liveSchema = z.object({
	buildId: z.string().uuid(),
	user: z.string().min(1).max(128),
	repositoryId: z.string().min(1).max(128),
	checkout: checkoutSchema,
	baseRevision: z.number().int().nonnegative(),
	baseSource: z.string(),
	/**
	 * Empty only when a first build stopped on a blocker before opening any pull request, or every
	 * task it completed needed no change.
	 */
	pullRequests: z.array(z.string().url()).max(100),
	/** Commits rebuilds landed on the live pull requests, newest last. */
	commits: z.array(
		z.object({
			pullRequest: z.string().url(),
			sha: z.string().regex(/^[a-f0-9]{7,40}$/),
			message: z.string().min(1).max(500),
			revision: z.number().int().nonnegative(),
			at: z.string().datetime(),
		}).strict(),
	).max(200).optional(),
	/** Tasks a first build stopped short of; the next rebuild finishes them. */
	outstanding: z.array(z.string().min(1).max(128)).min(1).max(100).optional(),
	/**
	 * Syncs that needed no code, newest last, so they still leave a trace: a rebuild that landed
	 * without a commit or task, or a declined gate check under a fresh id.
	 */
	noChange: z.array(
		z.object({
			buildId: z.string().uuid(),
			revision: z.number().int().nonnegative(),
			summary: z.string().min(1).max(2000),
			at: z.string().datetime(),
		}).strict(),
	).max(50).optional(),
	/**
	 * Pull requests a person closed or merged on GitHub, which builds never push to again. Each left
	 * `pullRequests` when the rebuild that found it closed landed; its commits keep their place.
	 */
	closedPullRequests: z.array(closedPullRequestSchema).max(100).optional(),
	/** The source a queued rebuild targets, sealed so later edits join the next delta. */
	target: z.object({
		buildId: z.string().uuid(),
		revision: z.number().int().nonnegative(),
		source: z.string(),
		/** The live pull requests this rebuild found closed or merged when its agent read it. */
		closed: z.array(closedPullRequestSchema).max(100).optional(),
	}).strict().optional(),
}).strict();

/** The built source a living document compares later edits against. */
export type LiveBuild = z.infer<typeof liveSchema>;

/**
 * Restore a live record only when it names a finished build of this document: a live run, or a
 * manual run that delivered (its verification passed), never one returned for changes.
 */
export function restoreLive(
	value: unknown,
	builds: BuildRequest[],
	lifecycle: Lifecycle | undefined,
	graph: Graph | undefined,
	revision: number,
): LiveBuild {
	let live = liveSchema.parse(value);
	let build = builds.find(item => item.id === live.buildId);
	let history = lifecycle?.history ?? [];
	let delivered = () => {
		if (!graph || !lifecycle) return false;
		let outcome = historyFor(graph, lifecycle).find(item => item.run.id === live.buildId)?.outcome;
		return outcome?.kind === "implemented" || outcome?.kind === "delivered";
	};
	if (
		!build || build.user !== live.user || build.repositoryId !== live.repositoryId
		|| build.checkout.repository !== live.checkout.repository
		|| build.checkout.branch !== live.checkout.branch
		|| build.checkout.commit !== live.checkout.commit
		|| !history.some(item => item.run.id === live.buildId && item.live) && !delivered()
		|| live.baseRevision > revision
		|| new Set(live.pullRequests).size !== live.pullRequests.length
		|| live.commits?.some(commit =>
			!live.pullRequests.includes(commit.pullRequest)
			&& !live.closedPullRequests?.some(item => item.url === commit.pullRequest)
		)
		|| live.target && (
				live.target.revision > revision || live.target.revision < live.baseRevision
				|| !builds.some(item => item.id === live.target!.buildId && item.kind === "rebuild")
			)
	) {
		throw new Error("invalid live build");
	}
	return live;
}

type BuildInput = {
	retryOf?: string;
	planRevision: number;
	graphVersion: number;
	graphRevision: number;
	user: string;
	machineOwner?: string;
	connectionId: string;
	/** None while it waits in the pool's line for a pool machine. */
	machineId?: string;
	machineService?: true;
	repositoryId: string;
	checkout: CheckoutContext;
	/** The plan source `checkout` starts from, as it was when the build was asked for. */
	planSource?: PlanSource;
	/** Approval provenance recorded on the graph version when transitioning draft -> approved. */
	approvedBy?: string;
	operationKey?: string;
	/** When set, requires `plan.buildRequested?.by === requireBuildRequestedBy` atomically. */
	requireBuildRequestedBy?: string;
};

export async function queueBuild(plan: Plan, input: BuildInput): Promise<BuildRequest> {
	let { approvedBy, operationKey, requireBuildRequestedBy, ...buildFields } = input;
	let claiming = plan.claiming;
	plan.claiming = true;
	try {
		await drain(plan);
		return await exclusive(plan, async () => {
			if (
				requireBuildRequestedBy !== undefined
				&& plan.buildRequested?.by !== requireBuildRequestedBy
			) {
				throw new Error("build request was cancelled");
			}
			let version = plan.graph?.versions.at(-1);
			if (
				!version || buildFields.planRevision !== plan.revision
				|| version.planRevision !== buildFields.planRevision
				|| version.number !== buildFields.graphVersion
				|| version.revision !== buildFields.graphRevision
			) throw new Error("reviewed graph has changed");
			// A source recorded for the revision while the press was checked comes in a new press.
			let recorded = planSourceFor(plan.planSources, buildFields.planRevision);
			if (
				recorded?.revision !== buildFields.planSource?.revision
				|| recorded?.commit !== buildFields.planSource?.commit
				|| recorded?.branch !== buildFields.planSource?.branch
			) throw new Error("plan source has changed");
			let existing = plan.builds.at(-1);
			if (
				existing && existing.graphVersion === buildFields.graphVersion
				&& existing.graphRevision === buildFields.graphRevision
				&& existing.planRevision === buildFields.planRevision
			) {
				// Asked for again in the line: the same, wherever the line has placed it since.
				let line = buildFields.connectionId === POOL_CHOICE;
				let sameOwnerAndCheckout = existing.user === buildFields.user
					&& (line || existing.machineOwner === buildFields.machineOwner
							&& existing.connectionId === buildFields.connectionId)
					&& existing.repositoryId === buildFields.repositoryId
					&& existing.checkout.repository === buildFields.checkout.repository
					&& existing.checkout.commit === buildFields.checkout.commit
					&& existing.checkout.branch === buildFields.checkout.branch;
				if (sameOwnerAndCheckout && existing.retryOf === buildFields.retryOf) {
					return structuredClone(existing);
				}
				if (
					buildFields.retryOf !== existing.id || !["failed", "stopped"].includes(existing.state)
				) {
					throw new Error("review the existing build before retrying");
				}
			} else if (buildFields.retryOf) {
				throw new Error("reviewed build has changed");
			}
			if (
				plan.execution
				|| plan.builds.some(build => ["queued", "starting", "running"].includes(build.state))
			) throw new Error("implementation is already active");
			let ready = await planningReadiness(plan, buildFields.planRevision);
			if (!ready.ok) throw new Error(ready.blockers.join(", "));
			let id = crypto.randomUUID();
			let eligibility = claimEligibility(plan.lifecycle, version, id);
			if (!eligibility.ok) throw new Error(eligibility.reason);
			let result = version.state === "approved"
				? { ok: true as const, value: structuredClone(plan.graph!) }
				: approveGraph({
					graph: plan.graph,
					revision: plan.revision,
					...(approvedBy ? { approvedBy } : {}),
					...(operationKey ? { operationKey } : {}),
				});
			if (!result.ok) throw new Error(result.reason);
			let build: BuildRequest = buildSchema.parse({
				...buildFields,
				id,
				createdAt: new Date().toISOString(),
				expiresAt: Date.now() + BUILD_CLAIM_MS,
				state: "queued",
			});
			if (plan.builds.length >= 100) throw new Error("build history is full");
			let previous = { graph: plan.graph, builds: plan.builds };
			plan.graph = result.value;
			plan.builds = [...plan.builds, build];
			try {
				await persistExclusive(plan, true);
			} catch (error) {
				Object.assign(plan, previous);
				throw error;
			}
			plan.buildRequested = undefined;
			announceImplementation(plan);
			return structuredClone(build);
		});
	} finally {
		plan.claiming = claiming;
	}
}

export type RebuildConnections = {
	get: (id: string) => Connection | undefined;
	list: (repositoryId: string, owner?: string) => Connection[];
	/**
	 * Give a connection the document's build, asked for by `user`: it holds a slot on its machine or
	 * waits for one. A rebuild is new, never one that `existed`.
	 */
	take: (
		connectionId: string,
		documentId: string,
		at: number,
		existed: false,
		user: string,
	) => unknown;
	/** Whether a connection's machine has a slot for another build. */
	room: (connectionId: string) => boolean;
	holding: (connectionId: string, documentId: string) => boolean;
	/** The live connection a machine's connector polls on now. */
	newest?: (machineId: string) => Connection | undefined;
	/** Whether the connection takes `person`'s rebuild now: theirs, and not draining. */
	allows?: (connection: Connection, person: string) => boolean;
};

export type RebuildResult =
	| { kind: "queued"; build: BuildRequest }
	| { kind: "busy" }
	| { kind: "unchanged" }
	| { kind: "unavailable" }
	/** A person's Build waits, like Build plan, for accepted comments and required investigations. */
	| { kind: "blocked"; blockers: string[] };

/** Whether any build or claim is in flight, including rebuilds that leave editing open. */
export function buildActive(plan: Plan): boolean {
	return plan.claiming || !!plan.execution
		|| plan.builds.some(build => ["queued", "starting", "running"].includes(build.state));
}

/** Stop cancels existing automatic work; a later document edit can start new work. */
export function stoppedForRevision(plan: Plan, revision = plan.revision): boolean {
	let stoppedAt = plan.builds.at(-1)?.stoppedAtRevision;
	return stoppedAt !== undefined && revision <= stoppedAt;
}

/**
 * Queue a rebuild of a built document's edits onto its pull requests.
 *
 * Under LIVE_BUILD the live build's user keeps ownership; its original connection is preferred,
 * and another of the same user's connections for this repository stands in once that one has gone.
 * A person who presses Build instead (`by`) builds the edits on their own connection; a rebuild,
 * pushed onto the pull requests its builder's connection opened, never leaves its owner's
 * machines. Automatic work takes only a machine with a slot free; a pressed rebuild prefers one, and
 * otherwise waits for a slot on the first machine that may take it.
 */
/** The checkout a connection says it has of a repository, else `fallback`. */
function checkoutFor(
	connection: Connection,
	repositoryId: string,
	fallback: BuildRequest["checkout"],
): BuildRequest["checkout"] {
	let source = checkoutOf(connection, repositoryId);
	if (!source) return structuredClone(fallback);
	return {
		repository: source.repository,
		commit: source.commit,
		...(source.branch ? { branch: source.branch } : {}),
	};
}

export async function queueRebuild(
	plan: Plan,
	connections: RebuildConnections,
	options: {
		/** An automatic rebuild runs only on a connection whose owner opted in when pairing it. */
		automatic?: boolean;
		/** Who pressed Build; a pressed rebuild runs on the agent of the machine they chose. */
		by?: string;
	} = {},
): Promise<RebuildResult> {
	await drain(plan);
	return exclusive(plan, async () => {
		let live = plan.live;
		if (!live) return { kind: "unavailable" };
		if (options.automatic && stoppedForRevision(plan)) return { kind: "unavailable" };
		if (buildActive(plan)) return { kind: "busy" };
		if (source(plan) === live.baseSource) return { kind: "unchanged" };
		{
			let ready = await planningReadiness(plan, plan.revision);
			if (!ready.ok) return { kind: "blocked", blockers: ready.blockers };
		}
		let owner = options.by ?? live.user;
		let original = plan.builds.find(build => build.id === live.buildId);
		// A rebuild runs only on its person's own machines, as anything Chopin starts by itself must.
		let usable = (connection: Connection | undefined): connection is Connection =>
			!!connection && connection.owner === owner
			&& (connections.allows?.(connection, owner) ?? true)
			&& serves(connection, live.repositoryId)
			&& (!options.automatic || connection.autoRun === true);
		let free = (connection: Connection) =>
			connections.room(connection.id) || connections.holding(connection.id, plan.id);
		// The connection each machine's connector polls on now, which is the one that claims work.
		let current = (connection: Connection | undefined) => {
			let newest = connection && connections.newest?.(connection.machineId);
			return newest && serves(newest, live.repositoryId) ? newest : connection;
		};
		// The machine the first build ran on first, whichever of its connections is live now.
		let first = original?.machineId && connections.newest?.(original.machineId);
		let order = [
			original && connections.get(original.connectionId),
			first && serves(first, live.repositoryId) ? first : undefined,
			...connections.list(live.repositoryId, owner),
		].map(current).filter(usable);
		let connection = order.find(free) ?? (options.automatic ? undefined : order[0]);
		if (!original || !connection) return { kind: "unavailable" };
		// The history keeps at most 100 builds. Rebuilds that already ended give way, oldest first, so
		// a long-lived document never stops rebuilding; the first build and active ones stay.
		let history = plan.builds;
		let excess = history.length - 99;
		if (excess > 0) {
			history = history.filter(item => {
				if (
					excess <= 0 || item.kind !== "rebuild" || item.id === live.buildId
					|| item.state !== "stopped" && item.state !== "failed"
				) return true;
				excess--;
				return false;
			});
		}
		if (history.length >= 100) {
			console.warn(`chopin: living document ${plan.id} cannot rebuild - build history is full`);
			return { kind: "unavailable" };
		}
		// A rebuild keeps its machine's base unless the Planner pushed the plan's files for a
		// revision since the one last built, which this rebuild's press approves.
		let newer = planSourceFor(plan.planSources, plan.revision);
		if (newer && newer.revision <= live.baseRevision) newer = undefined;
		let build: BuildRequest = buildSchema.parse({
			id: crypto.randomUUID(),
			kind: "rebuild",
			user: owner,
			...(connection.owner !== owner ? { machineOwner: connection.owner } : {}),
			connectionId: connection.id,
			machineId: connection.machineId,
			...(connection.about?.service ? { machineService: true } : {}),
			repositoryId: live.repositoryId,
			// A machine without a checkout of the repository rebuilds from the first build's, and so
			// does a teammate's rebuild there, which never starts from its owner's own checkout.
			checkout: newer
				? { repository: original.checkout.repository, branch: newer.branch, commit: newer.commit }
				: connection.owner === owner
				? checkoutFor(connection, live.repositoryId, original.checkout)
				: structuredClone(original.checkout),
			...(newer ? { planSource: newer } : {}),
			planRevision: plan.revision,
			baseRevision: live.baseRevision,
			targetRevision: plan.revision,
			graphVersion: original.graphVersion,
			graphRevision: original.graphRevision,
			createdAt: new Date().toISOString(),
			expiresAt: Date.now() + BUILD_CLAIM_MS,
			state: "queued",
		});
		let previous = { builds: plan.builds, live };
		plan.builds = [...history, build];
		plan.live = {
			...live,
			target: { buildId: build.id, revision: plan.revision, source: source(plan) },
		};
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			Object.assign(plan, previous);
			throw error;
		}
		connections.take(connection.id, plan.id, Date.parse(build.createdAt), false, owner);
		announceImplementation(plan);
		return { kind: "queued", build: structuredClone(build) };
	});
}

/**
 * Record that an edit needed no code: the live base advances to the checked source with a
 * no-change entry, so the document reads as in sync without a rebuild.
 */
export async function settleLive(
	plan: Plan,
	checked: { baseSource: string; revision: number; source: string; summary: string },
): Promise<boolean> {
	await drain(plan);
	return exclusive(plan, async () => {
		let live = plan.live;
		if (
			!live || live.baseSource !== checked.baseSource || live.outstanding?.length
			|| buildActive(plan) || checked.revision > plan.revision
			|| stoppedForRevision(plan, checked.revision)
		) return false;
		let previous = live;
		plan.live = {
			...live,
			baseRevision: checked.revision,
			baseSource: checked.source,
			noChange: [
				...(live.noChange ?? []),
				{
					buildId: crypto.randomUUID(),
					revision: checked.revision,
					summary: checked.summary,
					at: new Date().toISOString(),
				},
			].slice(-50),
		};
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.live = previous;
			throw error;
		}
		announceImplementation(plan);
		return true;
	});
}

/** Remember a one-click Build plan until its build starts, or forget it when cancelled. */
export function requestBuild(plan: Plan, by: string | undefined): void {
	let next = by === undefined ? undefined : { by, revision: plan.revision };
	if (!next && !plan.buildRequested) return;
	plan.buildRequested = next;
	announceImplementation(plan);
}

/** Keep a queued build claimable while its connection finishes a prototype first. */
export function renewQueued(plan: Plan, id: string): Promise<void> {
	return exclusive(plan, async () => {
		let build = plan.builds.at(-1);
		if (build?.id !== id || build.state !== "queued") return;
		let previous = plan.builds;
		plan.builds = [...previous.slice(0, -1), { ...build, expiresAt: Date.now() + BUILD_CLAIM_MS }];
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.builds = previous;
			throw error;
		}
	});
}

/**
 * Persist pickup before the companion receives permission to spawn a process. `user` owns the
 * connection that picks it up: the build's requester, or the owner of the machine the line gave it.
 */
export function pickBuild(
	plan: Plan,
	user: string,
	connectionId: string,
	/** Its run credential outlives a restart and its connector names the document as it reports. */
	resumable = false,
): Promise<BuildRequest | undefined> {
	return exclusive(plan, async () => {
		let build = plan.builds.at(-1);
		if (
			!build || runner(build) !== user || build.connectionId !== connectionId
			|| build.state !== "queued"
		) {
			return;
		}
		let previous = plan.builds;
		let next: BuildRequest = {
			...build,
			state: "starting",
			expiresAt: Date.now() + 60_000,
			...(resumable ? { resumable: true as const } : {}),
		};
		plan.builds = [...previous.slice(0, -1), next];
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.builds = previous;
			throw error;
		}
		announceImplementation(plan);
		return structuredClone(next);
	});
}

/**
 * Hand a running build to a newer connection of the machine it runs on, as when the connector
 * registers again after a dropped request; the run itself carries on.
 */
export function rebindBuild(
	plan: Plan,
	id: string,
	from: string,
	to: string,
): Promise<boolean> {
	return exclusive(plan, async () => {
		let build = plan.builds.at(-1);
		if (!build || build.id !== id || build.connectionId !== from) return false;
		let previous = plan.builds;
		// A build its machine carries on with after a restart may have gone longer than a heartbeat.
		plan.builds = [...previous.slice(0, -1), {
			...build,
			connectionId: to,
			expiresAt: Math.max(build.expiresAt, Date.now() + 60_000),
		}];
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.builds = previous;
			throw error;
		}
		announceImplementation(plan);
		return true;
	});
}

/**
 * Move a queued build, not claimed yet, between the pool and one of its machines: to the
 * connection of the pool machine that admitted it, or back to the pool (`POOL_CHOICE`, with no
 * machine) when that machine was lost before claiming it. False when the build isn't queued on
 * `from` any more.
 */
export function placeBuild(
	plan: Plan,
	id: string,
	from: string,
	to: { connectionId: string; machineId?: string; machineOwner?: string },
): Promise<boolean> {
	return exclusive(plan, async () => {
		let build = plan.builds.at(-1);
		if (!build || build.id !== id || build.connectionId !== from || build.state !== "queued") {
			return false;
		}
		let previous = plan.builds;
		let { machineId: _machine, machineOwner: _owner, ...rest } = build;
		// Back in the line, it is the pool's until a machine takes it; on a machine, whose machine
		// it is when that isn't its requester's own.
		let owner = to.connectionId === POOL_CHOICE ? POOL_OWNER : to.machineOwner;
		plan.builds = [...previous.slice(0, -1), {
			...rest,
			connectionId: to.connectionId,
			...(to.machineId ? { machineId: to.machineId } : {}),
			...(owner ? { machineOwner: owner } : {}),
			expiresAt: Date.now() + BUILD_CLAIM_MS,
		}];
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.builds = previous;
			throw error;
		}
		announceImplementation(plan);
		return true;
	});
}

/**
 * Put a build its machine claimed on `from` but had no room to start back in line, as if never
 * claimed: on the pool (`POOL_CHOICE`, with no machine) or on the same connection. False when it
 * isn't starting there any more.
 */
export function unclaimBuild(plan: Plan, id: string, from: string, to: string): Promise<boolean> {
	return exclusive(plan, async () => {
		let build = plan.builds.at(-1);
		if (!build || build.id !== id || build.connectionId !== from || build.state !== "starting") {
			return false;
		}
		let previous = plan.builds;
		let { machineId, resumable: _resumable, machineOwner, ...rest } = build;
		let owner = to === POOL_CHOICE ? POOL_OWNER : machineOwner;
		plan.builds = [...previous.slice(0, -1), {
			...rest,
			state: "queued",
			connectionId: to,
			...(to === from && machineId ? { machineId } : {}),
			...(owner ? { machineOwner: owner } : {}),
			expiresAt: Date.now() + BUILD_CLAIM_MS,
		}];
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			plan.builds = previous;
			throw error;
		}
		announceImplementation(plan);
		return true;
	});
}

/** `user` owns the connection that reports it, as for pickBuild(). */
export function reportBuild(
	plan: Plan,
	user: string,
	connectionId: string,
	id: string,
	report: {
		state: "starting" | "running" | "stopped" | "failed";
		session?: string;
		error?: ClassifiedReason;
		/** A failed build's: when its agent's model provider's wait ends. */
		retryAt?: number;
		expiresAt?: number;
		reportKey?: string;
		progress?: string;
		/** A person pressed Stop in Chopin: their login. */
		stoppedBy?: string;
	},
): Promise<void> {
	return exclusive(plan, async () => {
		let current = plan.builds.at(-1);
		if (
			!current || current.id !== id || runner(current) !== user
			|| current.connectionId !== connectionId
		) {
			throw new Error("build is unavailable");
		}
		if (
			current.state === "queued" && report.state !== "failed"
			|| (current.state === "failed" || current.state === "stopped")
				&& JSON.stringify({ ...current, ...report }) !== JSON.stringify(current)
		) {
			throw new Error("build report is out of order");
		}
		let { progress: reported, ...fields } = report;
		// Whatever a connector sends, the progress line never shows a raw command or a credential.
		let progress = reported === undefined ? undefined : activityText(reported);
		let next = buildSchema.parse({
			...current,
			...fields,
			...(report.stoppedBy ? { stoppedAtRevision: plan.revision } : {}),
			// A build's age is counted from when it finished, not from when it was asked for.
			...(current.state !== report.state
					&& (report.state === "stopped" || report.state === "failed")
				? { finishedAt: new Date().toISOString() }
				: {}),
			...(progress && progress !== current.activity?.text
				? { activity: { text: progress, at: new Date().toISOString() } }
				: {}),
			// A key names the connector report that set the state; any other change of state drops it.
			reportKey: report.state === current.state
				? report.reportKey ?? current.reportKey
				: report.reportKey,
		});
		let previous = {
			builds: plan.builds,
			graph: plan.graph,
			execution: plan.execution,
			lifecycle: plan.lifecycle,
			live: plan.live,
		};
		plan.builds = [...previous.builds.slice(0, -1), next];
		// Only the agent's own stop goes live. A failure (a sweep, an expiry, a lost connection or the
		// agent's error) may have cut a task short mid-change, so it waits for a person's Retry.
		if (current.state !== next.state && next.state === "stopped") liveFromStopped(plan, next);
		if (plan.graph && plan.execution?.id === next.id) {
			let released = releaseEndedRun({
				graph: plan.graph,
				execution: plan.execution,
				lifecycle: plan.lifecycle,
			}, plan.builds);
			plan.graph = released.graph;
			plan.execution = released.execution;
			plan.lifecycle = released.lifecycle;
		}
		try {
			await persistExclusive(plan, true);
		} catch (error) {
			Object.assign(plan, previous);
			throw error;
		}
		if (
			current.state !== next.state || current.session !== next.session
			|| current.error !== next.error
			|| current.activity?.text !== next.activity?.text
		) announceImplementation(plan);
		if (current.state !== next.state && (next.state === "stopped" || next.state === "failed")) {
			plan.persistence.onBuildStopped?.(plan.id);
		}
	});
}

/**
 * A first live build that stops short of its last task still goes live from what it delivered, so
 * later edits resume its outstanding tasks through a rebuild. It needs at least one pull request.
 */
function liveFromStopped(plan: Plan, build: BuildRequest): void {
	let run = plan.execution;
	if (
		!plan.persistence.liveBuild || plan.live || build.kind === "rebuild" || !plan.graph
		|| run?.id !== build.id
	) return;
	let progress = progressFor(plan.graph, plan.lifecycle, run);
	if (!progress) return;
	let pullRequests = [
		...new Set(
			progress.tasks.flatMap(task =>
				task.state !== "queued" && task.pullRequest ? [task.pullRequest.url] : []
			),
		),
	];
	let outstanding = progress.tasks.flatMap(task => task.state === "completed" ? [] : [task.id]);
	// With no pull request yet, only a blocker makes it live, so an edit that answers it retries.
	if (
		outstanding.length === 0
		|| pullRequests.length === 0 && !progress.tasks.some(task => task.state === "blocked")
	) return;
	let result = transition({
		graph: plan.graph,
		execution: run,
		lifecycle: plan.lifecycle,
	}, {
		kind: "request_revision",
		runId: run.id,
		reason: "The build stopped with outstanding tasks. Later edits resume them.",
		idempotencyKey: `${run.id}:live-stop`,
	});
	if (result.kind !== "accepted") return;
	let archived = result.state.lifecycle.history.at(-1);
	if (archived?.run.id !== run.id) return;
	archived.live = true;
	plan.graph = result.state.graph;
	plan.execution = result.state.execution;
	plan.lifecycle = result.state.lifecycle;
	plan.live = {
		buildId: build.id,
		user: build.user,
		repositoryId: build.repositoryId,
		checkout: structuredClone(build.checkout),
		baseRevision: plan.revision,
		baseSource: source(plan),
		pullRequests,
		outstanding,
	};
}

/**
 * Apply a rebuild's outcomes for the first build's outstanding tasks to that archived run, in graph
 * order. A done task is started, given its pull request and completed; a blocked one records its
 * blocker. Done and dropped tasks leave the outstanding list; an outcome the lifecycle refuses, such
 * as a done task whose dependency is still unfinished, leaves its task outstanding.
 */
function resumeOutstanding(
	graph: Graph,
	start: Lifecycle,
	live: LiveBuild,
	buildId: string,
	report: RebuildReport,
): { lifecycle: Lifecycle; outstanding: string[] } | undefined {
	let outcomes = report.outstanding ?? [];
	let index = start.history.findIndex(item => item.run.id === live.buildId);
	let archived = start.history[index];
	let version = archived && graph.versions.find(item => item.number === archived.run.graphVersion);
	if (!live.outstanding || !outcomes.length || !version) return;
	let lifecycle = start;
	let remaining = new Set(live.outstanding);
	for (let task of version.definition.tasks) {
		let outcome = outcomes.find(item => item.taskId === task.id);
		if (!outcome || !remaining.has(task.id)) continue;
		if (outcome.outcome === "dropped") {
			remaining.delete(task.id);
			continue;
		}
		let item = historyFor(graph, lifecycle)[index]?.progress.tasks.find(item =>
			item.id === task.id
		);
		if (!item || item.state === "completed") continue;
		let key = `${buildId}:${task.id}`;
		let events: ProgressEvent[] = [];
		if (outcome.outcome === "blocked") {
			// A live run replaces a blocker directly, so an unfinished dependency cannot refuse it.
			events.push({
				kind: "block",
				taskId: task.id,
				reason: outcome.blocker,
				idempotencyKey: `${key}:block`,
			});
		} else {
			let existing = item.state !== "queued" ? item.pullRequest?.url : undefined;
			let url = outcome.pullRequest ?? existing;
			if (!url) continue;
			if (item.state !== "in_progress") {
				events.push({ kind: "start", taskId: task.id, idempotencyKey: `${key}:start` });
			}
			// Reporting the task's own pull request again as open would be refused once it merged.
			if (url !== existing) {
				events.push({
					kind: "report_pr",
					taskId: task.id,
					url,
					state: "open",
					idempotencyKey: `${key}:pr`,
				});
			}
			events.push({
				kind: "complete",
				taskId: task.id,
				summary: report.summary,
				idempotencyKey: `${key}:done`,
			});
		}
		let next = resumeLiveRun(graph, lifecycle, live.buildId, events);
		if (!next) continue;
		lifecycle = next;
		if (outcome.outcome === "done") remaining.delete(task.id);
	}
	return { lifecycle, outstanding: [...remaining] };
}

/** The tasks a first build left unfinished, with their blockers and any pull request. */
function outstandingTasks(plan: Plan) {
	let live = plan.live;
	if (!live?.outstanding || !plan.graph) return [];
	let index = plan.lifecycle.history.findIndex(item => item.run.id === live.buildId);
	let archived = plan.lifecycle.history[index];
	let version = archived
		&& plan.graph.versions.find(item => item.number === archived.run.graphVersion);
	let progress = historyFor(plan.graph, plan.lifecycle)[index]?.progress.tasks ?? [];
	return live.outstanding.flatMap(id => {
		let task = version?.definition.tasks.find(item => item.id === id);
		let item = progress.find(item => item.id === id);
		if (!task || !item || item.state === "completed") return [];
		return [{
			id,
			title: task.title,
			goal: task.goal,
			acceptance: task.acceptance,
			state: item.state,
			...(item.state === "blocked" ? { blocker: item.blocker } : {}),
			...(item.state !== "queued" && item.pullRequest
				? { pullRequest: item.pullRequest.url }
				: {}),
		}];
	});
}

export let rebuildReportSchema = z.object({
	summary: z.string().trim().min(1).max(2000),
	commits: z.array(
		z.object({
			pullRequest: z.string().url(),
			/** A full or abbreviated hexadecimal commit SHA; stored lowercase. */
			sha: z.string().regex(/^[a-f0-9]{7,40}$/i),
			message: z.string().trim().min(1).max(500),
		}).strict(),
	).max(50),
	tasks: z.array(
		z.object({
			title: z.string().trim().min(1).max(200),
			goal: z.string().trim().min(1).max(2000),
			pullRequest: z.string().url(),
		}).strict(),
	).max(20),
	/** What became of each outstanding task; a task left out stays outstanding. */
	outstanding: z.array(
		z.discriminatedUnion("outcome", [
			z.object({
				taskId: z.string().min(1).max(128),
				outcome: z.literal("done"),
				/** Required when the task had no pull request. */
				pullRequest: z.string().url().optional(),
			}).strict(),
			z.object({
				taskId: z.string().min(1).max(128),
				outcome: z.literal("blocked"),
				blocker: z.string().trim().min(1).max(2000),
			}).strict(),
			z.object({ taskId: z.string().min(1).max(128), outcome: z.literal("dropped") }).strict(),
		]),
	).max(100).optional(),
}).strict();
export type RebuildReport = z.infer<typeof rebuildReportSchema>;

/** Completed tasks of every live run, in delivery order. */
function liveTasks(plan: Plan) {
	if (!plan.graph) return [];
	let graph = plan.graph;
	let projected = historyFor(graph, plan.lifecycle);
	return plan.lifecycle.history.flatMap((archived, index) => {
		let version = graph.versions.find(item => item.number === archived.run.graphVersion);
		let progress = projected[index]?.progress.tasks ?? [];
		if (!archived.live || !version) return [];
		return progress.flatMap(item => {
			let task = version.definition.tasks.find(task => task.id === item.id);
			return item.state === "completed" && task
				? [{
					title: task.title,
					goal: task.goal,
					// A task that needed no change has no pull request; say why instead.
					...(item.pullRequest
						? { pullRequest: item.pullRequest.url }
						: { noChange: item.noChange.reason }),
					summary: item.summary,
				}]
				: [];
		});
	});
}

/**
 * The sealed delta a running rebuild implements. `states` are the live pull requests' states on
 * GitHub, as Chopin read them for this call: one a person closed or merged is recorded on the
 * target, so its report may replace it, and listed apart, never as one to push to. A pull request
 * whose state could not be read stays listed; the agent checks it before pushing. `document` is
 * where the document is now and where it was before a rename, so pull request bodies follow it.
 */
export function readRebuild(
	plan: Plan,
	buildId: string,
	context: {
		states?: ReadonlyMap<string, PullRequestState>;
		document?: { url: string; earlierUrls: string[] };
	} = {},
) {
	return exclusive(plan, async () => {
		let live = plan.live;
		let build = plan.builds.at(-1);
		if (!live?.target || live.target.buildId !== buildId || build?.id !== buildId) return;
		let at = new Date().toISOString();
		let known = live.target.closed ?? [];
		let found = live.pullRequests.flatMap(url => {
			let state = [...context.states ?? []].find(([key]) => sameUrl(key, url))?.[1];
			if (state !== "closed" && state !== "merged") return [];
			return [known.find(item => item.url === url) ?? { url, state, at }];
		});
		// Once found closed, a pull request stays closed for this rebuild, even if a later read fails.
		let closed = [...known, ...found.filter(item => !known.some(old => old.url === item.url))];
		if (closed.length !== known.length) {
			let previous = plan.live;
			plan.live = { ...live, target: { ...live.target, closed } };
			try {
				await persistExclusive(plan, true);
			} catch (error) {
				plan.live = previous;
				throw error;
			}
		}
		let tasks = liveTasks(plan);
		let outstanding = outstandingTasks(plan);
		let title = (url: string) =>
			tasks.find(task => "pullRequest" in task && task.pullRequest === url)?.title ?? "";
		let open = live.pullRequests.filter(url => !closed.some(item => item.url === url));
		return {
			...(context.document ? { document: context.document } : {}),
			before: live.baseSource,
			after: live.target.source,
			baseRevision: live.baseRevision,
			targetRevision: live.target.revision,
			pullRequests: open.map(url => ({ url, title: title(url) })),
			...(closed.length
				? {
					closedPullRequests: closed.map(item => ({
						url: item.url,
						title: title(item.url),
						state: item.state,
					})),
				}
				: {}),
			tasks,
			...(outstanding.length ? { outstanding } : {}),
			...unapprovedContext(plan.records.values()),
		};
	});
}

/**
 * Land a rebuild: record its commits, append its tasks as a completed graph version, advance the
 * live base to the sealed target, and stop the build so a deferred live check can run.
 */
export function reportRebuild(
	plan: Plan,
	buildId: string,
	report: RebuildReport,
): Promise<{ kind: "accepted" } | { kind: "refused"; reason: string }> {
	return exclusive(plan, async () => {
		let live = plan.live;
		let build = plan.builds.at(-1);
		let target = live?.target;
		if (
			!live || !target || !build || build.id !== buildId
			|| build.kind !== "rebuild" || build.state !== "running" || target.buildId !== buildId
		) return { kind: "refused", reason: "build-inactive" };
		// A pull request a person closed or merged takes no commit; a new one may replace it.
		let closed = target.closed ?? [];
		let isClosed = (url: string) => closed.some(item => sameUrl(item.url, url));
		if (
			[...report.commits, ...report.tasks, ...report.outstanding ?? []].some(item =>
				"pullRequest" in item && item.pullRequest && isClosed(item.pullRequest)
			)
		) return { kind: "refused", reason: "pull-request-closed" };
		// Only an outstanding task that had no pull request, or the work of a closed one, may bring a
		// new one, in the same repository.
		let openings = outstandingTasks(plan).filter(task => !task.pullRequest).length + closed.length;
		let opened = [
			...new Set(
				[...report.commits, ...report.tasks, ...report.outstanding ?? []].flatMap(item =>
					"pullRequest" in item && item.pullRequest
						&& !live.pullRequests.some(url => sameUrl(url, item.pullRequest!))
						? [item.pullRequest]
						: []
				),
			),
		];
		// GitHub owner and repository names are case-insensitive.
		let prefix = `https://github.com/${live.checkout.repository}/pull/`.toLowerCase();
		if (
			opened.length > openings
			|| opened.some(url =>
				!url.toLowerCase().startsWith(prefix) || !/^\d+$/.test(url.slice(prefix.length))
			)
		) return { kind: "refused", reason: "pull-request" };
		let at = new Date().toISOString();
		let graph = plan.graph && structuredClone(plan.graph);
		let resumed = graph && resumeOutstanding(graph, plan.lifecycle, live, build.id, report);
		// Never the live lifecycle: it is mutated below and must survive a failed commit untouched.
		let lifecycle = structuredClone(resumed?.lifecycle ?? plan.lifecycle);
		let latest = graph?.versions.at(-1);
		// A draft the Planner started since the build keeps its place; only the commits are recorded.
		if (graph && latest && report.tasks.length > 0 && latest.state === "approved") {
			let number = latest.number + 1;
			let checked = validate({
				tasks: report.tasks.map((task, index) => ({
					id: `rebuild-${number}-${index + 1}`,
					title: task.title,
					context:
						`Living-document rebuild of revisions ${live.baseRevision} to ${target.revision}.`,
					goal: task.goal,
					acceptance: [
						`Updates pull request ${
							task.pullRequest.startsWith(prefix)
								? `#${task.pullRequest.slice(prefix.length)}`
								: task.pullRequest
						}.`,
						"Matches the document as edited.",
					],
					dependsOn: [],
				})),
			});
			if (!checked.ok) return { kind: "refused", reason: checked.reason };
			latest.state = "superseded";
			// A rebuild's tasks are approved and completed by the coding agent's report alone, with no
			// separate graph review. The approval is the person's: pressing Build (or Retry) on a built
			// document without LIVE_BUILD, or, under LIVE_BUILD, the press of Build plan that made the
			// document live and so asked for its later edits to build when editing settles.
			// The version describes the sealed target it built, not edits made while it ran.
			graph.versions.push({
				number,
				revision: 1,
				planRevision: target.revision,
				state: "approved",
				definition: checked.value,
			});
			let run: Run = {
				id: build.id,
				user: build.user,
				client: { name: "chopin-acp", version: "0.1.0" },
				session: build.session ?? build.id,
				planRevision: target.revision,
				graphVersion: number,
				graphRevision: 1,
				repository: live.checkout.repository,
				branch: `chopin/rebuild-${build.id.slice(0, 8)}`,
				commit: build.checkout.commit,
				startedAt: build.createdAt,
			};
			let events: ProgressEvent[] = checked.value.tasks.flatMap((task, index) => {
				let key = `${build.id}:${task.id}`;
				return [
					{ kind: "start" as const, taskId: task.id, idempotencyKey: `${key}:start` },
					{
						kind: "report_pr" as const,
						taskId: task.id,
						url: report.tasks[index]!.pullRequest,
						state: "open" as const,
						idempotencyKey: `${key}:pr`,
					},
					{
						kind: "complete" as const,
						taskId: task.id,
						summary: report.summary,
						idempotencyKey: `${key}:complete`,
					},
				];
			});
			lifecycle.history.push({ run, events, live: true });
		}
		let { target: _target, outstanding: _outstanding, ...base } = live;
		let outstanding = resumed?.outstanding ?? live.outstanding ?? [];
		let previous = {
			graph: plan.graph,
			lifecycle: plan.lifecycle,
			live: plan.live,
			builds: plan.builds,
		};
		plan.graph = graph;
		plan.lifecycle = lifecycle;
		plan.live = {
			...base,
			baseRevision: target.revision,
			baseSource: target.source,
			pullRequests: [...live.pullRequests.filter(url => !isClosed(url)), ...opened],
			...(closed.length || live.closedPullRequests
				? { closedPullRequests: [...live.closedPullRequests ?? [], ...closed].slice(-100) }
				: {}),
			...(outstanding.length ? { outstanding } : {}),
			commits: [
				...(live.commits ?? []),
				...report.commits.map(commit => ({
					...commit,
					sha: commit.sha.toLowerCase(),
					revision: target.revision,
					at,
				})),
			].slice(-200),
			...(report.commits.length === 0 && report.tasks.length === 0
					&& !report.outstanding?.some(item => item.outcome !== "dropped")
				? {
					noChange: [
						...(live.noChange ?? []),
						{ buildId, revision: target.revision, summary: report.summary, at },
					].slice(-50),
				}
				: {}),
		};
		plan.builds = [
			...plan.builds.slice(0, -1),
			buildSchema.parse({ ...build, state: "stopped", finishedAt: at }),
		];
		try {
			await persistExclusive(plan, true);
		} catch {
			Object.assign(plan, previous);
			return { kind: "refused", reason: "durability" };
		}
		announceImplementation(plan);
		if (graph) {
			broadcast(plan.server, plan.id, {
				kind: "plan:lifecycle",
				ts: 0,
				...implementationLifecycle({ graph, execution: plan.execution, lifecycle }),
			});
		}
		plan.persistence.onBuildStopped?.(plan.id);
		return { kind: "accepted" };
	});
}

/** The last change count per open document, so repeated reads between edits parse nothing. */
let counted = new WeakMap<Plan, { revision: number; base: string; changes: number }>();

function changeCount(plan: Plan, base: string, current: string): number {
	let cached = counted.get(plan);
	if (cached?.revision === plan.revision && cached.base === base) return cached.changes;
	let changes = changedBlocks(base, current);
	counted.set(plan, { revision: plan.revision, base, changes });
	return changes;
}

/** What the browser needs to show whether a living document matches its pull requests. */
export function liveSnapshot(
	plan: Plan,
	connections: Connection[],
	/** Only the builder sees their checkout, connection and whether their agent is online. */
	viewer: string,
): LiveSnapshot | undefined {
	let live = plan.live;
	if (!live) return;
	let { baseSource, target: _target, commits, checkout, ...rest } = live;
	let builder = viewer === live.user;
	let latest = plan.builds.findLast(build => build.kind === "rebuild");
	let rebuild = latest && (builder ? structuredClone(latest) : withoutConnection(latest));
	let current = source(plan);
	// The first build's tasks, then each rebuild's appended version, with their last reported state.
	let first = plan.builds.find(build => build.id === live.buildId)?.graphVersion;
	let history = plan.graph ? historyFor(plan.graph, plan.lifecycle) : [];
	// Only versions that ran: a Planner draft started since would list unbuilt duplicates.
	let tasks = (plan.graph?.versions ?? []).filter(version =>
		first !== undefined && version.number >= first
		&& history.some(item => item.run.graphVersion === version.number)
	).flatMap(version => {
		let progress = history.findLast(item => item.run.graphVersion === version.number)?.progress;
		return version.definition.tasks.map(task => {
			let report = progress?.tasks.find(item => item.id === task.id);
			return { ...structuredClone(task), ...(report ? { progress: structuredClone(report) } : {}) };
		});
	});
	let unfinished = outstandingTasks(plan).map(({ id, title, state, blocker }) => ({
		id,
		title,
		state,
		...(blocker ? { blocker } : {}),
	}));
	return {
		...structuredClone(rest),
		commits: structuredClone(commits ?? []),
		tasks,
		...(unfinished.length ? { outstandingTasks: unfinished } : {}),
		...(rebuild ? { rebuild } : {}),
		outOfSync: current !== baseSource,
		changes: current === baseSource ? 0 : changeCount(plan, baseSource, current),
		...(builder
			? {
				checkout: structuredClone(checkout),
				builderConnected: connections.some(connection =>
					connection.owner === live.user && serves(connection, live.repositoryId)
				),
			}
			: {}),
	};
}

/** A rebuild as other people see it: not which of the builder's connections or checkout ran it. */
function withoutConnection(build: BuildRequest): LiveRebuild {
	let { connectionId: _connection, checkout: _checkout, session: _session, ...rest } = build;
	return structuredClone(rest);
}

function sameUrl(left: string, right: string): boolean {
	return left.toLowerCase() === right.toLowerCase();
}
