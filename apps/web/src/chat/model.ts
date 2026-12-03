import { instruction } from "@chopin/protocol/address";
import { PLANNER_NAME } from "@chopin/editor/people";

import { interleave, isNote } from "./chronology";
import { plainTextOf } from "./message-copy";

import type { Chat } from "@chopin/protocol";
import type { Local } from "./chronology";

type Speaker = Exclude<Chat.Author, { kind: "system" }>;

export type Message = {
	id: string;
	author: Speaker;
	text: string;
	ts?: number;
	streaming?: boolean;
	tools?: Chat.Activity[];
	/** What the agent's turn made or showed, in order; see `Chat.Entry.images`. */
	images?: Chat.Image[];
	refusedImages?: Chat.ImageRefusal[];
	references?: Chat.Reference[];
	/** The images and files sent with it. */
	attachments?: Chat.Attachment[];
	reactions?: Chat.Reaction[];
	/** Set only when the sender addressed the Planner. */
	to?: Chat.Destination;
	/** Where it stands in the line of messages waiting for the Planner (`Chat.Entry.queued`). */
	queued?: Chat.Queued;
	/** Given to the turn running, whose machine did not confirm taking it (`Chat.Entry.unconfirmed`). */
	unconfirmed?: true;
	/** On a thread's reply also sent to Chat: the thread's root message id. */
	fromThread?: string;
	/** Only this browser has it so far (`delivery.ts`), and why the server refused it. */
	echo?: true;
	failure?: string;
	working?: boolean;
	workDisconnected?: boolean;
	workStreaming?: boolean;
	workResponseSeen?: boolean;
};

export type Group =
	| { kind: "messages"; author: Speaker; messages: Message[] }
	| {
		kind: "system";
		id: string;
		text: string;
		ts?: number;
		decision?: Chat.Entry["decision"];
		comment?: Chat.Entry["comment"];
		document?: Chat.Entry["document"];
	}
	/** chopin's note to this person alone (`Local`), where it falls in time. */
	| { kind: "note"; id: string; ts: number };

/**
 * The turn in progress. `anchorId` is the entry its work is drawn on once it has one
 * (`TranscriptState.activeAnchorId`), which the work keeps when the turn ends, so an entry placed
 * before it by its time does not take the work from it.
 */
export type WorkingTurn = Pick<Chat.Turn, "id" | "started" | "entryOffset"> & { anchorId?: string };

export type CompletedWork = {
	turnId: string;
	entryOffset: number;
	endOffset: number;
	anchorId: string;
};

export type ToolSummary = {
	count: number;
	finished: number;
	failures: number;
	interrupted: number;
};

export type WorkPhase =
	| "Getting oriented"
	| "Gathering context"
	| "Waiting for an answer"
	| "Making changes"
	| "Working through the request"
	| "Writing a response"
	| "Reviewing the next step";

export function workAnnouncement(phase: WorkPhase): string {
	switch (phase) {
		case "Getting oriented":
			return `${PLANNER_NAME} has started.`;
		case "Gathering context":
			return `${PLANNER_NAME} is gathering context.`;
		case "Waiting for an answer":
			return `${PLANNER_NAME} needs an answer.`;
		case "Making changes":
			return `${PLANNER_NAME} is making changes.`;
		case "Working through the request":
			return `${PLANNER_NAME} is working on the request.`;
		case "Writing a response":
			return `${PLANNER_NAME} is writing a reply.`;
		case "Reviewing the next step":
			return `${PLANNER_NAME} is preparing to continue.`;
	}
}

function speaker(author: Speaker): string {
	return author.kind === "agent" ? "agent" : `member:${author.handle}`;
}

/** Tool names are protocol identifiers; the transcript is for people, in sentence case. */
export function toolCopy(name: string): string {
	if (name === "ask") return "Questions";
	let words = name.replaceAll(/[_/]/g, " ");
	return words.charAt(0).toUpperCase() + words.slice(1);
}

