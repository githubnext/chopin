/**
 * Backend-neutral MCP document protocol.
 *
 * Hosts authenticate callers and resolve repository-scoped documents. This
 * module only validates and presents their results through MCP.
 */

import { isAbsolute } from "node:path";
import { CAPABILITY_LABEL, DOCUMENT_NEEDS_MAX } from "@chopin/protocol/connector";
import { MAX_MESSAGE_BYTES } from "./chat/limits";

import {
	BRIEF,
	isRepository,
	MAX_REQUEST_BYTES,
	MAX_TITLE_LENGTH,
	prepare,
	REPOSITORY_PATH,
} from "./mcp/create";
import { prepareUpdate } from "./mcp/update";
import { MAX_IMAGE_DATA_LENGTH, MAX_IMAGE_REQUEST_BYTES, prepareImage } from "./mcp/image";
import { IMAGE_TYPES } from "./images/format";
import { isLifecycleTool, LIFECYCLE_TOOLS, lifecycleCall } from "./mcp/lifecycle";
import { READ, toolScopes } from "./oauth/scopes";
import { isPullRequestTool, PULL_REQUEST_TOOLS, pullRequestCall } from "./mcp/pull-requests";
import { normalizedTitle } from "./channels/title";
import { documentText, NOTE_BYTES, READING_IN_PARTS, ReadRangeError } from "./document-reading";
import { planSourceSchema } from "./tasks/plan-source";
import {
	PLAN_STATE_BUILDING,
	PLAN_STATE_REASON_MAX,
	planStateLine,
	SET_PLAN_STATE_DESCRIPTION,
} from "./tasks/plan-state";
import {
	DECISION_ANSWER_VALUE_SCHEMA,
	DECISION_COUNTS_SCHEMA,
	DECISION_ORIGIN_SCHEMA,
	DECISION_SNAPSHOT_SCHEMA,
	DECISION_STATUS_FILTER_SCHEMA,
	decisionNoteLines,
	parseDecisionAnswerPayload,
} from "./mcp/decisions";
import { parseDecisionOrigin, parseDecisionStatusFilter } from "./questions/read-decisions";
import { OS_PER_PLANNER, OS_SCHEMA } from "./agent/new-documents";
import { ORCHESTRATE_SCHEMA, orchestrateArguments } from "./agent/orchestrate";
import { createdText } from "./agent/reading-output";

import type { RunnerOs } from "@chopin/protocol/pool-size";
import type { Brief, CreateDocumentInput } from "./mcp/create";
import type { UpdateDocument } from "./mcp/update";
import type { UploadImageInput } from "./mcp/image";
import type {
	AnswerDecisionOutcome,
	DecisionAnswerPayload,
	DecisionReadRequest,
} from "./mcp/decisions";
import type { DecisionCounts, DecisionSnapshot } from "./questions/read-decisions";
import type { OrchestrateArguments, OrchestrateResult } from "./agent/orchestrate";
import type { CreatedView } from "./agent/reading-output";
import type { BuildWaiting, StartPlanBuildResult } from "./tasks/start-build";
import type { HeldBuild, PlanStateView } from "@chopin/protocol/implementation";
import type { Run, Version } from "./tasks/graphs";
import type { unapprovedContext } from "./tasks/open-decisions";
import type { LifecycleArguments } from "./mcp/lifecycle";
import type { PullRequestTools } from "./mcp/pull-requests";
import type { ImplementationLifecycle } from "./tasks/lifecycle";

export type { Brief, CreateDocumentInput, CreationOrigin } from "./mcp/create";
export type { UploadImageInput } from "./mcp/image";
export type { UpdateClient, UpdateDocument, UpdateDocumentInput } from "./mcp/update";

export type DocumentSummary = {
	id: string;
	title: string;
	description?: string;
	archivedAt?: string;
};

export type Document = DocumentSummary & {
	brief?: Brief;
	source: string;
	revision: number;
};

export type DocumentReader<Caller> = {
	list(
		caller: Caller,
		repository: string,
		includeArchived?: boolean,
	): Promise<DocumentSummary[] | "forbidden">;
	read(
		caller: Caller,
		id: string,
		options?: DecisionReadRequest,
	): Promise<LinkedDocument | undefined>;
};

export type LinkedDocument = Document & {
	url: string;
	/** The plan's draft or ready mark, once it was ever marked. */
	planState?: PlanStateView;
	decisions?: DecisionSnapshot[];
	decisionCounts?: DecisionCounts;
};

export type AnswerDecisionMcpInput = { id: string } & DecisionAnswerPayload;

export type AnswerDecision<Caller> = {
	answer(caller: Caller, input: AnswerDecisionMcpInput): Promise<AnswerDecisionOutcome>;
};

export type BuildPlanInput = {
	id: string;
	idempotencyKey?: string;
	planRevision?: number;
	requireSettledDecisions?: boolean;
	draftIfNeeded?: boolean;
	retry?: boolean;
	rebuild?: boolean;
};

export type BuildPlan<Caller> = {
	build(caller: Caller, input: BuildPlanInput): Promise<StartPlanBuildResult>;
};

export type OrchestrateMcpInput = {
	id: string;
	arguments: OrchestrateArguments;
};

export type OrchestrateDocuments<Caller> = {
	orchestrate(caller: Caller, input: OrchestrateMcpInput): Promise<OrchestrateResult>;
};

export type Implementation = {
	document: Document;
	repository: { name: string; baseBranch: string; baseCommit: string };
	graph: Version;
	execution: { state: "idle" } | { state: "active"; run: Run };
	activity?: ImplementationLifecycle["activity"];
	history: ImplementationLifecycle["history"];
	/** Decisions still open, for the agent to build on its best judgment; absent when none is. */
	unapprovedDecisions?: NonNullable<ReturnType<typeof unapprovedContext>>["unapprovedDecisions"];
	/** Where the graph's plan revision's files were pushed, which a build of it starts from. */
	planSource?: { revision: number; branch: string; commit: string };
	/** Where the document's latest build stands in the pool's line, and for what, while it waits. */
	waiting?: BuildWaiting;
	/** A build request kept until the document's session runs, and how the last one ended. */
	buildHeld?: HeldBuild;
};

/** No approved graph to read, but a build request kept for the document says where it stands. */
export type ImplementationHeld = { unavailable: true; buildHeld: HeldBuild };

export type ImplementationInput = {
	id: string;
	planRevision: number;
	graphVersion: number;
	graphRevision: number;
	repository: string;
	branch: string;
	commit: string;
	client: { name: string; version: string; session: string };
};

export type Implementations<Caller> = {
	readImplementation(
		caller: Caller,
		id: string,
	): Promise<Implementation | ImplementationHeld | undefined | "forbidden">;
	startImplementation(
		caller: Caller,
		input: ImplementationInput,
	): Promise<
		| { kind: "started"; run: Run }
		| { kind: "active"; run: Run }
		| { kind: "forbidden" }
		| { kind: "unavailable" }
		| { kind: "refused"; reason: string }
	>;
	reportLifecycle?(
		caller: Caller,
		input: LifecycleArguments,
	): Promise<
		| { kind: "accepted" | "replayed"; lifecycle: ImplementationLifecycle }
		| { kind: "forbidden" }
		| { kind: "unavailable" }
		| { kind: "refused"; reason: string }
	>;
};

export type CreateDocument<Caller> = {
	/** Creates it with its Planner on `os`, fixed from creation. */
	create(
		caller: Caller,
		input: CreateDocumentInput,
		os: RunnerOs,
	): Promise<
		| { kind: "created"; document: LinkedDocument }
		| { kind: "replayed"; document: LinkedDocument }
		| { kind: "conflict" }
		| { kind: "title-taken" }
		| { kind: "forbidden" }
		| { kind: "unavailable" }
	>;
};

export type RenameDocumentInput = {
	id: string;
	title: string;
};

export type RenameDocument<Caller> = {
	rename(
		caller: Caller,
		input: RenameDocumentInput,
	): Promise<
		| { kind: "renamed" | "unchanged"; document: DocumentSummary }
		| { kind: "archived" | "conflict" | "forbidden" | "unavailable" | "locked" }
	>;
};

export type ArchiveDocument<Caller> = {
	archive(
		caller: Caller,
		id: string,
	): Promise<
		| { kind: "archived" | "unchanged"; document: DocumentSummary }
		| { kind: "forbidden" | "unavailable" }
	>;
};

export type RestoreDocument<Caller> = {
	restore(
		caller: Caller,
		id: string,
	): Promise<
		| { kind: "restored" | "unchanged"; document: DocumentSummary }
		| { kind: "forbidden" | "unavailable" }
	>;
};

export type InvokePlannerInput = {
	id: string;
	instruction: string;
	checkout?: string;
	/** An automatic follow-up: Chat shows a system notice rather than the caller's message. */
	as?: "system";
	/** Makes a retry safe: the caller's later calls with it for the document post nothing more. */
	idempotencyKey?: string;
};

export type InvokePlannerError =
	| "document-unavailable"
	| "repository-forbidden"
	| "document-archived"
	| "planner-not-attached"
	| "planner-owner-unavailable"
	| "checkout-unverified"
	| "planner-unavailable"
	| "planner-busy"
	| "queue-full"
	| "system-turn-forbidden"
	| "system-turn-limited"
	| "idempotency-conflict";

export type InvokePlanner<Caller> = {
	invoke(caller: Caller, input: InvokePlannerInput): Promise<
		| {
			kind: "invoked";
			document: DocumentSummary & { url: string };
			/** It waits in the document's Chat for a machine starting its Planner (`INVOKE_WAITING`). */
			waiting?: true;
		}
		| { kind: "refused"; code: InvokePlannerError; message?: string }
	>;
};

/** What `invoke_planner` says with `waiting: true`: where the instruction is, and what happens next. */
export const INVOKE_WAITING = "A machine is starting this document's Planner, so the instruction "
	+ "waits in its Chat and runs once the Planner is ready; if the machine doesn't start within an "
	+ "hour, Chat says why and the instruction doesn't run.";

