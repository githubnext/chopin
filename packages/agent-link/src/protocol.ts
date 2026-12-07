import { z } from "zod";

/**
 * The agent connection version this package speaks. A client states it in `attach`, and it is
 * the number in `AGENT_SUBPROTOCOL`.
 */
export const AGENT_VERSION = 1;

/** Where a Chopin server accepts agent connections. */
export const AGENT_PATH = "/api/v1/agent";

/**
 * The WebSocket subprotocol a client must offer and the server echoes. A breaking change to the
 * messages gets a new one, `chopin.agent.v2`, rather than changing this one.
 */
export const AGENT_SUBPROTOCOL = "chopin.agent.v1";

/**
 * Optional features a client may ask for on the upgrade request's `Chopin-Agent-Features`
 * header. A server answers `attached` with the ones it supports in `features`, and only when the
 * request carried the header, so a client that never asks never sees the field.
 */
export const AGENT_FEATURES = {
	/**
	 * A question option's `preview` is its own framed Markdown visual on every card surface, and
	 * the turn's host tools include `upload_plan_image`, which stores an image the Planner made.
	 */
	decisionOptionPreviews: "decision-option-previews",
	/**
	 * After a link drops unexpectedly, the server keeps the sessions that have an open question or
	 * an answer the client has not acknowledged, however long the client
	 * stays away, and the same account's next link takes them back with `resume`. The client
	 * acknowledges each `input-result` with `input-received`. Without the feature a closed link
	 * ends everything it held.
	 */
	resumableSessions: "resumable-sessions",
	/**
	 * Before the server closes a link with 1012 because it is restarting, it sends `restarting`
	 * with `reconnectWithinMs`, the time a new process is expected to take over in. A client that
	 * offers the feature connects again at once on that close, and retries a `resume` refused
	 * with `retry` every 250 ms until `reconnectWithinMs` has passed, then returns to its own
	 * backoff. A `resume` that comes inside that time before the server can decide is held and
	 * answered when it can, not refused, so a `retry` refusal is one the server gives after it.
	 * Without the feature the server only closes with 1012.
	 */
	restartNotice: "restart-notice",
	/**
	 * The client may report what it offers in one `capabilities` message: the models it can run,
	 * each with the thinking levels it supports, and room for commands. A person's choice of model
	 * and thinking level then reaches the client in the turn's `model` and `thinkingLevel`. Without
	 * the feature, or without a report, a document's composer offers no choice and a turn carries
	 * only the deployment's own `model`, as before.
	 */
	capabilityCatalog: "capability-catalog",
	/**
	 * A turn carries the images and text files a person sent with the message that began it, in
	 * `attachments`, each with its bytes as base64 (at most `MAX_LINK_ATTACHMENT_BYTES` in all). A
	 * client that does not ask never sees the field: its turn carries the text files written into
	 * the prompt, and a note in words for an image it cannot be given. Images are only ever sent
	 * where the model the turn names reports `image` among its `inputTypes`.
	 */
	attachments: "attachments",
	/**
	 * A thread started from a Chat message asks the client to fork the Planner session at that
	 * message (`fork`), keeping the messages, tool results, compaction state and session memory
	 * up to that turn, and multiplexing the forked session over the same connection. Without the
	 * feature, or when `fork` is answered with `start-failed`, the server opens an ordinary
	 * `start` session seeded with the transcript up to the root message.
	 */
	sessionForks: "session-forks",
	/**
	 * A person's message sent while a turn runs reaches that turn as a `steer`, to read at its next
	 * step, answered with `control-result`. Without the feature the server never sends one, and a
	 * message sent while this client works is refused rather than held.
	 */
	steerTurn: "steer-turn",
	/**
	 * With `steer-turn`: a `steer` the client refuses because the turn it names is no longer
	 * running is answered `unsent: true`. Nothing of it reached the turn, so the server may start
	 * the message as a turn of its own instead of saying it may not have been read.
	 */
	steerUnsent: "steer-unsent",
	/**
	 * A turn a person's Chat message began names that message in `message`. When a turn failed and
	 * its sender pressed Retry, the turn that runs it again carries the same `message` and
	 * `retry: true`, and its prompt is the message as first given: the client drops from what it
	 * keeps everything the earlier turns for that message added (their prompt, the model's partial
	 * reply, tool calls and results, and the error) and runs this one as the message's only turn.
	 * Without the feature a turn carries neither field; the server still gives a retried turn a
	 * fresh session whose `instructions` hold neither the message nor the failed attempt.
	 */
	retryTurn: "retry-turn",
	/**
	 * With `capability-catalog`: `start` and `fork` carry the document's chosen `model` and
	 * `thinkingLevel`, checked against the catalog the client last reported, so the session the
	 * client makes, and any it makes again for the document on its own, opens on them. They only
	 * open the session: each turn runs its own fields, and one it leaves out means the client's
	 * default. Without the feature neither message has the fields.
	 */
	sessionChoice: "session-choice",
	/**
	 * `start` and `fork` carry `ai`: what the session's runner is handed for the models it calls,
	 * in place of any key or sign-in of its own, for the person who caused the session's turn, and
	 * an `ai` message replaces it whenever it changes (the person connected or removed a provider,
	 * the launch was renewed before its deadline, or the next turn was caused by another person,
	 * whose grants arrive before that `turn` and whose predecessor's have already ended). A
	 * runner sends each provider's requests to its `baseUrl` with its `placeholder` as the key, and
	 * adds the launch's own credential in `AI_LAUNCH_HEADER` itself, never handing it to the agent's
	 * tools. Without the feature neither message has the field and no `ai` message is sent: the
	 * client uses its own models as before.
	 */
	aiCredentials: "ai-credentials",
	/**
	 * With `ai-credentials`: a client asks once per link, with `ai-catalog`, for a launch that only
	 * lists models, so it can report the models of the account it will run on before any session
	 * has a launch. The server answers with an `ai-catalog` message carrying the link's catalog
	 * grants, and sends another whenever they change; they end with the link. Chopin's credential
	 * proxy serves them each provider's model list and the model catalog, and refuses every other
	 * request on them. Without the feature neither message is sent.
	 */
	aiCatalog: "ai-catalog",
	/**
	 * With `ai-catalog`: each `ai-catalog` names its launch in `catalogLaunch`, an opaque id that is
	 * no credential, new with every `ai-catalog`, renewals and one with no providers included. A
	 * `capabilities` report names, in `catalogLaunch`, the `ai-catalog` whose grants its models were
	 * listed through, read with them, never a list saved or read under another (except as
	 * `account-ids` allows). The server takes a report as what the client offers only while the
	 * launch it names was handed for the person's AI accounts as they are now: a report naming none,
	 * or one handed before the person connected, replaced or removed an account, is no report, so a
	 * client lists its models again through each new `catalogLaunch` and reports them naming it, even
	 * when they are the same. Without the feature, a report counts for the latest catalog launch
	 * handed when it arrives, and for none before the first is handed or between a change of the
	 * person's accounts and the launch handed for them.
	 */
	catalogLaunches: "catalog-launches",
	/**
	 * With `ai-credentials`: each provider of a grant, in `start`, `fork`, `ai` and `ai-catalog`,
	 * carries `account`, an opaque id of the person's connection of that provider. It is no
	 * credential, and none can be recovered from it. For one person, two providers
	 * with the same `provider` and `account` are the same connection: the id stays the same across
	 * launches, renewals, links, machines, and restarts and redeploys of the same Chopin, and is new
	 * once the person connects, replaces or removes that provider. GitHub Copilot through the
	 * person's GitHub sign-in is the one exception: it is one account, so it keeps its id however
	 * often they connect a token in its place and go back to it. An `ai-catalog` grant lists the
	 * models of the connections it names alone; a session's grant reaches the person's accounts as
	 * they are when each request is sent. With `catalog-launches` too, a client may report a model
	 * list it read under an earlier catalog launch, naming the new `catalogLaunch`, only when every
	 * provider of the new grant carries `account` and the list was read for exactly the same
	 * `provider` and `account` pairs; it still lists the models through the new launch and reports
	 * what it reads. Without the feature no grant carries `account`.
	 */
	accountIds: "account-ids",
	/**
	 * With `resumable-sessions` (the server names it only beside that feature): a turn can outlive
	 * the process that started it. Every `tools`, `part`, `host-tool-call` and `turn-end` of a turn
	 * carries `seq`, 1 for its first and one more for each after it. A server that is restarting may
	 * send `turn-handover` for a running turn instead of aborting it: it has applied the turn's frames
	 * up to `after` and decided every host call among them, and it applies and answers nothing more of
	 * that turn. The client keeps the turn running across the close, with its pending host calls open
	 * and every frame after `after` kept, and names it in its next `resume`. The process that takes
	 * over lists the turns it adopted in `resumed` with its own cursor, `after`; the client resends
	 * every frame after it, in order, and goes on. A turn the client named that `resumed` does not list
	 * was not adopted: the client ends it and sends nothing more for it. One not taken back within
	 * `withinMs` of the close the client aborts; if a later `resumed` lists it anyway, the client sends
	 * only `turn-end` with `status: "aborted"` and `seq` one after `after`. A frame whose `seq` the
	 * server has already applied is dropped, and one that skips a number fails the turn. Without the
	 * feature no frame carries `seq`, and a restart ends a running turn as before.
	 */
	turnHandover: "turn-handover",
	/**
	 * With `turn-handover` (the server names it only beside that feature): a running turn can outlive
	 * a server process that stops without warning, as one killed does. A `turn` that carries
	 * `reattachWithinMs` is armed: the client keeps every frame of it, as if the server had handed
	 * it over at the last cursor it acknowledged, and sends each one as it comes. The server
	 * acknowledges with `turn-applied` once storage holds the turn's frames up to `after` and every
	 * host call among them is decided; the client then keeps only the frames after it. If the link
	 * closes without a handover, the client keeps the armed turn running as a handed-over one: its
	 * pending host calls open, its frames after that cursor kept and the next ones held back, and it
	 * names the turn in its next `resume`. A turn no `resumed` lists within `reattachWithinMs` of the
	 * close is aborted. A `turn-handover` for an armed turn applies as it does for any other. A turn
	 * whose kept frames pass the client's cap (32 MiB) is no longer armed and ends with its link. A
	 * turn a link without the feature takes back is no longer armed. `reattachWithinMs` is at most
	 * `MAX_TURN_REATTACH_MS`, and a `turn-applied` counts only for an armed turn and an `after` no
	 * later than the last frame the client sent. Without the feature no `turn`
	 * carries `reattachWithinMs`, and a link that closes without a handover ends its turns as before.
	 */
	turnReattach: "turn-reattach",
	/**
	 * With `ai-credentials`: a session's grants are the person's who caused its turn, and change from
	 * one turn to the next. Per session, the client applies each `start`, `fork` and `ai` that
	 * arrived before a `turn` before it runs that turn: the grant taken, `models.json` written and
	 * the model-list refresh it set off settled. A session's grants route that session's requests
	 * alone; the link's catalog grants (`ai-catalog`) alone say which accounts the client remembers
	 * and what it reports in `capabilities`. A `turn` that names no `model` runs the default of its
	 * own session's grants, and its `stream-start` names the model that ran as `provider/id`. Inside
	 * a session's work, each request to Chopin's `/mcp` carries that session's launch in
	 * `AI_LAUNCH_HEADER`. Without the feature, a session's grants are only ever the link's own
	 * person's: a turn anyone else caused is refused in their name.
	 */
	turnLaunches: "turn-launches",
	/**
	 * After each turn's `turn-end`, background jobs' too, the client says once whether what the
	 * turn left is saved where another machine can resume it (`flushed`): the turn's worktree
	 * snapshot is committed to the repository's session store and the session's Atomic session is
	 * closed, so it may come after the session's `destroy`. Only an idle Planner (no turn running, no
	 * question open) whose client offers this, and whose latest turn was `flushed: true`, may be
	 * moved to another machine to free its room; without the feature, or after `flushed: false`,
	 * it stays where it is.
	 */
	portableIdle: "portable-idle",
} as const;

