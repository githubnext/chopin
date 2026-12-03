import { chopinWords } from "@chopin/protocol/agent-failure";
import { JOB_TOOLS, WRITE_TOOLS } from "../agent/job-scope";
import { loggedFailure, reasonOf } from "./turn-failure";
import type { ClassifiedReason } from "@chopin/protocol/agent-failure";
import type { TextStreamPart, ToolSet } from "ai";
import type { Room } from "./service";

/** Background stream content stays private; only the live own-tool wrapper records output. */
export function translateJob(context: Room, part: TextStreamPart<ToolSet>): void {
	let { chat } = context;
	let job = chat.job;
	if (!job) return;
	let own = JOB_TOOLS[job.kind];
	function interrupt(reason: ClassifiedReason) {
		chat.interruption ??= reason;
		chat.turnController?.abort();
	}
	switch (part.type) {
		case "tool-call": {
			if (
				!chat.jobToolNames?.has(part.toolName)
				|| WRITE_TOOLS.has(part.toolName) && part.toolName !== own
				|| chat.jobCalls?.has(part.toolCallId)
			) {
				console.error(`[chat] boundary failure: inactive job tool ${part.toolName}`);
				// The tool's name is the model's, so it stays in the log above.
				interrupt(chopinWords("Planner tool boundary failure."));
				return;
			}
			chat.jobCalls?.set(part.toolCallId, part.toolName);
			return;
		}
		case "tool-result":
		case "tool-error":
		case "tool-output-denied": {
			let name = chat.jobCalls?.get(part.toolCallId);
			chat.jobCalls?.delete(part.toolCallId);
			if (!name || "toolName" in part && part.toolName !== name) {
				interrupt(chopinWords("Planner tool boundary failure: unrecognized job tool result"));
				return;
			}
			if (part.type === "tool-output-denied") {
				interrupt(chopinWords("Planner tool permission was denied."));
				return;
			}
			if (name !== own) return;
			let content = part.type === "tool-result" ? part.output : part.error;
			chat.jobFailureCode = name === "refine_decision" && part.type === "tool-result"
					&& content === "Error: source-shape"
				? "source-shape"
				: undefined;
			if (
				part.type === "tool-error" || typeof content === "string" && content.startsWith("Error:")
			) {
				chat.jobFailures = (chat.jobFailures ?? 0) + 1;
				if (chat.jobFailures >= 2) {
					let why = cause(content);
					interrupt(chopinWords(
						chat.jobFailureCode ?? `The Planner's ${own} failed twice${why ? `: ${why}` : ""}.`,
					));
				}
			}
			return;
		}
		case "tool-approval-request":
			interrupt(chopinWords("Planner tool approval was denied."));
			return;
		case "error":
			// The model's or harness's words go to the server's log; the job says only their kind.
			console.error("[chat] a Planner job's stream failed:", loggedFailure(part.error));
			interrupt(reasonOf(part.error));
			return;
		default:
			return;
	}
}

/**
 * Why a job's own tool refused, in plain words, for the causes Chopin names. Anything else says
 * nothing, so a refusal that quotes the tool's arguments never reaches the card.
 */
function cause(content: unknown): string | undefined {
	let text = content instanceof Error
		? content.message
		: typeof content === "string"
		? content
		: "";
	if (/saved answers changed/.test(text)) {
		return "another answer to it changed while it was being written";
	}
	if (/orphaned|ambiguous/.test(text)) return "the passage it rewrites was removed or changed";
	if (/\bstale\b/.test(text)) return "the document changed while it was being written";
	if (/implementation is active/.test(text)) return "a build is running";
}