export type RecordPlanSourceInput = {
	id: string;
	revision: number;
	branch: string;
	commit: string;
};

export type RecordPlanSource<Caller> = {
	record(caller: Caller, input: RecordPlanSourceInput): Promise<
		| { kind: "recorded"; source: { revision: number; branch: string; commit: string } }
		| { kind: "revision-conflict"; revision: number }
		| { kind: "unavailable-commit" | "archived" | "forbidden" | "unavailable" }
	>;
};

/** What `set_document_needs` asks: a document, and the labels it needs of a machine. */
export type SetDocumentNeedsInput = { id: string; needs: string[] };

export type SetDocumentNeeds<Caller> = {
	set(caller: Caller, input: SetDocumentNeedsInput): Promise<
		| { kind: "set"; needs: string[] }
		| { kind: "invalid-needs"; message: string }
		/** It would change the OS of a document whose Planner has started: only a new one can. */
		| { kind: "os-fixed"; message: string }
		| { kind: "archived" | "forbidden" | "unavailable" }
	>;
};

export type SetPlanStateInput = {
	id: string;
	revision?: number;
	state: "draft" | "ready";
	reason: string;
	basedOn?: number;
	idempotencyKey?: string;
};

export type SetPlanState<Caller> = {
	mark(caller: Caller, input: SetPlanStateInput): Promise<
		| { kind: "recorded"; changed: boolean; planState: PlanStateView }
		| { kind: "conflict" | "member-draft"; planState?: PlanStateView }
		| { kind: "stale-revision" | "revision-conflict"; revision: number }
		| {
			kind:
				| "building"
				| "idempotency-key-required"
				| "based-on-required"
				| "archived"
				| "forbidden"
				| "unavailable";
		}
	>;
};

export type UploadImage<Caller> = {
	upload(
		caller: Caller,
		input: UploadImageInput,
	): Promise<
		| { kind: "uploaded"; path: string }
		| { kind: "archived" | "forbidden" | "unavailable" }
	>;
};

/**
 * Where MCP sessions live when they must outlast the process. Without it a handler keeps them in
 * memory, and a restart makes an agent's session id unknown.
 */
export type McpSessions<Caller> = {
	create(caller: Caller, id: string, client: { name: string; version: string }): Promise<void>;
	/** The client an id was issued to, or undefined for an id nobody was issued. */
	find(id: string): Promise<{ name: string; version: string } | undefined>;
};

/**
 * One request of a resolved caller, for a host's log: its method (one of MCP's, `events` for opening
 * the event stream, or `other`), the tool a `tools/call` named when it is one of this server's (else
 * `other`), and its outcome: `started` as a `tools/call` is dispatched, then how the request ended:
 * done, refused (by the call's own refusal code, or before dispatch: `not-acceptable`,
 * `method-not-allowed`, `too-large`, `insufficient-scope`), or an error (its JSON-RPC code, or
 * `thrown`). A notification is told what it came to though it gets no reply. Never the call's
 * arguments or result. A `tools/call` cut off by the process ending leaves its `started` alone.
 */
export type CallReport = {
	method: string;
	tool?: string;
	outcome: "started" | "done" | "refused" | "error";
	code?: string;
};

export type McpOptions<Caller> = {
	/** The host owns authentication; MCP only receives its result. */
	caller(request: Request): Promise<Caller | undefined> | Caller | undefined;
	/**
	 * What a request `caller` takes as nobody's is answered: the host's challenge (RFC 6750), else
	 * a bare 401.
	 */
	refuse?: (request: Request) => Response;
	/**
	 * Whether `caller` acts for nobody who could be credited with a change or pay for work (a
	 * Planner's call made in no live turn): it may only read, and make a client's own writes
	 * (`CLIENT_WRITES`), and is refused every other tool.
	 */
	unpaid?: (caller: Caller) => boolean;
	/**
	 * Told what each request of a resolved caller came to, once it ends, and of a `tools/call` also
	 * as it is dispatched (`CallReport`).
	 */
	called?: (caller: Caller, call: CallReport) => void;
	/**
	 * The scopes the caller's token holds, when it holds any: a tool call it doesn't cover is
	 * answered by `insufficient` before anything runs.
	 */
	scopes?: (caller: Caller) => readonly string[] | undefined;
	/** The HTTP answer to a call needing `scope` (space-separated), which the caller's token lacks. */
	insufficient?: (request: Request, scope: string) => Response;
	documents: DocumentReader<Caller>;
	create?: CreateDocument<Caller>;
	update?: UpdateDocument<Caller>;
	rename?: RenameDocument<Caller>;
	archive?: ArchiveDocument<Caller>;
	restore?: RestoreDocument<Caller>;
	invoke?: InvokePlanner<Caller>;
	answerDecision?: AnswerDecision<Caller>;
	buildPlan?: BuildPlan<Caller>;
	orchestrate?: OrchestrateDocuments<Caller>;
	upload?: UploadImage<Caller>;
	planSources?: RecordPlanSource<Caller>;
	planStates?: SetPlanState<Caller>;
	documentNeeds?: SetDocumentNeeds<Caller>;
	implementations?: Implementations<Caller>;
	/** Pull request tools acting as the host's GitHub App, for a launch's own repository. */
	pullRequests?: PullRequestTools<Caller>;
	sessions?: McpSessions<Caller>;
};

type Tool = {
	name: string;
	description: string;
	inputSchema: Record<string, unknown>;
	outputSchema: Record<string, unknown>;
};

const MAX_DOCUMENT_ID_LENGTH = 128;
const MAX_DOCUMENT_LOCATOR_LENGTH = 2_048;
/** Plans and briefs, or one base64 image, whichever is larger. */
const MAX_BODY_BYTES = Math.max(MAX_REQUEST_BYTES, MAX_IMAGE_REQUEST_BYTES);

const DOCUMENT_IDENTITY = {
	id: { type: "string" },
	title: { type: "string" },
	description: { type: "string" },
};

const ACTIVE_DOCUMENT = {
	type: "object",
	properties: DOCUMENT_IDENTITY,
	required: ["id", "title"],
	additionalProperties: false,
};

const DOCUMENT = {
	type: "object",
	properties: {
		...DOCUMENT_IDENTITY,
		archivedAt: { type: "string", format: "date-time" },
	},
	required: ["id", "title"],
	additionalProperties: false,
};

const ARCHIVED_DOCUMENT = {
	...DOCUMENT,
	required: ["id", "title", "archivedAt"],
};

/** Validation failures of a submitted plan, returned instead of a document. */
const ISSUES = {
	type: "object",
	properties: {
		issues: {
			type: "array",
			items: {
				type: "object",
				properties: {
					code: { type: "string" },
					message: { type: "string" },
					path: { type: "string" },
				},
				required: ["code", "message", "path"],
				additionalProperties: true,
			},
		},
	},
	required: ["issues"],
	additionalProperties: false,
};

function outcome(codes: string[]) {
	return {
		type: "object",
		properties: { code: { type: "string", enum: codes } },
		required: ["code"],
		additionalProperties: false,
	};
}

/** A plan's draft or ready mark, as `set_plan_state` and `read_document` give it. */
const PLAN_STATE_VIEW = {
	type: "object",
	properties: {
		state: { type: "string", enum: ["draft", "ready"] },
		reason: { type: "string" },
		revision: { type: "integer", minimum: 0 },
		by: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["planner", "member"] },
				login: { type: "string" },
			},
			required: ["kind"],
			additionalProperties: false,
		},
		at: { type: "string" },
		seq: { type: "integer", minimum: 1 },
		heldBy: {
			type: "object",
			properties: { login: { type: "string" } },
			required: ["login"],
			additionalProperties: false,
		},
		changedSince: {
			type: "object",
			properties: {
				readyRevision: { type: "integer", minimum: 0 },
				currentRevision: { type: "integer", minimum: 0 },
			},
			required: ["readyRevision", "currentRevision"],
			additionalProperties: false,
		},
		checking: { type: "boolean", const: true },
	},
	required: ["state", "reason", "revision", "by", "at", "seq"],
	additionalProperties: false,
};

const IMPLEMENTATION = {
	type: "object",
	properties: {
		id: { type: "string", minLength: 1, maxLength: MAX_DOCUMENT_ID_LENGTH },
		planRevision: { type: "integer", minimum: 0 },
		graphVersion: { type: "integer", minimum: 1 },
		graphRevision: { type: "integer", minimum: 1 },
		repository: REPOSITORY_PATH,
		branch: { type: "string", minLength: 1, maxLength: 255 },
		commit: { type: "string", minLength: 1, maxLength: 64 },
	},
	required: [
		"id",
		"planRevision",
		"graphVersion",
		"graphRevision",
		"repository",
		"branch",
		"commit",
	],
	additionalProperties: false,
};

/**
 * How a document writer captions a figure, folds blocks and folds a callout, said where every
 * writer reads it.
 */
const AUTHORING_HINT = " Caption an image or fence by putting it in a <Figure> that ends with "
	+ "<Caption>…</Caption> on its own line. Fold blocks under a one-line summary with "
	+ '<Details summary="…">…</Details>. A <Callout fold="0"> closes to its title alone, and '
	+ 'fold="1" to "3" keeps that many leading blocks in view.';