/**
 * The header in which a runner sends the launch's own credential (`ai.launch`) with every request
 * to Chopin's credential proxy. The runner adds it on the way out; the agent never sees it.
 */
export const AI_LAUNCH_HEADER = "x-chopin-launch";

/** How often a client that offered `restart-notice` retries a `resume` refused with `retry`. */
export const RESTART_RESUME_RETRY_MS = 250;

/** The upgrade request header naming the features a client asks for, comma-separated. */
export const AGENT_FEATURES_HEADER = "chopin-agent-features";

/** The largest message either side may send, in UTF-8 bytes. */
export const MAX_LINK_MESSAGE_BYTES = 2 * 1024 * 1024;

/**
 * The most a turn's images and files may total, in bytes before base64: they travel inside the
 * turn's own message, which the cap above bounds, with room left for the prompt and the tools.
 */
export const MAX_LINK_ATTACHMENT_BYTES = 1024 * 1024;

/** With `turn-reattach`: the longest a `turn` may ask a client to keep it running after a close, 10 minutes. */
export const MAX_TURN_REATTACH_MS = 10 * 60_000;

/** WebSocket close codes a Chopin server uses to end a link. */
export const LINK_CLOSE = {
	detached: 1000,
	/** The client answered no protocol ping for the server's timeout. */
	unresponsive: 1001,
	/** The server is restarting; the client connects again at once. */
	restarting: 1012,
	malformed: 1008,
	tooLarge: 1009,
	failed: 1011,
	unauthorized: 4401,
	forbidden: 4403,
	unavailable: 4404,
	attached: 4409,
	unsupportedVersion: 4426,
} as const;

