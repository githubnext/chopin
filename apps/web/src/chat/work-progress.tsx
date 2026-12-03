import { useSyncExternalStore } from "react";
import { DecisionIcon } from "@chopin/icons";

import { AgentHandoff } from "@/components/assistant-ui/elements/agent-handoff";
import { summarize, toolGlyph, waitingCards, waitingPrompts, waitingText } from "./model";
import { AppAttachment, SpeakerTag } from "./speaker";
import { plannerResearchHandoff, toolSpeaker, toolState } from "./speakers";
import { useCallStarts, useRunningDrawn } from "./steady-work";
import { TOOL_ICONS, WorkSummary } from "./work-summary";
import {
	Trace,
	TraceCollapsible,
	TraceCollapsibleContent,
	TraceCollapsibleTrigger,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceScribble,
	TraceTitle,
} from "../trace";

import { cardStatus } from "@chopin/dialect";
import type { Questionnaire } from "@chopin/dialect";
import type { Chat } from "@chopin/protocol";
import type { WorkPhase } from "./model";
import type { TranscriptDecisions } from "./transcript";
import type { QuestionnaireStore } from "@chopin/editor";

const NO_QUESTIONS: ReturnType<QuestionnaireStore["snapshot"]> = [];
const noQuestions = () => () => {};
const emptyQuestions = () => NO_QUESTIONS;

function isOpen(value: Questionnaire): boolean {
	try {
		let status = cardStatus(value);
		return status === "open" || status === "reopened";
	} catch {
		return false;
	}
}

function ToolCall(
	{ active, disconnected, since, tool }: {
		active: boolean;
		disconnected: boolean;
		/** Since when the call has been seen running, kept while its line is folded away. */
		since?: number;
		tool: Chat.Activity;
	},
) {
	let hasDetails = tool.args !== undefined || tool.result !== undefined || tool.error !== undefined;
	let { detail, status, toolStatus } = toolState(tool, { active, disconnected });
	// A quick call is drawn straight as what it came to, so a burst of them never flashes a scribble.
	let running = useRunningDrawn(status === "Running" ? since : undefined);
	let glyph = toolGlyph(tool.name);
	let Icon = TOOL_ICONS[glyph];
	// A tool speaks in its line as an app does in its row: its name, then the tag that says it is one.
	let line = (
		<TraceLine
			status={running
				? "running"
				: status === "Failed"
				? "error"
				: tool.status === "running" && status !== "Running"
				? "pending"
				: undefined}
		>
			<TraceIcon>
				{running && glyph !== "ask" ? <TraceScribble /> : <Icon size={16} />}
			</TraceIcon>
			<TraceTitle wrap>{toolSpeaker(tool).name}</TraceTitle>
			<SpeakerTag kind="tool" />
			{detail !== undefined && <TraceDescription>{detail}</TraceDescription>}
			{(status === "Running" || status === "Done") && <span className="sr-only">{status}</span>}
		</TraceLine>
	);

	if (!hasDetails) {
		return <div data-tool-status={toolStatus} role="listitem">{line}</div>;
	}
	return (
		<div data-tool-status={toolStatus} role="listitem">
			<TraceCollapsible>
				<TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
				<TraceCollapsibleContent surface="tool-call">
					<div className="chat-tool-call-details">
						{tool.args !== undefined && (
							<div>
								<div className="chat-tool-data-label">Input</div>
								<pre>{tool.args}</pre>
							</div>
						)}
						{(tool.result !== undefined || tool.error !== undefined) && (
							<div>
								<div className="chat-tool-data-label">Result</div>
								{tool.error
									? (
										<pre>
									<span className="block font-semibold text-destructive-ink">
										{tool.error.kind ?? tool.error.code}
									</span>
									{tool.result}
										</pre>
									)
									: <pre>{tool.result}</pre>}
							</div>
						)}
					</div>
				</TraceCollapsibleContent>
			</TraceCollapsible>
		</div>
	);
}

