/**
 * Validating an agent's tool call arguments before they reach the plan.
 *
 * `edit_plan` and `anchor_plan` receive `raw: unknown`, and the `as` casts
 * that used to stand in for checking it are erased at runtime: `operations`
 * sent as a JSON-encoded string surfaced only as `operations.some is not a
 * function`. Every check here mirrors a line of the JSON schema in `tools.ts`
 * so the two cannot quietly disagree, and each failure names the field and
 * the shape it needed so the model can retry.
 */

import * as Question from "@chopin/question";
import { isChannelId } from "../channels/id";

import type { ReadRange } from "../document-reading";
import type { Operation } from "../plan/edit";
import type { Operation as GraphOperation, Revision, Task } from "../tasks/graphs";

/** Thrown for any malformed tool call; the message reaches the model. */
export class ArgumentError extends Error {
	override readonly name = "ArgumentError";
}

function fail(message: string): never {
	throw new ArgumentError(message);
}

function record(value: unknown, name: string): Record<string, unknown> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		fail(`\`${name}\` must be an object.`);
	}
	return value as Record<string, unknown>;
}

/** No unknown fields, and every field in `required` present. */
function fields(
	value: Record<string, unknown>,
	allowed: string[],
	required: string[],
	name: string,
): void {
	let extra = Object.keys(value).filter(key => !allowed.includes(key));
	if (extra.length > 0) {
		fail(`\`${name}\` has unexpected field${extra.length > 1 ? "s" : ""}: ${extra.join(", ")}.`);
	}
	let missing = required.filter(key => !(key in value));
	if (missing.length > 0) {
		fail(
			`\`${name}\` is missing ${missing.length > 1 ? "fields" : "field"}: ${missing.join(", ")}.`,
		);
	}
}

/** A JSON string and an array-like object both fail here, uncoerced on purpose. */
function array(value: unknown, name: string, of: string, min?: number, max?: number): unknown[] {
	if (!Array.isArray(value)) fail(`\`${name}\` must be an array of ${of} objects.`);
	if (min !== undefined && value.length < min) {
		fail(`\`${name}\` requires at least ${min} ${of}${min === 1 ? "" : "s"}.`);
	}
	if (max !== undefined && value.length > max) {
		fail(`\`${name}\` allows at most ${max} ${of}${max === 1 ? "" : "s"}.`);
	}
	return value;
}

function integer(value: unknown, name: string): number {
	if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
		fail(`\`${name}\` must be a non-negative integer.`);
	}
	return value;
}

function text(value: unknown, name: string, max?: number): string {
	if (typeof value !== "string") fail(`\`${name}\` must be text.`);
	if (max !== undefined && value.length > max) fail(`\`${name}\` exceeds ${max} characters.`);
	return value;
}

/** The limits `tools.ts` advertises in its schemas. */
const MAX_SOURCE = 100_000;
const MAX_OPERATIONS = 50;
const MAX_ANCHORS = 100;
const MAX_QUESTIONS = 10;

const OPS = [
	"insert",
	"insert_root",
	"replace",
	"replace_root",
	"move",
	"delete",
	"detach_question",
] as const;

type Op = typeof OPS[number];

const OPERATION_FIELDS = ["op", "index", "to", "source", "id"];

function kind(value: unknown, name: string): Op {
	if (typeof value !== "string" || !(OPS as readonly string[]).includes(value)) {
		fail(`\`${name}\` must be one of ${OPS.join(", ")}.`);
	}
	return value as Op;
}

/**
 * One operation. Which fields it needs depends on its `op`, which one shared
 * object shape cannot express in the schema, so the conditional lives here.
 */
