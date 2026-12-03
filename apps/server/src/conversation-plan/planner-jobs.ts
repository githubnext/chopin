/** Runs one document's durable Planner jobs in order. */

import { chopinWords } from "@chopin/protocol/agent-failure";
import { loggedFailure, reasonOf } from "../chat/turn-failure";
import * as Jobs from "./jobs";
import { type JobIntent, MAX_EFFECTS } from "./effects";
import type { Job, JobOutcome } from "./jobs";
import type { PlannerJobDeps } from "./planner-job-types";
import { canonicalIntent, currentProse, initialThread, line, outcome } from "./planner-job-support";

export { interruptPlannerJobs } from "./planner-job-interruption";
export { line } from "./planner-job-support";
export type { PlannerJobDeps, PlannerJobRunner } from "./planner-job-types";

export function createPlannerJobs(deps: PlannerJobDeps) {
	let { plan } = deps;
	let now = deps.now ?? (() => new Date().toISOString());
	let stopped = false;
	let controller = new AbortController();
	let draining: Promise<void> | undefined;
	let wakeRequested = false;

	function report(error: unknown): void {
		try {
			if (deps.onError) deps.onError(error);
			else console.error("[conversation-plan] Planner job failed:", error);
		} catch (reportError) {
			console.error("[conversation-plan] Planner job error reporting failed:", reportError);
		}
	}

	async function change(
		next: (jobs: Job[]) => Job[],
		commit: () => Promise<void> = deps.persist,
	): Promise<Job[] | undefined> {
		return deps.exclusive(async () => {
			if (stopped) return undefined;
			let previous = plan.conversationPlanJobs;
			let updated = next(previous);
			if (updated === previous) return undefined;
			plan.conversationPlanJobs = updated;
			try {
				await commit();
			} catch (error) {
				plan.conversationPlanJobs = previous;
				throw error;
			}
			return updated;
		});
	}

	async function enqueueWithReceipt(intent: JobIntent, key: string): Promise<Job | undefined> {
		return deps.exclusive(async () => {
			let receipts = plan.conversationPlanEffects;
			if (receipts.includes(key)) return undefined;
			if (stopped) throw new Error("Planner job service is stopped");
			let pending = plan.conversationPlanPendingEffects;
			let effect = pending.find(item => item.key === key);
			let initial = effect?.kind === "insert-card" && intent.kind === "refine"
				&& intent.threadId === effect.threadId && intent.trigger === effect.trigger;
			if (
				!initial && (
					effect?.kind !== "job" || effect.intent.kind !== intent.kind
					|| effect.intent.target !== intent.target || effect.intent.trigger !== intent.trigger
					|| intent.threadId !== undefined
				)
			) throw new Error("Planner job receipt has no matching pending job effect");

			let previous = plan.conversationPlanJobs;
			let canonical = canonicalIntent(plan, intent);
			let updated = Jobs.enqueue(previous, canonical, now());
			plan.conversationPlanJobs = updated;
			plan.conversationPlanPendingEffects = pending.filter(item => item.key !== key);
			plan.conversationPlanEffects = [...receipts, key].slice(-MAX_EFFECTS);
			try {
				await deps.persist();
			} catch (error) {
				plan.conversationPlanJobs = previous;
				plan.conversationPlanPendingEffects = pending;
				plan.conversationPlanEffects = receipts;
				throw error;
			}
			return updated === previous
				? undefined
				: updated.find(job => job.id === Jobs.jobId(canonical));
		});
	}

	function announce(job: Job | undefined): void {
		if (stopped) return;
		try {
			deps.publishJobs(plan.conversationPlanJobs);
		} catch (error) {
			report(error);
		}
		if (job && job.target !== "document" && plan.records.has(job.target)) {
			try {
				deps.publishMeta(job.target);
			} catch (error) {
				report(error);
			}
		}
	}

	async function run(job: Job): Promise<JobOutcome> {
		if (job.threadId) {
			let thread = initialThread(plan, job);
			if (!thread) {
				return {
					status: "skipped",
					reason: chopinWords("The conversation decision is no longer open."),
				};
			}
			let record = plan.records.get(job.target);
			if (record && thread.questionnaireId === job.target && record.threadId === thread.id) {
				return {
					status: "done",
					output: JSON.stringify({ title: record.definition.questions[0]!.question, added: 0 }),
				};
			}
		} else if (job.kind === "refine" || job.kind === "suggest") {
			let status = plan.records.get(job.target)?.status;
			if (status !== "open" && status !== "reopened") {
				return { status: "skipped", reason: chopinWords("The decision card is no longer open.") };
			}
		}
		if ((job.kind === "prose" || job.kind === "decision-followup")) {
			if (!currentProse(plan, job)) {
				return { status: "skipped", reason: chopinWords("The saved decision has changed.") };
			}
		}
		try {
			let prompt = deps.prompt(job);
			if (prompt === undefined) {
				return { status: "failed", reason: chopinWords(`no prompt for ${job.kind} jobs`) };
			}
			let result = outcome(await deps.runner(job, prompt, controller.signal));
			if (result.status === "deferred" && job.kind !== "decision-followup") {
				return {
					status: "failed",
					reason: chopinWords("Only decision follow-ups may defer for availability."),
				};
			}
			if (job.threadId && !initialThread(plan, job)) {
				return {
					status: "skipped",
					reason: chopinWords("The conversation decision is no longer open."),
				};
			}
			if (job.threadId && result.status === "skipped") {
				return { status: "failed", reason: result.reason };
			}
			if (job.threadId && result.status === "done" && !plan.records.has(job.target)) {
				return {
					status: "failed",
					reason: chopinWords("The Planner did not create the decision card. Retry to prepare it."),
				};
			}
			return (job.kind === "prose" || job.kind === "decision-followup") && !currentProse(plan, job)
				? { status: "skipped", reason: chopinWords("The saved decision has changed.") }
				: result;
		} catch (error) {
			if (job.threadId && !initialThread(plan, job)) {
				return {
					status: "skipped",
					reason: chopinWords("The conversation decision is no longer open."),
				};
			}
			// The words of what threw go to the server's log; the job says only their kind.
			console.error("[conversation-plan] a Planner job failed:", loggedFailure(error));
			return { status: "failed", reason: reasonOf(error) };
		}
	}

	async function drain(): Promise<void> {
		for (;;) {
			if (stopped) return;
			let pending = Jobs.next(plan.conversationPlanJobs, deps.eligible);
			if (!pending) return;
			if (deps.ready && !await deps.ready(pending)) return;
			let started = await change(jobs => Jobs.start(jobs, pending.id, now(), deps.eligible));
			if (stopped) return;
			if (!started) continue;
			let running = started.find(job => job.id === pending.id);
			if (!running) throw new Error("started Planner job is missing");
			announce(running);
			let result = await run(running);
			if (stopped) return;
			let finalResult = result;
			let activity = result.status === "done" ? line(plan, running, result.output) : undefined;
			let settled = await change(
				jobs => {
					if (
						(running.kind === "prose" || running.kind === "decision-followup")
						&& !currentProse(plan, running)
					) {
						finalResult = {
							status: "skipped",
							reason: chopinWords("The saved decision has changed."),
						};
						activity = undefined;
					}
					return Jobs.settle(jobs, running.id, finalResult, now());
				},
				() =>
					activity
						? deps.activity(activity[0], activity[1], activity[2])
						: deps.persist(),
			);
			if (!settled) continue;
			announce(settled.find(job => job.id === running.id));
			// A later owner or Chat capacity notification retries this pending generation; one that
			// gave way to a person's turn runs again when that turn's end wakes the queue.
			if (finalResult.status === "deferred" || finalResult.status === "preempted") return;
			if (!stopped && (finalResult.status === "done" || finalResult.status === "skipped")) {
				try {
					deps.onCapacityAvailable?.();
				} catch (error) {
					report(error);
				}
			}
		}
	}

	function wake(): void {
		if (stopped) return;
		if (draining) {
			wakeRequested = true;
			return;
		}
		let failed = false;
		draining = drain().catch(error => {
			failed = true;
			report(error);
		}).finally(() => {
			draining = undefined;
			let requested = wakeRequested;
			wakeRequested = false;
			if (!failed && requested && !stopped && Jobs.next(plan.conversationPlanJobs, deps.eligible)) {
				wake();
			}
		});
	}

	return {
		async enqueue(intent: JobIntent, effectKey?: string): Promise<void> {
			if (effectKey !== undefined) {
				let changed = await enqueueWithReceipt(intent, effectKey);
				if (changed) announce(changed);
				wake();
				return;
			}
			if (stopped) throw new Error("Planner job service is stopped");
			let changed = await change(jobs => Jobs.enqueue(jobs, intent, now()));
			if (stopped && !changed) throw new Error("Planner job service is stopped");
			if (changed) announce(changed.find(job => job.id === Jobs.jobId(intent)));
			wake();
		},
		async retry(jobId: string): Promise<boolean> {
			let changed = await change(jobs => Jobs.retry(jobs, jobId, now()));
			if (!changed) return false;
			announce(changed.find(job => job.id === jobId));
			wake();
			return true;
		},
		wake,
		async idle(): Promise<void> {
			let task = draining;
			while (task) {
				await task;
				task = draining;
			}
		},
		stop(): void {
			stopped = true;
			controller.abort();
			wakeRequested = false;
		},
		jobs: () => plan.conversationPlanJobs,
	};
}