/** The longest `message`, error, title or question text, in UTF-16 code units. */
export const MAX_LINK_NOTE_LENGTH = 4_000;

const MAX_ID = 128;
const MAX_NAME = 128;
const MAX_NOTE = MAX_LINK_NOTE_LENGTH;
const MAX_TOOLS = 256;
/** The most sessions one link keeps across a drop. */
const MAX_HELD_SESSIONS = 64;
/** The largest `seq` a turn's frame may carry. */
const MAX_SEQ = Number.MAX_SAFE_INTEGER;
const MAX_QUESTIONS = 16;
const MAX_OPTIONS = 32;
const MAX_TURN_ATTACHMENTS = 20;
/** The most questions one link keeps open at a time. */
const MAX_OPEN_REQUESTS = 16;

const id = z.string().min(1).max(MAX_ID);
const name = z.string().min(1).max(MAX_NAME);
const note = z.string().max(MAX_NOTE);
const text = z.string().max(MAX_LINK_MESSAGE_BYTES);
const count = z.number().int().nonnegative();
/** With `turn-handover`: a turn frame's number, 1 for its first and one more for each after it. */
const seq = z.number().int().min(1).max(MAX_SEQ);
const json = z.json();

const finishReason = z.strictObject({
	unified: z.enum(["stop", "length", "content-filter", "tool-calls", "error", "other"]),
	raw: z.string().max(MAX_NAME).optional(),
});

const usage = z.strictObject({
	inputTokens: z.strictObject({
		total: count.optional(),
		noCache: count.optional(),
		cacheRead: count.optional(),
		cacheWrite: count.optional(),
	}),
	outputTokens: z.strictObject({
		total: count.optional(),
		text: count.optional(),
		reasoning: count.optional(),
	}),
	contextWindow: count.optional(),
});

/**
 * The stream parts a client may send for a turn: `HarnessV1StreamPart`s
 * without metadata. A `tool-call` here is always one of the client's own tools;
 * Chopin's host tools are called with `host-tool-call` instead.
 */
export const streamPartSchema = z.discriminatedUnion("type", [
	// The model a client ran is one its own catalog may have named, so it is bounded by the frame only.
	z.strictObject({ type: z.literal("stream-start"), modelId: z.string().optional() }),
	z.strictObject({ type: z.literal("text-start"), id }),
	z.strictObject({ type: z.literal("text-delta"), id, delta: text }),
	z.strictObject({ type: z.literal("text-end"), id }),
	z.strictObject({ type: z.literal("reasoning-start"), id }),
	z.strictObject({ type: z.literal("reasoning-delta"), id, delta: text }),
	z.strictObject({ type: z.literal("reasoning-end"), id }),
	z.strictObject({
		type: z.literal("tool-input-start"),
		id,
		toolName: name,
		providerExecuted: z.boolean().optional(),
		dynamic: z.boolean().optional(),
		title: note.optional(),
	}),
	z.strictObject({ type: z.literal("tool-input-delta"), id, delta: text }),
	z.strictObject({ type: z.literal("tool-input-end"), id }),
	z.strictObject({
		type: z.literal("tool-call"),
		toolCallId: id,
		toolName: name,
		input: text,
		providerExecuted: z.literal(true),
		dynamic: z.boolean().optional(),
	}),
	z.strictObject({
		type: z.literal("tool-result"),
		toolCallId: id,
		toolName: name,
		result: json,
		isError: z.boolean().optional(),
		preliminary: z.boolean().optional(),
		dynamic: z.boolean().optional(),
	}),
	z.strictObject({ type: z.literal("finish-step"), finishReason, usage }),
	z.strictObject({ type: z.literal("finish"), finishReason, totalUsage: usage }),
	z.strictObject({ type: z.literal("compacting") }),
	z.strictObject({
		type: z.literal("compaction"),
		trigger: z.enum(["manual", "auto"]),
		summary: text,
		tokensBefore: count.optional(),
		tokensAfter: count.optional(),
	}),
	z.strictObject({ type: z.literal("error"), error: note }),
]);