/** The host can change readers, but never the public tool contract. */
export const TOOLS: Tool[] = [
	{
		name: "list_documents",
		description: "List Chopin documents available in a repository.",
		inputSchema: {
			type: "object",
			properties: {
				repository: REPOSITORY_PATH,
				includeArchived: { type: "boolean", default: false },
			},
			required: ["repository"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			properties: { documents: { type: "array", items: DOCUMENT } },
			required: ["documents"],
			additionalProperties: false,
		},
	},
	{
		name: "read_document",
		description: "Read a Chopin document by ID or canonical URL. The text result is a short "
			+ "header (id, title, revision, url, size), the brief when the document has one, and the "
			+ "document's Markdown source with its real newlines, verbatim; `structuredContent` "
			+ "carries the whole document as before. Pass `includeDecisions: true`, `decisionStatus`, "
			+ "or `decisionOrigin` to also include filtered decision snapshots (`decisions`) and "
			+ `document-wide counts (\`decisionCounts\`). ${READING_IN_PARTS}`,
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				offset: { type: "integer", minimum: 1 },
				limit: { type: "integer", minimum: 1 },
				column: { type: "integer", minimum: 1 },
				includeDecisions: {
					type: "boolean",
					description: "Include decision snapshots and total decisionCounts in the response.",
				},
				decisionStatus: {
					...DECISION_STATUS_FILTER_SCHEMA,
					description: "Filter decisions by status (`all`, one status, or a non-empty list). "
						+ "Implies `includeDecisions: true`.",
				},
				decisionOrigin: {
					...DECISION_ORIGIN_SCHEMA,
					description: "Filter decisions by origin (`planner`, `conversation`, or `human`). "
						+ "Implies `includeDecisions: true`.",
				},
			},
			required: ["id"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			properties: {
				...DOCUMENT.properties,
				brief: BRIEF,
				source: { type: "string" },
				revision: { type: "integer", minimum: 0 },
				url: { type: "string" },
				planState: PLAN_STATE_VIEW,
				decisions: { type: "array", items: DECISION_SNAPSHOT_SCHEMA },
				decisionCounts: DECISION_COUNTS_SCHEMA,
			},
			required: ["id", "title", "source", "revision", "url"],
			additionalProperties: false,
		},
	},
	{
		name: "answer_decision",
		description: "Answer an open or reopened decision on a Chopin document atomically, using "
			+ "the same validation, projection, persistence, broadcast, and Planner handoff core as "
			+ "the browser UI. Pass either the decision card ID or any question ID within the card, "
			+ "the open revision read from `read_document`, and a caller `idempotencyKey`. Exact "
			+ "retries return the original settled result (`replayed: true`) without re-notifying "
			+ "the Planner; reusing a key with different inputs returns `idempotency-conflict`. "
			+ "Refuses with `draft-in-progress` when a collaborator has unsaved edits in the browser.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				decisionId: {
					type: "string",
					minLength: 1,
					maxLength: 128,
					pattern: "\\S",
					description: "The decision card ID or any question ID inside the card.",
				},
				revision: {
					type: "integer",
					minimum: 0,
					description: "The open decision revision read from `read_document`.",
				},
				idempotencyKey: {
					type: "string",
					minLength: 1,
					maxLength: 128,
					pattern: "\\S",
					description: "Stable caller key scoped to the user and document.",
				},
				optionIds: {
					type: "array",
					items: { type: "string", minLength: 1 },
					description: "Selected option ID(s) for a single-question choice card.",
				},
				text: {
					type: "string",
					description: "Written answer text for a single-question text card.",
				},
				answers: {
					type: "object",
					additionalProperties: DECISION_ANSWER_VALUE_SCHEMA,
					description: "Answers keyed by question ID (required for multi-question cards).",
				},
			},
			required: ["id", "decisionId", "revision", "idempotencyKey"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						status: { type: "string", const: "answered" },
						replayed: { type: "boolean" },
						decisionId: { type: "string" },
						committedAt: { type: "integer" },
						resolver: { type: "string" },
						answers: { type: "object", additionalProperties: { type: "string" } },
						decision: DECISION_SNAPSHOT_SCHEMA,
					},
					required: [
						"status",
						"replayed",
						"decisionId",
						"committedAt",
						"resolver",
						"answers",
						"decision",
					],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: {
							type: "string",
							enum: [
								"idempotency-conflict",
								"unknown-decision",
								"implementation-active",
								"paused",
								"already-settled",
								"state-diverged",
								"stale",
								"draft-in-progress",
								"invalid-answer",
								"document-archived",
								"repository-forbidden",
								"document-unavailable",
							],
						},
						message: { type: "string" },
						currentRevision: { type: "integer", minimum: 0 },
						status: { type: "string" },
						resolver: { type: "string" },
					},
					required: ["code"],
					additionalProperties: false,
				},
			],
		},
	},
	{
		name: "build_plan",
		description: "Start (or draft-then-start, retry, or rebuild) a document's build on a paired "
			+ "machine, recording approval provenance on the graph version. A plan marked a draft, or "
			+ "changed since it was marked ready, is refused `not-ready` with its reason; a plan never "
			+ "marked builds as before. Matches browser Build "
			+ "parity: open decisions do not block unless `requireSettledDecisions: true` is set. "
			+ "When no current graph exists for the revision and `draftIfNeeded` is true (default), "
			+ "asks the Planner to draft tasks and auto-queues the build once saved (refusing with "
			+ "`graph-required` when the Planner is busy mid-turn so a Planner calls "
			+ "`edit_implementation_graph` first). Returns `started` when the build holds a slot on "
			+ "its machine, or `queued` with its `position` in line and the `machine` when every slot "
			+ "is taken (a machine runs as many builds at once as its owner allows; a queued build "
			+ "starts by itself as one finishes). Returns `already-building` idempotently when the "
			+ "caller already has an active build for the revision, with `position` and `machine` "
			+ "while it waits. A build that waits only for the room its document's Planner holds on "
			+ "the runner also carries `waitingForPlanner`: `replying: true` while the Planner's reply "
			+ "runs, or `unsaved: true` while it keeps files its last reply didn't save, which a "
			+ "message to the Planner may let its next reply save, with `closingBy`: its runner takes "
			+ "no new work from then at the latest, and drops what is still unsaved as it closes. "
			+ "When the document's Planner isn't running, the request is kept until it runs and "
			+ "answered `held`; `read_implementation` then reports it as `buildHeld` (`waiting`, "
			+ "`drafting`, `built`, or `ended` with the reason).",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				idempotencyKey: {
					type: "string",
					minLength: 1,
					maxLength: 128,
					pattern: "\\S",
					description: "Optional caller operation key recorded on graph approval.",
				},
				planRevision: {
					type: "integer",
					minimum: 0,
					description: "Optional optimistic concurrency fence against the document revision.",
				},
				requireSettledDecisions: {
					type: "boolean",
					default: false,
					description:
						"When true, refuse with `open-decisions` if any decision is open or reopened.",
				},
				draftIfNeeded: {
					type: "boolean",
					default: true,
					description:
						"When true, draft a missing or stale implementation graph and auto-queue once saved.",
				},
				retry: {
					type: "boolean",
					default: false,
					description: "When true, allow retrying a stopped or failed build at the same revision.",
				},
				rebuild: {
					type: "boolean",
					default: false,
					description:
						"When true, queue a rebuild for edits on an already-delivered living document.",
				},
			},
			required: ["id"],
			additionalProperties: false,
		},
		outputSchema: { type: "object", properties: {}, additionalProperties: true },
	},
	{
		name: "orchestrate",
		description: "Coordinate top-level documents created from a source Chopin document "
			+ "(`createdFrom`), each a separate document with its own Planner, not one nested in it: "
			+ "`open` creates up to 20 documents at once, each on its own `os`; `list` reports OS, "
			+ "Planner, plan state (draft or ready, with its reason), open Decisions, and build states; `read` reads one created `target` document's revision, addressable "
			+ "blocks, decisions, accepted comments and source, in parts (`offset`, `limit`, "
			+ "`column`), without changing it; `decisions` reads decisions across created documents "
			+ "with optional status/origin filters; `answer` settles one decision on a created target "
			+ "document with Planner parity; `instruct` starts stopped Planners and stops a turn no "
			+ "person asked for there, so the instruction starts next (a person's own request, or an "
			+ "earlier instruction from the same document, finishes first, with it right behind); "
			+ "`build` starts builds of every ready document (drafting first when needed) and refuses "
			+ "each draft one `not-ready` with its reason; `index` writes or refreshes the table in the source document. Strictly "
			+ "contained to direct unarchived same-repository top-level documents created from `id`. "
			+ OS_PER_PLANNER,
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
					description: "The source document ID or canonical URL.",
				},
				...ORCHESTRATE_SCHEMA.properties,
			},
			required: ["id", "operation"],
			additionalProperties: false,
		},
		outputSchema: { type: "object", properties: {}, additionalProperties: true },
	},
	{
		name: "create_document",
		description: "Create a Chopin document from a structured brief and canonical plan. "
			+ OS_PER_PLANNER + AUTHORING_HINT,
		inputSchema: {
			type: "object",
			properties: {
				idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
				repository: REPOSITORY_PATH,
				baseBranch: { type: "string", minLength: 1, maxLength: 255 },
				baseCommit: { type: "string", minLength: 1, maxLength: 64 },
				title: { type: "string", maxLength: MAX_TITLE_LENGTH },
				brief: BRIEF,
				plan: { type: "string", minLength: 1 },
				os: OS_SCHEMA,
			},
			required: [
				"idempotencyKey",
				"repository",
				"baseBranch",
				"baseCommit",
				"title",
				"brief",
				"plan",
			],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						...DOCUMENT.properties,
						brief: BRIEF,
						source: { type: "string" },
						revision: { type: "integer", minimum: 0 },
						url: { type: "string" },
					},
					required: ["id", "title", "brief", "source", "revision", "url"],
					additionalProperties: false,
				},
				outcome(["idempotency-conflict", "title-taken", "document-unavailable"]),
				ISSUES,
			],
		},
	},
	{
		name: "update_document",
		description: "Replace a Chopin document's canonical plan against the revision last read."
			+ AUTHORING_HINT,
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				revision: { type: "integer", minimum: 0 },
				plan: { type: "string", minLength: 1 },
				idempotencyKey: { type: "string", minLength: 1, maxLength: 128 },
			},
			required: ["id", "revision", "plan", "idempotencyKey"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						...DOCUMENT.properties,
						brief: BRIEF,
						source: { type: "string" },
						revision: { type: "integer", minimum: 0 },
						url: { type: "string" },
					},
					required: ["id", "title", "source", "revision", "url"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", const: "revision-conflict" },
						revision: { type: "integer", minimum: 0 },
					},
					required: ["code", "revision"],
					additionalProperties: false,
				},
				outcome([
					"idempotency-conflict",
					"document-locked",
					"protected-projection",
					"document-archived",
					"repository-forbidden",
					"document-unavailable",
				]),
				ISSUES,
			],
		},
	},
	{
		name: "rename_document",
		description:
			"Rename a document's leading H1, display title and URL together. Authored changes advance its revision.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_ID_LENGTH,
					pattern: "\\S",
				},
				title: { type: "string", maxLength: MAX_TITLE_LENGTH },
			},
			required: ["id", "title"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				ACTIVE_DOCUMENT,
				outcome([
					"document-archived",
					"title-conflict",
					"document-locked",
					"repository-forbidden",
					"document-unavailable",
				]),
			],
		},
	},
	{
		name: "archive_document",
		description: "Archive a Chopin document by ID or canonical URL.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
			},
			required: ["id"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				ARCHIVED_DOCUMENT,
				outcome(["repository-forbidden", "document-unavailable"]),
			],
		},
	},
	{
		name: "restore_document",
		description: "Restore an archived Chopin document by ID or canonical URL.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
			},
			required: ["id"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				ACTIVE_DOCUMENT,
				outcome(["repository-forbidden", "document-unavailable"]),
			],
		},
	},
	{
		name: "invoke_planner",
		description: "Post an instruction to a document's Planner, attributed to the caller, and "
			+ "return its URL without waiting for the turn. The turn runs under the document's "
			+ "Planner owner; without one, the caller's live Chopin browser login becomes the "
			+ "owner, and otherwise the call is refused. A member's instruction can request a pool "
			+ "runner. If a machine is still starting the Planner, an instruction sent with a token "
			+ "Chopin issued, by a caller signed in to Chopin in a browser, waits in the document's Chat "
			+ "and runs once the Planner is ready: the result adds waiting: true and a message. Before it "
			+ "runs, Chopin checks again that the token's grant, that browser sign-in and the caller's "
			+ "write access still stand. "
			+ 'With as: "system", an automatic follow-up never requests a runner. If the '
			+ "remote Planner is asleep, Chopin keeps the follow-up for up to an hour and delivers it "
			+ "after a later request makes the Planner available. During a server restart, a follow-up "
			+ "that would have run at once is kept, and the new server delivers it when its Planner "
			+ "can take it. Up to ten follow-ups can wait per "
			+ "document, its child documents included. Only the document creator or the current "
			+ "Planner holder can request one (on a child document, the parent's); "
			+ "Chopin checks that permission again before delivery. Acceptance doesn't mean a waiting "
			+ "follow-up ran. Without an idempotencyKey, the same follow-up sent again while the first "
			+ "waits starts nothing. When it runs, Chat "
			+ "shows a short notice instead of the caller's message. "
			+ "Questions appear in Decisions. To retry safely after a lost reply, "
			+ "pass the same idempotencyKey: a repeat of the same request returns the first result "
			+ "and posts nothing, and a different request under that key is refused with "
			+ "idempotency-conflict.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				instruction: {
					type: "string",
					minLength: 1,
					maxLength: MAX_MESSAGE_BYTES,
					pattern: "\\S",
					description: "Instruction text, at most 64 KiB in UTF-8.",
				},
				checkout: {
					type: "string",
					description: "Absolute path, on the Chopin server's machine, to a checkout of this "
						+ "repository. Used only by HARNESS=atomic, which verifies its origin and "
						+ "remembers it as the document's Planner working directory; ignored otherwise.",
				},
				as: {
					type: "string",
					enum: ["system"],
					description:
						"An automatic follow-up nobody typed, such as one a client sends when its own work ends: "
						+ "Chat shows a system notice naming the caller, and the instruction goes to the "
						+ "Planner alone. Only the document's creator, or the account whose client holds "
						+ "its Planner, may use it (on a child document, the parent's), at most 10 times "
						+ "an hour for a document and its child documents together.",
				},
				idempotencyKey: {
					type: "string",
					minLength: 1,
					maxLength: 128,
					description: "Your own key for this request on this document. A refusal that posted "
						+ "nothing leaves the key free for a corrected request.",
				},
			},
			required: ["id", "instruction"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						...DOCUMENT_IDENTITY,
						url: { type: "string" },
						waiting: { type: "boolean", const: true },
						message: { type: "string" },
					},
					required: ["id", "title", "url"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: {
							type: "string",
							enum: [
								"document-unavailable",
								"repository-forbidden",
								"document-archived",
								"planner-not-attached",
								"planner-owner-unavailable",
								"checkout-unverified",
								"planner-unavailable",
								"planner-busy",
								"queue-full",
								"system-turn-forbidden",
								"system-turn-limited",
								"idempotency-conflict",
							],
						},
						message: { type: "string" },
					},
					required: ["code"],
					additionalProperties: false,
				},
			],
		},
	},
	{
		name: "upload_image",
		description: "Upload a PNG, JPEG, WebP or GIF image of at most 16 MiB (one over 1 MiB is "
			+ "stored as a smaller copy) to a Chopin document "
			+ "and return its path and Markdown. Place the Markdown in the document with "
			+ "update_document. Only people who can read the document can load the image; "
			+ "uploading the same bytes again returns the same path.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				data: {
					type: "string",
					contentEncoding: "base64",
					maxLength: MAX_IMAGE_DATA_LENGTH,
					description: "Standard base64 image bytes, at most 16 MiB decoded.",
				},
				mimeType: { type: "string", enum: [...IMAGE_TYPES] },
			},
			required: ["id", "data", "mimeType"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						path: { type: "string", pattern: "^/images/[0-9a-f]{64}\\.(?:png|jpg|webp|gif)$" },
						markdown: { type: "string" },
					},
					required: ["path", "markdown"],
					additionalProperties: false,
				},
				outcome([
					"document-unavailable",
					"repository-forbidden",
					"document-archived",
					"too-large",
					"unsupported-type",
					"signature-mismatch",
				]),
			],
		},
	},
	{
		name: "set_document_needs",
		description: "Say what a machine must have to run a document's work: capability labels "
			+ `such as tool:cuda, at most ${DOCUMENT_NEEDS_MAX}. The list replaces what it needed; an `
			+ `empty one needs nothing. ${OS_PER_PLANNER} Once its Planner has started, a list naming `
			+ "no os: label keeps its OS, and naming another OS is refused (`os-fixed`).",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				needs: {
					type: "array",
					maxItems: DOCUMENT_NEEDS_MAX,
					items: { type: "string", pattern: CAPABILITY_LABEL.source },
				},
			},
			required: ["id", "needs"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: { needs: { type: "array", items: { type: "string" } } },
					required: ["needs"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", enum: ["invalid-needs", "os-fixed"] },
						message: { type: "string" },
					},
					required: ["code", "message"],
					additionalProperties: false,
				},
				outcome(["document-archived", "document-unavailable", "repository-forbidden"]),
			],
		},
	},
	{
		name: "set_plan_state",
		description: SET_PLAN_STATE_DESCRIPTION,
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				revision: {
					type: "integer",
					minimum: 0,
					description: "The document revision you checked; required to mark it ready, and "
						+ "the current one when a draft leaves it out.",
				},
				state: { type: "string", enum: ["draft", "ready"] },
				reason: { type: "string", minLength: 1, maxLength: PLAN_STATE_REASON_MAX },
				basedOn: {
					type: "integer",
					minimum: 0,
					description: "The `seq` of the plan state you read, 0 when it was never marked. "
						+ "An agent's ready requires it.",
				},
				idempotencyKey: {
					type: "string",
					minLength: 1,
					maxLength: 128,
					description: "Fresh for each call; the same key again changes nothing. Agents "
						+ "must pass one.",
				},
			},
			required: ["id", "state", "reason"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						recorded: { type: "boolean", const: true },
						changed: { type: "boolean" },
						planState: PLAN_STATE_VIEW,
					},
					required: ["recorded", "changed", "planState"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", enum: ["conflict", "member-draft"] },
						planState: PLAN_STATE_VIEW,
					},
					required: ["code"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", enum: ["stale-revision", "revision-conflict"] },
						revision: { type: "integer", minimum: 0 },
					},
					required: ["code", "revision"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", enum: ["building"] },
						message: { type: "string" },
					},
					required: ["code", "message"],
					additionalProperties: false,
				},
				outcome([
					"revision-required",
					"based-on-required",
					"idempotency-key-required",
					"document-archived",
					"document-unavailable",
					"repository-forbidden",
				]),
			],
		},
	},
	{
		name: "record_plan_source",
		description: "Record where a document revision's files are on GitHub: a branch you pushed "
			+ "to the document's repository and the commit on it that holds them. A build of that "
			+ "revision, or a later one with no newer record, starts from this commit instead of the "
			+ "builder's checkout. Push the commit first: Chopin checks GitHub has it. Recording "
			+ "another commit for the same revision replaces it.",
		inputSchema: {
			type: "object",
			properties: {
				id: {
					type: "string",
					minLength: 1,
					maxLength: MAX_DOCUMENT_LOCATOR_LENGTH,
					pattern: "\\S",
				},
				revision: {
					type: "integer",
					minimum: 0,
					description: "The document revision the files belong to; at most its current one.",
				},
				branch: {
					type: "string",
					minLength: 1,
					maxLength: 255,
					description: "A branch name, without refs/heads/.",
				},
				commit: { type: "string", pattern: "^[0-9a-f]{40}$" },
			},
			required: ["id", "revision", "branch", "commit"],
			additionalProperties: false,
		},
		outputSchema: {
			type: "object",
			oneOf: [
				{
					type: "object",
					properties: {
						recorded: { type: "boolean", const: true },
						revision: { type: "integer", minimum: 0 },
						branch: { type: "string" },
						commit: { type: "string" },
					},
					required: ["recorded", "revision", "branch", "commit"],
					additionalProperties: false,
				},
				{
					type: "object",
					properties: {
						code: { type: "string", const: "revision-conflict" },
						revision: { type: "integer", minimum: 0 },
					},
					required: ["code", "revision"],
					additionalProperties: false,
				},
				outcome([
					"invalid-plan-source",
					"plan-source-unavailable",
					"document-archived",
					"document-unavailable",
					"repository-forbidden",
				]),
			],
		},
	},
	{
		name: "read_implementation",
		description:
			"Read the approved implementation graph, plan and repository context by document ID or canonical URL.",
		inputSchema: {
			type: "object",
			properties: {
				id: { type: "string", minLength: 1, maxLength: MAX_DOCUMENT_LOCATOR_LENGTH },
			},
			required: ["id"],
			additionalProperties: false,
		},
		outputSchema: { type: "object", properties: {}, additionalProperties: true },
	},
	{
		name: "start_implementation",
		description: "Atomically claim the current approved implementation graph.",
		inputSchema: IMPLEMENTATION,
		outputSchema: { type: "object", properties: {}, additionalProperties: true },
	},
	...LIFECYCLE_TOOLS,
	...PULL_REQUEST_TOOLS,
];