/**
 * Mentions remain useful input syntax, but are not part of rail typography: the `@` goes and the
 * handle stays exactly as written, an Enterprise Managed User's `_shortcode` included.
 */
export function displayText(value: string): string {
	return instruction(value).replace(
		/(^|[^\w@])@([a-z0-9][\w-]*)/gi,
		(_match, before: string, handle: string) => `${before}${handle}`,
	);
}

export function group(
	entries: Chat.Entry[],
	working?: WorkingTurn,
	completed: CompletedWork[] = [],
	suspended?: CompletedWork,
	local: readonly Local[] = [],
): Group[] {
	let replacements = new Map<number, Message>();
	let hiddenTools = new Set<number>();
	let activeIndex = -1;
	let spans = [
		...completed.map(item => ({
			entryOffset: item.entryOffset,
			endOffset: item.endOffset,
			anchorId: item.anchorId,
			active: false,
			disconnected: false,
		})),
		...(suspended
			? [{
				entryOffset: suspended.entryOffset,
				endOffset: suspended.endOffset,
				anchorId: suspended.anchorId,
				active: false,
				disconnected: true,
			}]
			: []),
		...(working
			? [{
				entryOffset: working.entryOffset,
				endOffset: entries.length,
				anchorId: working.anchorId ?? "",
				active: true,
				disconnected: false,
			}]
			: []),
	];
	for (let span of spans) {
		let current = entries.slice(span.entryOffset, span.endOffset)
			.map((entry, index) => ({ entry, index: index + span.entryOffset }))
			.filter(({ entry }) => entry.author.kind === "agent");
		let anchor = (span.anchorId
			? current.find(({ entry }) => entry.id === span.anchorId)
			: undefined)
			?? (span.active
				? current.find(({ entry }) =>
					!!entry.tools?.length || !!entry.text.trim() || !!entry.streaming
				)
				: undefined);
		if (!anchor) continue;
		let tools = current.flatMap(({ entry }) => entry.tools ?? []);
		if (!span.active && !span.disconnected && !tools.length) continue;
		if (span.active) activeIndex = anchor.index;
		replacements.set(anchor.index, {
			...anchor.entry,
			author: { kind: "agent" },
			tools,
			...(span.disconnected ? { workDisconnected: true } : {}),
			...(span.active
				? {
					working: true,
					workStreaming: current.some(({ entry }) => !!entry.streaming),
					workResponseSeen: current.some(({ entry }) => !!entry.text.trim()),
				}
				: {}),
		});
		for (let item of current) {
			if (item.index !== anchor.index && item.entry.tools?.length) hiddenTools.add(item.index);
		}
	}
	let server: Array<(Chat.Entry | Message) & { ts: number }> = [
		...entries.map((entry, index) =>
			replacements.get(index)
				?? (hiddenTools.has(index) && entry.author.kind === "agent" && entry.tools?.length
					? { ...entry, tools: undefined }
					: entry)
		),
		...(working && activeIndex < 0
			? [{
				id: working.id,
				author: { kind: "agent" as const },
				text: "",
				ts: working.started,
				working: true,
			}]
			: []),
	] as Array<(Chat.Entry | Message) & { ts: number }>;
	// Offsets of turns count the server's entries, so what only this browser has joins them after.
	let rows = interleave(server, local, entry => entry);
	let result: Group[] = [];

	for (let row of rows) {
		if (isNote(row)) {
			result.push({ kind: "note", id: row.id, ts: row.ts });
			continue;
		}
		if (row.author.kind === "system") {
			let notice = row as Chat.Entry;
			// Filter at presentation time so saved turn offsets and comment references stay intact.
			if (
				notice.decision?.kind === "activity"
				&& /^Chopin (?:drafted|updated|refined|suggested|wrote up)\b/i.test(notice.text)
			) continue;
			if (
				!notice.decision && !notice.comment
				&& /^(?:@[\w-]+|Chopin) (?:joined|left|connecting|connected|disconnected)\.?$/i
					.test(notice.text)
			) continue;
			result.push({
				kind: "system",
				id: notice.id,
				text: notice.text,
				ts: notice.ts,
				decision: notice.decision,
				...(notice.comment ? { comment: notice.comment } : {}),
				...(notice.document ? { document: notice.document } : {}),
			});
			continue;
		}

		let message: Message = { ...row, author: row.author };
		if (shows(message)) append(result, message);
	}
	return result;
}

