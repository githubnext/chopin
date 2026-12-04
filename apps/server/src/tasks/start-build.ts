/**
 * Shared build-start orchestration used by browser HTTP implementation routes, MCP `build_plan`,
 * and `orchestrate build`.
 *
 * Enforces one canonical admission order and mutual exclusion invariant:
 *   1. Top-level, unarchived document check.
 *   2. Active build check first (idempotent `already-building` for same user & revision, else
 *      `implementation-active`).
 *   3. Optional `planRevision` fence.
 *   4. Optional `requireSettledDecisions` gate (default `false` for browser Build parity).
 *   5. Plan readiness blockers (accepted comments, required investigations).
 *   6. Optional `rebuild` path on delivered living documents.
 *   7. Graph currency check (current graph -> queue build; missing/stale -> optional draft +
 *      server-side auto-queue with atomic mutual exclusion and cleanup on failure/refusal).
 *   8. Machine availability, checkout resolution, connection lock, and durable `queueBuild`:
 *      the build holds a slot on its machine (`started`) or waits in line for one (`queued`).
 */

import { buildActive, queueBuild, queueRebuild, requestBuild } from "./builds";
import { claimEligibility } from "./lifecycle";
import { unapprovedDecisions } from "./open-decisions";
import { planningReadiness } from "./plan-graphs";
import { planSourceFor } from "./plan-source";
import { exclusive } from "../plan/service";
import { checkoutOf, serves } from "../experiments/connections";

import type { Source } from "@chopin/experiment";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import type { BuildRequest, PlanSource } from "@chopin/protocol/implementation";
import type { HostedRepository } from "../agent/repository";
import type { AuthenticatedSession } from "../auth/session";
import type { Connection, Connections } from "../experiments/connections";
import type { Plan } from "../plan/service";
import type { ChannelRecord } from "../storage/model";
import type { ImplementationConnector } from "./connector";
import type { UnapprovedDecision } from "./open-decisions";

/**
 * No machine could ever take the work (409): `no-capable-machine` when only the document's needs
 * stand in the way, naming what none has, else `no-workspace`.
 */
export class MachineRefused extends Error {
	constructor(readonly code: string, message: string, readonly status: number) {
		super(message);
	}
}

export type BuildPlanRefusalCode =
	| "child-document"
	| "document-archived"
	| "document-unavailable"
	| "repository-forbidden"
	| "implementation-active"
	| "revision-conflict"
	| "open-decisions"
	| "not-ready"
	| "graph-required"
	| "graph-stale"
	| "retry-required"
	| "already-built"
	| "nothing-to-build"
	| "no-workspace"
	| "no-capable-machine"
	| "plan-source-unavailable"
	| "planner-not-attached"
	| "planner-unavailable";

export type StartPlanBuildInput = {
	channel: ChannelRecord;
	repository: HostedRepository;
	user: { id: string; login: string; avatarUrl?: string };
	session?: AuthenticatedSession;
	idempotencyKey?: string;
	planRevision?: number;
	requireSettledDecisions?: boolean;
	draftIfNeeded?: boolean;
	retry?: boolean;
	rebuild?: boolean;
};

/**
 * Where a build waits for a slot on its machine, which runs as many builds at once as it can: its
 * place in line (1 is next) and the machine's name.
 */
export type BuildWaiting = { position: number; machine: string };

export type StartPlanBuildResult =
	| { status: "started"; build: BuildRequest }
	| ({ status: "queued"; build: BuildRequest } & BuildWaiting)
	| ({ status: "already-building"; build: BuildRequest } & Partial<BuildWaiting>)
	| ({ status: "rebuilding"; build: BuildRequest } & Partial<BuildWaiting>)
	| { status: "drafting"; planRevision: number }
	| {
		status: "refused";
		code: BuildPlanRefusalCode;
		message?: string;
		build?: BuildRequest;
		revision?: number;
		planRevision?: number;
		blockers?: string[];
		openDecisions?: UnapprovedDecision[];
	};

export type DraftBuildOutcome =
	| {
		kind: "drafting";
		planRevision: number;
		/** Resolves once the draft turn ends and has persisted any saved graph. */
		ended: Promise<void>;
		/** Releases any room hold once post-draft auto-queue completes. */
		release?: () => void;
	}
	| { kind: "planner-busy"; message?: string }
	| { kind: "planner-not-attached"; message?: string }
	| { kind: "planner-unavailable"; message?: string };

