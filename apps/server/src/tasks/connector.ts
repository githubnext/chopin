import { z } from "zod";
import { requestedByNote } from "../github/attribution";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import type { LaunchLine } from "@chopin/protocol/launch-lines";
import { launchLines, logLaunchLines } from "../launch-lines";
import { APP_TOKEN_PROTOCOL, isPool, RESUME_PROTOCOL, serves } from "../experiments/connections";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import type { Connection, Connections, DurableRun, Grant } from "../experiments/connections";
import { ExperimentError } from "@chopin/experiment";
import { fail } from "../experiments/service";
import { buildEnding, stoppedIn } from "./build-ending";
import { LIFECYCLE_TOOLS, lifecycleCall } from "../mcp/lifecycle";
import { exclusive, source } from "../plan/service";
import type { Plan } from "../plan/service";
import type { BuildRequest } from "@chopin/protocol/implementation";
import type { Chat as Wire } from "@chopin/protocol";
import { claimImplementation, reportImplementationLifecycle } from "./plan-graphs";
import {
	pickBuild,
	placeBuild,
	readRebuild,
	rebindBuild,
	rebuildReportSchema,
	renewQueued,
	reportBuild,
	reportRebuild,
	runner,
	unclaimBuild,
} from "./builds";
import type { PullRequestState } from "./builds";
import { implementationLifecycle } from "./lifecycle";
import { unapprovedContext } from "./open-decisions";

import {
	ARCHIVED,
	connectorError,
	DISCONNECTED,
	MACHINE_GONE,
	MACHINE_LOST,
	NO_ROOM,
	REBUILD_UNREPORTED,
	RESTARTED,
	UNRESPONSIVE,
	WITHDRAWN,
} from "./build-reasons";

export { ARCHIVED, DISCONNECTED, MACHINE_GONE, MACHINE_LOST, RESTARTED, UNRESPONSIVE, WITHDRAWN };
export const RESUMING =
	"Chopin restarted and is waiting for this machine's connector to come back. Retry in a few seconds.";
/**
 * How long after it starts a server waits, by default, for a machine to come back and carry on with
 * a build it was running before the restart: ten minutes, as long as the connector keeps an agent
 * running without reaching Chopin, so a slow deploy or a host reboot does not end it.
 * `CHOPIN_BUILD_RESUME_MS` changes it.
 */
export const RESUME_MS = 600_000;
/**
 * How long a machine that came back may go without carrying on its build before the build ends: a
 * heartbeat's allowance, as a connector still running the build renews it within seconds of
 * registering again. Its runs renew every 10 seconds, and retry a failed renewal no more than 10
 * seconds apart, on whatever connection is current (`renew_implementation_build`), so the first
 * renewal on a new connection comes within about 10 seconds: six times inside this.
 */
export const RECONNECTED_MS = 60_000;
/** The states of a build that holds or waits for a slot on its machine. */
const ACTIVE = new Set(["queued", "starting", "running"]);

export type WithPlan = <T>(id: string, action: (plan: Plan) => Promise<T>) => Promise<T>;

export function implementationSchemas(
	runScoped: boolean,
	rebuild = false,
): Record<string, z.ZodType<Record<string, unknown>>> {
	if (!runScoped) {
		let id = z.string().uuid();
		return {
			// Protocol 4: with `planners`, the connector's Planner poll, naming the documents whose
			// Planners it runs, those stopped for good there that Chopin still assigns (`held`), and those
			// that yielded whose launch there hasn't gone yet (`leaving`, `PlannerPoll`); it is answered
			// only with what it should run, never with work.
			wait_for_work: z.object({
				planners: z.array(z.string().min(1).max(100)).max(64).optional(),
				held: z.array(z.string().min(1).max(100)).max(64).optional(),
				leaving: z.array(z.string().min(1).max(100)).max(64).optional(),
			}).strict(),
			// A connector that runs several builds at once names the document whose build it claims.
			claim_implementation_build: z.object({ id, documentId: id.optional() }).strict(),
			renew_implementation_build: z.object({
				id,
				documentId: id.optional(),
				progress: z.string().min(1).max(2000).optional(),
			}).strict(),
			report_implementation_build: z.object({
				id,
				documentId: id.optional(),
				state: z.enum(["running", "stopped", "failed"]),
				session: z.string().min(1).max(128).optional(),
				/**
				 * Kept only where it is exactly a reason Chopin writes: a failed turn's from the fixed
				 * set, or the connector's own sentence. Anything else, such as an older connector's
				 * agent's words, is told by its kind (`classifyIncoming`).
				 */
				error: z.string().max(2000).transform(text =>
					// A refusal for room names what the machine runs, someone else's too: never kept.
					connectorError(text)
				).optional(),
				/** A failed build's: when its agent's model provider's wait ends (see `BuildRequest`). */
				retryAt: z.number().int().positive().optional(),
				/** A failed build's whose agent never started: what it last printed, for the server's log alone. */
				lines: launchLines.optional(),
				/** Kept across the connector's retries of one report, so a repeat is recognized. */
				idempotencyKey: z.string().uuid().optional(),
			}).strict().refine(
				report => report.retryAt === undefined || report.state === "failed",
				"only a failed build has a time to try again",
			).refine(
				report => report.lines === undefined || report.state === "failed",
				"only a failed build has lines it printed",
			),
		};
	}
	if (rebuild) {
		return { read_rebuild: z.object({}).strict(), report_rebuild: rebuildReportSchema };
	}
	return {
		read_implementation: z.object({}).strict(),
		...Object.fromEntries(LIFECYCLE_TOOLS.map(tool => {
			let { id: _id, runId: _run, ...properties } = tool.inputSchema.properties;
			return [
				tool.name,
				z.fromJSONSchema({
					...tool.inputSchema,
					type: "object" as const,
					properties: JSON.parse(JSON.stringify(properties)),
					required: tool.inputSchema.required.filter(key => key !== "id" && key !== "runId"),
				}) as z.ZodType<Record<string, unknown>>,
			];
		})),
	};
}

/**
 * Next steps for a lifecycle refusal a coding agent can fix. `retry` marks refusals that a parallel
 * call in the same batch may still resolve, so the server retries them before answering.
 */
const REFUSALS: Record<string, Record<string, { retry?: true; advice: string }>> = {
	start_task: {
		dependency: {
			retry: true,
			advice:
				"A task this one depends on is not complete. Finish it with report_pr then complete_task, and retry start_task with the same idempotencyKey.",
		},
		"task-state": {
			advice:
				"The task is already in progress or completed. Continue with report_pr and complete_task.",
		},
	},
	block_task: {
		"task-state": {
			advice:
				"The task is already blocked or completed. Call start_task to resume a blocked task before blocking it again.",
		},
	},
	report_pr: {
		"task-state": {
			retry: true,
			advice:
				"The task has not started. Call start_task for it, then retry report_pr with the same idempotencyKey.",
		},
		"pull-request": {
			advice:
				"report_pr needs the pull request's full GitHub URL and a state of open, merged or closed. Fix the arguments and retry.",
		},
		"no-change": {
			advice:
				"The task was completed as needing no code change, so it takes no pull request. Move on to the next task.",
		},
	},
	report_rebuild: {
		"pull-request-closed": {
			advice:
				"A pull request read_rebuild lists under closedPullRequests was closed or merged by a person. Never push to it, reopen it or recreate its branch. Put that work on one new draft pull request on a new branch, name the new pull request in the report instead, and call report_rebuild again.",
		},
	},
	complete_task: {
		"already-complete": {
			advice:
				"The task is already complete. Nothing more to report for it; move on to the next task.",
		},
		"pull-request": {
			retry: true,
			advice:
				"The task has no pull request yet. Call report_pr for it, wait for that call to finish, then retry complete_task with the same idempotencyKey. If the task needed no code change, call complete_task with noChange instead.",
		},
		"no-change-pull-request": {
			advice:
				"The task has a pull request, so it changed code. Call complete_task without noChange.",
		},
		"no-change": {
			advice:
				"noChange needs a non-empty reason and Markdown evidence of what was checked. Fix the arguments and retry.",
		},
		"task-state": {
			retry: true,
			advice:
				"The task is not in progress. Call start_task (and report_pr) for it, then retry complete_task with the same idempotencyKey.",
		},
	},
};