/**
 * Whether a message has anything for its row to draw. A turn files each tool call made after its
 * words on an entry of its own, which has nothing left once the turn's calls are drawn on its first
 * row, and a block of words can arrive empty, as whitespace, or as Markdown's marks alone (`---`,
 * which Chat does not draw). Such an entry is left out here, at presentation, so the turn offsets
 * that count the server's entries stay true: drawn, it was a row of no height whose toolbar and time
 * took the pointer in the gap between its neighbours.
 */
function shows(message: Message): boolean {
	return message.author.kind !== "agent" || draws(message.text) || !!message.working
		|| !!message.workDisconnected || !!message.tools?.length || !!message.images?.length
		|| !!message.refusedImages?.length
		|| !!message.attachments?.length || !!message.reactions?.length;
}

/** Letters or digits, which Chat draws whatever Markdown is around them. */
const WORD = /[\p{L}\p{N}]/u;

/**
 * Whether Chat draws any of a message's text: text with no letter or digit is read as the page
 * shows it, so it is parsed only for the rare block of marks and symbols.
 */
function draws(text: string): boolean {
	return WORD.test(text) || !!plainTextOf(text).trim();
}

function append(result: Group[], message: Message): void {
	let previous = result.at(-1);
	if (previous?.kind === "messages" && speaker(previous.author) === speaker(message.author)) {
		previous.messages.push(message);
		return;
	}
	result.push({ kind: "messages", author: message.author, messages: [message] });
}

export type ToolKind = "ask" | "read" | "write" | "other";

export function toolKind(name: string): ToolKind {
	if (name === "ask") return "ask";
	if (/(^|[_/.-])(read|get|list|search|grep|find|query|fetch|inspect)(?=$|[_/.-])/i.test(name)) {
		return "read";
	}
	if (
		/(^|[_/.-])(edit|write|create|update|delete|anchor|link|apply|append|move|remove)(?=$|[_/.-])/i
			.test(name)
	) return "write";
	return "other";
}

export type ToolGlyph =
	| "ask"
	| "page"
	| "search"
	| "web"
	| "terminal"
	| "pull-request"
	| "write"
	| "other";

/** A finer reading of a tool name than `toolKind`, for the trace's icon only. */
export function toolGlyph(name: string): ToolGlyph {
	let kind = toolKind(name);
	if (kind === "ask") return "ask";
	let segment = (words: string) => new RegExp(`(^|[_/.-])(${words})(?=$|[_/.-])`, "i").test(name);
	if (/pull_?requests?/i.test(name) || segment("prs?")) return "pull-request";
	if (segment("bash|shell|terminal|exec|command|sh")) return "terminal";
	if (segment("web|fetch|url|http|browse") || /^web/i.test(name)) return "web";
	if (kind === "write") return "write";
	if (kind === "read") {
		return segment("plan|child|children|document|reference|investigations?|implementation_graph")
			? "page"
			: "search";
	}
	return "other";
}

export function workPhase(
	tools: Chat.Activity[],
	streaming: boolean,
	active: boolean,
	responseSeen = false,
): WorkPhase | undefined {
	if (!active) return undefined;
	let running = tools.findLast(tool => tool.status === "running");
	if (running) {
		let kind = toolKind(running.name);
		if (kind === "ask") return "Waiting for an answer";
		if (kind === "read") return "Gathering context";
		if (kind === "write") return "Making changes";
		return "Working through the request";
	}
	if (streaming) return "Writing a response";
	if (tools.length || responseSeen) return "Reviewing the next step";
	return "Getting oriented";
}

