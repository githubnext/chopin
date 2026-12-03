/** A background Planner job may read freely but may write only through its own tool. */

import type { ConversationPlan } from "@chopin/protocol";
import type { Chat } from "../chat/service";

type Job = ConversationPlan.Job;

export const JOB_TOOLS: Record<ConversationPlan.JobKind, string> = {
	heading: "draft_heading",
	refine: "refine_decision",
	suggest: "refine_decision",
	prose: "write_decision_prose",
	"decision-followup": "write_decision_scope",
};

export const WRITE_TOOLS: ReadonlySet<string> = new Set([
	"edit_plan",
	"upload_plan_image",
	"open_decision",
	"open_decisions",
	"ask",
	"anchor_plan",
	"reply_comment",
	"edit_implementation_graph",
	"set_plan_state",
	"set_document_needs",
	"create_research_workspace",
	"create_document",
	"orchestrate",
	"propose_investigation",
	"set_investigation_build_blocker",
	"revise_open_decision",
	"edit_child",
	"anchor_child",
	...Object.values(JOB_TOOLS),
]);

export const CHILD_TOOLS: ReadonlySet<string> = new Set([
	"list_children",
	"read_child",
	"edit_child",
	"anchor_child",
]);

/**
 * The host tools that change nothing: running one again, or having run one, has no effect anyone
 * can see. Every other tool, one this list does not name included, counts as a write.
 */
export const READ_TOOLS: ReadonlySet<string> = new Set([
	"read_plan",
	"read_reference",
	"list_background_jobs",
	"read_background_job",
	"read_implementation_graph",
	"list_children",
	"read_child",
	"list_investigations",
	"read_investigation",
	"read_decision_scope",
	"read_repository_file",
	"list_repository_tree",
	"search_repository",
	"repository_history",
	"list_pull_requests",
	"pull_request_read",
]);

export const INVESTIGATION_READS: ReadonlySet<string> = new Set([
	"list_investigations",
	"read_investigation",
]);

export function refusal(job: Job | undefined, tool: string): string | undefined {
	if (tool === "read_decision_scope") {
		return job?.kind === "decision-followup"
			? undefined
			: "read_decision_scope requires a decision-followup job.";
	}
	let own = job ? JOB_TOOLS[job.kind] : undefined;
	if (!job) {
		return Object.values(JOB_TOOLS).includes(tool)
			? `${tool} is only available to a background Planner job.`
			: undefined;
	}
	if (INVESTIGATION_READS.has(tool)) {
		return "Investigation tools are available only to member Planner turns.";
	}
	if (CHILD_TOOLS.has(tool)) {
		return "Child document tools are available only to member Planner turns.";
	}
	if (!WRITE_TOOLS.has(tool) || tool === own) return;
	return `This is a background ${job.kind} job; use only ${own}. ${tool} is not available.`;
}

export async function runJobTool(
	chat: Chat,
	tool: string,
	produce: (job: Job) => Promise<{ output: unknown } & Record<string, unknown>>,
): Promise<unknown> {
	let job = chat.job;
	let refused = refusal(job, tool);
	if (refused) throw new Error(refused);
	if (!job || job.status !== "running") {
		throw new Error("a running background Planner job is required");
	}
	if (tool !== JOB_TOOLS[job.kind]) {
		throw new Error("a background Planner job may run only its own tool");
	}
	// A job giving way to a person's turn writes nothing more; it runs again later.
	if (chat.backgroundTurn?.preempted) {
		throw new Error("a person's turn took the Planner; this job runs again later");
	}
	// Watched by a preemption, which lets a write under way finish before the turn stops.
	let writing = record(chat, job, produce);
	chat.jobWriting = writing;
	try {
		return await writing;
	} finally {
		if (chat.jobWriting === writing) chat.jobWriting = undefined;
	}
}

async function record(
	chat: Chat,
	job: Job,
	produce: (job: Job) => Promise<{ output: unknown } & Record<string, unknown>>,
): Promise<unknown> {
	let turn = chat.turn;
	let id = job.id;
	let { output, ...reply } = await produce(job);
	if (chat.job !== job || job.id !== id || job.status !== "running" || chat.turn !== turn) {
		throw new Error("background Planner job changed before its tool completed");
	}
	let serialized: string | undefined;
	try {
		serialized = JSON.stringify(output);
	} catch {
		throw new Error("background Planner job output must be valid JSON");
	}
	if (typeof serialized !== "string") {
		throw new Error("background Planner job output must be valid JSON");
	}
	if (serialized.length > 4_096) {
		throw new Error("background Planner job output exceeds 4096 characters");
	}
	chat.jobOutput = serialized;
	return { ok: true, ...(output as object), ...reply };
}
