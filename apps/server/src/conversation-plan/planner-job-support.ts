import type { JobIntent } from "./effects";
import type { Job, JobOutcome } from "./jobs";
import type { PlannerJobDeps } from "./planner-job-types";
import { isWhyTrigger, settleIntent } from "./prose-job";
import { followupIntent } from "../questions/decision-followup";
import { PLANNER_NAME } from "@chopin/protocol/address";
import { chopinWords } from "@chopin/protocol/agent-failure";

export function outcome(value: JobOutcome): JobOutcome {
	if (value?.status === "done") {
		if (
			typeof value.output === "string" && value.output.length > 0 && value.output.length <= 4096
		) {
			try {
				JSON.parse(value.output);
				return value;
			} catch {}
		}
		return { status: "failed", reason: chopinWords("Invalid Planner job output.") };
	}
	if (
		value?.status === "failed" || value?.status === "skipped" || value?.status === "deferred"
		|| value?.status === "preempted"
	) {
		// A runner's reason is already one Chat may show; it is only kept to the length jobs keep.
		let kept = typeof value.reason === "string" ? value.reason.trim().slice(0, 500) : "";
		return {
			status: value.status,
			reason: kept ? chopinWords(kept) : chopinWords("Planner job failed."),
		};
	}
	return { status: "failed", reason: chopinWords("Invalid Planner job outcome.") };
}

function title(plan: PlannerJobDeps["plan"], id: string): string {
	return plan.records.get(id)?.definition.questions[0]?.question ?? "a decision";
}

export function currentProse(plan: PlannerJobDeps["plan"], job: Job): boolean {
	let record = plan.records.get(job.target);
	return !!record
		&& (job.kind === "decision-followup" ? followupIntent(record) : settleIntent(record))?.trigger
			=== job.trigger;
}

/** Initial creation may run before a card exists, but never for a closed or relinked thread. */
export function initialThread(plan: PlannerJobDeps["plan"], job: Pick<Job, "threadId" | "target">) {
	return plan.conversationPlan.threads.find(thread =>
		thread.id === job.threadId
		&& !["decided", "discarded"].includes(thread.status)
		&& (!thread.questionnaireId || thread.questionnaireId === job.target)
	);
}

export function canonicalIntent(plan: PlannerJobDeps["plan"], intent: JobIntent): JobIntent {
	if (intent.threadId) {
		let thread = initialThread(plan, intent);
		let source = thread?.questionSources[0];
		let event = plan.conversationPlan.events.find(item => item.id === intent.trigger);
		if (!source || event?.type !== "thread.opened" || event.threadId !== intent.threadId) {
			throw new Error("Initial decision job has no matching source message");
		}
		let existing = plan.conversationPlanJobs.find(job => job.threadId === intent.threadId);
		let card = [...plan.records.values()].find(record => record.threadId === intent.threadId);
		return {
			...intent,
			target: existing?.target ?? card?.id ?? intent.target,
			trigger: source.messageId,
		};
	}
	if (intent.kind !== "refine" && intent.kind !== "suggest") return intent;
	let event = plan.conversationPlan.events.find(item => item.id === intent.trigger);
	if (!event) return intent;
	let thread = plan.conversationPlan.threads.find(item =>
		item.id === event.threadId && item.questionnaireId === intent.target
	);
	let messageId = intent.kind === "refine"
			&& event.type === "card.linked" && event.questionnaireId === intent.target
		? thread?.questionSources[0]?.messageId
		: intent.kind === "suggest" && event.type === "option.added" && thread
		? event.source?.messageId
		: undefined;
	if (!messageId) throw new Error("Planner job event has no matching source message");
	return { ...intent, trigger: messageId };
}

/** The activity copy and target for a completed job, when one is useful. */
export function line(
	plan: PlannerJobDeps["plan"],
	job: Job,
	output: string,
): [string, string, string?] | undefined {
	let parsed: unknown;
	try {
		parsed = JSON.parse(output);
	} catch {}
	let summary = parsed && typeof parsed === "object" && !Array.isArray(parsed)
		? parsed as Record<string, unknown>
		: {};
	let named = typeof summary.title === "string" && summary.title.trim()
		? summary.title.replace(/\s+/g, " ").trim().slice(0, 500)
		: title(plan, job.target).replace(/\s+/g, " ").trim().slice(0, 500);
	let added = typeof summary.added === "number" && Number.isSafeInteger(summary.added)
			&& summary.added >= 0 && summary.added <= 10
		? summary.added
		: 0;
	if (job.kind === "heading") {
		if (summary.changed === false) return undefined;
		return [
			summary.titleKept === true
				? `${PLANNER_NAME} drafted the goal`
				: summary.goal
				? `${PLANNER_NAME} drafted the title and goal`
				: `${PLANNER_NAME} updated the title`,
			"document",
		];
	}
	if (job.kind === "refine") return [`${PLANNER_NAME} refined ${named}`, job.target, named];
	if (job.kind === "suggest" && added > 0) {
		return [`${PLANNER_NAME} suggested ${added} options for ${named}`, job.target, named];
	}
	// A why-only draft is quiet: it appears on the decision's page, not as a Chat notice.
	if (job.kind === "prose" && isWhyTrigger(job.trigger)) return undefined;
	if (job.kind === "prose") return [`${PLANNER_NAME} wrote up ${named}`, job.target, named];
	if (job.kind === "decision-followup") {
		return [`${PLANNER_NAME} updated the passage for ${named}`, job.target, named];
	}
	return undefined;
}