function operation(raw: unknown, position: number): Operation {
	let name = `operations[${position}]`;
	let value = record(raw, name);
	fields(value, OPERATION_FIELDS, ["op"], name);

	let op = kind(value.op, `${name}.op`);

	let index = "index" in value ? integer(value.index, `${name}.index`) : undefined;
	let to = "to" in value ? integer(value.to, `${name}.to`) : undefined;
	let source = "source" in value ? text(value.source, `${name}.source`, MAX_SOURCE) : undefined;
	let id = "id" in value ? text(value.id, `${name}.id`) : undefined;

	switch (op) {
		case "insert":
			if (index === undefined) fail(`\`${name}.index\` is required for "insert".`);
			if (source === undefined) fail(`\`${name}.source\` is required for "insert".`);
			return { op, index, source };
		case "insert_root":
			if (source === undefined) fail(`\`${name}.source\` is required for "insert_root".`);
			return { op, source };
		case "replace":
			if (index === undefined) fail(`\`${name}.index\` is required for "replace".`);
			if (source === undefined) fail(`\`${name}.source\` is required for "replace".`);
			return { op, index, source };
		case "replace_root":
			if (source === undefined) fail(`\`${name}.source\` is required for "replace_root".`);
			return { op, source };
		case "move":
			if (index === undefined) fail(`\`${name}.index\` is required for "move".`);
			if (to === undefined) fail(`\`${name}.to\` is required for "move".`);
			return { op, index, to };
		case "delete":
			if (index === undefined) fail(`\`${name}.index\` is required for "delete".`);
			return { op, index };
		case "detach_question":
			if (id === undefined) fail(`\`${name}.id\` is required for "detach_question".`);
			return { op, id };
	}
}

/** A child tool's `child`, split from the arguments its root counterpart validates. */
export function childTarget(raw: unknown, name: string): {
	child: string;
	rest: Record<string, unknown>;
} {
	let args = record(raw, `${name} arguments`);
	if (typeof args.child !== "string" || !isChannelId(args.child)) {
		fail("`child` must be the id `list_children` gives a document nested in this one.");
	}
	let { child, ...rest } = args;
	return { child: child as string, rest };
}

/** Validate `edit_plan`'s tool input into the shape `edit.apply` expects. */
export function editPlan(raw: unknown): {
	revision: number;
	operations: Operation[];
} {
	let args = record(raw, "edit_plan arguments");
	fields(
		args,
		["revision", "operations"],
		["revision", "operations"],
		"edit_plan arguments",
	);

	let revision = integer(args.revision, "revision");
	let operations = array(args.operations, "operations", "operation", 1, MAX_OPERATIONS)
		.map((item, index) => operation(item, index));

	return { revision, operations };
}

const DIGEST = /^sha256:[0-9a-f]{64}$/;

function anchorDigest(value: unknown, name: string): string {
	if (typeof value !== "string" || !DIGEST.test(value)) {
		fail(`\`${name}\` must be a digest of the form "sha256:<64 hex characters>".`);
	}
	return value;
}

function block(raw: unknown, name: string): { index: number; digest: string } {
	let value = record(raw, name);
	fields(value, ["index", "digest"], ["index", "digest"], name);
	return {
		index: integer(value.index, `${name}.index`),
		digest: anchorDigest(value.digest, `${name}.digest`),
	};
}

const ANCHOR_FIELDS = ["widget", "question", "thread", "blocks"];

type Anchor = {
	widget?: string;
	question?: string;
	thread?: string;
	blocks: Array<{ index: number; digest: string }>;
};

/** One anchor. Only `blocks` is required; the handler decides the rest. */
function anchor(raw: unknown, position: number): Anchor {
	let name = `anchors[${position}]`;
	let value = record(raw, name);
	fields(value, ANCHOR_FIELDS, ["blocks"], name);

	// No minimum: an empty list is reviewed-and-unrelated, a real answer.
	let blocks = array(value.blocks, `${name}.blocks`, "block")
		.map((item, index) => block(item, `${name}.blocks[${index}]`));

	let result: Anchor = { blocks };
	if ("widget" in value) result.widget = text(value.widget, `${name}.widget`);
	if ("question" in value) result.question = text(value.question, `${name}.question`);
	if ("thread" in value) result.thread = text(value.thread, `${name}.thread`);
	return result;
}

/** Validate `anchor_plan`'s tool input into the shape its handler expects. */
export function anchorPlan(raw: unknown): { revision: number; anchors: Anchor[] } {
	let args = record(raw, "anchor_plan arguments");
	fields(args, ["revision", "anchors"], ["revision", "anchors"], "anchor_plan arguments");

	let revision = integer(args.revision, "revision");
	let anchors = array(args.anchors, "anchors", "anchor", 1, MAX_ANCHORS)
		.map((item, index) => anchor(item, index));

	return { revision, anchors };
}

export type BlockAddress = { index: number; digest: string };

export type PositionedQuestion = {
	header: string;
	question: string;
	description?: string;
	response?: "text";
	options: Array<{ label: string; description: string; preview?: string }>;
	/** Columns to judge each option against; choice questions only. */
	criteria?: Array<{ label: string }>;
	multiple: boolean;
	blocks: BlockAddress[];
};

