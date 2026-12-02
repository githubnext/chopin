/** The hosted persistence boundary for implementation graphs. */

import { claim, Graphs } from "./graphs";
import { claimEligibility, historyFor, implementationLifecycle, transition } from "./lifecycle";
import { markPlanState, planStateBlocker } from "./plan-state";
import * as Comments from "../comments/service";
import { drain, exclusive, persistExclusive, source } from "../plan/service";
import { broadcast } from "../wire";
import { announceImplementation } from "./notifications";

import type { Plan } from "../plan/service";
import type { ClaimInput, ClaimResult, Graph, GraphAdapter, Result } from "./graphs";
import type { LifecycleInput, LifecycleResult } from "./lifecycle";
import type { PlanStateMark, PlanStateOutcome } from "./plan-state";

const adapter: GraphAdapter<Plan> = {
	async transact(plan, change): Promise<Result<Graph>> {
		return exclusive(plan, async () => {
			// Reading the revisions, changing the graph, and committing its sidecar
			// state are one room operation. A plan change therefore cannot land
			// between the comparison and the durable record.
			let result = change({ graph: plan.graph, revision: plan.revision });
			if (!result.ok) return result;
			let previous = plan.graph;
			plan.graph = result.value;
			try {
				await persistExclusive(plan);
				announceImplementation(plan);
				return result;
			} catch (error) {
				plan.graph = previous;
				throw error;
			}
		});
	},
};

/** The graph service for a live hosted plan. */
export function implementationGraphs(): Graphs<Plan> {
	return new Graphs(adapter);
}

/** Drain accepted work, then durably lock one approved graph for implementation. */
export async function claimImplementation(plan: Plan, input: ClaimInput): Promise<ClaimResult> {
	if (plan.execution) {
		return claim({ graph: plan.graph, revision: plan.revision, execution: plan.execution }, input);
	}
	plan.claiming = true;
	try {
		await drain(plan);
		return await exclusive(plan, async () => {
			let version = plan.graph?.versions.at(-1);
			let eligibility = version
				&& claimEligibility(plan.lifecycle, version, input.run.id);
			if (eligibility && !eligibility.ok) {
				return { kind: "refused", reason: eligibility.reason };
			}
			let result = claim({
				graph: plan.graph,
				revision: plan.revision,
				execution: plan.execution,
			}, input);
			if (result.kind !== "started") return result;
			let previous = plan.graph;
			plan.graph = result.graph;
			plan.execution = result.run;
			try {
				await persistExclusive(plan);
				announceImplementation(plan);
				return result;
			} catch {
				plan.graph = previous;
				plan.execution = undefined;
				return { kind: "refused", reason: "durability" };
			}
		});
	} finally {
		plan.claiming = false;
	}
}

/** Persist one lifecycle transition before publishing its projection. */
export function reportImplementationLifecycle(
	plan: Plan,
	input: LifecycleInput,
): Promise<LifecycleResult> {
	return exclusive(plan, async () => {
		if (!plan.graph) return { kind: "refused", reason: "inactive" };
		let build = plan.persistence.liveBuild && !plan.live
			? plan.builds.find(item => item.id === plan.execution?.id)
			: undefined;
		let result = transition(
			{
				graph: plan.graph,
				execution: plan.execution,
				lifecycle: plan.lifecycle,
			},
			input,
			!!build,
		);
		if (result.kind !== "accepted") return result;
		let previous = {
			graph: plan.graph,
			execution: plan.execution,
			lifecycle: plan.lifecycle,
			live: plan.live,
		};
		plan.graph = result.state.graph;
		plan.execution = result.state.execution;
		plan.lifecycle = result.state.lifecycle;
		let archived = result.state.lifecycle.history.at(-1);
		// Without LIVE_BUILD a browser build that delivered still records its built source, so the
		// document can count later edits and a person can build them onto the same pull requests.
		let manual = !plan.persistence.liveBuild && !plan.live && !result.state.execution
				&& archived?.run.id === previous.execution?.id
			? plan.builds.find(item => item.id === archived?.run.id && item.kind !== "rebuild")
			: undefined;
		if (manual) {
			let finished = historyFor(result.state.graph, result.state.lifecycle).at(-1);
			if (finished?.outcome.kind === "implemented" || finished?.outcome.kind === "delivered") {
				plan.live = {
					buildId: manual.id,
					user: manual.user,
					repositoryId: manual.repositoryId,
					checkout: structuredClone(manual.checkout),
					baseRevision: plan.revision,
					baseSource: source(plan),
					pullRequests: [
						...new Set(
							finished.progress.tasks.flatMap(task =>
								task.state === "completed" && task.pullRequest ? [task.pullRequest.url] : []
							),
						),
					],
				};
			}
		}
		if (build && !result.state.execution && archived?.run.id === build.id && archived.live) {
			let delivered = historyFor(result.state.graph, result.state.lifecycle).at(-1)!;
			plan.live = {
				buildId: build.id,
				user: build.user,
				repositoryId: build.repositoryId,
				checkout: structuredClone(build.checkout),
				baseRevision: plan.revision,
				baseSource: source(plan),
				pullRequests: [
					...new Set(
						delivered.progress.tasks.flatMap(task =>
							task.state === "completed" && task.pullRequest ? [task.pullRequest.url] : []
						),
					),
				],
			};
		}
		try {
			await persistExclusive(plan, true);
		} catch {
			plan.graph = previous.graph;
			plan.execution = previous.execution;
			plan.lifecycle = previous.lifecycle;
			plan.live = previous.live;
			return { kind: "refused", reason: "durability" };
		}
		announceImplementation(plan);
		broadcast(plan.server, plan.id, {
			kind: "plan:lifecycle",
			ts: 0,
			...implementationLifecycle(result.state),
		});
		return result;
	});
}

