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
import { PLANNER_NAME } from "@chopin/protocol/planner-name";

import type { Source } from "@chopin/experiment";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import type {
	BuildRequest,
	HeldBuild,
	PlanSource,
	WaitingForPlanner,
} from "@chopin/protocol/implementation";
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
	| "planner-unavailable"
	| "sign-in-required"
	/** A Planner's call no longer made in a turn Chopin can name a person for (`TURN_REQUIRED`). */
	| "turn-required"
	/** The caller's `mayQueue` said the person may not start it. */
	| "build-not-allowed"
	/** The caller's `mayQueue` couldn't read whether the person may start it just then. */
	| "build-access-unchecked";

/**
 * How the build a one-click Build's draft was for ended up, once its draft turn ended: queued, or
 * why it didn't start, as a clause that follows "Build didn’t start: "; or, where the caller's
 * `mayQueue` said so, not queued because the person it is for may not (`not-allowed`) or that
 * couldn't be read just then (`unchecked`).
 */
export type DraftedBuild =
	| { kind: "queued"; build: BuildRequest }
	| { kind: "ended"; reason: string }
	| { kind: "not-allowed" }
	| { kind: "unchecked" };

/** Why a one-click Build's build didn't start, each a clause that follows "Build didn’t start: ". */
export const BUILD_CANCELLED = "it was cancelled";
export const BUILD_ACTIVE = "another build of this document is running";
export const DOCUMENT_CHANGED = `the document changed while ${PLANNER_NAME} broke it into tasks. `
	+ "Select Build plan to build it as it is now";
export const NO_TASKS = `${PLANNER_NAME} couldn’t break the plan into tasks. `
	+ "Select Build plan to try once more";
export const BUILD_DIDNT_START = "the build couldn’t start. Select Build plan to try once more";

/** Why the line refused a one-click Build's build, as a clause that follows "Build didn’t start: ". */
function queueRefusal(
	queued: { code: BuildPlanRefusalCode; message: string; machineRefused?: boolean },
): string {
	if (queued.machineRefused) return lowered(queued.message);
	switch (queued.code) {
		case "no-workspace":
			return "no machine can take this document’s build. "
				+ "Ask whoever runs this Chopin server to add runners";
		case "implementation-active":
			return BUILD_ACTIVE;
		case "revision-conflict":
			return DOCUMENT_CHANGED;
		case "not-ready":
			return queued.message === "build request was cancelled"
				? BUILD_CANCELLED
				: `resolve ${queued.message} first`;
		default:
			return BUILD_DIDNT_START;
	}
}

/** A sentence's first letter lowered, so it reads on after "Build didn’t start: ". */
function lowered(sentence: string): string {
	return sentence.charAt(0).toLowerCase() + sentence.slice(1).replace(/\.$/, "");
}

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
	/**
	 * Told once how the build ended up when this call answers `drafting`: the build its draft led
	 * to, or why none started. A caller that takes it says in Chat why a build didn't start.
	 */
	settled?: (outcome: DraftedBuild) => void;
	/**
	 * Asked just before any build this call leads to is queued, by every path (at once, or once a
	 * draft ends, which may be long after this call): whether the person it is for may still start
	 * it (`true`), may not (`false`), or that can't be read now.
	 */
	mayQueue?: () => Promise<boolean | undefined>;
	/**
	 * Told which draft of tasks (`TaskDraft.id`) this call started, when it answers `drafting` with
	 * a draft of its own; never for one it joined.
	 */
	drafting?: (draftId: string) => void;
	/**
	 * When the person asked for it, on the database's clock, before their sign-in was last checked
	 * for it, as a kept Build plan press was stamped: what any build this call leads to counts from
	 * (`ExplicitBuildInput.asked`), however long a draft takes.
	 */
	asked?: Date;
	/** Its person's sign-out generation, read with `asked` (`ExplicitBuildInput.signOutGeneration`). */
	signOutGeneration?: number;
};