export function implementationConnector(
	withPlan: WithPlan,
	connections: Connections,
	documentUrl: (id: string) => Promise<string>,
	documentExists: (id: string) => Promise<boolean>,
	/** Whether a prototype is executing on a connection; a build queued behind it waits. */
	prototyping?: (connectionId: string) => Promise<boolean>,
	options: {
		retryMs?: number;
		retries?: number;
		resumeMs?: number;
		/**
		 * Whether a connection may take work on a document now: a pool machine that takes new work
		 * and has what the document needs. Without it, any pool machine.
		 */
		mayTake?: (connection: Connection, documentId: string) => Promise<boolean>;
		/** The GitHub login of a person, for the agent to credit in the pull requests it opens. */
		login?: (userId: string) => Promise<string | undefined>;
		/** Their GitHub name and noreply email, once a launch token was issued for them. */
		identity?: (userId: string) => { name: string; email: string } | undefined;
		/**
		 * The state on GitHub of each of a build's live pull requests that can be read, with the
		 * access of the machine running it. One left out is unknown.
		 */
		pullRequestStates?: (
			build: BuildRequest,
			urls: readonly string[],
		) => Promise<ReadonlyMap<string, PullRequestState>>;
		/** Where a document was before it was renamed, as full URLs; its old addresses still resolve. */
		earlierUrls?: (id: string) => Promise<string[]>;
		/**
		 * Whether a build's token for `repository` (`owner/name`) may change `.github/workflows`
		 * (GITHUB_APP_WORKFLOW_REPOSITORIES). Where it may not, the agent is told so before it starts,
		 * and how that is allowed. Without it, none may.
		 */
		workflowEdits?: (repository: string) => boolean;
		/** Whether a document is archived, so a build still waiting for a slot in it never starts. */
		archived?: (id: string) => Promise<boolean>;
		/**
		 * The model and thinking level chosen in a document's Chat, which its Planner runs: its build's
		 * claim carries them (empty where nobody chose), and the connector runs them where the run's AI
		 * accounts offer them. Undefined where nobody chose.
		 */
		modelChoice?: (id: string) => Promise<Wire.ModelChoice | undefined>;
		/**
		 * The pool's line, which a build asked for on the pool waits in (`connectionId` is
		 * `POOL_CHOICE` until a pool machine admits it), told of each such build the sweep finds:
		 * one that waits, or one bound to the pool machine that runs it, so a restart builds the line
		 * back.
		 */
		pool?: {
			waiting(build: BuildRequest, documentId: string): Promise<void>;
			running(build: BuildRequest, documentId: string): Promise<void>;
			/**
			 * A build back from a pool machine that can no longer take it waits in the pool's line
			 * again; or, when no pool machine has what it needs, the words it ends with.
			 */
			handBack(build: BuildRequest, documentId: string): Promise<ClassifiedReason | undefined>;
			/**
			 * End the copy a build its machine claimed left there (its tokens, AI launches and
			 * database login); false while it can't be ended.
			 */
			endCopy(build: BuildRequest, documentId: string): Promise<boolean>;
			/** A pool build back in the pool's line goes back in its queue too, at its place. */
			requeue(buildId: string): void;
		};
	} = {},
) {
	let mayTake = options.mayTake ?? (async (connection: Connection) => isPool(connection));
	/**
	 * When this process started, on the clock that only moves forward: a build it never connected may
	 * still resume until the window ends, and a step of the wall clock neither ends it sooner nor
	 * keeps it later.
	 */
	let started = performance.now();
	let resumeMs = options.resumeMs ?? RESUME_MS;
	/**
	 * Whether a build was claimed before this process started, by a connection it never knew, and
	 * may still be resumed by its machine: within the window, and, once its machine has come back,
	 * only for a heartbeat's allowance. The sweep, the agent's answers and the takeover by the
	 * machine's new connection all ask this, so they agree.
	 */
	/**
	 * Whether a starting or running build may still be carried on by its machine: its heartbeat came
	 * within the window its connector itself waits out while Chopin is out of reach (the same window
	 * a build gets after a restart). A build runs as long as its work does, so a network blip shorter
	 * than that never ends it; a machine that comes back within it takes the build over on its new
	 * connection.
	 */
	let reachable = (build: BuildRequest) => build.expiresAt + resumeMs > Date.now();
	let resuming = (build: BuildRequest) => {
		if (
			!build.resumable || connections.known(build.connectionId)
			|| !["starting", "running"].includes(build.state)
			|| performance.now() - started >= resumeMs
		) return false;
		let back = build.machineId ? connections.connectedFor(build.machineId) : undefined;
		return back === undefined || back < RECONNECTED_MS;
	};
	/**
	 * What the agent of a build or rebuild is told when its repository's workflow edits weren't
	 * allowed: its token lacks GitHub's Workflows permission, so GitHub refuses any push that adds or
	 * changes a file under `.github/workflows`. Work that needs one says, in words that say how it is
	 * allowed, why it stopped, rather than retry the push: a build blocks its task with `block_task`; a
	 * rebuild, which has no `block_task`, reports it in `report_rebuild`. Nothing where they were
	 * allowed.
	 */
	let workflowEdits = (build: BuildRequest, rebuild: boolean) => {
		let repository = build.checkout.repository;
		if (options.workflowEdits?.(repository)) return;
		let blocked = `Workflow edits are off for ${repository}, so Chopin's builds can't change files `
			+ "under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to "
			+ `add ${repository} to GITHUB_APP_WORKFLOW_REPOSITORIES.`;
		let refused = "Leave every file under .github/workflows unchanged: GitHub refuses a push from "
			+ `this ${rebuild ? "rebuild" : "build"} that adds or changes one. If `;
		return {
			workflowEdits: {
				allowed: false,
				instructions: rebuild
					? refused + "the change needs a workflow edit, don't retry the push: in report_rebuild, "
						+ "give each outstanding task it stops the outcome blocked with workflowEdits.blocked as "
						+ "its blocker, and otherwise put workflowEdits.blocked in the summary."
					: refused
						+ "a task needs a workflow change, don't retry the push: call block_task for it "
						+ "with workflowEdits.blocked as the reason.",
				blocked,
			},
		};
	};
	/**
	 * What the agent of a build is told besides the document: who asked for it, and the note for
	 * every pull request it opens. A connector that takes the GitHub App's installation tokens
	 * (protocol 7) pushes as the App's bot, so every build credits the person who asked: in each
	 * pull request, its reviewers and each commit's co-author. An older one pushes with the machine
	 * owner's account, so only a build on someone else's machine says whose request it was.
	 */
	let requestedBy = async (plan: Plan, build: BuildRequest, connection: Connection) => {
		if ((connection.protocol ?? 1) >= APP_TOKEN_PROTOCOL) {
			let login = await options.login?.(build.user);
			let known = options.identity?.(build.user);
			let who = login ?? "the person who asked";
			return {
				requestedBy: {
					...(login ? { login } : {}),
					...(known ? { name: known.name, email: known.email } : {}),
					instructions: `${who} asked for this build. Its commits and pull requests come from `
						+ "Chopin's GitHub App, so credit them: put pullRequestNote, unchanged, at the end of "
						+ "the body of every pull request you open or update"
						+ (login ? `, and request a review from ${login} on it` : "")
						+ (known
							? `; end every commit message with the trailer \`Co-authored-by: ${known.name} <${known.email}>\`.`
							: "."),
					pullRequestNote: requestedByNote(login, await documentUrl(plan.id)),
				},
			};
		}
		if (build.machineOwner === undefined) return;
		let asked = await options.login?.(build.user) ?? "a teammate";
		let owner = connection.login;
		return {
			requestedBy: {
				login: asked,
				instructions:
					`${asked} asked for this build, which runs on ${owner}'s machine with ${owner}'s GitHub account, so its pull requests come from ${owner}. Put pullRequestNote, unchanged, at the end of the body of every pull request you open or update.`,
				pullRequestNote: `Requested by ${asked} in ${await documentUrl(
					plan.id,
				)}. Built by a coding agent on ${owner}'s machine, with ${owner}'s GitHub account.`,
			},
		};
	};
	let tracked = new Set<string>();
	/**
	 * The machine each watched document's build was last known on, from the list a starting process
	 * reads, so a machine's connection reads its own documents rather than every watched one.
	 */
	let bound = new Map<string, string>();
	let forget = (id: string) => {
		tracked.delete(id);
		bound.delete(id);
	};
	// Lifecycle calls of one run apply in arrival order, one at a time.
	let chains = new Map<string, Promise<unknown>>();
	let serial = <T>(key: string, action: () => Promise<T>): Promise<T> => {
		let operation = (chains.get(key) ?? Promise.resolve()).then(action, action);
		let settled = operation.catch(() => {});
		chains.set(key, settled);
		void settled.then(() => {
			if (chains.get(key) === settled) chains.delete(key);
		});
		return operation;
	};
	/**
	 * The builds holding a slot on a connection's machine that are still queued or running, in the
	 * order they got one; a finished one gives its slot to the next build waiting there.
	 */
	let held = async (connection: Connection) => {
		let builds: Array<{ documentId: string; build: BuildRequest }> = [];
		let checked = new Set<string>();
		// Bounded: each pass checks at least one document it had not, or ends.
		for (let pass = 0; pass <= 100; pass++) {
			let next = connections.heldBy(connection.id).find(id => !checked.has(id));
			if (next === undefined) break;
			checked.add(next);
			let build: BuildRequest | undefined;
			try {
				if (!await documentExists(next)) {
					connections.release(next);
					continue;
				}
				// Decided under the document's lock, which a newer build of it takes its slot under too,
				// so a slot it just took is never given back for the build before it.
				build = await withPlan(next, async plan => {
					let build = plan.builds.at(-1);
					if (
						build && ACTIVE.has(build.state)
						&& (build.machineId === undefined || build.machineId === connection.machineId)
					) {
						// One waiting on this live connection stays claimable, however late the sweep runs.
						if (
							build.state === "queued" && build.connectionId === connection.id
							&& build.expiresAt <= Date.now()
						) {
							await renewQueued(plan, build.id);
							return plan.builds.at(-1);
						}
						return build;
					}
					// A build that ended, or went to another machine, gives its slot here back.
					connections.release(next, connection.machineId);
				});
			} catch {
				continue;
			}
			if (build) builds.push({ documentId: next, build });
		}
		return builds;
	};
	/** End a queued build that will never start, giving its slot to the next build in line. */
	let withdraw = async (plan: Plan, build: BuildRequest, error = ARCHIVED) => {
		await reportBuild(plan, runner(build), build.connectionId, build.id, {
			state: "failed",
			error,
		});
		connections.release(plan.id, build.machineId);
		forget(plan.id);
	};
	/**
	 * The documents whose builds are still going on a machine, earliest asked for first: those
	 * holding or waiting for its slots, and those a starting process found bound to it.
	 */
	let buildsOn = async (machineId: string) => {
		let found: Array<{ id: string; build: string; at: number; state: string; user: string }> = [];
		let ids = new Set(connections.machineDocuments(machineId));
		for (let [id, bindTo] of bound) if (bindTo === machineId) ids.add(id);
		for (let id of ids) {
			let build = await documentExists(id).then(
				exists => exists ? withPlan(id, async plan => plan.builds.at(-1)) : undefined,
				() => undefined,
			).catch(() => undefined);
			if (build && ACTIVE.has(build.state) && build.machineId === machineId) {
				tracked.add(id);
				found.push({
					id,
					build: build.id,
					at: Date.parse(build.createdAt),
					state: build.state,
					user: build.user,
				});
			} else if (bound.get(id) === machineId) bound.delete(id);
		}
		return found.sort((a, b) => a.at - b.at);
	};
	/**
	 * Move a queued build whose connection is gone, or isn't its machine's newest, to the newest live
	 * connection of its machine that may take it, in line by when it was asked for. Without one, it
	 * waits as long as a running build's machine may come back, then ends as one would. One waiting in
	 * the pool's line has no connection to lose: it stays there until a pool machine admits it.
	 */
	let rehome = (id: string) =>
		withPlan(id, async plan => {
			let build = plan.builds.at(-1);
			if (!build || build.state !== "queued" || build.connectionId === POOL_CHOICE) return;
			let from = build.connectionId;
			let newest = build.machineId ? connections.newest(build.machineId) : undefined;
			if (newest?.id === from) return;
			let target = newest && newest.owner === runner(build) && serves(newest, build.repositoryId)
					&& (build.machineOwner === undefined || await mayTake(newest, id))
				? newest
				: undefined;
			if (target) {
				if (!await rebindBuild(plan, build.id, from, target.id)) return;
				// The machine is the same: one holding a slot keeps it, one waiting keeps its place.
				connections.take(target.id, id, Date.parse(build.createdAt), true, build.user);
				connections.wakeMachine(target.machineId);
				console.info(
					`chopin: queued build ${build.id} of document ${id} moved from connection ${from} to `
						+ `${target.id} of machine ${target.machineId}`,
				);
				return;
			}
			if (connections.get(from)) return;
			// How long its connection has been gone, on the clock that only moves forward: since it
			// ended, or, for one an earlier process held, since this one started.
			let gone = connections.endedFor(from)
				?? (connections.known(from) ? 0 : performance.now() - started);
			if (gone < resumeMs) {
				await renewQueued(plan, build.id);
				return;
			}
			let error = !connections.known(from) ? RESTARTED : DISCONNECTED;
			console.warn(
				`chopin: queued build ${build.id} of document ${id} on connection ${from} of machine `
					+ `${build.machineId ?? "unknown"} ended - ${error}`,
			);
			await reportBuild(plan, runner(build), from, build.id, { state: "failed", error });
			connections.release(id, build.machineId);
			forget(id);
		});
	/** Sweep one document's build: end it, renew it, or note it to move, as its machine stands. */
	/**
	 * Builds a teammate's or pool machine claimed but had no room to start, by document, whose copy
	 * there couldn't be ended yet: each sweep tries again, and nothing ends them meanwhile.
	 */
	let unstarted = new Map<string, { buildId: string; connectionId: string }>();
	/**
	 * Put a build its machine claimed but had no room to start back in the line at its place, once
	 * its copy there has ended, for any machine. Kept in `unstarted` while the copy can't be ended.
	 */
	let notRun = async (plan: Plan, build: BuildRequest, connectionId: string) => {
		if (!await options.pool!.endCopy(build, plan.id)) {
			unstarted.set(plan.id, { buildId: build.id, connectionId });
			return;
		}
		unstarted.delete(plan.id);
		if (!await unclaimBuild(plan, build.id, connectionId, POOL_CHOICE)) return;
		connections.release(plan.id, build.machineId);
		bound.delete(plan.id);
		options.pool!.requeue(build.id);
	};
	let sweepOne = async (id: string, homeless: Array<{ id: string; at: number }>) => {
		if (!await documentExists(id)) {
			connections.release(id);
			forget(id);
			return;
		}
		await withPlan(id, async plan => {
			let build = plan.builds.at(-1);
			let waiting = unstarted.get(id);
			if (waiting && build?.id === waiting.buildId && build.state === "starting") {
				await notRun(plan, build, waiting.connectionId);
				return;
			}
			unstarted.delete(id);
			if (!build || !ACTIVE.has(build.state)) {
				if (build) connections.release(id);
				forget(id);
				return;
			}
			let connected = !!connections.get(build.connectionId);
			// One the line gave a machine that no longer takes it (it drains, or lacks what the
			// document now needs) would only expire there unclaimed: it goes back in the line for
			// another, never withdrawn, and ends only when no machine could take it now.
			if (connected && build.state === "queued" && build.kind !== "rebuild") {
				let held = connections.get(build.connectionId)!;
				if (!await mayTake(held, id)) {
					let refused = options.pool ? await options.pool.handBack(build, id) : WITHDRAWN;
					connections.release(id, build.machineId);
					bound.delete(id);
					if (
						refused === undefined
						&& await placeBuild(plan, build.id, build.connectionId, { connectionId: POOL_CHOICE })
					) return;
					await reportBuild(plan, runner(build), held.id, build.id, {
						state: "failed",
						error: refused ?? WITHDRAWN,
					});
					forget(id);
					return;
				}
			}
			if (build.state === "queued" && await options.archived?.(id)) {
				await withdraw(plan, build);
				return;
			}
			// One that waits in the line keeps its place there until a machine admits it.
			if (build.state === "queued" && build.connectionId === POOL_CHOICE) {
				await renewQueued(plan, build.id);
				await options.pool?.waiting(build, id);
				return;
			}
			// One the line gave a machine counts there, as after a restart.
			if (build.kind !== "rebuild" && build.machineId) await options.pool?.running(build, id);
			if (build.state === "queued") {
				let newest = build.machineId ? connections.newest(build.machineId) : undefined;
				if (!connected || newest && newest.id !== build.connectionId) {
					homeless.push({ id, at: Date.parse(build.createdAt) });
					return;
				}
				// It waits for a slot, or holds one its connector claims once it has room: its
				// connection is live, so it keeps its place whatever it waits for.
				connections.take(build.connectionId, id, Date.parse(build.createdAt), true, build.user);
				await renewQueued(plan, build.id);
				return;
			}
			// Its machine may still come back after the restart and carry on with it.
			if (resuming(build)) return;
			// Its own connection has gone quiet while its machine is back on one it opened after it, as
			// when its connector stopped and its service started it again. A connector still running
			// the build renews it on the new connection within seconds of registering, which moves the
			// build there, so one that hasn't, a heartbeat's allowance on, started without it. The
			// allowance is counted on the clock that only moves forward, so a step of the wall clock
			// never cuts it short.
			let back = !connected && build.machineId
				? connections.backFor(build.machineId, build.connectionId)
				: undefined;
			let left = back !== undefined && back >= RECONNECTED_MS;
			// Otherwise ended only once no heartbeat came for the whole window its connector waits out
			// while Chopin is out of reach, whatever else its connection says: after a blip, the
			// machine's first request may come before the heartbeat that renews the build.
			if (!left && connections.known(build.connectionId) && reachable(build)) return;
			// Say what happened: Chopin restarted since the build's connection opened, the machine is
			// gone, or its agent went quiet while the machine stayed connected.
			// One its machine's restarted connector came back without: the machine running it stopped.
			let error = left
				? MACHINE_LOST
				: connected
				? UNRESPONSIVE
				: !connections.known(build.connectionId) && !build.resumable
				? RESTARTED
				: build.machineId && connections.machine(build.machineId).length
				? UNRESPONSIVE
				: DISCONNECTED;
			console.warn(
				`chopin: build ${build.id} of document ${id} on connection ${build.connectionId} `
					+ `of machine ${build.machineId ?? "unknown"} ended - ${error}`,
			);
			await reportBuild(plan, runner(build), build.connectionId, build.id, {
				state: "failed",
				error,
			});
			connections.release(id, build.machineId);
			forget(id);
		});
	};
	let api = {
		/** Watch a document's build, on `machineId` where that is known. */
		track(id: string, machineId?: string) {
			tracked.add(id);
			if (machineId !== undefined) bound.set(id, machineId);
		},
		/**
		 * A build of a document that is still queued or running, as the GitHub token for it needs it:
		 * its repository, who asked for it and when, and the machine it is on now: the one its record
		 * names, or, for a build recorded before machines were, the machine of the live connection it
		 * names.
		 */
		async build(documentId: string, id: string) {
			if (!await documentExists(documentId)) return undefined;
			return await withPlan(documentId, async plan => {
				let build = plan.builds.find(item => item.id === id);
				if (!build || !["queued", "starting", "running"].includes(build.state)) return undefined;
				let machineId = build.machineId ?? connections.get(build.connectionId)?.machineId;
				return {
					repository: build.checkout.repository,
					starter: build.user,
					startedAt: Date.parse(build.createdAt),
					...(build.checkout.branch ? { baseBranch: build.checkout.branch } : {}),
					...(build.signOutGeneration === undefined
						? {}
						: { signOutGeneration: build.signOutGeneration }),
					...(machineId ? { machineId } : {}),
				};
			});
		},
		/**
		 * Accept a build's durable run credential again after a restart, for the connection that holds
		 * its build now. Until its machine comes back and takes the build over, the agent is asked to
		 * retry; a credential whose build has ended is refused.
		 */
		async adopt(token: string, run: DurableRun) {
			if (!await documentExists(run.documentId)) return;
			await withPlan(run.documentId, async plan => {
				let build = plan.builds.find(item => item.id === run.id);
				if (!build?.resumable || (build.kind === "rebuild") !== (run.kind === "rebuild")) return;
				tracked.add(plan.id);
				if (connections.get(build.connectionId)) {
					connections.adopt(token, build.connectionId, run);
					if (["starting", "running"].includes(build.state)) {
						connections.hold(build.connectionId, plan.id, undefined, build.user);
					}
					return;
				}
				if (build !== plan.builds.at(-1) || !["starting", "running"].includes(build.state)) {
					fail("build-inactive");
				}
				if (resuming(build)) fail("unavailable", RESUMING);
			});
		},
		/**
		 * The builds a connection may claim now, in the order they got a slot: those holding one on its
		 * machine that are still queued and bound to it, none while a prototype or investigation runs
		 * on the machine or it already runs as many builds as it may. Each names its document, so a
		 * connector running several builds says which one it claims.
		 */
		async offers(connection: Connection) {
			return (await api.poll(connection)).offers;
		},
		/**
		 * What one poll of a connection may take, read once: the builds it may claim (as `offers`
		 * says) and whether any build still queued or running holds a slot on its machine.
		 */
		async poll(connection: Connection) {
			let builds = await held(connection);
			let offers: Array<{ id: string; kind: "implementation"; documentId: string }> = [];
			let busy = builds.length > 0;
			// A prototype or investigation still bound to the machine's earlier connection runs there too.
			for (let value of connections.machine(connection.machineId)) {
				if (await prototyping?.(value.id)) return { offers, busy };
			}
			// A machine already running as many builds as it now may, after its owner lowered the
			// count, claims nothing more: the build that waits is offered once one ends.
			let running = builds.filter(({ build }) => build.state !== "queued").length;
			if (running >= connections.capacity(connection.machineId)) return { offers, busy };
			for (let { documentId, build } of builds) {
				if (
					build.state !== "queued" || build.connectionId !== connection.id
					|| runner(build) !== connection.owner
				) continue;
				// A pool machine is offered the build only while it may still take it.
				if (
					build.machineOwner !== undefined && !await mayTake(connection, documentId)
				) {
					continue;
				}
				connections.offered(build.id, documentId);
				offers.push({ id: build.id, kind: "implementation", documentId });
			}
			return { offers, busy };
		},
		/** Whether any build still queued or running holds a slot on a connection's machine. */
		async busy(connection: Connection) {
			return (await held(connection)).length > 0;
		},
		/**
		 * A claim of build `id` was refused for a reason that lasts: its document was archived, or its
		 * machine's owner can no longer push to its repository. That build alone, if it still waits,
		 * ends saying why, as checked again under the document's lock, and its slot goes on.
		 */
		async refused(
			documentId: string,
			id: string,
			why: "archived" | "forbidden",
			error: ClassifiedReason,
		) {
			if (!await documentExists(documentId)) return;
			await withPlan(documentId, async plan => {
				let build = plan.builds.at(-1);
				if (build?.id !== id || build.state !== "queued") return;
				if (why === "archived" && options.archived && !await options.archived(documentId)) return;
				await withdraw(plan, build, error);
			});
		},
		/** Whether a connection's machine has a slot for another build, once finished ones gave theirs. */
		async room(connection: Connection) {
			await held(connection);
			return connections.room(connection.id);
		},
		/**
		 * The builds still going on a machine, earliest asked for first, read before its new connection
		 * opens, so `place` can give them their slots and places back the moment it does.
		 */
		going(machineId: string) {
			return buildsOn(machineId);
		},
		/**
		 * A machine's connection just opened, under its admission, so no request takes a slot first:
		 * the builds running there hold their slots and those waiting take their places in line, by
		 * when they were asked for, as after a restart that forgot them. Each is checked again under
		 * its document's lock, so one that ended, or a newer build of the document that went to
		 * another machine, is left alone. Each still names the connection it was bound to until
		 * `connected` moves it.
		 */
		async place(
			connection: Connection,
			builds: Array<{ id: string; build: string; at: number; state: string; user: string }>,
		) {
			let still = async ({ id, build }: { id: string; build: string }) =>
				await documentExists(id).catch(() => false) && await withPlan(id, async plan => {
					let latest = plan.builds.at(-1);
					return latest?.id === build && ACTIVE.has(latest.state)
						&& latest.machineId === connection.machineId;
				}).catch(() => false);
			for (let row of builds) {
				if (row.state !== "queued" && await still(row)) {
					connections.hold(connection.id, row.id, row.at, row.user);
				}
			}
			for (let row of builds) {
				if (row.state === "queued" && await still(row)) {
					connections.take(connection.id, row.id, row.at, true, row.user);
				}
			}
		},
		/**
		 * A machine was disconnected from Chopin (revoked, unpaired or its authorization gone): every
		 * build of it ends at once, and its slot with it: those that waited for it, and those it was
		 * running, whatever their connection was doing, as one a blip had ended.
		 */
		/**
		 * A pool machine admitted the pool's build of a document: it moves from the pool to the
		 * machine's connection and takes its place in the machine's line. False when the build no
		 * longer waits in the pool.
		 */
		async placePool(documentId: string, buildId: string, connection: Connection) {
			if (!await documentExists(documentId)) return false;
			return withPlan(documentId, async plan => {
				let build = plan.builds.at(-1);
				if (build?.id !== buildId) return false;
				let to = {
					connectionId: connection.id,
					machineId: connection.machineId,
					...(connection.owner !== build.user ? { machineOwner: connection.owner } : {}),
				};
				if (!await placeBuild(plan, buildId, POOL_CHOICE, to)) return false;
				tracked.add(documentId);
				bound.set(documentId, connection.machineId);
				await connections.admitting(connection.machineId, async () => {
					connections.take(
						connection.id,
						documentId,
						Date.parse(build.createdAt),
						false,
						build.user,
					);
				});
				connections.wakeMachine(connection.machineId);
				return true;
			});
		},
		/** A document's build `buildId`, while it is the latest and still queued or running. */
		async poolBuild(documentId: string, buildId: string) {
			if (!await documentExists(documentId).catch(() => false)) return undefined;
			return withPlan(documentId, async plan => {
				let build = plan.builds.at(-1);
				return build?.id === buildId && ACTIVE.has(build.state)
					? structuredClone(build)
					: undefined;
			});
		},
		/**
		 * The pool machine running a document's build `buildId` was lost: one it hadn't claimed goes
		 * back to the pool's line (`requeued`); one it was running ends saying so (`reported`). With
		 * `unclaimedOnly`, as when the machine drains, one it runs is left to finish.
		 */
		async lostPool(documentId: string, buildId: string, machineId: string, unclaimedOnly = false) {
			if (!await documentExists(documentId).catch(() => false)) return undefined;
			return withPlan(documentId, async plan => {
				let build = plan.builds.at(-1);
				if (build?.id !== buildId || !ACTIVE.has(build.state) || build.machineId !== machineId) {
					return undefined;
				}
				if (unclaimedOnly && build.state !== "queued") return undefined;
				connections.release(documentId, machineId);
				bound.delete(documentId);
				if (
					build.state === "queued"
					&& await placeBuild(plan, buildId, build.connectionId, { connectionId: POOL_CHOICE })
				) return "requeued" as const;
				await reportBuild(plan, runner(build), build.connectionId, build.id, {
					state: "failed",
					error: MACHINE_LOST,
				});
				forget(documentId);
				return "reported" as const;
			});
		},
		async revoked(machineId: string) {
			let ids = new Set([...(await buildsOn(machineId)).map(row => row.id), ...tracked]);
			for (let id of ids) {
				if (!await documentExists(id).catch(() => false)) continue;
				await withPlan(id, async plan => {
					let build = plan.builds.at(-1);
					if (!build || !ACTIVE.has(build.state) || build.machineId !== machineId) return;
					await reportBuild(plan, runner(build), build.connectionId, build.id, {
						state: "failed",
						error: build.state === "queued" ? MACHINE_GONE : DISCONNECTED,
					});
					connections.release(id, machineId);
					forget(id);
				}).catch(error =>
					console.error(`chopin: could not end the build of document ${id} -`, error)
				);
			}
		},
		/**
		 * A starting process finds, with `read`, the documents an earlier one left with a build still
		 * going, and gives them back (`recover`): a few tries at first (`backoff`), while nothing starts
		 * on any machine for at most `holdMs`; then builds start, and a lookup that hasn't succeeded
		 * yet is tried again every `retryMs` until one does, so no build waits for its document to be
		 * opened to come back. Resolves once one has.
		 */
		async restore(
			read: () => Promise<Array<{ id: string; machineId?: string }>>,
			timing: {
				holdMs?: number;
				retryMs?: number;
				backoff?: number[];
				sleep?: (ms: number) => Promise<void>;
			} = {},
		) {
			let sleep = timing.sleep ?? ((ms: number) => Bun.sleep(ms));
			let once = async () => {
				try {
					await api.recover(await read());
					return true;
				} catch (error) {
					console.error(
						"chopin: could not give machines the builds an earlier process left -",
						error,
					);
					return false;
				}
			};
			let first = (async () => {
				for (let wait of [...timing.backoff ?? [1000, 3000, 9000], undefined]) {
					if (await once()) return true;
					if (wait === undefined) return false;
					await sleep(wait);
				}
				return false;
			})();
			let held = Promise.withResolvers<false>();
			let timer = setTimeout(() => held.resolve(false), timing.holdMs ?? 60_000);
			timer.unref?.();
			let done = await Promise.race([first, held.promise]);
			clearTimeout(timer);
			connections.recovered();
			if (done || await first) return;
			while (!await once()) await sleep(timing.retryMs ?? 60_000);
		},
		/**
		 * A starting process found the documents whose builds are still going, and their machines: on
		 * each machine connected already, its builds take their slots and places back by when they
		 * were asked for, beside what was asked for since, and move to its connection.
		 */
		async recover(found: Array<{ id: string; machineId?: string }>) {
			for (let { id, machineId } of found) api.track(id, machineId);
			// Those waiting in the line take their places back there first, by when they were asked for.
			for (let { id, machineId } of found) {
				if (machineId !== undefined || !await documentExists(id).catch(() => false)) continue;
				await withPlan(id, async plan => {
					let build = plan.builds.at(-1);
					if (build?.state === "queued" && build.connectionId === POOL_CHOICE) {
						await options.pool?.waiting(build, id);
					}
				}).catch(error =>
					console.error(`chopin: could not put the build of document ${id} back in line -`, error)
				);
			}
			let machines = new Set(found.flatMap(({ machineId }) => machineId ? [machineId] : []));
			for (let machineId of machines) {
				let builds = await connections.admitting(machineId, async () => {
					let newest = connections.newest(machineId);
					if (!newest) return [];
					let going = await buildsOn(machineId);
					await api.place(newest, going);
					return going;
				}).catch(error => {
					console.error(`chopin: could not give machine ${machineId} its builds back -`, error);
					return [];
				});
				await api.connected(builds);
			}
		},
		/** Then the queued builds bound to the machine's earlier connections move to its new one. */
		async connected(builds: Array<{ id: string; state: string }>) {
			for (let { id, state } of builds) if (state === "queued") await rehome(id).catch(() => {});
		},
		/** Move a document's queued build to its machine's newest connection, if its own is gone. */
		settle(id: string) {
			tracked.add(id);
			return rehome(id).catch(() => {});
		},
		/**
		 * Agents often send start_task, report_pr and complete_task in one parallel batch. Serializing
		 * them per run and briefly retrying order-dependent refusals lets the batch land in order.
		 */
		async call(connection: Connection, grant: Grant, name: string, args: Record<string, unknown>) {
			let run = grant.run;
			if (!run || !LIFECYCLE_TOOLS.some(tool => tool.name === name)) {
				return api.invoke(connection, grant, name, args);
			}
			let retries = options.retries ?? 4;
			for (let attempt = 0;; attempt++) {
				try {
					return await serial(run.id, () => api.invoke(connection, grant, name, args));
				} catch (error) {
					let refusal = error instanceof ExperimentError ? REFUSALS[name]?.[error.code] : undefined;
					if (!refusal) throw error;
					if (refusal.retry && attempt < retries) {
						await new Promise(resolve => setTimeout(resolve, options.retryMs ?? 250));
						continue;
					}
					fail((error as ExperimentError).code, refusal.advice);
				}
			}
		},
		/**
		 * The document a connector call is about: its run credential's, the run this process handed
		 * out under that build id, or the build its connection was given.
		 */
		document(connection: Connection, grant: Grant, args: Record<string, unknown>) {
			let runId = typeof args.id === "string" ? args.id : undefined;
			let holds = connections.heldBy(connection.id);
			return grant.run?.documentId ?? args.documentId as string | undefined
				?? (runId && connections.runDocument(runId))
				?? (holds.length === 1 ? holds[0] : undefined);
		},
		/** One connector call, unserialized. */
		async invoke(
			connection: Connection,
			grant: Grant,
			name: string,
			args: Record<string, unknown>,
		) {
			let runId = grant.run?.id ?? (typeof args.id === "string" ? args.id : undefined);
			let caller = `connection ${connection.id} of machine ${connection.machineId}`;
			let documentId = api.document(connection, grant, args);
			if (!documentId) {
				// A build this process never handed out was claimed before Chopin restarted, which
				// forgot every connection and run with it.
				if (runId && !grant.run && name !== "claim_implementation_build") {
					console.warn(
						`chopin: refused ${name} for build ${runId} from ${caller} - server-restarted`,
					);
					fail("server-restarted", RESTARTED);
				}
				console.warn(`chopin: refused ${name} from ${caller} - build-forbidden, no build`);
				// An older connector stops at any claim refusal but the few it moves on from.
				fail(name === "claim_implementation_build" ? "invalid-state" : "build-forbidden");
			}
			tracked.add(documentId);
			return withPlan(documentId, async plan => {
				function refuse(refused: string, build?: BuildRequest, message?: string): never {
					// A claim of work its connector was offered is refused for that work alone: an older
					// connector stops at any other code, so it hears the one it moves on from.
					let code = name === "claim_implementation_build" ? "invalid-state" : refused;
					console.warn(
						`chopin: refused ${name} for build ${runId ?? "none"} of document ${plan.id} from `
							+ `${caller} - ${code}`
							+ (build
								? `; build ${build.id} is ${build.state} on connection ${build.connectionId} `
									+ `of machine ${build.machineId ?? "unknown"}`
								: ""),
					);
					fail(code, message);
				}
				// Only a landed report stops a rebuild, so a retried report after that is the same
				// success, even once a newer rebuild has queued behind it.
				if (grant.run?.kind === "rebuild" && name === "report_rebuild") {
					let own = plan.builds.find(item => item.id === grant.run!.id);
					if (
						own?.kind === "rebuild" && own.state === "stopped" && grant.run.generation === 1
						&& own.connectionId === connection.id && runner(own) === connection.owner
					) {
						let report = rebuildReportSchema.safeParse(args);
						if (!report.success) fail("invalid-request");
						// The same report: its tasks landed as a live run, or its commits are recorded.
						let commits = plan.live?.commits ?? [];
						if (
							plan.lifecycle.history.some(item => item.run.id === own.id)
							|| report.data.commits.every(commit =>
								commits.some(item =>
									item.sha === commit.sha.toLowerCase()
									&& item.pullRequest.toLowerCase() === commit.pullRequest.toLowerCase()
								)
							)
						) return { state: "stopped" };
						fail("build-inactive");
					}
				}
				// Cleanup may release this assignment or queue another build before the agent finishes.
				// Only a landed rebuild accepts the controller's late renewal or successful exit.
				if (
					!grant.run && (name === "renew_implementation_build"
						|| name === "report_implementation_build" && args.state === "stopped")
				) {
					let own = plan.builds.find(item => item.id === args.id);
					if (
						own?.kind === "rebuild" && own.state === "stopped"
						&& own.connectionId === connection.id && runner(own) === connection.owner
						&& serves(connection, own.repositoryId)
					) {
						return name === "renew_implementation_build"
							? { accepted: true, state: "stopped" }
							: { accepted: true };
					}
				}
				let build = plan.builds.at(-1);
				// A person stopped it in Chopin: its machine hears who did, not that it was refused.
				if (
					build && !grant.run && build.id === args.id && build.stoppedBy !== undefined
					&& build.state === "failed" && runner(build) === connection.owner
					&& (build.machineId !== undefined
						? build.machineId === connection.machineId
						: build.connectionId === connection.id)
					&& ["renew_implementation_build", "report_implementation_build"].includes(name)
				) {
					console.info(
						`chopin: told ${caller} that build ${build.id} of document ${plan.id} was stopped `
							+ "in Chopin",
					);
					fail("build-stopped", stoppedIn(build.stoppedBy));
				}
				// Chopin restarted since the build's connection opened. Its machine may carry on with a
				// resumable build for a while; any other is over. One in the line is on no connection.
				let restarted = !!build && !grant.run && build.id === args.id
					&& build.connectionId !== POOL_CHOICE && !connections.known(build.connectionId);
				if (restarted && !resuming(build!)) {
					// One that ended since, as when someone stopped it in Chopin, says so instead.
					if (build!.resumable && !["starting", "running"].includes(build!.state)) {
						refuse("build-inactive", build);
					}
					refuse("server-restarted", build, RESTARTED);
				}
				// The connector registered its machine again, as after a dropped request or a restart, so
				// the build's heartbeat and reports now come on a newer connection of the same machine and
				// owner.
				if (
					build && !grant.run && build.connectionId !== connection.id && build.id === args.id
					&& build.machineId === connection.machineId && runner(build) === connection.owner
					&& serves(connection, build.repositoryId)
					&& (
						["renew_implementation_build", "report_implementation_build"].includes(name)
							&& ["starting", "running"].includes(build.state)
						// A claim whose answer was lost comes again on the machine's new connection.
						|| name === "claim_implementation_build" && build.state === "starting"
					)
					&& (restarted || reachable(build))
				) {
					let from = build.connectionId;
					if (await rebindBuild(plan, build.id, from, connection.id)) {
						connections.rebind(from, connection, plan.id, build.id);
						console.info(
							`chopin: build ${build.id} of document ${plan.id} moved from connection ${from} `
								+ `to ${connection.id} of machine ${connection.machineId}, which registered `
								+ `again${restarted ? " after Chopin restarted" : ""}; ${name} continues it`,
						);
						build = plan.builds.at(-1)!;
					}
				}
				// Only a call naming its document must find it assigned; a protocol 2 to 5 connector names
				// none, and keeps resolving through the run this process handed out.
				if (
					!grant.run && args.documentId !== undefined && name !== "claim_implementation_build"
					&& !connections.holding(connection.id, documentId)
				) {
					refuse("build-forbidden", build);
				}
				if (
					!build || build.connectionId !== connection.id || runner(build) !== connection.owner
					|| !serves(connection, build.repositoryId)
					|| build.id !== (grant.run?.id ?? args.id)
				) refuse("build-forbidden", build);
				// A build that runs holds a slot on its machine, even after a restart forgot it.
				if (["starting", "running"].includes(build.state)) {
					connections.hold(connection.id, plan.id, undefined, build.user);
				}
				if (grant.run) {
					let rebuild = build.kind === "rebuild";
					if (
						grant.run.kind !== (rebuild ? "rebuild" : "implementation")
						|| grant.run.generation !== 1
						|| build.state !== "running" || !reachable(build)
					) refuse("build-inactive", build);
					if (rebuild) {
						if (name === "read_rebuild") {
							let states = options.pullRequestStates && plan.live?.target
								? await options.pullRequestStates(build, plan.live.pullRequests).catch(() =>
									undefined
								)
								: undefined;
							let read = await readRebuild(plan, build.id, {
								...(states ? { states } : {}),
								document: {
									url: await documentUrl(plan.id),
									earlierUrls: await options.earlierUrls?.(plan.id).catch(() => []) ?? [],
								},
							}) ?? fail("build-inactive");
							return {
								...read,
								...await requestedBy(plan, build, connection),
								...workflowEdits(build, true),
							};
						}
						if (name !== "report_rebuild") fail("tool-forbidden");
						let report = rebuildReportSchema.safeParse(args);
						if (!report.success) fail("invalid-request");
						let result = await reportRebuild(plan, build.id, report.data);
						if (result.kind === "refused") {
							fail(result.reason, REFUSALS.report_rebuild?.[result.reason]?.advice);
						}
						if (!ACTIVE.has(plan.builds.at(-1)!.state)) {
							connections.release(plan.id, connection.machineId);
						}
						return { state: "stopped" };
					}
					if (name === "read_implementation") {
						return exclusive(plan, async () => ({
							document: {
								id: plan.id,
								revision: plan.revision,
								source: source(plan),
								url: await documentUrl(plan.id),
							},
							graph: plan.graph?.versions.at(-1),
							run: plan.execution
								?? plan.lifecycle.history.find(item => item.run.id === build.id)?.run,
							...implementationLifecycle({
								graph: plan.graph!,
								execution: plan.execution,
								lifecycle: plan.lifecycle,
							}),
							...unapprovedContext(plan.records.values()),
							...await requestedBy(plan, build, connection),
							...workflowEdits(build, false),
							...(build.planSource ? { planSource: structuredClone(build.planSource) } : {}),
						}));
					}
					let parsed = lifecycleCall(name, { ...args, id: plan.id, runId: build.id });
					if (!parsed.known || !parsed.input) fail("invalid-request");
					let result = await reportImplementationLifecycle(plan, parsed.input);
					if (result.kind === "refused") fail(result.reason);
					return { state: result.kind };
				}
				if (name === "claim_implementation_build") {
					// Read before anything is claimed, so a choice that can't be read leaves the build waiting
					// rather than claimed with no answer. Nobody's choice is sent as an empty one, so the
					// connector tells it from a Chopin that sends none.
					let modelChoice = options.modelChoice && (await options.modelChoice(plan.id) ?? {});
					let claimed = (picked: BuildRequest) => ({
						build: picked,
						live: false,
						documentId: plan.id,
						source: { ...picked.checkout, repositoryId: picked.repositoryId },
						runToken: connections.runToken(
							connection.id,
							plan.id,
							picked.id,
							1,
							picked.kind === "rebuild" ? "rebuild" : "implementation",
						),
						...(modelChoice ? { modelChoice } : {}),
						// Its connector may say when a failed build can run again (`retryAt`), and what its
						// agent last printed where it never started (`lines`).
						takesRetryAt: true,
						takesLines: true,
						// Asked for by someone other than the machine's owner: its connector runs it apart from
						// everything of the owner's.
						...(picked.user !== connection.owner ? { guest: true as const } : {}),
					});
					// Its machine claimed it and the answer was lost: the same claim, on this connection.
					if (build.state === "starting") {
						if (build.expiresAt <= Date.now()) refuse("build-expired", build);
						return claimed(build);
					}
					// A build waiting on a live connection is renewed by the sweep, which may run late:
					// its connector asking for it is what counts, and the claim renews it.
					// Archived since it was offered: it never starts, and its slot goes to the next.
					if (await options.archived?.(plan.id)) {
						await withdraw(plan, build);
						fail("invalid-state", ARCHIVED);
					}
					// A pool machine claims only while it may still take the requester's work.
					if (build.machineOwner !== undefined && !await mayTake(connection, plan.id)) {
						refuse("build-forbidden", build);
					}
					// A prototype or investigation on the machine, even on its earlier connection, runs alone.
					for (let value of connections.machine(connection.machineId)) {
						if (await prototyping?.(value.id)) fail("workspace-busy");
					}
					// Checked last, with nothing awaited before the claim commits: a build starts only while
					// it holds a slot and the machine runs fewer claimed builds than it may now.
					if (
						!connections.holding(connection.id, plan.id)
						|| connections.claimedOn(connection.machineId, plan.id)
							>= connections.capacity(connection.machineId)
					) fail("workspace-busy");
					let picked = await pickBuild(
						plan,
						connection.owner,
						connection.id,
						connections.durable && (connection.protocol ?? 1) >= RESUME_PROTOCOL,
					);
					if (!picked) fail("build-already-claimed");
					connections.hold(connection.id, plan.id, Date.parse(picked.createdAt), picked.user);
					return claimed(picked);
				}
				// A report whose answer was lost comes again with the same key; the build already shows it.
				if (
					name === "report_implementation_build" && args.idempotencyKey !== undefined
					&& build.reportKey === args.idempotencyKey
				) {
					let ending = args.state !== "running" && plan.graph
						? buildEnding(
							{ graph: plan.graph, execution: plan.execution, lifecycle: plan.lifecycle },
							build,
						)
						: undefined;
					return { accepted: true, ...(ending ? { ending } : {}) };
				}
				if (!["starting", "running"].includes(build.state) || !reachable(build)) {
					refuse("build-inactive", build);
				}
				if (name === "renew_implementation_build") {
					await reportBuild(plan, connection.owner, connection.id, build.id, {
						state: build.state as "running" | "starting",
						expiresAt: Date.now() + 60_000,
						progress: args.progress as string | undefined,
					});
				} else if (name === "report_implementation_build") {
					let { documentId: _document, idempotencyKey: reportKey, lines, ...sent } = args as {
						documentId?: string;
						state: "running" | "stopped" | "failed";
						session?: string;
						error?: ClassifiedReason;
						retryAt?: number;
						lines?: LaunchLine[];
						idempotencyKey?: string;
					};
					let report: typeof sent & { reportKey?: string } = { ...sent, reportKey };
					if (build.kind === "rebuild" && report.state === "stopped") {
						// Only report_rebuild lands a rebuild; ending without it leaves the live base alone.
						report = {
							state: "failed",
							error: REBUILD_UNREPORTED,
							reportKey,
						};
					}
					if (report.state === "running") {
						if (!report.session || build.state !== "starting") fail("invalid-state");
					}
					// A rebuild leaves the document open, so it never claims or locks the graph.
					if (report.state === "running" && report.session && build.kind !== "rebuild") {
						let claim = await claimImplementation(plan, {
							planRevision: build.planRevision,
							graphRevision: build.graphRevision,
							run: {
								id: build.id,
								user: build.user,
								client: { name: "chopin-acp", version: "0.1.0" },
								session: report.session,
								graphVersion: build.graphVersion,
								graphRevision: build.graphRevision,
								planRevision: build.planRevision,
								repository: build.checkout.repository,
								branch: `chopin/implement-${build.id.slice(0, 8)}`,
								commit: build.checkout.commit,
								startedAt: new Date().toISOString(),
							},
						});
						if (claim.kind !== "started") fail("build-claim-refused");
					}
					// A teammate's or the pool's build its machine claimed but had no room to start goes back
					// in line at its place, once its copy there has ended (now, or at a later sweep while
					// storage can't end it): never ended for that (G16).
					if (
						report.state === "failed" && report.error === NO_ROOM && build.state === "starting"
						&& build.kind !== "rebuild" && options.pool
					) {
						await notRun(plan, build, connection.id);
						return { accepted: true };
					}
					await reportBuild(plan, connection.owner, connection.id, build.id, report);
					// Once, as the build ends with the report: a repeat of it returned above, and a build
					// put back in line didn't fail.
					logLaunchLines(
						`build ${build.id} of document ${plan.id} on machine ${connection.machineId}`,
						lines,
					);
					// Its slot goes to the next build waiting on the machine now, not at the next poll.
					if (report.state !== "running") connections.release(plan.id, connection.machineId);
					// The machine's terminal and journal say how the build ended, as Chopin does.
					let ending = report.state !== "running" && plan.graph
						? buildEnding(
							{ graph: plan.graph, execution: plan.execution, lifecycle: plan.lifecycle },
							plan.builds.at(-1)!,
						)
						: undefined;
					if (ending) return { accepted: true, ending };
				} else fail("tool-forbidden");
				return { accepted: true };
			});
		},
		/**
		 * A connector that says it is leaving ends its builds now, persisted before they are announced.
		 * The sweep still catches a connector that was killed without saying so.
		 */
		async disconnected(connectionId: string) {
			for (let id of tracked) {
				if (!await documentExists(id)) continue;
				await withPlan(id, async plan => {
					let build = plan.builds.at(-1);
					// A queued build waits for its machine to connect again, as the sweep decides.
					if (
						build?.connectionId !== connectionId || !["starting", "running"].includes(build.state)
					) return;
					await reportBuild(plan, runner(build), connectionId, build.id, {
						state: "failed",
						error: DISCONNECTED,
					});
					connections.release(id, build.machineId);
					forget(id);
				});
			}
		},
		async sweep() {
			let homeless: Array<{ id: string; at: number }> = [];
			for (let id of tracked) {
				// One document that can't be read now never keeps the others from being swept.
				try {
					await sweepOne(id, homeless);
				} catch (error) {
					console.error(`chopin: could not sweep the build of document ${id} -`, error);
				}
			}
			// Earliest asked for first, so they keep their order on the connection they move to.
			homeless.sort((a, b) => a.at - b.at);
			for (let { id } of homeless) await rehome(id).catch(() => {});
		},
	};
	return api;
}
export type ImplementationConnector = ReturnType<typeof implementationConnector>;