/**
 * One image or text file of a turn. `kind` is what its bytes are, `mediaType` the type it was kept
 * under (a text file is always `text/plain`), `size` its length in bytes and `data` those bytes as
 * base64, never more than `MAX_LINK_ATTACHMENT_BYTES` across a turn.
 */
export const turnAttachment = z.strictObject({
	id,
	name: z.string().min(1).max(255),
	kind: z.enum(["image", "file"]),
	mediaType: z.string().min(1).max(MAX_NAME),
	size: count,
	data: z.string().max(MAX_LINK_MESSAGE_BYTES),
});

/** A plain identifier: no spaces, quotes, `:` or `=`, so it cannot hold an assignment. */
const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/);

/**
 * One model a client can run. `id` is the exact string the turn's `model` carries when a person
 * chooses it, kept as the client wrote it. `thinkingLevels` lists the levels the model supports in
 * the order to show them, as strings the client defines (Atomic's are `off`, `minimal`, `low`,
 * `medium`, `high`, `xhigh` and `max`); absent or empty means the model has no reasoning control.
 * `provider` groups the model in the picker.
 *
 * A catalog is read as it was written. Nothing says how a model, a level or a command is spelled
 * or how long its text runs, so a value of the right type is never refused and never changed: an
 * odd entry cannot close the link, whatever it holds. Any number of entries is taken, and a field
 * this version has no use for is ignored and kept, so a client can report more than Chopin shows.
 * Only the frame's own limit bounds a catalog. What nobody could be asked for, a model with an
 * empty `id` or an empty level, is read like any string and left out afterwards (`usableCatalog`).
 */
export const catalogModelSchema = z.looseObject({
	id: z.string(),
	name: z.string(),
	provider: z.looseObject({ id: z.string(), name: z.string().optional() }).optional(),
	description: z.string().optional(),
	thinkingLevels: z.array(z.string()).optional(),
	/**
	 * What the model reads: `text`, and `image` where it reads images. Absent reads as text only,
	 * so an image is never sent with a turn to a model that has not said it reads them.
	 */
	inputTypes: z.array(z.string()).optional(),
});

/**
 * One command a client offers, such as a skill or a prompt template. `kind` says
 * which, as a string the client defines. Chopin keeps the entries it is given and shows none of
 * them yet.
 */
export const catalogCommandSchema = z.looseObject({
	name: z.string(),
	description: z.string().optional(),
	kind: z.string(),
});

/**
 * What a client offers, as one value that grows by adding fields rather than messages. A report
 * replaces the earlier one whole; a field it leaves out is offered no longer. `models.default` is
 * the model, and the thinking level, the client uses when a turn names none.
 */
export const capabilityCatalogSchema = z.looseObject({
	models: z.looseObject({
		available: z.array(catalogModelSchema),
		default: z.looseObject({ id: z.string(), thinkingLevel: z.string().optional() }).optional(),
	}).optional(),
	commands: z.array(catalogCommandSchema).optional(),
});

/**
 * What Chopin offers of a client's catalog, and what it left out, each as words for a log. A turn
 * names a model by its `id`, so a model whose `id` is empty is malformed: its entry is skipped,
 * and no other is touched. A thinking level that is empty cannot be chosen either, so it is
 * dropped from its model's levels (a model left with none has no reasoning control), and a
 * default that names no model, or an empty level for the default, is dropped. That an empty id or
 * level can then never be chosen is the whole of the rule: nothing else about an entry is judged,
 * the schema still reads every string, and a catalog with nothing to skip comes back as it was.
 */
export function usableCatalog(
	catalog: CapabilityCatalog,
): { catalog: CapabilityCatalog; skipped: string[] } {
	let models = catalog.models;
	if (!models) return { catalog, skipped: [] };
	let skipped: string[] = [];
	let available: CatalogModel[] = [];
	for (let model of models.available) {
		if (model.id === "") {
			skipped.push(`the model named ${JSON.stringify(model.name)} has no id`);
		} else if (model.thinkingLevels?.includes("")) {
			skipped.push(`${model.id} lists an empty thinking level`);
			available.push({
				...model,
				thinkingLevels: model.thinkingLevels.filter(level => level !== ""),
			});
		} else available.push(model);
	}
	let { default: fallback, ...rest } = models;
	if (fallback?.id === "") {
		skipped.push("the default model has no id");
		fallback = undefined;
	} else if (fallback?.thinkingLevel === "") {
		skipped.push("the default thinking level is empty");
		let { thinkingLevel: _, ...withoutLevel } = fallback;
		fallback = withoutLevel;
	}
	if (skipped.length === 0) return { catalog, skipped };
	return {
		catalog: {
			...catalog,
			models: { ...rest, available, ...(fallback ? { default: fallback } : {}) },
		},
		skipped,
	};
}