type Call = {
	jsonrpc?: unknown;
	id?: unknown;
	method?: unknown;
	params?: unknown;
};

type Reply = {
	jsonrpc: "2.0";
	id: unknown;
	result?: unknown;
	error?: { code: number; message: string };
};

const METHODS = new Set(["initialize", "notifications/initialized", "tools/list", "tools/call"]);
const CODE = /^[a-z0-9][a-z0-9-]{0,63}$/;

/** A request's method and, for a `tools/call`, its tool: only names this server has. */
function askedOf(body: unknown): Pick<CallReport, "method" | "tool"> {
	let method = record(body)?.method;
	if (typeof method !== "string" || !METHODS.has(method)) return { method: "other" };
	if (method !== "tools/call") return { method };
	let name = record(record(body)?.params)?.name;
	return { method, tool: TOOLS.some(tool => tool.name === name) ? name as string : "other" };
}

/** How `result` ended: an error's JSON-RPC code, a refusal's own code when it names one, or done. */
function answer(result: Reply | undefined): Pick<CallReport, "outcome" | "code"> {
	if (result?.error) return { outcome: "error", code: String(result.error.code) };
	let answered = record(result?.result);
	if (answered?.isError !== true) return { outcome: "done" };
	let code = record(answered.structuredContent)?.code;
	return typeof code === "string" && CODE.test(code)
		? { outcome: "refused", code }
		: { outcome: "refused" };
}