/**
 * `phase` is what the active turn's row says, as `useSteadyWork` settled it: the row draws it and
 * its scribble, or the decision it waits on, and works none of it out from `tools` itself. Its
 * words fade in only when they were said just now (`fresh`), not when the row is drawn again.
 */
export function WorkProgress(
	{ active, decisions, disconnected = false, fresh = false, phase, tools }: {
		active: boolean;
		decisions?: TranscriptDecisions;
		disconnected?: boolean;
		fresh?: boolean;
		phase?: WorkPhase;
		tools: Chat.Activity[];
	},
) {
	let values = useSyncExternalStore(
		decisions?.questions.subscribe ?? noQuestions,
		decisions?.questions.snapshot ?? emptyQuestions,
		decisions?.questions.snapshot ?? emptyQuestions,
	);
	let prompts = active && phase === "Waiting for an answer" ? waitingPrompts(tools) : undefined;
	let waiting = prompts === undefined ? undefined : waitingCards(
		prompts,
		values.map(({ id, value }) => ({
			id,
			prompts: value.questions.map(question => question.prompt),
			open: isOpen(value),
		})),
	);
	let first = waiting?.ids[0];
	let summary = summarize(tools, active || disconnected);
	let starts = useCallStarts(
		active && !disconnected
			? tools.flatMap(tool => tool.status === "running" ? [tool.id] : [])
			: [],
	);
	let handoff = plannerResearchHandoff(tools);
	if (!active && !disconnected && !tools.length) return null;

	let headline = active ? waiting ? waitingText(waiting.count) : phase! : "Connection lost";
	let count = active && summary.finished > 0 ? `${summary.finished} finished` : undefined;
	let line = active || !tools.length
		? (
			<TraceLine status={active && !waiting ? "running" : undefined}>
				{waiting
					? (
						<TraceIcon>
							<DecisionIcon size={16} />
						</TraceIcon>
					)
					: active && (
						<TraceIcon>
							<TraceScribble />
						</TraceIcon>
					)}
				<TraceTitle enter={!active || fresh} key={headline}>{headline}</TraceTitle>
				{count && <TraceDescription>{count}</TraceDescription>}
			</TraceLine>
		)
		: <WorkSummary disconnected={disconnected} summary={summary} tools={tools} />;
	let open = decisions && first && (
		<button
			aria-label="Open decision"
			className="btn btn-sm btn-ghost shrink-0"
			onClick={() => decisions.onOpenCard(first)}
			type="button"
		>
			Open
		</button>
	);

	return (
		<div
			className="chat-work"
			data-tool-waiting={waiting ? "" : undefined}
			data-work-active={active}
			data-work-disconnected={disconnected}
		>
			{tools.length > 0
				? (
					<TraceCollapsible>
						<div className="chat-work-row">
							<TraceCollapsibleTrigger>{line}</TraceCollapsibleTrigger>
							{open}
						</div>
						<TraceCollapsibleContent surface="chat-tools">
							<AppAttachment active={active}>
								<Trace label="Tool calls" list scroll>
									{tools.map(tool => (
										<ToolCall
											active={active}
											disconnected={disconnected}
											key={tool.id}
											since={starts.get(tool.id)}
											tool={tool}
										/>
									))}
								</Trace>
							</AppAttachment>
						</TraceCollapsibleContent>
					</TraceCollapsible>
				)
				: (
					<div className="chat-work-row">
						{line}
						{open}
					</div>
				)}
			{handoff && (
				<div className="mt-2">
					<AppAttachment active={!handoff.settled} label="Research handoff">
						<AgentHandoff
							carried={handoff.carried}
							className="max-w-none"
							from={handoff.from}
							reason={handoff.reason}
							settled={handoff.settled}
							to={handoff.to}
						/>
					</AppAttachment>
				</div>
			)}
		</div>
	);
}
