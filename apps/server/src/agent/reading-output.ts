/**
 * What a model reads of `read_plan`, `read_child` and `orchestrate`'s `read`. Each returns its
 * structured view as JSON; this is the same view as line-addressable text, in parts, for the model.
 */
import { documentText, NOTE_BYTES, type Notes, oneLine, type ReadRange } from "../document-reading";

import { planStateLine } from "../tasks/plan-state";

import type { Block } from "../plan/edit";
import type { planStateFacts } from "../tasks/plan-state";

type View = {
	child?: { id: string; title: string };
	document: { id: string; url: string; earlier_urls?: string[] };
	revision: number;
	plan_state?: NonNullable<ReturnType<typeof planStateFacts>>;
	source: string;
	blocks: Block[];
	comments: Array<
		{ id: string; quote: string; accepted_by?: string; actioned: boolean; comments: string[] }
	>;
	questions: Array<{ id: string; status: string; questions: string[]; answered_by?: string }>;
};

/** `orchestrate`'s `read` of a document this one created. */
export type CreatedView = View & {
	ok: true;
	operation: "read";
	target: { id: string; title: string; url: string };
};

type Call = { toolName: string; input: unknown; output: unknown };

function argumentsOf(input: unknown): Record<string, unknown> {
	return typeof input === "object" && input !== null ? input as Record<string, unknown> : {};
}

function rangeOf(input: unknown): ReadRange {
	let args = argumentsOf(input);
	let range: ReadRange = {};
	for (let key of ["offset", "limit", "column"] as const) {
		let value = args[key];
		if (Number.isSafeInteger(value) && (value as number) >= 1) range[key] = value as number;
	}
	return range;
}

/**
 * `view` as the text a model reads. `fields` lead its header; `next` is the call that reads on
 * from a position.
 */
function viewText(
	view: View,
	range: ReadRange,
	fields: Array<[string, string]>,
	next: (at: { offset: number; column?: number }) => string,
): string {
	let notes: Notes[] = [];
	if (view.questions.length) {
		notes.push({
			title: "Decisions (their text, options and answers are in the source):",
			items: view.questions.map(item =>
				`- ${item.id}: ${item.status}${item.answered_by ? ` by ${item.answered_by}` : ""}: ${
					item.questions.join(" / ")
				}`
			),
			bytes: NOTE_BYTES.decisions,
			rest: (omitted: number) =>
				`(${omitted} more decisions are not listed here; each one, with its options and answers, is in the source.)`,
		});
	}
	if (view.comments.length) {
		notes.push({
			title: "Accepted comments:",
			items: view.comments.map(item =>
				`- ${item.id} on "${oneLine(item.quote, 80)}", ${
					item.actioned ? "actioned" : "needs action"
				}: ${item.comments.join(" / ")}`
			),
			bytes: NOTE_BYTES.comments,
			rest: (omitted: number) => `(${omitted} more accepted comments are not listed here.)`,
		});
	}
	return documentText({
		fields: [
			...fields,
			["revision", String(view.revision)],
			...view.plan_state ? [["plan", planStateLine(view.plan_state)] as [string, string]] : [],
		],
		notes,
		source: view.source,
		blocks: view.blocks,
		next,
		range,
	});
}

function readingText(view: View, range: ReadRange, tool: string): string {
	let child = view.child;
	return viewText(
		view,
		range,
		[
			...child ? [["child", child.id], ["title", child.title]] as Array<[string, string]> : [],
			["document", view.document.id],
			["url", view.document.url],
			...view.document.earlier_urls
				? [["earlier urls", view.document.earlier_urls.join(", ")] as [string, string]]
				: [],
		],
		at => `${tool} ${JSON.stringify({ ...child ? { child: child.id } : {}, ...at })}`,
	);
}

/**
 * The text of an `orchestrate` `read`, whose `next:` is `call` with `arguments` and the position:
 * the Planner's tool takes no source document, MCP's takes its `id`.
 */
export function createdText(
	view: CreatedView,
	range: ReadRange,
	call: { tool: string; arguments: Record<string, unknown> },
): string {
	return viewText(
		view,
		range,
		[["document", view.target.id], ["title", view.target.title], ["url", view.target.url]],
		at =>
			`${call.tool} ${
				JSON.stringify({ ...call.arguments, operation: "read", target: view.target.id, ...at })
			}`,
	);
}

/**
 * The text a model reads for a finished `read_plan`, `read_child` or `orchestrate` `read` call, or
 * nothing for any other result: another tool or operation, or a refusal, which stays as returned.
 */
export function readingOutput({ toolName, input, output }: Call): string | undefined {
	if (typeof output !== "string" || !output.startsWith("{")) return;
	let reads = toolName === "read_plan" || toolName === "read_child"
		|| (toolName === "orchestrate" && argumentsOf(input).operation === "read");
	if (!reads) return;
	try {
		let view = JSON.parse(output) as View | CreatedView | { ok: false };
		if (toolName !== "orchestrate") return readingText(view as View, rangeOf(input), toolName);
		if (!("ok" in view) || !view.ok) return;
		return createdText(view, rangeOf(input), { tool: "orchestrate", arguments: {} });
	} catch (error) {
		console.error(`[agent/${toolName}] the model's reading could not be made`, error);
	}
}

/** `toModelOutput` for the reading tools, as the AI SDK calls it. */
export function readingModelOutput(toolName: string) {
	return ({ input, output }: { input: unknown; output: unknown }) => {
		let text = readingOutput({ toolName, input, output });
		if (text !== undefined || typeof output === "string") {
			return { type: "text" as const, value: text ?? (output as string) };
		}
		return { type: "json" as const, value: output as never };
	};
}