export type DraftBuildStarter = (input: {
	channel: ChannelRecord;
	repository: HostedRepository;
	user: { id: string; login: string; avatarUrl?: string };
	session?: AuthenticatedSession;
	planRevision: number;
}) => Promise<DraftBuildOutcome>;

export type BuildStarterDeps = {
	withPlan<T>(id: string, action: (plan: Plan) => Promise<T>): Promise<T>;
	connections: Connections;
	connector: Pick<ImplementationConnector, "room" | "settle" | "track">;
	busy?: (connectionId: string) => Promise<boolean>;
	/** A paired machine's name as its owner sees it, to say where a build waits. */
	machineLabel?: (machineId: string) => Promise<string | undefined>;
	takers?: (owner: string, repositoryId: string, documentId: string) => Promise<Connection[]>;
	sourceFor?: (
		connection: Connection,
		documentId: string,
		plan?: PlanSource,
		requester?: string,
	) => Promise<Source>;
	draftBuild?: DraftBuildStarter;
	/** Says in the document's Chat why a one-click Build its draft led to didn't start. */
	refusedNotice?: (channelId: string, text: string) => Promise<void>;
	/**
	 * The pool, which `takers` gives as a connection with `POOL_CHOICE` for its id: a build asked
	 * for there waits in the pool's line until a pool machine admits it; its place in that line.
	 */
	pool?: {
		asked(build: BuildRequest, documentId: string): Promise<number | undefined>;
		/** Every connected machine takes what it can from the line now, as its next poll would. */
		admitNow?(): Promise<void>;
		/** Where a waiting launch stands in the line, from 1. */
		position?(id: string): number | undefined;
	};
};

/** What a build waiting for a pool machine says its machine is. */
export const POOL_LABEL = "Chopin pool";

export type ExplicitBuildInput = {
	documentId: string;
	repositoryId: string;
	userId: string;
	planRevision: number;
	graphVersion: number;
	graphRevision: number;
	retryOf?: string;
	approvedBy?: string;
	operationKey?: string;
	requireBuildRequestedBy?: string;
};

export type ExplicitRebuildInput = {
	documentId: string;
	repositoryId: string;
	userId: string;
};

export type BuildStarter = {
	available(owner: string, repositoryId: string, id: string): Promise<Connection[]>;
	unavailable(owner: string, repositoryId: string, id: string): Promise<void>;
	queueExplicitBuild(
		input: ExplicitBuildInput,
	): Promise<
		| { ok: true; build: BuildRequest; waiting?: BuildWaiting }
		| {
			ok: false;
			code: BuildPlanRefusalCode;
			message: string;
			httpStatus: number;
			/** Refused with a sentence of its own, which the response carries beside its code. */
			machineRefused?: boolean;
		}
	>;
	queueExplicitRebuild(
		input: ExplicitRebuildInput,
	): Promise<
		| { ok: true; build: BuildRequest; waiting?: BuildWaiting }
		| {
			ok: false;
			code: BuildPlanRefusalCode;
			message: string;
			httpStatus: number;
			blockers?: string[];
			machineRefused?: boolean;
		}
	>;
	startPlanBuild(input: StartPlanBuildInput): Promise<StartPlanBuildResult>;
};