/**
 * The structured error a failed `tool-result` may carry as its `result`, either
 * as this object or as its JSON text. `code` is a stable machine identifier,
 * `kind` an optional display name, and `message` human-readable text. `code`
 * and `kind` are plain identifiers: an ASCII letter or digit, then up to 127
 * letters, digits, `.`, `_` or `-`. Chopin still accepts any JSON as a result;
 * this is a recognised convention.
 */
export const toolErrorSchema = z.strictObject({
	error: z.strictObject({
		code: identifier,
		kind: identifier.optional(),
		message: note.min(1),
	}),
});

/**
 * An image a tool made, as one block of its result's `content`, the shape MCP and Atomic tools
 * return: base64 `data` and its `mimeType`, with optional `alt` (what it shows, in words) and
 * `caption`, kept as given. Chopin stores each block it can host (a PNG, JPEG, WebP, GIF, AVIF, BMP
 * or ICO whose bytes are that type, of any size a message holds) as one of the document's images
 * and shows it in Chat as a generated image; a block it cannot host is shown as a plain reason
 * beside the images (`Chat.Entry.refusedImages`), and every `text` block stays only in the tool's
 * own row.
 * A client whose result would not fit one message sends a smaller copy of the image, and only
 * where it cannot make one the block with an empty `data` and `tooLarge`, the bytes it would
 * have taken, and Chat says so. Extra keys, and an `alt` or
 * `caption` that is not text, are ignored. Like `toolErrorSchema` this
 * is a recognised convention: any JSON is still a result.
 */
export const toolImageSchema = z.object({
	type: z.literal("image"),
	data: z.string(),
	mimeType: z.string(),
	alt: z.string().optional().catch(undefined),
	caption: z.string().optional().catch(undefined),
	tooLarge: z.number().int().positive().optional().catch(undefined),
});

export const toolContentSchema = z.object({
	content: z.array(z.unknown()),
});

const option = z.strictObject({
	label: z.string().max(MAX_NOTE),
	description: z.string().max(MAX_NOTE),
	preview: z.string().max(MAX_NOTE * 4).optional(),
});

/** Atomic's `ask_user_question` parameters, as a client's `HostInput` receives them. */
export const questionParamsSchema = z.strictObject({
	questions: z.array(z.strictObject({
		question: z.string().max(MAX_NOTE),
		header: z.string().max(MAX_NAME),
		options: z.array(option).max(MAX_OPTIONS),
		multiSelect: z.boolean().optional(),
	})).min(1).max(MAX_QUESTIONS),
});

/** One `HostInput` method call and its arguments. */
export const inputSchema = z.discriminatedUnion("method", [
	z.strictObject({ method: z.literal("questionnaire"), params: questionParamsSchema }),
	z.strictObject({ method: z.literal("confirm"), title: note, message: note }),
	z.strictObject({
		method: z.literal("select"),
		title: note,
		choices: z.array(z.string().max(MAX_NOTE)).max(MAX_OPTIONS),
	}),
	z.strictObject({ method: z.literal("input"), title: note, placeholder: note.optional() }),
	z.strictObject({ method: z.literal("editor"), title: note, initial: note.optional() }),
]);

const checkout = z.strictObject({
	origin: z.string().max(2_048).optional(),
	branch: z.string().max(256).optional(),
	head: z.string().max(MAX_ID).optional(),
});

/** The sessions a link holds, each with the `input-request` ids still waiting on an answer. */
const heldSessions = z.array(z.strictObject({
	session: id,
	requests: z.array(id).max(MAX_OPEN_REQUESTS),
})).max(MAX_HELD_SESSIONS);

/**
 * With `turn-handover`: in `resume`, the turns a client still runs from a `turn-handover`, each in a
 * session it also names; in `resumed`, with `after`, the turns the server adopted and the last
 * frame of each it has applied.
 */
const heldTurns = z.array(z.strictObject({ session: id, turn: id })).max(MAX_HELD_SESSIONS);
const adoptedTurns = z.array(z.strictObject({
	session: id,
	turn: id,
	after: z.number().int().min(0).max(MAX_SEQ),
})).max(MAX_HELD_SESSIONS);

/** An environment variable's name, as a runner sets a provider's key variable. */
const variable = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,127}$/);

/**
 * With `ai-credentials`: what a session's runner is handed for one launch, for the person who
 * caused the turn it runs (a link's catalog launch: the person the link acts for). `launch` is the launch's own credential and `expiresAt` its deadline in
 * milliseconds since the epoch; both are present exactly when `providers` is not empty. Each of
 * `providers` is one model provider: its `baseUrl` on Chopin's credential proxy, the `placeholder`
 * that stands in for the person's key there, the environment variable (`keyVariable`) agents read
 * that provider's key from, and, with `account-ids`, which of the person's connections it stands
 * for (`account`). `withheld` names each provider the person connected that the launch was not
 * given, with why. An empty `providers` means the runner has no grant now: none was given, or the
 * ones it had ended.
 */
export const aiGrantsSchema = z.strictObject({
	launch: z.string().min(1).max(256).optional(),
	expiresAt: count.optional(),
	providers: z.array(z.strictObject({
		provider: identifier,
		baseUrl: z.string().min(1).max(2_048),
		placeholder: z.string().min(1).max(256),
		keyVariable: variable,
		/** With `account-ids`: which of the person's connections of `provider` this is. */
		account: z.string().regex(/^[A-Za-z0-9_-]{1,43}$/).optional(),
	})).max(16),
	withheld: z.array(z.strictObject({ provider: identifier, reason: identifier })).max(16),
	/**
	 * With `turn-launches`, on a session's grants: an opaque id of the person they are for, the same
	 * for them in every grant and no credential. Absent on a grant that is nobody's. A session whose
	 * grants name another person, or none, from one `ai` to the next has changed hands: work its
	 * earlier person's turn began, still running, sends nothing more on it.
	 */
	payer: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
});