export function summarize(tools: Chat.Activity[], active: boolean): ToolSummary {
	return {
		count: tools.length,
		finished: tools.filter(tool => tool.status !== "running").length,
		failures: tools.filter(tool => tool.status === "failed").length,
		interrupted: active ? 0 : tools.filter(tool => tool.status === "running").length,
	};
}

export type ToolPileKind = { glyph: ToolGlyph; failed: boolean };

/** Each glyph a finished turn used, in order of first use; a kind fails if any of its calls did. */
export function toolKinds(tools: Chat.Activity[]): ToolPileKind[] {
	let kinds = new Map<ToolGlyph, ToolPileKind>();
	for (let tool of tools) {
		let glyph = toolGlyph(tool.name);
		let kind = kinds.get(glyph) ?? { glyph, failed: false };
		kind.failed ||= tool.status === "failed";
		kinds.set(glyph, kind);
	}
	return [...kinds.values()];
}

/** The finished summary's accessible name, which carries what its glyphs only show. */
export function workSummaryLabel(
	summary: ToolSummary,
	disconnected: boolean,
	time = 0,
): string {
	let used = `Used ${summary.count} ${summary.count === 1 ? "tool" : "tools"}`;
	let parts = [time > 0 ? `${used} in ${duration(time)}` : used];
	if (disconnected) parts.push("connection lost");
	else if (summary.interrupted > 0) parts.push(`${summary.interrupted} interrupted`);
	if (summary.failures > 0) parts.push(`${summary.failures} failed`);
	return parts.join(", ");
}

/** Whole units only: milliseconds under a second, seconds under a minute, then minutes. */
export function duration(milliseconds: number): string {
	let ms = Math.round(milliseconds);
	if (ms < 1_000) return `${ms}ms`;
	let seconds = Math.round(ms / 1_000);
	if (seconds < 60) return `${seconds}s`;
	return `${Math.round(ms / 60_000)}m`;
}

/**
 * How long a turn's tools took end to end: first start to last finish. `startedAt` is optional
 * on the wire, so without it this falls back to the sum of each call's own time.
 */
export function workTime(tools: Chat.Activity[]): number {
	let starts = tools.flatMap(tool => tool.startedAt === undefined ? [] : [tool.startedAt]);
	let ends = tools.flatMap(tool =>
		tool.startedAt === undefined || tool.took === undefined ? [] : [tool.startedAt + tool.took]
	);
	if (starts.length && ends.length) return Math.max(...ends) - Math.min(...starts);
	return tools.reduce((total, tool) => total + (tool.took ?? 0), 0);
}

function askedPrompts(args: string | undefined): string[] {
	try {
		let parsed: unknown = JSON.parse(args ?? "");
		let questions = (parsed as { questions?: unknown }).questions;
		if (!Array.isArray(questions)) return [];
		return questions.flatMap(item => {
			let prompt = (item as { question?: unknown } | null)?.question;
			return typeof prompt === "string" ? [prompt] : [];
		});
	} catch {
		return [];
	}
}

export function waitingPrompts(tools: Chat.Activity[]): string[] | undefined {
	let running = tools.findLast(tool => tool.status === "running");
	return running?.name === "ask" ? askedPrompts(running.args) : undefined;
}

/**
 * Open decision cards a waiting `ask` call is blocked on. A card matches when any of
 * its questions asks one of the call's prompts; the count is of distinct cards, or of
 * distinct prompts while no card has arrived yet.
 */
export function waitingCards(
	prompts: string[],
	cards: Array<{ id: string; prompts: string[]; open: boolean }>,
): { ids: string[]; count: number } {
	let asked = new Set(prompts.map(prompt => prompt.trim()).filter(Boolean));
	let ids = [
		...new Set(
			cards
				.filter(card => card.open && card.prompts.some(prompt => asked.has(prompt.trim())))
				.map(card => card.id),
		),
	];
	return { ids, count: ids.length || asked.size };
}

export function waitingText(count: number): string {
	return count > 1 ? `Waiting on ${count} decisions` : "Waiting on your decision";
}