/** Keep placement outside the question normalizer's strict input contract. */
export function askPlan(raw: unknown): { revision: number; questions: PositionedQuestion[] } {
	let args = record(raw, "ask arguments");
	fields(args, ["revision", "questions"], ["revision", "questions"], "ask arguments");

	let revision = integer(args.revision, "revision");
	let questions = array(args.questions, "questions", "question", 1, MAX_QUESTIONS)
		.map((raw, index) => {
			let name = `questions[${index}]`;
			let question = record(raw, name);
			fields(question, [
				"header",
				"question",
				"description",
				"response",
				"options",
				"criteria",
				"multiple",
				"blocks",
			], [
				"header",
				"question",
				"options",
				"multiple",
				"blocks",
			], name);

			let blocks = array(question.blocks, `${name}.blocks`, "block")
				.map((item, blockIndex) => block(item, `${name}.blocks[${blockIndex}]`));
			let normalized = Question.normalize({
				questions: [{
					header: question.header,
					question: question.question,
					...(Object.hasOwn(question, "description") ? { description: question.description } : {}),
					...(Object.hasOwn(question, "response") ? { response: question.response } : {}),
					options: question.options,
					...(Object.hasOwn(question, "criteria") ? { criteria: question.criteria } : {}),
					multiple: question.multiple,
				}],
			}).questions[0]!;

			return {
				header: normalized.header,
				question: normalized.question,
				...(normalized.description === undefined ? {} : { description: normalized.description }),
				...(normalized.response ? { response: normalized.response } : {}),
				options: normalized.options.map(option => ({
					label: option.label,
					description: option.description,
					...(option.preview ? { preview: option.preview } : {}),
				})),
				...(normalized.criteria
					? { criteria: normalized.criteria.map(({ label }) => ({ label })) }
					: {}),
				multiple: normalized.multiple,
				blocks,
			};
		});

	return { revision, questions };
}

/** The optional range of a document read: a line, a most-lines count, and a character in the line. */
export function readRange(raw: unknown, name: string): ReadRange {
	let args = record(raw, `${name} arguments`);
	fields(args, ["offset", "limit", "column"], [], `${name} arguments`);
	for (let key of ["offset", "limit", "column"] as const) {
		let value = args[key];
		if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1)) {
			fail(`\`${key}\` must be an integer of at least 1.`);
		}
	}
	return {
		offset: args.offset as number | undefined,
		limit: args.limit as number | undefined,
		column: args.column as number | undefined,
	};
}

export function openDecisions(raw: unknown) {
	let args = record(raw, "open_decisions arguments");
	fields(args, ["revision", "questions"], ["revision", "questions"], "open_decisions arguments");
	let keys = new Set<string>();
	let keyed = array(args.questions, "questions", "question", 1, MAX_QUESTIONS).map(
		(item, index) => {
			let value = record(item, `questions[${index}]`);
			let { key, ...question } = value;
			if (typeof key !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(key) || keys.has(key)) {
				fail(
					"Every decision needs its own stable key of 8–64 letters, digits, dashes or underscores.",
				);
			}
			keys.add(key);
			return { key, question };
		},
	);
	let normalized = askPlan({
		revision: args.revision,
		questions: keyed.map(item => item.question),
	});
	return {
		revision: normalized.revision,
		questions: normalized.questions.map((question, index) => {
			if (!question.blocks.length) fail("Write provisional prose and anchor each decision to it.");
			return { ...question, key: keyed[index]!.key };
		}),
	};
}

export function openDecision(raw: unknown) {
	let args = record(raw, "open_decision arguments");
	fields(
		args,
		["revision", "key", "question", "description", "blocks"],
		["revision", "key", "question"],
		"open_decision arguments",
	);
	let blocks = Object.hasOwn(args, "blocks")
		? array(args.blocks, "blocks", "block").map((item, index) => block(item, `blocks[${index}]`))
		: [];
	return {
		revision: integer(args.revision, "revision"),
		key: text(args.key, "key"),
		question: text(args.question, "question"),
		...(Object.hasOwn(args, "description")
			? { description: args.description === "" ? "" : text(args.description, "description", 300) }
			: {}),
		...(blocks[0] ? { block: blocks[0] } : {}),
	};
}

const GRAPH_OPERATION_FIELDS = ["op", "id", "task", "ids"];

/** Every field a graph task carries; `tools.ts` advertises exactly these. */
export const GRAPH_TASK_FIELDS = ["id", "title", "context", "goal", "acceptance", "dependsOn"];
const GRAPH_TASK_SHAPE = "A task has exactly id, title, context, goal, acceptance (2-8 criteria) "
	+ "and dependsOn (task ids, [] for none).";