function reply(id: unknown, result: unknown): Reply {
	return { jsonrpc: "2.0", id: id ?? null, result };
}

function error(id: unknown, code: number, message: string): Reply {
	return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function record(value: unknown): Record<string, unknown> | undefined {
	return value && typeof value === "object" && !Array.isArray(value)
		? value as Record<string, unknown>
		: undefined;
}

function text(
	value: unknown,
	isError = false,
): {
	content: Array<{ type: "text"; text: string }>;
	structuredContent: unknown;
	isError?: true;
} {
	return {
		content: [{ type: "text", text: JSON.stringify(value) }],
		structuredContent: value,
		...(isError ? { isError: true as const } : {}),
	};
}

function documentContent(
	document: LinkedDocument,
	range: { offset?: number; limit?: number; column?: number },
): ReturnType<typeof text> {
	let {
		id,
		title,
		description,
		archivedAt,
		revision,
		url,
		source,
		brief,
		planState,
		decisions,
		decisionCounts,
	} = document;
	let notes = [
		...(brief
			? [{
				title: "Brief:",
				items: [
					`goal: ${brief.goal}`,
					...[
						["constraint", brief.constraints],
						["settled decision", brief.settledDecisions],
						["open question", brief.openQuestions],
						["repository finding", brief.repositoryFindings],
					].flatMap(([name, items]) => (items as string[]).map(item => `${name}: ${item}`)),
				],
				bytes: NOTE_BYTES.brief,
				rest: (omitted: number) =>
					`(${omitted} more brief lines are not shown; the whole brief is in structuredContent.brief.)`,
			}]
			: []),
		...(decisions !== undefined && decisionCounts !== undefined
			? [{
				title: "Decisions:",
				items: decisionNoteLines(decisions, decisionCounts),
				bytes: NOTE_BYTES.decisions,
				rest: (omitted: number) =>
					`(${omitted} more decision lines are not shown; all decisions are in structuredContent.decisions.)`,
			}]
			: []),
	];
	return {
		content: [{
			type: "text",
			text: documentText({
				fields: [
					["id", id],
					["title", title],
					...description ? [["description", description] as [string, string]] : [],
					...archivedAt ? [["archived", archivedAt] as [string, string]] : [],
					["revision", String(revision)],
					["url", url],
					...planState
						? [[
							"plan",
							planStateLine({
								ready: planState.state === "ready" && !planState.changedSince,
								changed_since_ready: !!planState.changedSince,
								by: planState.by,
								revision: planState.revision,
								reason: planState.reason,
								seq: planState.seq,
								...(planState.heldBy ? { held_by: planState.heldBy } : {}),
							}),
						] as [string, string]]
						: [],
				],
				notes,
				source,
				next: at => `read_document ${JSON.stringify({ id, ...at })}`,
				range,
			}),
		}],
		structuredContent: document,
	};
}

function toolCall(
	params: unknown,
): { name: string; arguments: Record<string, unknown> } | undefined {
	let value = record(params);
	if (!value || typeof value.name !== "string") return undefined;
	let arguments_ = value.arguments === undefined ? {} : record(value.arguments);
	return arguments_ ? { name: value.name, arguments: arguments_ } : undefined;
}

type StartArguments = Omit<ImplementationInput, "client">;

function startArguments(value: Record<string, unknown>): StartArguments | undefined {
	let expected = [
		"id",
		"planRevision",
		"graphVersion",
		"graphRevision",
		"repository",
		"branch",
		"commit",
	];
	if (
		Object.keys(value).length !== expected.length
		|| expected.some(key => !Object.hasOwn(value, key))
	) return undefined;
	if (
		!isId(value.id)
		|| !isRepository(value.repository)
		|| typeof value.branch !== "string"
		|| !value.branch.trim()
		|| typeof value.commit !== "string"
		|| !value.commit.trim()
		|| !Number.isSafeInteger(value.planRevision)
		|| (value.planRevision as number) < 0
		|| !Number.isSafeInteger(value.graphVersion)
		|| (value.graphVersion as number) < 1
		|| !Number.isSafeInteger(value.graphRevision)
		|| (value.graphRevision as number) < 1
	) return undefined;
	return value as StartArguments;
}

function clientInfo(value: unknown): { name: string; version: string } {
	let info = record(record(value)?.clientInfo);
	return {
		name: typeof info?.name === "string" && info.name.trim() ? info.name : "unknown",
		version: typeof info?.version === "string" && info.version.trim() ? info.version : "unknown",
	};
}

function isId(value: unknown): value is string {
	return typeof value === "string"
		&& Array.from(value).length <= MAX_DOCUMENT_ID_LENGTH
		&& value.trim().length > 0;
}

function isIdempotencyKey(value: unknown): value is string {
	return typeof value === "string" && Array.from(value).length <= 128 && value.trim().length > 0;
}

function isLocator(value: unknown): value is string {
	return typeof value === "string"
		&& Array.from(value).length <= MAX_DOCUMENT_LOCATOR_LENGTH
		&& value.trim().length > 0;
}

function listArguments(
	value: Record<string, unknown>,
): { repository: string; includeArchived: boolean } | undefined {
	let keys = Object.keys(value);
	if (
		(keys.length !== 1 && keys.length !== 2)
		|| !Object.hasOwn(value, "repository")
		|| keys.some(key => key !== "repository" && key !== "includeArchived")
		|| !isRepository(value.repository)
		|| (Object.hasOwn(value, "includeArchived")
			&& typeof value.includeArchived !== "boolean")
	) return undefined;
	return {
		repository: value.repository,
		includeArchived: value.includeArchived === true,
	};
}

function renameArguments(value: Record<string, unknown>): RenameDocumentInput | undefined {
	if (
		Object.keys(value).length !== 2
		|| !Object.hasOwn(value, "id")
		|| !Object.hasOwn(value, "title")
		|| !isId(value.id)
	) return undefined;
	let title = normalizedTitle(value.title);
	return title !== undefined ? { id: value.id, title } : undefined;
}

function isJsonRpcId(value: unknown): value is string | number | null {
	return value === null || typeof value === "string" || typeof value === "number";
}

function hasObjectParams(call: Call): boolean {
	return call.params === undefined
		|| (call.method !== "initialize" && call.method !== "tools/list")
		|| record(call.params) !== undefined;
}

function acceptsEvents(request: Request): boolean {
	let selected: { specificity: number; quality: number } | undefined;
	for (let item of (request.headers.get("accept") ?? "*/*").split(",")) {
		let [media, ...parameters] = item.split(";").map(value => value.trim());
		let specificity = media?.toLowerCase() === "text/event-stream"
			? 2
			: media?.toLowerCase() === "text/*"
			? 1
			: media === "*/*"
			? 0
			: -1;
		if (specificity < 0) continue;
		let quality = 1;
		let parameter = parameters.find(value => value.split("=", 1)[0]?.trim().toLowerCase() === "q");
		if (parameter) {
			let value = parameter.slice(parameter.indexOf("=") + 1).trim();
			quality = /^(?:0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/.test(value) ? Number(value) : 0;
		}
		if (
			!selected
			|| specificity > selected.specificity
			|| (specificity === selected.specificity && quality > selected.quality)
		) selected = { specificity, quality };
	}
	return (selected?.quality ?? 0) > 0;
}

/**
 * What a Planner's call made outside any live turn of its session is told, for a tool that writes or
 * starts work: each change is credited to, and each build, Planner turn and answer runs on the AI
 * accounts of, the person whose turn asks for it.
 */
export const TURN_REQUIRED =
	"This call wasn't made in a Planner turn Chopin can name a person for, so it can only read: "
	+ "Chopin credits each change to the person whose turn makes it, and runs builds, Planner turns "
	+ "and answers on their AI accounts. Make it from within a turn.";

/**
 * What an MCP call is answered when it reached a server standing by to take over that couldn't
 * serve it in time: a JSON-RPC error a client shows as it is, beside the HTTP 503 and Retry-After.
 * Its request's id isn't read, so the error names none.
 */
export const RESTARTING = JSON.stringify({
	jsonrpc: "2.0",
	id: null,
	error: {
		code: -32000,
		message: "Chopin is restarting, and the server taking over isn't serving yet. Nothing in this "
			+ "request was run. Send it again in a second.",
		data: { retryAfterSeconds: 1 },
	},
});

/** The `orchestrate` operations that change nothing. */
const ORCHESTRATE_READS = ["list", "read", "decisions"];

/**
 * The writes a Planner's client makes itself in a turn, not through its model's tool calls: a picture
 * it uploads, and the commit it pushed a plan's files on. A client may not send the turn's launch with
 * them yet, so a call made as nobody still makes them; an uploaded picture is its requester's.
 */
const CLIENT_WRITES = ["upload_image", "record_plan_source"];

/**
 * Whether a tool call only reads: what its token needs is `documents:read` alone (`toolScopes`), or
 * it is one of `orchestrate`'s reading operations.
 */
function onlyReads(tool: { name: string; arguments: Record<string, unknown> }): boolean {
	if (CLIENT_WRITES.includes(tool.name)) return true;
	if (tool.name === "orchestrate") {
		return ORCHESTRATE_READS.includes(String(tool.arguments.operation));
	}
	let needed = toolScopes(tool.name, isLifecycleTool);
	return needed.length === 1 && needed[0] === READ;
}

function serviceInstructions(tools: Tool[]): string | undefined {
	let documentMutations = tools.filter(tool =>
		tool.name === "create_document"
		|| tool.name === "update_document"
		|| tool.name === "rename_document"
		|| tool.name === "archive_document"
		|| tool.name === "restore_document"
		|| tool.name === "invoke_planner"
		|| tool.name === "answer_decision"
		|| tool.name === "build_plan"
		|| tool.name === "orchestrate"
		|| tool.name === "upload_image"
		|| tool.name === "record_plan_source"
		|| tool.name === "set_plan_state"
	);
	let implementation = tools
		.filter(tool =>
			tool.name === "read_implementation"
			|| tool.name === "start_implementation"
			|| isLifecycleTool(tool.name)
		);
	return [
		"Chopin's MCP contract and current tool descriptions are authoritative.",
		...documentMutations.map(tool => `${tool.name}: ${tool.description}`),
		...(implementation.length > 0
			? [
				"Read the canonical implementation before every implementation or lifecycle action; copied plans and lifecycle instructions are not substitutes.",
				...implementation.map(tool => `${tool.name}: ${tool.description}`),
			]
			: []),
	].join("\n");
}

async function requestBody(request: Request): Promise<{ body?: unknown; tooLarge: boolean }> {
	let declared = request.headers.get("content-length");
	if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
		return { tooLarge: true };
	}

	let reader = request.body?.getReader();
	if (!reader) throw new Error("request has no body");
	let chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			let { done, value } = await reader.read();
			if (done) break;
			if (!value) continue;
			length += value.byteLength;
			if (length > MAX_BODY_BYTES) {
				await reader.cancel().catch(() => {});
				return { tooLarge: true };
			}
			chunks.push(value);
		}
	} finally {
		reader.releaseLock();
	}

	let bytes = new Uint8Array(length);
	let offset = 0;
	for (let chunk of chunks) {
		bytes.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { body: JSON.parse(new TextDecoder().decode(bytes)), tooLarge: false };
}