/**
 * Where a build waits for a slot on its machine, which runs as many builds at once as it can: its
 * place in line (1 is next) and the machine's name, and `waitingForPlanner` while it waits only for
 * the room its document's Planner holds there.
 */
export type BuildWaiting = {
	position: number;
	machine: string;
	waitingForPlanner?: WaitingForPlanner;
};

export type StartPlanBuildResult =
	| { status: "started"; build: BuildRequest }
	| ({ status: "queued"; build: BuildRequest } & BuildWaiting)
	| ({ status: "already-building"; build: BuildRequest } & Partial<BuildWaiting>)
	| ({ status: "rebuilding"; build: BuildRequest } & Partial<BuildWaiting>)
	| { status: "drafting"; planRevision: number }
	/** Its session isn't running: the request is kept until it runs (`BuildHolds.startOrKeep`). */
	| { status: "held"; held: HeldBuild }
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
		/** The draft of tasks its turn is (`TaskDraft.id`), when the starter knows it. */
		draftId?: string;
		/** It joined a draft someone else had started, which isn't this call's to stop. */
		joined?: boolean;
		/**
		 * Resolves once the draft turn ends and has persisted any saved graph, with the words Chat
		 * said when the turn failed.
		 */
		ended: Promise<string | void>;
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
	/**
	 * Now on the database's clock, which signing a person out everywhere is stamped on: when a build
	 * is asked for, read before its person's standing is. This process's clock where there is none.
	 */
	now?: () => Promise<Date>;
	/**
	 * A person's sign-out generation now (`signOutGeneration`), read with `now` before their
	 * standing is: a build keeps it, and signing them out everywhere after it refuses that build.
	 */
	signOutGeneration?: (userId: string) => Promise<number>;
	connections: Connections;
	connector: Pick<ImplementationConnector, "room" | "settle" | "track">;
	/**
	 * Where a build of a document waits: the pool's line (a connection with `POOL_CHOICE` for its
	 * id), while some pool machine could ever take it; none otherwise. Throws `no-capable-machine`
	 * where only the document's needs stand in the way.
	 */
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
	 * for waits in the pool's line until a pool machine admits it; its place in that line.
	 */
	pool?: {
		asked(build: BuildRequest, documentId: string): Promise<number | undefined>;
		/** Every connected machine takes what it can from the line now, as its next poll would. */
		admitNow?(): Promise<void>;
		/** Where a waiting launch stands in the line, from 1. */
		position?(id: string): number | undefined;
		/** Whether a launch waiting in the line waits only for its document's Planner's room. */
		waitingForPlanner?(id: string): WaitingForPlanner | undefined;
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
	/** Asked last, after every lookup, just before the build is committed (`StartPlanBuildInput`). */
	mayQueue?: () => Promise<boolean | undefined>;
	/** Refuses `open-decisions` while a decision is open, as the build is recorded. */
	requireSettledDecisions?: boolean;
	/**
	 * When it was asked for, on the database's clock, before its person's sign-in was read
	 * (`BuildStarterDeps.now`); read as it is queued where not given.
	 */
	asked?: Date;
	/** Its person's sign-out generation, read with `asked` (`BuildStarterDeps.signOutGeneration`). */
	signOutGeneration?: number;
};

export type ExplicitRebuildInput = {
	documentId: string;
	repositoryId: string;
	userId: string;
	/** Asked last, after every lookup, just before the rebuild is committed. */
	mayQueue?: () => Promise<boolean | undefined>;
	/** As `ExplicitBuildInput.asked`. */
	asked?: Date;
	/** As `ExplicitBuildInput.signOutGeneration`. */
	signOutGeneration?: number;
};

/**
 * A caller's `mayQueue`, asked at the last step before a build is committed: nothing when the
 * person may start it, else the refusal that says they may not or that it couldn't be read now.
 */
async function notAllowed(
	mayQueue: (() => Promise<boolean | undefined>) | undefined,
): Promise<
	| {
		ok: false;
		code: "build-not-allowed" | "build-access-unchecked";
		message: string;
		httpStatus: number;
	}
	| undefined