/** Every message a client sends. */
export const clientMessageSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("attach"),
		version: z.number().int(),
		document: z.string().min(1).max(2_048),
		checkout: checkout.optional(),
	}),
	z.strictObject({ type: z.literal("started"), session: id }),
	z.strictObject({
		type: z.literal("start-failed"),
		session: id,
		message: note,
		/**
		 * `session-held`: the session is still open on another machine (its open-session marker
		 * hasn't cleared), so the client didn't start it from memory instead. Not the machine's fault.
		 */
		code: z.enum(["session-held"]).optional(),
	}),
	z.strictObject({
		type: z.literal("tools"),
		session: id,
		turn: id,
		names: z.array(name).max(MAX_TOOLS),
		/** With `turn-handover`. */
		seq: seq.optional(),
	}),
	z.strictObject({
		type: z.literal("part"),
		session: id,
		turn: id,
		part: streamPartSchema,
		/** With `turn-handover`. */
		seq: seq.optional(),
	}),
	z.strictObject({
		type: z.literal("host-tool-call"),
		session: id,
		turn: id,
		toolCallId: id,
		toolName: name,
		input: text,
		/** With `turn-handover`. */
		seq: seq.optional(),
	}),
	z.strictObject({
		type: z.literal("turn-end"),
		session: id,
		turn: id,
		status: z.enum(["finished", "failed", "aborted"]),
		message: note.optional(),
		/** With `turn-handover`. */
		seq: seq.optional(),
	}),
	z.strictObject({
		type: z.literal("input-request"),
		request: id,
		session: id,
		/** The block the question concerns, as the Planner's latest read of the document names it. */
		block: z.strictObject({
			index: z.number().int().nonnegative(),
			digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
		}).optional(),
		input: inputSchema,
	}),
	z.strictObject({ type: z.literal("input-cancel"), request: id }),
	/**
	 * With `resumable-sessions`: the client has settled the question `request`, whether or not
	 * this is the first time it hears its `input-result`. The server keeps a result, and the
	 * session that waits to deliver it, until this arrives.
	 */
	z.strictObject({ type: z.literal("input-received"), request: id }),
	z.strictObject({
		type: z.literal("control-result"),
		request: id,
		ok: z.boolean(),
		message: note.optional(),
		/**
		 * With `steer-unsent`, on a refused `steer`: the turn it named was no longer running, and
		 * nothing of it reached the turn.
		 */
		unsent: z.literal(true).optional(),
	}),
	z.strictObject({ type: z.literal("detach") }),
	/**
	 * With `capability-catalog`: what the client offers now, sent right after `attached` (and
	 * after any `resume`, which stays the first message) and again whenever it changes. With
	 * `catalog-launches`, `catalogLaunch` names the `ai-catalog` its models were listed through.
	 */
	z.strictObject({
		type: z.literal("capabilities"),
		catalog: capabilityCatalogSchema,
		/** With `catalog-launches`. */
		catalogLaunch: id.optional(),
	}),
	/**
	 * With `resumable-sessions`, the first message after `attached`: the sessions this client
	 * still holds from a link that dropped, and the questions each still waits on. With
	 * `turn-handover`, `turns` names the turns it still runs from a `turn-handover`.
	 */
	z.strictObject({
		type: z.literal("resume"),
		sessions: heldSessions,
		/** With `turn-handover`. */
		turns: heldTurns.optional(),
	}),
	/**
	 * With `ai-catalog`: asks, once per link, for the link's catalog grants (after `resumed` on a
	 * link that resumes). Asking again changes nothing.
	 */
	z.strictObject({ type: z.literal("ai-catalog") }),
	/**
	 * With `portable-idle`, after each turn's `turn-end`, possibly after the session's `destroy`;
	 * a later one for the same turn replaces an earlier one: `flushed: true` once the turn's
	 * worktree snapshot (`snapshot`, Atomic's id of the session's latest capture; null before any)
	 * is committed to the repository's session store and the session is closed; `flushed: false`
	 * when the latest capture left something out (`omitted`, at most 32: Atomic's reason, a
	 * repository-relative path, its size or how many commits). A later turn of the session makes it
	 * stale.
	 */
	z.strictObject({
		type: z.literal("flushed"),
		session: id,
		turn: id,
		flushed: z.boolean(),
		generation: z.number().int().positive().optional(),
		attestation: z.unknown().optional(),
		/**
		 * With a memory checkpoint's attestation: whether the guest said it reseeds its random generator on a
		 * restore, the version of the document's memory key the image was written with, and the place in the
		 * snapshot storage it was written to (`memory/<snapshotId>/`), both as the wake answer's `writeKey` issued
		 * them, and the ID of the key the engine wrote it with, as its save reported it.
		 */
		memory: z.strictObject({
			reseeds: z.boolean(),
			keyVersion: z.number().int().positive(),
			snapshotId: z.string().regex(/^mem-[0-9a-f]{32}$/),
			keyId: z.string().regex(/^[0-9a-f]{16}$/),
		}).optional(),
		snapshot: z.string().min(1).max(256).nullable().optional(),
		omitted: z.array(z.strictObject({
			reason: z.string().min(1).max(64),
			path: z.string().max(1024).optional(),
			bytes: z.number().int().nonnegative().optional(),
			commits: z.number().int().nonnegative().optional(),
		})).max(32).optional(),
	}),
]);