/**
 * Whether the plan can be turned into implementation work. Open decisions never hold it back:
 * the coding agent proceeds on its best judgment and is told which ones were still unanswered.
 */
export function implementationReadiness(
	plan: Plan,
	revision: unknown,
): { ok: true; revision: number } | { ok: false; blockers: string[] } {
	let blockers: string[] = [];
	if (Comments.outstanding(plan).length > 0) {
		blockers.push("accepted comments awaiting plan changes");
	}
	if (typeof revision !== "number" || !Number.isInteger(revision) || revision !== plan.revision) {
		blockers.push("invalid plan revision");
	}
	return blockers.length > 0 ? { ok: false, blockers } : { ok: true, revision: plan.revision };
}

/**
 * Record-backed blockers shared by drafting, first builds and rebuilds, and the plan's state: a
 * plan marked a draft, or marked ready on an earlier revision, holds every build.
 */
export async function planningReadiness(plan: Plan, revision: unknown) {
	let investigations = (await plan.persistence.storage.experiments.list(plan.id))
		.filter(value => value.buildBlocker)
		.map(value => ({ id: value.id, brief: value.brief, reason: value.buildBlocker! }));
	let ready = implementationReadiness(plan, revision);
	let blockers = ready.ok ? [] : [...ready.blockers];
	if (investigations.length > 0) blockers.push("required investigations");
	let draft = planStateBlocker(plan.planState, plan.revision);
	if (draft) blockers.push(draft);
	return { ok: blockers.length === 0, blockers, investigations, ...(draft ? { draft } : {}) };
}

/** Whether a build of the plan, a first build or a rebuild, is queued, starting or running. */
export function buildRunning(plan: Plan): boolean {
	return plan.builds.some(build => ["queued", "starting", "running"].includes(build.state));
}

/**
 * Record a mark on `plan` for a caller already holding its `exclusive`: persisted, then announced.
 * A draft mark without a revision is for the current one. While a build of the plan runs, a draft
 * is refused, whoever asks. Builds are queued and end under the same `exclusive`, so a build never
 * runs on a plan converted to a draft. A key already applied still changes nothing.
 */
export async function applyPlanState(
	plan: Plan,
	mark: Omit<PlanStateMark, "revision"> & { revision?: number },
): Promise<PlanStateOutcome> {
	if (mark.state === "draft" && !plan.planState?.keys.includes(mark.key) && buildRunning(plan)) {
		return { kind: "building" };
	}
	let outcome = markPlanState(
		plan.planState,
		{ ...mark, revision: mark.revision ?? plan.revision },
		plan.revision,
	);
	if (outcome.kind !== "recorded" || !outcome.changed) return outcome;
	let previous = plan.planState;
	plan.planState = outcome.state;
	try {
		await persistExclusive(plan);
	} catch (err) {
		plan.planState = previous;
		throw err;
	}
	announceImplementation(plan);
	return outcome;
}