> {
	let allowed = mayQueue ? await mayQueue() : true;
	if (allowed === true) return undefined;
	return allowed === false
		? { ok: false, code: "build-not-allowed", message: "build-not-allowed", httpStatus: 403 }
		: {
			ok: false,
			code: "build-access-unchecked",
			message: "build-access-unchecked",
			httpStatus: 409,
		};
}

export type BuildStarter = {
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
	/** Where a document's latest build stands in the pool's line, while it waits there. */
	waiting(documentId: string): Promise<BuildWaiting | undefined>;
};

export function createBuildStarter(deps: BuildStarterDeps): BuildStarter {
	let takers = deps.takers ?? (async () => []);

	/** Where a build waiting in the pool's line stands there, and for what, while it waits there. */
	function poolWaiting(id: string, position = deps.pool?.position?.(id)): BuildWaiting | undefined {
		if (!position) return undefined;
		let planner = deps.pool?.waitingForPlanner?.(id);
		return { position, machine: POOL_LABEL, ...(planner ? { waitingForPlanner: planner } : {}) };
	}

	/** The pool's line, where a build of `id` waits for a pool machine, while one could take it. */
	async function line(owner: string, repositoryId: string, id: string) {
		return (await takers(owner, repositoryId, id)).find(value => value.id === POOL_CHOICE);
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
		return admitted(input.documentId, await queueInLine(input));
	}

	/**
	 * Every connected machine takes what it can from the line now, as their polls would; the build
	 * as it stands then, with its place in the line while it still waits there.
	 */
	async function admitted<T extends { ok: true; build: BuildRequest; waiting?: BuildWaiting }>(
		documentId: string,
		queued: T | Exclude<Awaited<ReturnType<BuildStarter["queueExplicitRebuild"]>>, { ok: true }>,
	) {
		if (!queued.ok || !deps.pool?.admitNow) return queued;
		await deps.pool.admitNow();
		let now = await deps.withPlan(
			documentId,
			async plan => structuredClone(plan.builds.find(value => value.id === queued.build.id)),
		);
		let { waiting: _waiting, ...rest } = queued;
		if (now && now.connectionId !== POOL_CHOICE) return { ...rest, build: now };
		let waiting = poolWaiting(queued.build.id);
		return { ...rest, ...(waiting ? { waiting } : {}) };
	}

	async function queueInLine(
		input: ExplicitBuildInput,
	): ReturnType<BuildStarter["queueExplicitBuild"]> {
		let { documentId: id, repositoryId, userId } = input;
		let asked = input.asked ?? (deps.now ? await deps.now() : new Date());
		let generation = input.asked === undefined
			? await deps.signOutGeneration?.(userId)
			: input.signOutGeneration;
		let refused = await checkUnavailable(userId, repositoryId, id);
		if (refused) return refused;
		let connection = await line(userId, repositoryId, id);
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
		// It waits in the pool's line, for no machine yet.
		return deps.withPlan(id, async plan => {
			try {
				let build = await queueBuild(plan, {
					...(input.retryOf ? { retryOf: input.retryOf } : {}),
					planRevision: input.planRevision,
					graphVersion: input.graphVersion,
					graphRevision: input.graphRevision,
					user: userId,
					machineOwner: connection.owner,
					connectionId: connection.id,
					repositoryId,
					checkout,
					...(planSource ? { planSource } : {}),
					...(generation === undefined ? {} : { signOutGeneration: generation }),
					...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
					...(input.operationKey ? { operationKey: input.operationKey } : {}),
					...(input.requireBuildRequestedBy !== undefined
						? { requireBuildRequestedBy: input.requireBuildRequestedBy }
						: {}),
					// The person's access is read last, inside the plan's lock, just before the record.
					...(input.mayQueue ? { mayCommit: input.mayQueue } : {}),
					...(input.requireSettledDecisions ? { requireSettledDecisions: true } : {}),
				}, asked);
				return { ok: true as const, build, ...await waits(build, id) };
			} catch (error) {
				let message = error instanceof Error ? error.message : "build refused";
				let code: BuildPlanRefusalCode = message === "build-not-allowed"
						|| message === "build-access-unchecked" || message === "open-decisions"
					? message
					: message === "implementation is already active"
					? "implementation-active"
					: message === "plan source has changed"
					? "plan-source-unavailable"
					: message === "reviewed graph has changed"
					? "revision-conflict"
					: "not-ready";
				return { ok: false as const, code, message, httpStatus: 409 };
			}
		});
	}

	/** A build queued in the pool's line is watched from its commit, and its place there. */
	async function waits(build: BuildRequest, id: string) {
		deps.connector.track(id);
		let waiting = poolWaiting(build.id, await deps.pool?.asked(build, id));
		return waiting ? { waiting } : {};
	}

	async function queueExplicitRebuild(
		input: ExplicitRebuildInput,
	): ReturnType<BuildStarter["queueExplicitRebuild"]> {
		let { documentId: id, repositoryId, userId } = input;
		let asked = input.asked ?? (deps.now ? await deps.now() : new Date());
		let generation = input.asked === undefined
			? await deps.signOutGeneration?.(userId)
			: input.signOutGeneration;
		let refused = await checkUnavailable(userId, repositoryId, id);
		if (refused) return refused;
		// A pressed rebuild waits in the pool's line, as a build does.
		if (!await line(userId, repositoryId, id)) {
			return { ok: false, code: "no-workspace", message: "no-workspace", httpStatus: 409 };
		}
		let denied = await notAllowed(input.mayQueue);
		if (denied) return denied;
		let result = await deps.withPlan(id, plan =>
			queueRebuild(plan, {
				by: userId,
				asked,
				...(generation === undefined ? {} : { signOutGeneration: generation }),
				// One kept for its person, as `mayQueue` says, is recorded only while they stand.
				...(input.mayQueue ? { standing: true } : {}),
			}));
		if (result.kind === "not-allowed") {
			return {
				ok: false,
				code: "build-not-allowed",
				message: "build-not-allowed",
				httpStatus: 403,
			};
		}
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
		return admitted(id, { ok: true, build: result.build, ...await waits(result.build, id) });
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

	/**
	 * Queue the build a one-click Build's draft was for, once its turn has ended. Its outcome goes to
	 * `input.settled` when the caller asked for it, which then says in Chat why a build didn't start;
	 * otherwise this says it where it always has.
	 */
	async function autoQueueAfterDraft(
		input: StartPlanBuildInput,
		expectedRevision: number,
		/** What Chat said when the draft turn failed. */
		failure?: string | void,
	): Promise<void> {
		let { channel, user } = input;
		let outcome: DraftedBuild = { kind: "ended", reason: BUILD_DIDNT_START };
		/** Said in Chat for a caller that doesn't take the outcome itself. */
		let refusal: string | undefined;
		try {
			let candidate = await deps.withPlan(channel.id, plan =>
				exclusive(plan, async () => {
					let ended = (reason: string) => {
						requestBuild(plan, undefined);
						outcome = { kind: "ended", reason };
						return undefined;
					};
					let req = plan.buildRequested;
					if (!req || req.by !== user.id) {
						outcome = { kind: "ended", reason: BUILD_CANCELLED };
						return undefined;
					}
					if (buildActive(plan)) return ended(BUILD_ACTIVE);
					if (req.revision !== plan.revision || plan.revision !== expectedRevision) {
						return ended(DOCUMENT_CHANGED);
					}
					let version = plan.graph?.versions.at(-1);
					if (!version || version.planRevision !== plan.revision) {
						// A draft turn that failed says why, in Chat's own words.
						return ended(
							failure ? `${PLANNER_NAME} couldn’t draft the tasks: ${lowered(failure)}` : NO_TASKS,
						);
					}
					if (
						input.requireSettledDecisions
						&& unapprovedDecisions(plan.records.values()).length > 0
					) {
						return ended("answer the open decisions first");
					}
					let ready = await planningReadiness(plan, plan.revision);
					if (!ready.ok) {
						if (ready.draft) refusal = ready.draft;
						return ended(ready.draft ?? `resolve ${ready.blockers.join(" and ")} first`);
					}
					let eligibility = claimEligibility(plan.lifecycle, version, "probe");
					if (!eligibility.ok) return ended("this revision of the document is already built");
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
				if (refusal && !input.settled) await refused(channel.id, refusal);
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
				...(input.mayQueue ? { mayQueue: input.mayQueue } : {}),
				...(input.requireSettledDecisions ? { requireSettledDecisions: true } : {}),
				...(input.asked ? { asked: input.asked } : {}),
				...(input.signOutGeneration === undefined
					? {}
					: { signOutGeneration: input.signOutGeneration }),
			});
			if (queued.ok) {
				outcome = { kind: "queued", build: queued.build };
				return;
			}
			if (queued.code === "build-not-allowed" || queued.code === "build-access-unchecked") {
				outcome = { kind: queued.code === "build-not-allowed" ? "not-allowed" : "unchecked" };
				await clearBuildRequested(channel.id, user.id);
				return;
			}
			// Only when nothing can take it: a machine that runs as many builds as it can queues it.
			console.warn(
				`chopin: the build of document ${channel.id} its tasks were drafted for did not start - `
					+ queued.code,
			);
			outcome = { kind: "ended", reason: queueRefusal(queued) };
			await clearBuildRequested(channel.id, user.id);
			// The plan went back to a draft between the draft and the queue: say so in Chat.
			if (queued.code === "not-ready" && !input.settled) await refused(channel.id, queued.message);
		} catch (error) {
			console.error("chopin: could not auto-queue build after draft -", error);
			outcome = { kind: "ended", reason: BUILD_DIDNT_START };
			await clearBuildRequested(channel.id, user.id);
		} finally {
			input.settled?.(outcome);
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
			let waiting = result.build.connectionId === POOL_CHOICE
				? poolWaiting(result.build.id)
				: undefined;
			return waiting ? { ...result, ...waiting } : result;
		}

		if (inspection.kind === "rebuild") {
			let rebuilt = await queueExplicitRebuild({
				documentId: channel.id,
				repositoryId: channel.repositoryId,
				userId: user.id,
				...(input.mayQueue ? { mayQueue: input.mayQueue } : {}),
				...(input.asked ? { asked: input.asked } : {}),
				...(input.signOutGeneration === undefined
					? {}
					: { signOutGeneration: input.signOutGeneration }),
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
					// The revision this call was for, which a request kept until the session runs builds.
					...(drafted.kind === "planner-not-attached"
						? { planRevision: inspection.planRevision }
						: {}),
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
					failure => autoQueueAfterDraft(input, drafted.planRevision, failure),
					async () => {
						await clearBuildRequested(channel.id, user.id);
						input.settled?.({ kind: "ended", reason: NO_TASKS });
					},
				)
				.finally(() => drafted.release?.());
			if (drafted.draftId !== undefined && !drafted.joined) input.drafting?.(drafted.draftId);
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
			...(input.mayQueue ? { mayQueue: input.mayQueue } : {}),
			...(input.requireSettledDecisions ? { requireSettledDecisions: true } : {}),
			...(input.asked ? { asked: input.asked } : {}),
			...(input.signOutGeneration === undefined
				? {}
				: { signOutGeneration: input.signOutGeneration }),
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

	async function waiting(documentId: string) {
		let build = await deps.withPlan(documentId, async plan => plan.builds.at(-1));
		return build?.state === "queued" && build.connectionId === POOL_CHOICE
			? poolWaiting(build.id)
			: undefined;
	}

	return {
		unavailable,
		queueExplicitBuild,
		queueExplicitRebuild,
		startPlanBuild,
		waiting,
	};
}