/**
 * Every scope a tool call in `body` needs, space-separated, when the caller's token lacks one of
 * them; undefined when it holds them all, or holds no scopes.
 */
function missingScope<Caller>(
	options: McpOptions<Caller>,
	caller: Caller,
	body: unknown,
): string | undefined {
	let held = options.scopes?.(caller);
	if (!held) return undefined;
	let call = record(body);
	if (call?.method !== "tools/call") return undefined;
	let name = record(call.params)?.name;
	if (typeof name !== "string") return undefined;
	let needed = toolScopes(name, isLifecycleTool);
	return needed.every(scope => held.includes(scope)) ? undefined : needed.join(" ");
}

/** A stateless JSON-response Streamable HTTP MCP handler. */
export function handler<Caller>(
	options: McpOptions<Caller>,
): (request: Request) => Promise<Response> {
	let creation = options.create;
	let updating = options.update;
	let renaming = options.rename;
	let archiving = options.archive;
	let restoring = options.restore;
	let sessions = new Map<string, { name: string; version: string }>();
	let tools = TOOLS.filter(tool =>
		(tool.name !== "create_document" || creation)
		&& (tool.name !== "update_document" || updating)
		&& (tool.name !== "rename_document" || renaming)
		&& (tool.name !== "archive_document" || archiving)
		&& (tool.name !== "restore_document" || restoring)
		&& (tool.name !== "invoke_planner" || options.invoke)
		&& (tool.name !== "answer_decision" || options.answerDecision)
		&& (tool.name !== "build_plan" || options.buildPlan)
		&& (tool.name !== "orchestrate" || options.orchestrate)
		&& (tool.name !== "upload_image" || options.upload)
		&& (tool.name !== "record_plan_source" || options.planSources)
		&& (tool.name !== "set_plan_state" || options.planStates)
		&& (tool.name !== "set_document_needs" || options.documentNeeds)
		&& (!["read_implementation", "start_implementation"].includes(tool.name)
			|| options.implementations)
		&& (!isLifecycleTool(tool.name) || options.implementations?.reportLifecycle)
		&& (!isPullRequestTool(tool.name) || options.pullRequests)
	);
	let instructions = serviceInstructions(tools);

	async function dispatch(
		value: unknown,
		caller: Caller,
		client: { name: string; version: string; session: string },
		created: { session?: string },
		registered: boolean,
		came: { reply?: Reply },
	): Promise<Reply | undefined> {
		let call = record(value) as Call | undefined;
		if (!call || call.jsonrpc !== "2.0" || typeof call.method !== "string") {
			return error(call?.id, -32600, "invalid request");
		}
		if (Object.hasOwn(call, "id") && !isJsonRpcId(call.id)) {
			return error(null, -32600, "invalid request");
		}
		if (!hasObjectParams(call)) return error(call.id, -32600, "invalid request");
		let notification = !Object.hasOwn(call, "id");
		// What the call came to is kept in `came`, answered or not: a notification gets no reply, but
		// how it ended is still told (`CallReport`).
		let respond = (result: unknown) => {
			came.reply = reply(call.id, result);
			return notification ? undefined : came.reply;
		};
		let fail = (code: number, message: string) => {
			came.reply = error(call.id, code, message);
			return notification ? undefined : came.reply;
		};

		switch (call.method) {
			case "initialize": {
				let session = crypto.randomUUID();
				if (options.sessions) {
					await options.sessions.create(caller, session, clientInfo(call.params));
				} else sessions.set(session, clientInfo(call.params));
				created.session = session;
				return respond({
					protocolVersion: "2025-03-26",
					capabilities: { tools: {} },
					serverInfo: { name: "chopin", version: "0.0.0" },
					...(instructions ? { instructions } : {}),
				});
			}

			case "notifications/initialized":
				return undefined;

			case "tools/list":
				return respond({ tools });

			case "tools/call": {
				let tool = toolCall(call.params);
				if (!tool) {
					return fail(-32602, "invalid tool arguments");
				}
				// A Planner's call made in no live turn is made as nobody: it reads, since nobody could be
				// credited with a change or pay for work, and makes only a client's own writes.
				if (options.unpaid?.(caller) && !onlyReads(tool)) {
					return respond(text({ code: "turn-required", message: TURN_REQUIRED }, true));
				}
				if (tool.name === "list_documents") {
					let input = listArguments(tool.arguments);
					if (!input) {
						return fail(-32602, "list_documents requires a repository");
					}
					let documents = await options.documents.list(
						caller,
						input.repository,
						input.includeArchived,
					);
					return documents === "forbidden"
						? respond(text({ code: "repository-forbidden" }, true))
						: respond(text({ documents }));
				}
				if (tool.name === "read_document") {
					let {
						id,
						offset,
						limit,
						column,
						includeDecisions,
						decisionStatus,
						decisionOrigin,
						...extra
					} = tool.arguments;
					if (Object.keys(extra).length || !isLocator(id)) {
						return fail(-32602, "read_document requires an id or URL");
					}
					for (let value of [offset, limit, column]) {
						if (value !== undefined && (!Number.isSafeInteger(value) || (value as number) < 1)) {
							return fail(-32602, "offset, limit and column must be integers of at least 1");
						}
					}
					if (includeDecisions !== undefined && typeof includeDecisions !== "boolean") {
						return fail(-32602, "includeDecisions must be a boolean");
					}
					let parsedStatus: DecisionReadRequest["decisionStatus"];
					if (decisionStatus !== undefined) {
						let checked = parseDecisionStatusFilter(decisionStatus);
						if (!checked) {
							return fail(
								-32602,
								"decisionStatus must be `all`, a decision status, or a non-empty list of statuses",
							);
						}
						parsedStatus = typeof checked === "string" ? checked : [...checked];
					}
					let parsedOrigin: DecisionReadRequest["decisionOrigin"];
					if (decisionOrigin !== undefined) {
						let checked = parseDecisionOrigin(decisionOrigin);
						if (!checked) {
							return fail(-32602, "decisionOrigin must be `planner`, `conversation`, or `human`");
						}
						parsedOrigin = checked;
					}
					if (
						includeDecisions === false
						&& (parsedStatus !== undefined || parsedOrigin !== undefined)
					) {
						return fail(
							-32602,
							"decisionStatus and decisionOrigin cannot be used with includeDecisions: false",
						);
					}
					let wantsDecisions = includeDecisions === true
						|| parsedStatus !== undefined
						|| parsedOrigin !== undefined;
					let document = wantsDecisions
						? await options.documents.read(caller, id, {
							includeDecisions: true,
							...(parsedStatus !== undefined ? { decisionStatus: parsedStatus } : {}),
							...(parsedOrigin !== undefined ? { decisionOrigin: parsedOrigin } : {}),
						})
						: await options.documents.read(caller, id);
					if (!document) return respond({ content: [], isError: true });
					try {
						return respond(
							documentContent(document, {
								offset: offset as number | undefined,
								limit: limit as number | undefined,
								column: column as number | undefined,
							}),
						);
					} catch (err) {
						if (!(err instanceof ReadRangeError)) throw err;
						return fail(-32602, err.message);
					}
				}
				if (tool.name === "answer_decision" && options.answerDecision) {
					let args = tool.arguments;
					let allowed = new Set([
						"id",
						"decisionId",
						"revision",
						"idempotencyKey",
						"optionIds",
						"text",
						"answers",
					]);
					if (Object.keys(args).some(key => !allowed.has(key)) || !isLocator(args.id)) {
						return fail(
							-32602,
							"answer_decision requires an id or URL, decisionId, revision, idempotencyKey, and an answer",
						);
					}
					let parsed = parseDecisionAnswerPayload(args);
					if (!parsed.ok) {
						return fail(-32602, parsed.message);
					}
					let outcome = await options.answerDecision.answer(caller, {
						id: args.id,
						...parsed.value,
					});
					return outcome.kind === "answered"
						? respond(text(outcome.result))
						: respond(text(outcome.refusal, true));
				}
				if (tool.name === "build_plan" && options.buildPlan) {
					let args = tool.arguments;
					let allowed = new Set([
						"id",
						"idempotencyKey",
						"planRevision",
						"requireSettledDecisions",
						"draftIfNeeded",
						"retry",
						"rebuild",
					]);
					if (
						Object.keys(args).some(key => !allowed.has(key))
						|| !isLocator(args.id)
						|| (Object.hasOwn(args, "idempotencyKey") && !isIdempotencyKey(args.idempotencyKey))
						|| (Object.hasOwn(args, "planRevision")
							&& (!Number.isSafeInteger(args.planRevision) || (args.planRevision as number) < 0))
						|| (Object.hasOwn(args, "requireSettledDecisions")
							&& typeof args.requireSettledDecisions !== "boolean")
						|| (Object.hasOwn(args, "draftIfNeeded") && typeof args.draftIfNeeded !== "boolean")
						|| (Object.hasOwn(args, "retry") && typeof args.retry !== "boolean")
						|| (Object.hasOwn(args, "rebuild") && typeof args.rebuild !== "boolean")
					) {
						return fail(-32602, "build_plan requires an id or URL and valid optional build flags");
					}
					let outcome = await options.buildPlan.build(caller, args as BuildPlanInput);
					if (outcome.status === "refused") {
						let { status: _status, ...refusal } = outcome;
						return respond(text(refusal, true));
					}
					return respond(text(outcome));
				}
				if (tool.name === "orchestrate" && options.orchestrate) {
					let { id, ...rest } = tool.arguments;
					if (!isLocator(id)) {
						return fail(-32602, "orchestrate requires a source document id or URL");
					}
					let parsed: OrchestrateArguments;
					try {
						parsed = orchestrateArguments(rest);
					} catch (err) {
						return fail(-32602, err instanceof Error ? err.message : "invalid arguments");
					}
					let outcome = await options.orchestrate.orchestrate(caller, { id, arguments: parsed });
					if (outcome.ok && outcome.operation === "read" && parsed.operation === "read") {
						let { operation: _, target: __, ...range } = parsed;
						return respond({
							content: [{
								type: "text",
								text: createdText(outcome as CreatedView, range, {
									tool: "orchestrate",
									arguments: { id },
								}),
							}],
							structuredContent: outcome,
						});
					}
					if (outcome.ok) return respond(text(outcome));
					return respond(text({
						code: outcome.reason,
						message: outcome.message,
						...(outcome.currentRevision !== undefined
							? { currentRevision: outcome.currentRevision }
							: {}),
						...(outcome.status !== undefined ? { status: outcome.status } : {}),
						...(outcome.resolver !== undefined ? { resolver: outcome.resolver } : {}),
					}, true));
				}
				if (tool.name === "create_document" && creation) {
					let { os, ...draft } = tool.arguments;
					if (os !== undefined && os !== "linux" && os !== "windows") {
						return fail(-32602, "create_document's os must be linux or windows");
					}
					let prepared = prepare(draft);
					if (!prepared) {
						return fail(-32602, "create_document requires a valid draft");
					}
					if ("issues" in prepared) return respond(text({ issues: prepared.issues }, true));
					let outcome = await creation.create(caller, prepared.input, os ?? "linux");
					if (outcome.kind === "created" || outcome.kind === "replayed") {
						return respond(text(outcome.document));
					}
					if (outcome.kind === "conflict") {
						return respond(text({ code: "idempotency-conflict" }, true));
					}
					if (outcome.kind === "title-taken") {
						return respond(text({ code: "title-taken" }, true));
					}
					if (outcome.kind === "unavailable") {
						return respond(text({ code: "document-unavailable" }, true));
					}
					return respond({ content: [], isError: true });
				}
				if (tool.name === "update_document" && updating) {
					let prepared = prepareUpdate(tool.arguments);
					if (!prepared) {
						return fail(-32602, "update_document requires a valid revision and plan");
					}
					if ("issues" in prepared) return respond(text({ issues: prepared.issues }, true));
					let outcome = await updating.update(caller, prepared.input, {
						name: client.name,
						version: client.version,
					});
					if (outcome.kind === "updated" || outcome.kind === "replayed") {
						return respond(text(outcome.document));
					}
					if (outcome.kind === "revision-conflict") {
						return respond(text({
							code: "revision-conflict",
							revision: outcome.revision,
						}, true));
					}
					if (outcome.kind === "conflict") {
						return respond(text({ code: "idempotency-conflict" }, true));
					}
					if (outcome.kind === "locked") {
						return respond(text({ code: "document-locked" }, true));
					}
					if (outcome.kind === "invalid") {
						return respond(text({ issues: outcome.issues }, true));
					}
					if (outcome.kind === "protected") {
						return respond(text({ code: "protected-projection" }, true));
					}
					if (outcome.kind === "archived") {
						return respond(text({ code: "document-archived" }, true));
					}
					if (outcome.kind === "unavailable") {
						return respond(text({ code: "document-unavailable" }, true));
					}
					return respond(text({ code: "repository-forbidden" }, true));
				}
				if (tool.name === "rename_document" && renaming) {
					let input = renameArguments(tool.arguments);
					if (!input) {
						return fail(-32602, "rename_document requires an id and valid title");
					}
					let outcome = await renaming.rename(caller, input);
					if (outcome.kind === "renamed" || outcome.kind === "unchanged") {
						return respond(text(outcome.document));
					}
					let code = outcome.kind === "archived"
						? "document-archived"
						: outcome.kind === "locked"
						? "document-locked"
						: outcome.kind === "conflict"
						? "title-conflict"
						: outcome.kind === "forbidden"
						? "repository-forbidden"
						: "document-unavailable";
					return respond(text({ code }, true));
				}
				if (tool.name === "archive_document" && archiving) {
					if (Object.keys(tool.arguments).length !== 1 || !isLocator(tool.arguments.id)) {
						return fail(-32602, "archive_document requires an id or URL");
					}
					let outcome = await archiving.archive(caller, tool.arguments.id);
					if (outcome.kind === "archived" || outcome.kind === "unchanged") {
						return respond(text(outcome.document));
					}
					return respond(text({
						code: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "restore_document" && restoring) {
					if (Object.keys(tool.arguments).length !== 1 || !isLocator(tool.arguments.id)) {
						return fail(-32602, "restore_document requires an id or URL");
					}
					let outcome = await restoring.restore(caller, tool.arguments.id);
					if (outcome.kind === "restored" || outcome.kind === "unchanged") {
						return respond(text(outcome.document));
					}
					return respond(text({
						code: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "invoke_planner" && options.invoke) {
					let args = tool.arguments;
					if (
						Object.keys(args).some(key =>
							!["id", "instruction", "checkout", "as", "idempotencyKey"].includes(key)
						)
						|| !isLocator(args.id)
						|| typeof args.instruction !== "string" || !args.instruction.trim()
						|| Buffer.byteLength(args.instruction) > MAX_MESSAGE_BYTES
						|| (Object.hasOwn(args, "checkout")
							&& (typeof args.checkout !== "string" || !isAbsolute(args.checkout)))
						|| (Object.hasOwn(args, "as") && args.as !== "system")
						|| (Object.hasOwn(args, "idempotencyKey") && !isIdempotencyKey(args.idempotencyKey))
					) {
						return fail(
							-32602,
							"invoke_planner requires an id or URL, instruction, optional absolute checkout, optional as: system, and optional idempotencyKey",
						);
					}
					let result = await options.invoke.invoke(caller, args as InvokePlannerInput);
					return result.kind === "invoked"
						? respond(text(
							result.waiting
								? { ...result.document, waiting: true, message: INVOKE_WAITING }
								: result.document,
						))
						: respond(text({
							code: result.code,
							...(result.message ? { message: result.message } : {}),
						}, true));
				}
				if (tool.name === "upload_image" && options.upload) {
					let prepared = await prepareImage(tool.arguments);
					if (!prepared) {
						return fail(
							-32602,
							"upload_image requires an id or URL, base64 data, and an image mimeType",
						);
					}
					if ("refusal" in prepared) return respond(text({ code: prepared.refusal }, true));
					let outcome = await options.upload.upload(caller, prepared.input);
					if (outcome.kind === "uploaded") {
						return respond(text({ path: outcome.path, markdown: `![](${outcome.path})` }));
					}
					return respond(text({
						code: outcome.kind === "archived"
							? "document-archived"
							: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "set_document_needs" && options.documentNeeds) {
					let { id, needs, ...extra } = tool.arguments;
					if (
						Object.keys(extra).length || !isLocator(id) || !Array.isArray(needs)
						|| needs.some(value => typeof value !== "string")
					) {
						return fail(-32602, "set_document_needs requires an id and a list of needs");
					}
					let outcome = await options.documentNeeds.set(caller, { id, needs: needs as string[] });
					if (outcome.kind === "set") return respond(text({ needs: outcome.needs }));
					if (outcome.kind === "invalid-needs" || outcome.kind === "os-fixed") {
						return respond(text({ code: outcome.kind, message: outcome.message }, true));
					}
					return respond(text({
						code: outcome.kind === "archived"
							? "document-archived"
							: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "set_plan_state" && options.planStates) {
					let { id, revision, state, reason, basedOn, idempotencyKey, ...extra } = tool.arguments;
					if (
						Object.keys(extra).length || !isLocator(id)
						|| revision !== undefined
							&& (!Number.isSafeInteger(revision) || (revision as number) < 0)
						|| basedOn !== undefined
							&& (!Number.isSafeInteger(basedOn) || (basedOn as number) < 0)
						|| state !== "draft" && state !== "ready"
						|| typeof reason !== "string" || !reason.trim()
						|| reason.length > PLAN_STATE_REASON_MAX
						|| idempotencyKey !== undefined
							&& (typeof idempotencyKey !== "string" || !idempotencyKey
								|| idempotencyKey.length > 128)
					) {
						return fail(
							-32602,
							"set_plan_state requires an id, a state of draft or ready and a reason",
						);
					}
					if (state === "ready" && revision === undefined) {
						return respond(text({ code: "revision-required" }, true));
					}
					let outcome = await options.planStates.mark(caller, {
						id,
						state,
						reason: reason.trim(),
						...(revision !== undefined ? { revision: revision as number } : {}),
						...(basedOn !== undefined ? { basedOn: basedOn as number } : {}),
						...(idempotencyKey !== undefined ? { idempotencyKey: idempotencyKey as string } : {}),
					});
					if (outcome.kind === "recorded") {
						return respond(text({
							recorded: true,
							changed: outcome.changed,
							planState: outcome.planState,
						}));
					}
					if (outcome.kind === "conflict" || outcome.kind === "member-draft") {
						return respond(text({
							code: outcome.kind,
							...(outcome.planState ? { planState: outcome.planState } : {}),
						}, true));
					}
					if (outcome.kind === "stale-revision" || outcome.kind === "revision-conflict") {
						return respond(text({ code: outcome.kind, revision: outcome.revision }, true));
					}
					if (outcome.kind === "building") {
						return respond(text({ code: outcome.kind, message: PLAN_STATE_BUILDING }, true));
					}
					if (
						outcome.kind === "idempotency-key-required" || outcome.kind === "based-on-required"
					) {
						return respond(text({ code: outcome.kind }, true));
					}
					return respond(text({
						code: outcome.kind === "archived"
							? "document-archived"
							: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "record_plan_source" && options.planSources) {
					let { id, revision, branch, commit, ...extra } = tool.arguments;
					if (
						Object.keys(extra).length || !isLocator(id) || !Number.isSafeInteger(revision)
						|| (revision as number) < 0 || typeof branch !== "string"
						|| typeof commit !== "string"
					) {
						return fail(-32602, "record_plan_source requires an id, revision, branch and commit");
					}
					let source = planSourceSchema.safeParse({ revision, branch, commit });
					if (!source.success) return respond(text({ code: "invalid-plan-source" }, true));
					let outcome = await options.planSources.record(caller, { id, ...source.data });
					if (outcome.kind === "recorded") {
						return respond(text({ recorded: true, ...outcome.source }));
					}
					if (outcome.kind === "revision-conflict") {
						return respond(text({ code: outcome.kind, revision: outcome.revision }, true));
					}
					return respond(text({
						code: outcome.kind === "unavailable-commit"
							? "plan-source-unavailable"
							: outcome.kind === "archived"
							? "document-archived"
							: outcome.kind === "forbidden"
							? "repository-forbidden"
							: "document-unavailable",
					}, true));
				}
				if (tool.name === "read_implementation") {
					if (Object.keys(tool.arguments).length !== 1 || !isLocator(tool.arguments.id)) {
						return fail(-32602, "read_implementation requires an id or URL");
					}
					if (!options.implementations) {
						return respond(text({ code: "implementation-unavailable" }, true));
					}
					let implementation = await options.implementations.readImplementation(
						caller,
						tool.arguments.id,
					);
					if (implementation === "forbidden") {
						return respond(text({ code: "repository-forbidden" }, true));
					}
					// Its tasks aren't approved yet, but the build kept for it says where it stands.
					if (implementation && "unavailable" in implementation) {
						return respond(
							text(
								{ code: "implementation-unavailable", buildHeld: implementation.buildHeld },
								true,
							),
						);
					}
					return implementation
						? respond(text(implementation))
						: respond(text({ code: "implementation-unavailable" }, true));
				}
				if (tool.name === "start_implementation") {
					let input = startArguments(tool.arguments);
					if (!input) {
						return fail(-32602, "start_implementation requires current revisions");
					}
					if (!registered) {
						return respond(text({ code: "session-required" }, true));
					}
					if (!options.implementations) {
						return respond(text({ code: "implementation-unavailable" }, true));
					}
					let outcome = await options.implementations.startImplementation(caller, {
						...input,
						client,
					});
					if (outcome.kind === "started" || outcome.kind === "active") {
						return respond(text({ state: outcome.kind, run: outcome.run }));
					}
					if (outcome.kind === "forbidden") {
						return respond(text({ code: "repository-forbidden" }, true));
					}
					if (outcome.kind === "unavailable") {
						return respond(text({ code: "document-unavailable" }, true));
					}
					return respond(text({ code: outcome.reason }, true));
				}
				let pullRequest = options.pullRequests && pullRequestCall(tool.name, tool.arguments);
				if (pullRequest?.known) {
					if ("error" in pullRequest) {
						return fail(-32602, pullRequest.error);
					}
					let outcome = await options.pullRequests!.call(caller, pullRequest.call);
					return outcome.kind === "done"
						? respond(text(outcome.value))
						: respond(text({ code: outcome.code, message: outcome.message }, true));
				}
				let lifecycle = lifecycleCall(tool.name, tool.arguments);
				if (lifecycle.known) {
					if (!lifecycle.input) {
						return fail(-32602, `${tool.name} requires its documented arguments`);
					}
					if (!registered) {
						return respond(text({ code: "session-required" }, true));
					}
					let report = options.implementations?.reportLifecycle;
					if (!report) return respond(text({ code: "implementation-unavailable" }, true));
					let outcome = await report(caller, lifecycle.input);
					if (outcome.kind === "accepted" || outcome.kind === "replayed") {
						return respond(text(outcome.lifecycle));
					}
					if (outcome.kind === "forbidden") {
						return respond(text({ code: "repository-forbidden" }, true));
					}
					if (outcome.kind === "unavailable") {
						return respond(text({ code: "document-unavailable" }, true));
					}
					return outcome.kind === "refused"
						? respond(text({ code: outcome.reason }, true))
						: respond(text({ code: "implementation-unavailable" }, true));
				}
				return fail(-32601, "tool not found");
			}

			default:
				return fail(-32601, "method not found");
		}
	}

	async function answering(
		request: Request,
		caller: Caller,
		ask: (call: Pick<CallReport, "method" | "tool">) => void,
		tell: (call: Pick<CallReport, "outcome" | "code">) => void,
		dispatched: () => void,
	): Promise<Response> {
		if (request.method === "GET") {
			ask({ method: "events" });
			if (!acceptsEvents(request)) {
				tell({ outcome: "refused", code: "not-acceptable" });
				return new Response("not acceptable", { status: 406 });
			}
			tell({ outcome: "done" });
			return new Response(null, {
				headers: { "cache-control": "no-cache", "content-type": "text/event-stream" },
			});
		}
		if (request.method !== "POST") {
			tell({ outcome: "refused", code: "method-not-allowed" });
			return new Response("method not allowed", { status: 405, headers: { allow: "GET, POST" } });
		}

		let session = request.headers.get("mcp-session-id") ?? "";
		let known = session
			? options.sessions ? await options.sessions.find(session) : sessions.get(session)
			: undefined;
		let client = { ...(known ?? { name: "unknown", version: "unknown" }), session };
		let created: { session?: string } = {};
		let body: unknown;
		try {
			let read = await requestBody(request);
			if (read.tooLarge) {
				tell({ outcome: "refused", code: "too-large" });
				return new Response("request too large", { status: 413 });
			}
			body = read.body;
		} catch {
			tell({ outcome: "error", code: "-32700" });
			return Response.json(error(null, -32700, "parse error"));
		}
		ask(askedOf(body));
		let lacking = missingScope(options, caller, body);
		if (lacking) {
			tell({ outcome: "refused", code: "insufficient-scope" });
			return options.insufficient?.(request, lacking) ?? new Response("forbidden", { status: 403 });
		}
		let came: { reply?: Reply } = {};
		dispatched();
		let result = await dispatch(body, caller, client, created, known !== undefined, came);
		tell(answer(came.reply ?? result));
		return result
			? Response.json(result, {
				headers: created.session ? { "mcp-session-id": created.session } : undefined,
			})
			: new Response(null, { status: 202 });
	}

	return async request => {
		let caller = await options.caller(request);
		if (caller === undefined) {
			return options.refuse?.(request) ?? new Response("unauthorized", { status: 401 });
		}
		// Every request of a resolved caller is told once, whatever it came to: answered, refused
		// before it was dispatched, or failed with a throw. A `tools/call` is told as it is dispatched
		// too, so one cut off by a crash still shows what was called.
		let asked: Pick<CallReport, "method" | "tool"> = { method: "other" };
		let told: CallReport | undefined;
		let tell = (call: Pick<CallReport, "outcome" | "code">) => {
			told = { ...asked, ...call };
		};
		try {
			return await answering(request, caller, call => (asked = call), tell, () => {
				if (asked.method === "tools/call") {
					options.called?.(caller, { ...asked, outcome: "started" });
				}
			});
		} catch (err) {
			tell({ outcome: "error", code: "thrown" });
			throw err;
		} finally {
			if (told) options.called?.(caller, told);
		}
	};
}