const toolSpec = z.strictObject({
	name,
	description: z.string().max(64_000).optional(),
	inputSchema: z.record(z.string(), json).optional(),
});

const responseFormat = z.discriminatedUnion("type", [
	z.strictObject({ type: z.literal("text") }),
	z.strictObject({
		type: z.literal("json"),
		schema: z.record(z.string(), json).optional(),
		name: name.optional(),
		description: note.optional(),
	}),
]);

/**
 * Why a server refused an attach. Only `unavailable` is transient, and the refusal says so with
 * `retry`; every other code is a decision, including `planner-attached`, whoever holds the
 * document.
 */
export const refusalCodeSchema = z.enum([
	"unsupported-version",
	"repository-forbidden",
	"document-unavailable",
	"document-archived",
	"access-revoked",
	"planner-attached",
	"sign-in-required",
	"unavailable",
]);

/**
 * What a session opens on. With `session-choice`: the document's chosen model and thinking level,
 * as the client's catalog spelled them; absent where nobody chose one, or the catalog no longer
 * offers it, and the client uses its own. A turn's own fields, or their absence, still decide it.
 */
const sessionOpening = {
	/** With `session-choice`. */
	model: z.string().optional(),
	/** With `session-choice`. */
	thinkingLevel: z.string().optional(),
	/** With `ai-credentials`: what the session's runner is handed for the models it calls. */
	ai: aiGrantsSchema.optional(),
};

/** Every message a server sends. */
export const serverMessageSchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("attached"),
		version: z.number().int(),
		document: z.strictObject({
			id,
			title: z.string().max(MAX_NOTE),
			repository: z.string().max(2 * MAX_NAME + 1),
			url: z.string().max(2_048).optional(),
		}),
		features: z.array(identifier).max(16).optional(),
		/**
		 * With `turn-launches`: the opaque id the link's own person's grants name them by (`payer`), so
		 * the client tells its own person's sessions from everyone else's without comparing accounts.
		 */
		payer: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/).optional(),
	}),
	z.strictObject({
		type: z.literal("refused"),
		code: refusalCodeSchema,
		message: note,
		/**
		 * True only when Chopin could not decide (`unavailable`: a check of the document or the
		 * account failed): a client that resumes keeps what it holds and tries again with the same
		 * `resume`. Absent on every refusal that is a decision about this account or document.
		 */
		retry: z.literal(true).optional(),
	}),
	z.strictObject({
		type: z.literal("restarting"),
		/** The longest a new process is expected to take to take over, in milliseconds. */
		reconnectWithinMs: z.number().int().nonnegative(),
	}),
	z.strictObject({
		type: z.literal("error"),
		code: z.enum(["malformed-message", "message-too-large", "protocol"]),
		message: note,
	}),
	z.strictObject({
		type: z.literal("start"),
		session: id,
		mode: z.enum(["planner", "isolated"]),
		...sessionOpening,
	}),
	z.strictObject({
		type: z.literal("fork"),
		session: id,
		mode: z.enum(["planner", "isolated"]),
		from: z.strictObject({
			session: id,
			turn: id.optional(),
		}),
		...sessionOpening,
	}),
	z.strictObject({
		type: z.literal("turn"),
		session: id,
		turn: id,
		prompt: text,
		instructions: text.optional(),
		/**
		 * The model's id as the client's catalog (or the operator's `MODEL`) spelled it, bounded by
		 * the frame only, so a model a catalog may list can be chosen.
		 */
		model: z.string().optional(),
		/**
		 * With `capability-catalog`: the thinking level a person chose for the document, one of the
		 * levels the client reported for `model` (or for its default model when `model` is absent),
		 * as it spelled it. Absent when nobody chose one: the client uses its own.
		 */
		thinkingLevel: z.string().optional(),
		/**
		 * With `attachments`: the images and files sent with the message that began the turn, in the
		 * order they were sent. Absent when it had none, and always for a client that did not ask.
		 */
		attachments: z.array(turnAttachment).max(MAX_TURN_ATTACHMENTS).optional(),
		/**
		 * With `retry-turn`: the Chat message this turn answers, by its id. Absent for a turn no
		 * person's message began (a background job, an instruction the server wrote), and always for
		 * a client that did not ask.
		 */
		message: id.optional(),
		/**
		 * With `retry-turn`, and only with `message`: this turn runs `message` again after an
		 * earlier turn for it failed. Drop everything the earlier turns for `message` added before
		 * running it.
		 */
		retry: z.literal(true).optional(),
		/**
		 * With `turn-reattach`: keep this turn running for this many milliseconds if the link closes
		 * without a `turn-handover`, for the next server process to take back.
		 */
		reattachWithinMs: z.number().int().min(1).max(MAX_TURN_REATTACH_MS).optional(),
		tools: z.array(toolSpec).max(MAX_TOOLS),
		responseFormat: responseFormat.optional(),
	}),
	z.strictObject({ type: z.literal("abort"), session: id, turn: id }),
	/**
	 * With `turn-handover`: this process is restarting and hands the running turn on. It applied the
	 * turn's frames up to `after` and decided every host call among them, and applies and answers
	 * nothing more of it. Keep the turn running, its pending host calls open and its frames after
	 * `after` kept, and name it in the next `resume`; abort it if no `resumed` lists it within
	 * `withinMs` of the link closing.
	 */
	z.strictObject({
		type: z.literal("turn-handover"),
		session: id,
		turn: id,
		after: z.number().int().min(0).max(MAX_SEQ),
		withinMs: z.number().int().min(1),
	}),
	/**
	 * With `turn-reattach`: storage holds the armed turn's frames up to `after`, and every host call
	 * among them is decided, so a server process that takes the turn over has them. Keep only the
	 * frames after `after`. Ignore it for a turn that is not armed, and when `after` is past the
	 * last frame you sent.
	 */
	z.strictObject({
		type: z.literal("turn-applied"),
		session: id,
		turn: id,
		after: z.number().int().min(1).max(MAX_SEQ),
	}),
	/**
	 * With `ai-credentials`: the session's grants changed, and `ai` replaces what `start`, `fork` or
	 * an earlier `ai` gave. The earlier launch's credential and placeholders stop working; an empty
	 * `providers` says the session has no grant now.
	 */
	z.strictObject({ type: z.literal("ai"), session: id, ai: aiGrantsSchema }),
	/**
	 * With `ai-catalog`, once the client asked: the link's catalog grants, which list models and run
	 * none, replacing any earlier ones. An empty `providers` says the account has none to list now.
	 * With `catalog-launches`, `catalogLaunch` names this launch, and every one is new.
	 */
	z.strictObject({
		type: z.literal("ai-catalog"),
		ai: aiGrantsSchema,
		/** With `catalog-launches`. */
		catalogLaunch: id.optional(),
	}),
	/**
	 * With `steer-turn`: a person's message for the turn that is running, to read at its next
	 * step. The client answers with `control-result`, `ok: false` when the turn has ended.
	 */
	z.strictObject({ type: z.literal("steer"), request: id, session: id, turn: id, prompt: text }),
	z.strictObject({
		type: z.literal("host-tool-result"),
		session: id,
		turn: id,
		toolCallId: id,
		output: json,
		isError: z.boolean().optional(),
	}),
	z.strictObject({
		type: z.literal("input-result"),
		request: id,
		status: z.enum(["answered", "expired", "cancelled", "failed"]),
		value: json.optional(),
		message: note.optional(),
	}),
	z.strictObject({ type: z.literal("destroy"), session: id }),
	/**
	 * The answer to `resume`: the sessions the server kept and gave back, each with the questions
	 * it still holds, open or answered meanwhile. Anything the client held that is not listed has
	 * ended. With `turn-handover`, `turns` lists the turns the server adopted, each with the last
	 * frame it has applied (`after`): resend every frame after it, in order. A turn the client named
	 * that is not listed was not adopted.
	 */
	z.strictObject({
		type: z.literal("resumed"),
		sessions: heldSessions,
		/** With `turn-handover`. */
		turns: adoptedTurns.optional(),
	}),
]);