export function createBuildStarter(deps: BuildStarterDeps): BuildStarter {
	let takers = deps.takers
		?? (async (owner: string, repositoryId: string, id: string) =>
			deps.connections.candidates(repositoryId, owner, id));

	/**
	 * The live connections that can take the caller's build for `id`: those whose machine has a slot
	 * free first, then those still running a prototype, then those whose machine runs as many builds
	 * as it can, where the build waits in line for a slot. Within each, the one last used for this
	 * document first, then the most recently heard from. A build already holding or waiting for a
	 * slot on a connection puts that one first, so a repeated request returns that build. Each machine
	 * counts once, as the connection its connector polls on now.
	 */
	async function available(owner: string, repositoryId: string, id: string): Promise<Connection[]> {
		let free: Connection[] = [];
		let prototyping: Connection[] = [];
		let full: Connection[] = [];
		let seen = new Set<string>();
		for (let candidate of await takers(owner, repositoryId, id)) {
			let newest = deps.connections.newest(candidate.machineId);
			let connection = newest && serves(newest, repositoryId) ? newest : candidate;
			if (seen.has(connection.id)) continue;
			seen.add(connection.id);
			let here = deps.connections.holding(connection.id, id)
				|| deps.connections.queued(connection.id).includes(id);
			let list = !here && !await deps.connector.room(connection)
				? full
				: await deps.busy?.(connection.id)
				? prototyping
				: free;
			if (here) list.unshift(connection);
			else list.push(connection);
		}
		return [...free, ...prototyping, ...full];
	}

	/** Where a build that waits for a slot on `connection`'s machine stands in line. */
	async function waiting(connection: Connection, id: string): Promise<BuildWaiting | undefined> {
		let { ahead } = deps.connections.place(connection.id, id);
		if (ahead === undefined) return undefined;
		return {
			position: ahead + 1,
			machine: await deps.machineLabel?.(connection.machineId).catch(() => undefined)
				?? connection.label,
		};
	}

	/**
	 * Refuse a Build that no machine could ever take: `no-capable-machine` when only the document's
	 * needs stand in the way, naming what none has, else `no-workspace`.
	 */
	async function unavailable(owner: string, repositoryId: string, id: string): Promise<void> {
		try {
			if ((await takers(owner, repositoryId, id)).length) return;
		} catch (error) {
			if ((error as { code?: unknown } | undefined)?.code === "no-capable-machine") {
				throw new MachineRefused("no-capable-machine", (error as Error).message, 409);
			}
			throw error;
		}
		throw new MachineRefused("no-workspace", "no-workspace", 409);
	}

	async function checkUnavailable(owner: string, repositoryId: string, id: string) {
		try {
			await unavailable(owner, repositoryId, id);
			return undefined;
		} catch (error) {
			if (error instanceof MachineRefused) {
				let machineRefused = error.code === "no-capable-machine";
				return {
					ok: false as const,
					code: error.code as BuildPlanRefusalCode,
					message: error.message,
					httpStatus: error.status,
					machineRefused,
				};
			}
			throw error;
		}
	}

	/**
	 * Queue a build in the line, then let every connected machine take what it can from it at once,
	 * as their polls would: a build a machine with room may take goes there now, the line deciding
	 * whose comes first. Answers the build as it stands then.
	 */
	async function queueExplicitBuild(
		input: ExplicitBuildInput,
	): ReturnType<BuildStarter["queueExplicitBuild"]> {
		let queued = await queueInLine(input);
		if (!queued.ok || queued.build.connectionId !== POOL_CHOICE || !deps.pool?.admitNow) {
			return queued;
		}
		await deps.pool.admitNow();
		let now = await deps.withPlan(
			input.documentId,
			async plan => structuredClone(plan.builds.find(value => value.id === queued.build.id)),
		);
		if (!now || now.connectionId === POOL_CHOICE) {
			let position = deps.pool.position?.(queued.build.id);
			let { waiting: _waiting, ...rest } = queued;
			return { ...rest, ...(position ? { waiting: { position, machine: POOL_LABEL } } : {}) };
		}
		let connection = deps.connections.get(now.connectionId);
		let place = connection ? await waiting(connection, input.documentId) : undefined;
		let { waiting: _waiting, ...rest } = queued;
		return { ...rest, build: now, ...(place ? { waiting: place } : {}) };
	}

	async function queueInLine(
		input: ExplicitBuildInput,
	): ReturnType<BuildStarter["queueExplicitBuild"]> {
		let { documentId: id, repositoryId, userId } = input;
		let refused = await checkUnavailable(userId, repositoryId, id);
		if (refused) return refused;
		let [connection] = await available(userId, repositoryId, id);
		if (!connection) {
			return { ok: false, code: "no-workspace", message: "no-workspace", httpStatus: 409 };
		}
		let planSource = await deps.withPlan(
			id,
			async plan => planSourceFor(plan.planSources, input.planRevision),
		);
		let source: Source | undefined;
		try {
			if (deps.sourceFor) source = await deps.sourceFor(connection, id, planSource, userId);
			else if (connection.owner === userId) {
				source = checkoutOf(connection, repositoryId);
				if (source && planSource) {
					source = { ...source, commit: planSource.commit, branch: planSource.branch };
				}
			}
		} catch (error) {
			let code = (error as { code?: unknown } | undefined)?.code;
			let name = typeof code === "string" ? code : "no-workspace";
			let plan = name === "plan-source-unavailable";
			let said = plan && error instanceof Error && error.message !== name;
			return {
				ok: false,
				code: (plan ? name : "no-workspace") as BuildPlanRefusalCode,
				// A plan whose commit isn't on GitHub says which, and what to do.
				message: said ? (error as Error).message : name,
				httpStatus: 409,
				...(said ? { machineRefused: true } : {}),
			};
		}
		if (!source) {
			return { ok: false, code: "no-workspace", message: "no-workspace", httpStatus: 409 };
		}
		let checkout = {
			repository: source.repository,
			commit: source.commit,
			...(source.branch ? { branch: source.branch } : {}),
		};
		// On the pool it waits in the pool's line, for no machine yet.
		let pool = connection.id === POOL_CHOICE;
		// Under the machine's admission, so its slots, a claim, a new limit or its disconnection never
		// cross this build taking its place.
		return deps.connections.admitting(connection.machineId, async () => {
			if (!pool && !deps.connections.get(connection.id)) {
				return {
					ok: false as const,
					code: "no-workspace" as BuildPlanRefusalCode,
					message: "no-workspace",
					httpStatus: 409,
				};
			}
			return deps.withPlan(id, async plan => {
				try {
					let build = await queueBuild(plan, {
						...(input.retryOf ? { retryOf: input.retryOf } : {}),
						planRevision: input.planRevision,
						graphVersion: input.graphVersion,
						graphRevision: input.graphRevision,
						user: userId,
						...(connection.owner !== userId ? { machineOwner: connection.owner } : {}),
						connectionId: connection.id,
						...(pool ? {} : { machineId: connection.machineId }),
						...(connection.about?.service ? { machineService: true as const } : {}),
						repositoryId,
						checkout,
						...(planSource ? { planSource } : {}),
						...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
						...(input.operationKey ? { operationKey: input.operationKey } : {}),
						...(input.requireBuildRequestedBy !== undefined
							? { requireBuildRequestedBy: input.requireBuildRequestedBy }
							: {}),
					});
					if (pool) {
						deps.connector.track(id);
						let position = await deps.pool?.asked(build, id);
						return {
							ok: true as const,
							build,
							...(position ? { waiting: { position, machine: POOL_LABEL } } : {}),
						};
					}
					// Watched from its commit, under the document's lock, before it takes a place: a sweep
					// between them would forget it and leave it in line with nobody to move it.
					deps.connector.track(id, connection.machineId);
					// It holds a slot on the machine, or waits in line until a build there finishes.
					deps.connections.take(connection.id, id, Date.parse(build.createdAt), false, userId);
					deps.connections.use(id, connection.id);
					deps.connections.wakeMachine(connection.machineId);
					let place = await waiting(connection, id);
					return { ok: true as const, build, ...(place ? { waiting: place } : {}) };
				} catch (error) {
					let message = error instanceof Error ? error.message : "build refused";
					let code: BuildPlanRefusalCode = message === "implementation is already active"
						? "implementation-active"
						: message === "plan source has changed"
						? "plan-source-unavailable"
						: message === "reviewed graph has changed"
						? "revision-conflict"
						: "not-ready";
					return { ok: false as const, code, message, httpStatus: 409 };
				}
			});
		});
	}

	async function queueExplicitRebuild(
		input: ExplicitRebuildInput,
	): ReturnType<BuildStarter["queueExplicitRebuild"]> {
		let { documentId: id, repositoryId, userId } = input;
		let refused = await checkUnavailable(userId, repositoryId, id);
		if (refused) return refused;
		// A pressed rebuild runs on the person's own machine, as every rebuild does, waiting for a slot
		// there; finished builds give theirs.
		let allowed = deps.connections.candidates(repositoryId, userId, id);
		for (let connection of allowed) await deps.connector.room(connection);
		let ids = new Set(allowed.map(connection => connection.id));
		let result = await deps.withPlan(
			id,
			plan =>
				queueRebuild(plan, {
					get: connectionId =>
						ids.has(connectionId) ? deps.connections.get(connectionId) : undefined,
					list: (repoId, owner) =>
						deps.connections.list(repoId, owner).filter(item => ids.has(item.id)),
					// Watched from its commit, as a build is, before it takes a place.
					take: (connectionId, documentId, at, existed, user) => {
						deps.connector.track(documentId, deps.connections.get(connectionId)?.machineId);
						return deps.connections.take(connectionId, documentId, at, existed, user);
					},
					room: connectionId => deps.connections.room(connectionId),
					holding: (connectionId, documentId) => deps.connections.holding(connectionId, documentId),
					newest: machineId => {
						let newest = deps.connections.newest(machineId);
						return newest && ids.has(newest.id) ? newest : undefined;
					},
					allows: (connection, person) => deps.connections.allows(connection, person),
				}, { by: userId }),
		);
		if (result.kind === "busy") {
			return {
				ok: false,
				code: "implementation-active",
				message: "implementation is already active",
				httpStatus: 409,
			};
		}
		if (result.kind === "unchanged") {
			return {
				ok: false,
				code: "nothing-to-build",
				message: "nothing to build",
				httpStatus: 409,
			};
		}
		if (result.kind === "blocked") {
			return {
				ok: false,
				code: "not-ready",
				message: result.blockers.join(", "),
				blockers: result.blockers,
				httpStatus: 409,
			};
		}
		if (result.kind === "unavailable") {
			return { ok: false, code: "no-workspace", message: "no-workspace", httpStatus: 409 };
		}
		let connection = deps.connections.get(result.build.connectionId);
		if (connection) deps.connections.wakeMachine(connection.machineId);
		let place = connection && await waiting(connection, id);
		return { ok: true, build: result.build, ...(place ? { waiting: place } : {}) };
	}

	/** A one-click Build that won't start is never dropped silently: Chat says why. */
	async function refused(channelId: string, reason: string): Promise<void> {
		try {
			await deps.refusedNotice?.(channelId, `Build didn’t start: ${reason}`);
		} catch (error) {
			console.error("chopin: could not say why a build didn't start -", error);
		}
	}

	async function clearBuildRequested(channelId: string, userId: string): Promise<void> {
		try {
			await deps.withPlan(channelId, plan =>
				exclusive(plan, async () => {
					if (plan.buildRequested?.by === userId) requestBuild(plan, undefined);
				}));
		} catch (error) {
			console.error("chopin: could not clear pending build request -", error);
		}
	}

	async function autoQueueAfterDraft(
		input: StartPlanBuildInput,
		expectedRevision: number,
	): Promise<void> {
		let { channel, user } = input;
		let refusal: string | undefined;
		try {
			let candidate = await deps.withPlan(channel.id, plan =>
				exclusive(plan, async () => {
					let req = plan.buildRequested;
					if (!req || req.by !== user.id) return undefined;
					if (buildActive(plan)) {
						requestBuild(plan, undefined);
						return undefined;
					}
					if (req.revision !== plan.revision || plan.revision !== expectedRevision) {
						requestBuild(plan, undefined);
						return undefined;
					}
					let version = plan.graph?.versions.at(-1);
					if (!version || version.planRevision !== plan.revision) {
						requestBuild(plan, undefined);
						return undefined;
					}
					if (
						input.requireSettledDecisions
						&& unapprovedDecisions(plan.records.values()).length > 0
					) {
						requestBuild(plan, undefined);
						return undefined;
					}
					let ready = await planningReadiness(plan, plan.revision);
					if (!ready.ok) {
						requestBuild(plan, undefined);
						if (ready.draft) refusal = ready.draft;
						return undefined;
					}
					let eligibility = claimEligibility(plan.lifecycle, version, "probe");
					if (!eligibility.ok) {
						requestBuild(plan, undefined);
						return undefined;
					}
					let latestBuild = plan.builds.at(-1);
					let retryOf = latestBuild
							&& latestBuild.graphVersion === version.number
							&& latestBuild.graphRevision === version.revision
							&& latestBuild.planRevision === plan.revision
							&& (latestBuild.state === "failed" || latestBuild.state === "stopped")
						? latestBuild.id
						: undefined;
					return {
						planRevision: plan.revision,
						graphVersion: version.number,
						graphRevision: version.revision,
						...(retryOf ? { retryOf } : {}),
					};
				}));
			if (!candidate) {
				if (refusal) await refused(channel.id, refusal);
				return;
			}
			let queued = await queueExplicitBuild({
				documentId: channel.id,
				repositoryId: channel.repositoryId,
				userId: user.id,
				planRevision: candidate.planRevision,
				graphVersion: candidate.graphVersion,
				graphRevision: candidate.graphRevision,
				...(candidate.retryOf ? { retryOf: candidate.retryOf } : {}),
				approvedBy: user.login,
				...(input.idempotencyKey ? { operationKey: input.idempotencyKey } : {}),
				requireBuildRequestedBy: user.id,
			});
			if (!queued.ok) {
				// Only when nothing can take it: a machine that runs as many builds as it can queues it.
				console.warn(
					`chopin: the build of document ${channel.id} its tasks were drafted for did not start - `
						+ queued.code,
				);
				await clearBuildRequested(channel.id, user.id);
				// The plan went back to a draft between the draft and the queue: say so in Chat.
				if (queued.code === "not-ready") await refused(channel.id, queued.message);
			}
		} catch (error) {
			console.error("chopin: could not auto-queue build after draft -", error);
			await clearBuildRequested(channel.id, user.id);
		}
	}

	async function startPlanBuild(input: StartPlanBuildInput): Promise<StartPlanBuildResult> {
		let { channel, user } = input;
		if (channel.parentChannelId) {
			return {
				status: "refused",
				code: "child-document",
				message: "Child documents cannot be built.",
			};
		}
		if (channel.archivedAt) {
			return { status: "refused", code: "document-archived" };
		}
		// A build waiting on a connection that has gone moves to its machine's newest one first, so an
		// active build found below is one its machine can still start.
		await deps.connector.settle(channel.id);

		let draftIfNeeded = input.draftIfNeeded !== false;
		let requireSettledDecisions = input.requireSettledDecisions === true;

		type Inspection =
			| { kind: "immediate"; result: StartPlanBuildResult }
			| { kind: "rebuild" }
			| { kind: "draft"; planRevision: number; missingGraph: boolean }
			| {
				kind: "queue";
				planRevision: number;
				graphVersion: number;
				graphRevision: number;
				retryOf?: string;
			};

		let inspection = await deps.withPlan(
			channel.id,
			plan =>
				exclusive(plan, async (): Promise<Inspection> => {
					// 1. Active build check FIRST: idempotent match or mutual exclusion.
					let active = plan.builds.findLast(build =>
						["queued", "starting", "running"].includes(build.state)
					);
					if (active) {
						let matchesCaller = active.user === user.id
							&& (input.planRevision === undefined || active.planRevision === input.planRevision);
						if (matchesCaller) {
							return {
								kind: "immediate",
								result: { status: "already-building", build: structuredClone(active) },
							};
						}
						return {
							kind: "immediate",
							result: {
								status: "refused",
								code: "implementation-active",
								build: structuredClone(active),
							},
						};
					}
					if (plan.execution || plan.claiming) {
						return {
							kind: "immediate",
							result: { status: "refused", code: "implementation-active" },
						};
					}

					// 2. Plan revision fence.
					if (input.planRevision !== undefined && input.planRevision !== plan.revision) {
						return {
							kind: "immediate",
							result: {
								status: "refused",
								code: "revision-conflict",
								revision: plan.revision,
							},
						};
					}

					// 3. Optional open-decisions gate (default false for browser Build parity).
					if (requireSettledDecisions) {
						let openDecisions = unapprovedDecisions(plan.records.values());
						if (openDecisions.length > 0) {
							return {
								kind: "immediate",
								result: {
									status: "refused",
									code: "open-decisions",
									openDecisions,
								},
							};
						}
					}

					// 4. Plan readiness blockers.
					let ready = await planningReadiness(plan, plan.revision);
					if (!ready.ok) {
						return {
							kind: "immediate",
							result: {
								status: "refused",
								code: "not-ready",
								blockers: ready.blockers,
							},
						};
					}

					// 5. Living-document rebuild path.
					if (input.rebuild && plan.live) return { kind: "rebuild" };

					// 6. Graph currency check.
					let version = plan.graph?.versions.at(-1);
					if (!version || version.planRevision !== plan.revision) {
						let missingGraph = !version;
						if (!draftIfNeeded) {
							return {
								kind: "immediate",
								result: {
									status: "refused",
									code: missingGraph ? "graph-required" : "graph-stale",
									planRevision: plan.revision,
								},
							};
						}
						return { kind: "draft", planRevision: plan.revision, missingGraph };
					}

					// Check if this exact graph version already completed or ended.
					let eligibility = claimEligibility(plan.lifecycle, version, "probe");
					let latestBuild = plan.builds.at(-1);
					let sameGraphBuild = latestBuild
							&& latestBuild.graphVersion === version.number
							&& latestBuild.graphRevision === version.revision
							&& latestBuild.planRevision === plan.revision
						? latestBuild
						: undefined;
					if (!eligibility.ok) {
						return {
							kind: "immediate",
							result: {
								status: "refused",
								code: "already-built",
								...(sameGraphBuild ? { build: structuredClone(sameGraphBuild) } : {}),
								message: plan.live
									? "This revision is already built. Edit the document and pass rebuild: true to build changes."
									: "This graph version has already been built.",
							},
						};
					}
					if (
						sameGraphBuild
						&& (sameGraphBuild.state === "failed" || sameGraphBuild.state === "stopped")
					) {
						if (!input.retry) {
							return {
								kind: "immediate",
								result: {
									status: "refused",
									code: "retry-required",
									build: structuredClone(sameGraphBuild),
									message:
										"The previous build for this revision ended. Pass retry: true to retry it.",
								},
							};
						}
						return {
							kind: "queue",
							planRevision: plan.revision,
							graphVersion: version.number,
							graphRevision: version.revision,
							retryOf: sameGraphBuild.id,
						};
					}

					return {
						kind: "queue",
						planRevision: plan.revision,
						graphVersion: version.number,
						graphRevision: version.revision,
					};
				}),
		);

		if (inspection.kind === "immediate") {
			let { result } = inspection;
			if (result.status !== "already-building" || result.build.state !== "queued") return result;
			let connection = deps.connections.get(result.build.connectionId);
			let place = connection && await waiting(connection, channel.id);
			return place ? { ...result, ...place } : result;
		}

		if (inspection.kind === "rebuild") {
			let rebuilt = await queueExplicitRebuild({
				documentId: channel.id,
				repositoryId: channel.repositoryId,
				userId: user.id,
			});
			if (rebuilt.ok) return { status: "rebuilding", build: rebuilt.build, ...rebuilt.waiting };
			return {
				status: "refused",
				code: rebuilt.code,
				...(rebuilt.message ? { message: rebuilt.message } : {}),
				...(rebuilt.blockers ? { blockers: rebuilt.blockers } : {}),
			};
		}

		if (inspection.kind === "draft") {
			if (!deps.draftBuild) {
				return {
					status: "refused",
					code: inspection.missingGraph ? "graph-required" : "graph-stale",
					planRevision: inspection.planRevision,
					message:
						`No current implementation graph exists for revision ${inspection.planRevision}. `
						+ "Call edit_implementation_graph first, then call build_plan.",
				};
			}
			let drafted = await deps.draftBuild({
				channel,
				repository: input.repository,
				user,
				...(input.session ? { session: input.session } : {}),
				planRevision: inspection.planRevision,
			});
			if (drafted.kind === "planner-busy") {
				return {
					status: "refused",
					code: inspection.missingGraph ? "graph-required" : "graph-stale",
					planRevision: inspection.planRevision,
					message:
						`No current implementation graph exists for revision ${inspection.planRevision}. `
						+ "Call edit_implementation_graph first, then call build_plan.",
				};
			}
			if (drafted.kind === "planner-not-attached" || drafted.kind === "planner-unavailable") {
				return {
					status: "refused",
					code: drafted.kind,
					...(drafted.message ? { message: drafted.message } : {}),
				};
			}
			// Ensure buildRequested is recorded before hooking auto-queue completion.
			await deps.withPlan(channel.id, plan =>
				exclusive(plan, async () => {
					if (!plan.buildRequested) requestBuild(plan, user.id);
				}));
			void drafted.ended
				.then(
					() => autoQueueAfterDraft(input, drafted.planRevision),
					() => clearBuildRequested(channel.id, user.id),
				)
				.finally(() => drafted.release?.());
			return { status: "drafting", planRevision: drafted.planRevision };
		}

		let queued = await queueExplicitBuild({
			documentId: channel.id,
			repositoryId: channel.repositoryId,
			userId: user.id,
			planRevision: inspection.planRevision,
			graphVersion: inspection.graphVersion,
			graphRevision: inspection.graphRevision,
			...(inspection.retryOf ? { retryOf: inspection.retryOf } : {}),
			approvedBy: user.login,
			...(input.idempotencyKey ? { operationKey: input.idempotencyKey } : {}),
		});
		if (queued.ok) {
			return queued.waiting
				? { status: "queued", build: queued.build, ...queued.waiting }
				: { status: "started", build: queued.build };
		}
		return {
			status: "refused",
			code: queued.code,
			...(queued.message ? { message: queued.message } : {}),
		};
	}

	return {
		available,
		unavailable,
		queueExplicitBuild,
		queueExplicitRebuild,
		startPlanBuild,
	};
}