function graphTask(raw: unknown, name: string): Task {
	let value = record(raw, name);
	try {
		fields(value, GRAPH_TASK_FIELDS, GRAPH_TASK_FIELDS, name);
	} catch (error) {
		// The Planner guesses names like `description` or `dependencies`; say what fits instead.
		if (error instanceof ArgumentError) fail(`${error.message} ${GRAPH_TASK_SHAPE}`);
		throw error;
	}
	let acceptance = array(value.acceptance, `${name}.acceptance`, "criterion", 2, 8)
		.map((criterion, index) => text(criterion, `${name}.acceptance[${index}]`));
	let dependsOn = array(value.dependsOn, `${name}.dependsOn`, "dependency")
		.map((dependency, index) => text(dependency, `${name}.dependsOn[${index}]`));
	return {
		id: text(value.id, `${name}.id`),
		title: text(value.title, `${name}.title`),
		context: text(value.context, `${name}.context`),
		goal: text(value.goal, `${name}.goal`),
		acceptance,
		dependsOn,
	};
}

function graphOperation(raw: unknown, position: number): GraphOperation {
	let name = `operations[${position}]`;
	let value = record(raw, name);
	fields(value, GRAPH_OPERATION_FIELDS, ["op"], name);
	if (typeof value.op !== "string" || !["add", "replace", "reorder", "remove"].includes(value.op)) {
		fail(`\`${name}.op\` must be one of add, replace, reorder, remove.`);
	}
	switch (value.op) {
		case "add":
			if (!("task" in value)) fail(`\`${name}.task\` is required for "add".`);
			return { op: "add", task: graphTask(value.task, `${name}.task`) };
		case "replace":
			if (!("id" in value)) fail(`\`${name}.id\` is required for "replace".`);
			if (!("task" in value)) fail(`\`${name}.task\` is required for "replace".`);
			return {
				op: "replace",
				id: text(value.id, `${name}.id`),
				task: graphTask(value.task, `${name}.task`),
			};
		case "reorder":
			if (!("ids" in value)) fail(`\`${name}.ids\` is required for "reorder".`);
			return {
				op: "reorder",
				ids: array(value.ids, `${name}.ids`, "task id", 1)
					.map((id, index) => text(id, `${name}.ids[${index}]`)),
			};
		case "remove":
			if (!("id" in value)) fail(`\`${name}.id\` is required for "remove".`);
			return { op: "remove", id: text(value.id, `${name}.id`) };
		default:
			return fail(`\`${name}.op\` must be one of add, replace, reorder, remove.`);
	}
}

/** Validate planner graph operations before they reach durable state. */
export function graphPlan(raw: unknown): Revision {
	let args = record(raw, "graph arguments");
	fields(args, ["plan_revision", "graph_revision", "operations"], [
		"plan_revision",
		"graph_revision",
		"operations",
	], "graph arguments");
	return {
		planRevision: integer(args.plan_revision, "plan_revision"),
		graphRevision: integer(args.graph_revision, "graph_revision"),
		operations: array(args.operations, "operations", "operation", 1, MAX_OPERATIONS)
			.map((operation, index) => graphOperation(operation, index)),
	};
}

/** `set_plan_state`'s arguments: the state, why, the revision checked and the mark read. */
export function planState(raw: unknown): {
	state: "draft" | "ready";
	reason: string;
	revision?: number;
	basedOn?: number;
	idempotencyKey?: string;
} {
	let args = record(raw, "plan state arguments");
	fields(
		args,
		["state", "reason", "revision", "basedOn", "idempotencyKey"],
		["state", "reason"],
		"plan state arguments",
	);
	if (args.state !== "draft" && args.state !== "ready") {
		fail("`state` must be draft or ready.");
	}
	let reason = text(args.reason, "reason", 500).trim();
	if (!reason) fail("`reason` must say why.");
	let key = args.idempotencyKey === undefined
		? undefined
		: text(args.idempotencyKey, "idempotencyKey", 128);
	if (key !== undefined && !key) fail("`idempotencyKey` must not be empty.");
	return {
		state: args.state,
		reason,
		...(args.revision !== undefined ? { revision: integer(args.revision, "revision") } : {}),
		...(args.basedOn !== undefined ? { basedOn: integer(args.basedOn, "basedOn") } : {}),
		...(key !== undefined ? { idempotencyKey: key } : {}),
	};
}