export type CapabilityCatalog = z.infer<typeof capabilityCatalogSchema>;
export type AiGrants = z.infer<typeof aiGrantsSchema>;
export type CatalogModel = z.infer<typeof catalogModelSchema>;
export type TurnAttachment = z.infer<typeof turnAttachment>;
export type CatalogCommand = z.infer<typeof catalogCommandSchema>;
export type ClientMessage = z.infer<typeof clientMessageSchema>;
export type ServerMessage = z.infer<typeof serverMessageSchema>;
export type StreamPart = z.infer<typeof streamPartSchema>;
export type ToolError = z.infer<typeof toolErrorSchema>;
export type ToolImage = z.infer<typeof toolImageSchema>;
export type InputCall = z.infer<typeof inputSchema>;
export type InputMethod = InputCall["method"];
export type RefusalCode = z.infer<typeof refusalCodeSchema>;
export type ProtocolErrorCode = Extract<ServerMessage, { type: "error" }>["code"];
export type ClientMessageOf<T extends ClientMessage["type"]> = Extract<ClientMessage, { type: T }>;
export type ServerMessageOf<T extends ServerMessage["type"]> = Extract<ServerMessage, { type: T }>;

export type Parsed<T> =
	| { ok: true; message: T }
	| { ok: false; code: Exclude<ProtocolErrorCode, "protocol">; message: string };

/** Whether a string's UTF-8 encoding exceeds the limit, encoding only when it might. */
function oversized(value: string): boolean {
	return value.length * 3 > MAX_LINK_MESSAGE_BYTES
		&& new TextEncoder().encode(value).byteLength > MAX_LINK_MESSAGE_BYTES;
}

function parse<T>(schema: z.ZodType<T>, raw: unknown): Parsed<T> {
	if (typeof raw !== "string") {
		return { ok: false, code: "malformed-message", message: "Messages are JSON text frames." };
	}
	if (oversized(raw)) {
		return {
			ok: false,
			code: "message-too-large",
			message: `Messages are limited to ${MAX_LINK_MESSAGE_BYTES} bytes.`,
		};
	}
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { ok: false, code: "malformed-message", message: "The message is not JSON." };
	}
	let result: ReturnType<typeof schema.safeParse>;
	try {
		result = schema.safeParse(value);
	} catch {
		return { ok: false, code: "malformed-message", message: "The message is nested too deeply." };
	}
	if (result.success) return { ok: true, message: result.data };
	let issue = result.error.issues[0];
	let path = issue?.path.join(".") || "message";
	return {
		ok: false,
		code: "malformed-message",
		message: `Invalid ${path}: ${issue?.message ?? "unknown"}`.slice(0, MAX_NOTE),
	};
}

export function parseClientMessage(raw: unknown): Parsed<ClientMessage> {
	return parse(clientMessageSchema, raw);
}

export function parseServerMessage(raw: unknown): Parsed<ServerMessage> {
	return parse(serverMessageSchema, raw);
}

/** The message as one text frame, or undefined when it would exceed the limit. */
export function encodeMessage(message: ClientMessage | ServerMessage): string | undefined {
	let encoded = JSON.stringify(message);
	return oversized(encoded) ? undefined : encoded;
}
