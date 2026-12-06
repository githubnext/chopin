/**
 * A minimal agent connection client. At runtime it uses only the documented wire
 * format (docs/agent-connection.md), JSON and the platform WebSocket, so it runs in
 * Bun or Node.js and shows what an external client needs.
 */

import type {
	CapabilityCatalog,
	ClientMessage,
	ClientMessageOf,
	InputCall,
	RefusalCode,
	ServerMessage,
	ServerMessageOf,
	StreamPart,
} from "./protocol";

/** The wire constants a client needs, as docs/agent-connection.md states them. */
export const WIRE = {
	path: "/api/v1/agent",
	subprotocol: "chopin.agent.v1",
	version: 1,
	maxMessageBytes: 2 * 1024 * 1024,
	maxNoteLength: 4_000,
	malformedClose: 4400,
	/** The upgrade request header asking for optional features, and the ones this client knows. */
	featuresHeader: "chopin-agent-features",
	decisionOptionPreviews: "decision-option-previews",
	resumableSessions: "resumable-sessions",
	restartNotice: "restart-notice",
	capabilityCatalog: "capability-catalog",
	attachments: "attachments",
	sessionForks: "session-forks",
	steerTurn: "steer-turn",
	steerUnsent: "steer-unsent",
	retryTurn: "retry-turn",
	sessionChoice: "session-choice",
	aiCredentials: "ai-credentials",
	aiCatalog: "ai-catalog",
	catalogLaunches: "catalog-launches",
	accountIds: "account-ids",
	turnHandover: "turn-handover",
	turnReattach: "turn-reattach",
	/** The longest time a `turn` may give with `turn-reattach`, 10 minutes: a longer one counts as this. */
	maxTurnReattachMs: 10 * 60_000,
	turnLaunches: "turn-launches",
	portableIdle: "portable-idle",
	/** The header a runner sends the launch's own credential in, to Chopin's credential proxy. */
	aiLaunchHeader: "x-chopin-launch",
	/** How often a client retries a `resume` refused with `retry`, after a `restarting` notice. */
	restartResumeRetryMs: 250,
} as const;

export class AgentRefused extends Error {
	readonly code: RefusalCode;
	/** Whether Chopin could not decide, so the same resumption may be tried again. */
	readonly retry: boolean;

	constructor(code: RefusalCode, message: string, retry = false) {
		super(message);
		this.name = "AgentRefused";
		this.code = code;
		this.retry = retry;
	}
}

export type TurnEnd = ClientMessageOf<"turn-end">["status"];

/** One turn the server asked the attached Planner to run. */
export type TurnContext = {
	readonly message: ServerMessageOf<"turn">;
	/**
	 * Aborted when the server aborts the turn, destroys its session, or the link closes. A turn the
	 * server handed over (`turn-handover`), or armed when it started (`turn-reattach`), runs on
	 * across the close, and is aborted only when no later link takes it back within the time the
	 * server gave.
	 */
	readonly signal: AbortSignal;
	emit(part: StreamPart): void;
	/** The client's own tools this turn may call, declared before calling any. */
	offerTools(names: string[]): void;
	/**
	 * Runs one of Chopin's tools in the server, against the document. Settles with an
	 * error result once the turn is aborted, destroyed, or ended, or the link closes, except that
	 * a handed-over or armed turn's calls stay open for the process that takes it back to answer.
	 */
	callHostTool(toolName: string, input: unknown): Promise<HostToolResult>;
	end(status: TurnEnd, message?: string): void;
};

export type HostToolResult = { output: unknown; isError: boolean };

export type AgentHandlers = {
	/** Throw to refuse the session. */
	start?(message: ServerMessageOf<"start">): void | Promise<void>;
	/**
	 * With `session-forks`: branch `message.session` from `message.from`. Throw to refuse the
	 * fork (`start-failed`), such as when the source session is no longer held.
	 */
	fork?(message: ServerMessageOf<"fork">): void | Promise<void>;
	/** Ends the turn as finished when it resolves without calling `end`, failed when it rejects. */
	turn(context: TurnContext): void | Promise<void>;
	destroy?(message: ServerMessageOf<"destroy">): void;
	/**
	 * Gives a person's message to the turn that is running, to read at its next step. Throw to say
	 * the turn could not take it. Having it asks for `steer-turn` and `steer-unsent`; a turn that has
	 * already ended is answered without calling it, saying nothing of the message reached it.
	 */
	steer?(message: ServerMessageOf<"steer">): void | Promise<void>;
	/**
	 * Takes a session's new AI grants, which replace those its `start`, `fork` or an earlier `ai`
	 * carried. Having it asks for `ai-credentials`: `start` and `fork` then carry `ai` too.
	 */
	ai?(message: ServerMessageOf<"ai">): void | Promise<void>;
	/**
	 * Takes the link's catalog grants, which list the person's models and run none, replacing any
	 * earlier ones. Having it, with `ai`, asks for `ai-catalog`, and the client asks for them once
	 * attached. With `AgentOptions.catalogLaunches`, each names its launch in `catalogLaunch`.
	 */
	aiCatalog?(message: ServerMessageOf<"ai-catalog">): void | Promise<void>;
};

export type AgentOptions = {
	/** The Chopin origin, or the link's own `ws:`/`wss:` URL. */
	url: string | URL;
	/** A GitHub token whose account can push to or administer the document's repository. */
	token: string;
	/** The document's id or URL. */
	document: string;
	checkout?: ClientMessageOf<"attach">["checkout"];
	handlers: AgentHandlers;
	version?: number;
	/**
	 * Asks for `resumable-sessions`, unless `false`: when the link drops unexpectedly, questions
	 * still waiting on an answer stay pending instead of ending, Chopin keeps the sessions' runs
	 * and open Decisions however long the client is away, and `resumption` says what to hand the
	 * next `connectAgent` as `resume`. A client that sets `false` ends everything when its link
	 * drops, as the earlier protocol always did.
	 *
	 * It asks for `turn-handover` too: a turn the server hands over before a restart keeps running
	 * across the close, with its host calls open and its frames kept, until a link given the
	 * `resumption` takes it back or the time the server gave runs out. A turn whose kept frames pass
	 * 32 MiB is no longer handed over and ends with its link, as before.
	 *
	 * And `turn-reattach`: a turn the server armed as it started does the same when the link closes
	 * with no handover, as when the server process was killed, for the time its `turn` gave.
	 */
	resumable?: boolean;
	/** What a dropped link of this client held, from its `resumption`; implies `resumable`. */
	resume?: Resumption;
	/**
	 * Asks for `capability-catalog` and reports what this client offers (its models with their
	 * thinking levels) as soon as the link is attached, after any `resume`. Without it the
	 * document's composer offers no choice of model. `AgentClient.report` replaces it later.
	 */
	capabilities?: CapabilityCatalog;
	/**
	 * Asks for `attachments`: a turn then carries the images and text files sent with the message
	 * that began it (`TurnContext.message.attachments`), which a client that does not ask is never
	 * sent.
	 */
	attachments?: boolean;
	/**
	 * Asks for `session-forks` when `handlers.fork` is supplied, unless `false`.
	 */
	sessionForks?: boolean;
	/**
	 * Asks for `retry-turn`: a turn then names the Chat message it answers
	 * (`TurnContext.message.message`), and one that runs a failed message again carries `retry`, so
	 * the client can drop what the earlier turns for that message left in what it keeps.
	 */
	retryTurns?: boolean;
	/**
	 * Asks for `session-choice`, which takes effect only with `capabilities`: `start` and `fork` then
	 * carry the document's chosen `model` and `thinkingLevel`, so a session the client makes starts
	 * on them. They only open the session; each turn's own `model` and `thinkingLevel` still decide
	 * what it runs, and a turn without them runs the client's defaults.
	 */
	sessionChoice?: boolean;
	/**
	 * Asks for `catalog-launches`, which takes effect only with `handlers.aiCatalog`: each
	 * `ai-catalog` then names its launch (`catalogLaunch`), and Chopin takes a report as what this
	 * client offers only once `AgentClient.report` names the launch its models were listed through,
	 * while that launch is for the person's accounts as they are now. A report naming none, the
	 * `capabilities` sent on attach among them, is no report.
	 */
	catalogLaunches?: boolean;
	/**
	 * Asks for `account-ids`, which takes effect only with `handlers.ai`: each provider of a grant
	 * (`start`, `fork`, `ai` and `ai-catalog`) then names the person's connection of that provider in
	 * `account`, the same until they connect, replace or remove it, except that GitHub Copilot through
	 * their GitHub sign-in is one account and keeps its id when they go back to it from a token. An
	 * `ai-catalog` grant lists the models of the connections it names alone. With `catalogLaunches`,
	 * a model list read under an earlier catalog launch may be reported naming a new one only when
	 * every provider of the new grant carries `account` and the list was read for exactly the same
	 * `provider` and `account` pairs; the client still lists them through the new launch and reports
	 * what it reads.
	 */
	accountIds?: boolean;
	/**
	 * With an `ai` handler: offer `turn-launches`, so a session's grants are each turn's own person's
	 * and name them (`payer`). True unless said, where the handler is given.
	 */
	turnLaunches?: boolean;
};

/** A question this client asked and still waits on, which a later link may carry on. */
type PendingAsk = {
	session: string;
	settle: (message: ServerMessageOf<"input-result">) => void;
	/** Where a cancellation goes; moves to the new link when the question resumes there. */
	route: { send: (message: ClientMessage) => boolean };
	/**
	 * Whether its caller withdrew it. The server may not have heard, as the link it was sent on
	 * can be gone, so a resumed link does not name it, which withdraws it there.
	 */
	withdrawn?: true;
};

/**
 * The sessions a link that dropped unexpectedly held, the questions each still waited on, and the
 * turns the server handed over. It is only a token: give it to `connectAgent` as `resume`.
 */
export type Resumption = {
	readonly sessions: ReadonlySet<string>;
	readonly asks: ReadonlyMap<string, PendingAsk>;
	readonly turns: ReadonlyMap<string, TurnState>;
};

export type LinkClosed = {
	code: number;
	reason: string;
	/**
	 * Set when the server said, with `restarting` before it closed the link, that it is restarting
	 * and a new process is expected within this many milliseconds, or when the link closed with
	 * armed turns running (`turn-reattach`): then the longest time one of them waits to be taken
	 * back. Connect again at once, and retry a `resume` refused with `retry` every
	 * `WIRE.restartResumeRetryMs` until this time has passed, then go back to the client's own
	 * backoff.
	 */
	reconnectWithinMs?: number;
};

export type InputOptions = {
	/**
	 * The block the question concerns, from the Planner's latest read of the document; its card
	 * goes beside that block. A block that has changed since leaves the card unlinked.
	 */
	block?: { index: number; digest: string };
	signal?: AbortSignal;
};

export type AgentClient = {
	readonly document: ServerMessageOf<"attached">["document"];
	/** The optional features the server accepts from this client, from `attached`. */
	readonly features: readonly string[];
	/**
	 * Settles when the link closes: with what a resumable link held when it dropped unexpectedly,
	 * or undefined when the link ended any other way, which ends every question and turn it held.
	 */
	readonly resumption: Promise<Resumption | undefined>;
	/** Asks the document's members through Decisions. */
	ask(
		session: string,
		input: InputCall,
		options?: InputOptions,
	): Promise<ServerMessageOf<"input-result">>;
	/**
	 * Reports a changed catalog, replacing the earlier one whole. With `catalog-launches`,
	 * `catalogLaunch` names the `ai-catalog` its models were listed through, or, with `account-ids`,
	 * a later one for exactly the same accounts (see `AgentOptions.accountIds`); it is left out for a
	 * server that did not accept the feature. False when the server did not accept
	 * `capability-catalog` or the link is no longer open.
	 */
	report(catalog: CapabilityCatalog, catalogLaunch?: string): boolean;
	/** Sends one message; false when the link is no longer open. */
	send(message: ClientMessage): boolean;
	detach(): Promise<LinkClosed>;
	readonly closed: Promise<LinkClosed>;
};

export function agentUrl(url: string | URL): URL {
	let target = new URL(url);
	if (target.protocol === "ws:" || target.protocol === "wss:") return target;
	if (target.protocol !== "http:" && target.protocol !== "https:") {
		throw new Error("The agent connection URL must be http(s) or ws(s).");
	}
	target.protocol = target.protocol === "https:" ? "wss:" : "ws:";
	target.pathname = WIRE.path;
	target.search = "";
	target.hash = "";
	return target;
}

/** A server message, trusted for its declared shape once it is a JSON object with a type. */
function serverMessage(data: unknown): ServerMessage | undefined {
	if (typeof data !== "string") return undefined;
	try {
		let value = JSON.parse(data) as { type?: unknown } | null;
		return typeof value === "object" && value !== null && typeof value.type === "string"
			? value as ServerMessage
			: undefined;
	} catch {
		return undefined;
	}
}

/** Bun's and Node's WebSocket accept request headers; the DOM declaration does not say so. */
type HeaderWebSocket = new(
	url: URL,
	init: { headers: Record<string, string>; protocols: string[] },
) => WebSocket;

/**
 * A socket to the link URL offering the subprotocol and carrying the bearer; browsers cannot
 * send one. The socket fails to open unless the server echoes the subprotocol.
 */
export function linkSocket(
	url: URL,
	token: string,
	resumable = false,
	catalog = false,
	attachments = false,
	sessionForks = false,
	steering = false,
	retryTurns = false,
	sessionChoice = false,
	aiCredentials = false,
	aiCatalog = false,
	catalogLaunches = false,
	accountIds = false,
	turnLaunches = false,
): WebSocket {
	return new (WebSocket as unknown as HeaderWebSocket)(url, {
		headers: {
			authorization: `Bearer ${token}`,
			[WIRE.featuresHeader]: [
				WIRE.decisionOptionPreviews,
				...(resumable
					? [WIRE.resumableSessions, WIRE.restartNotice, WIRE.turnHandover, WIRE.turnReattach]
					: []),
				...(catalog ? [WIRE.capabilityCatalog] : []),
				...(attachments ? [WIRE.attachments] : []),
				...(sessionForks ? [WIRE.sessionForks] : []),
				...(steering ? [WIRE.steerTurn, WIRE.steerUnsent] : []),
				...(retryTurns ? [WIRE.retryTurn] : []),
				...(sessionChoice ? [WIRE.sessionChoice] : []),
				...(aiCredentials ? [WIRE.aiCredentials] : []),
				...(aiCredentials && aiCatalog ? [WIRE.aiCatalog] : []),
				...(aiCredentials && aiCatalog && catalogLaunches ? [WIRE.catalogLaunches] : []),
				...(aiCredentials && accountIds ? [WIRE.accountIds] : []),
				...(aiCredentials && turnLaunches ? [WIRE.turnLaunches] : []),
			].join(", "),
		},
		protocols: [WIRE.subprotocol],
	});
}

const bytes = (value: unknown) => new TextEncoder().encode(JSON.stringify(value)).byteLength;

function decodedBytes(data: string): number {
	let clean = data.replace(/\s+/g, "").replace(/={1,2}$/, "");
	return Math.max(1, Math.floor(clean.length * 3 / 4));
}

type ImageAt = { index: number; data: string; mimeType: unknown };

/** A tool result's content blocks and how to put changed ones back into its message. */
function imageBlocks(message: ClientMessageOf<"part">) {
	let { part } = message;
	if (part.type !== "tool-result") return undefined;
	let asText = typeof part.result === "string";
	let result: unknown = part.result;
	if (typeof result === "string") {
		try {
			result = JSON.parse(result);
		} catch {
			return undefined;
		}
	}
	let content = (result as { content?: unknown } | null)?.content;
	if (!result || typeof result !== "object" || !Array.isArray(content)) return undefined;
	let blocks: unknown[] = [...content];
	let images: ImageAt[] = blocks.flatMap((block, index) => {
		let { type, data, mimeType } = (block ?? {}) as Record<string, unknown>;
		return type === "image" && typeof data === "string" ? [{ index, data, mimeType }] : [];
	}).sort((a, b) => b.data.length - a.data.length || b.index - a.index);
	let rebuild = (next: unknown[]): ClientMessageOf<"part"> => {
		let sent = { ...result as object, content: next };
		return {
			...message,
			part: { ...part, result: asText ? JSON.stringify(sent) : sent } as typeof part,
		};
	};
	return { blocks, images, rebuild };
}

/** Whether a part over a frame would fit once its images were made smaller or left out. */
function fitsWithoutImages(message: ClientMessageOf<"part">): boolean {
	if (bytes(message) <= WIRE.maxMessageBytes) return true;
	let found = imageBlocks(message);
	if (!found?.images.length) return false;
	let stripped = found.blocks.map(block =>
		found.images.some(image => found.blocks[image.index] === block)
			? { ...block as object, data: "", tooLarge: Number.MAX_SAFE_INTEGER }
			: block
	);
	return bytes(found.rebuild(stripped)) <= WIRE.maxMessageBytes;
}

/** The image made small enough to be `budget` bytes, where this runtime can decode it (Bun). */
async function smaller(
	data: string,
	mimeType: unknown,
	budget: number,
): Promise<{ data: string; mimeType: string } | undefined> {
	let Image = (globalThis as { Bun?: { Image?: typeof Bun.Image } }).Bun?.Image;
	if (!Image || budget <= 0) return undefined;
	let jpeg = mimeType === "image/jpeg";
	try {
		let bytes = new Uint8Array(Buffer.from(data, "base64"));
		let { width, height } = await new Image(bytes).metadata();
		for (
			let side = Math.min(Math.max(width, height), 4096);
			side >= 128;
			side = Math.floor(side * 0.75)
		) {
			let resized = new Image(bytes, { maxPixels: 268_402_689 }).resize(side, side, {
				fit: "inside",
				withoutEnlargement: true,
			});
			let out = await (jpeg ? resized.jpeg({ quality: 80 }) : resized.webp({ quality: 80 }))
				.bytes();
			if (out.byteLength <= budget) {
				return {
					data: Buffer.from(out).toString("base64"),
					mimeType: jpeg ? "image/jpeg" : "image/webp",
				};
			}
		}
	} catch {}
	return undefined;
}

/**
 * A tool result that fits one frame. An image too large for it is sent as a smaller copy of
 * itself (Chat stores and shows that copy), and only where none can be made is its data left out
 * and `tooLarge` said instead, largest first.
 */
export async function fitImages(
	message: ClientMessageOf<"part">,
): Promise<ClientMessageOf<"part">> {
	if (bytes(message) <= WIRE.maxMessageBytes) return message;
	let found = imageBlocks(message);
	if (!found) return message;
	let { blocks, images, rebuild } = found;
	for (let { index, data, mimeType } of images) {
		let without = rebuild(
			blocks.map((block, at) => at === index ? { ...block as object, data: "" } : block),
		);
		// What is left of the frame, less the encoding's own overhead, in decoded bytes.
		let budget = Math.floor((WIRE.maxMessageBytes - bytes(without) - 1024) * 3 / 4);
		let copy = await smaller(data, mimeType, budget);
		blocks[index] = copy
			? { ...blocks[index] as object, ...copy }
			: { ...blocks[index] as object, data: "", tooLarge: decodedBytes(data) };
		let fitted = rebuild(blocks);
		if (bytes(fitted) <= WIRE.maxMessageBytes) return fitted;
	}
	return message;
}

const LINK_CLOSED = "The agent connection closed.";

/** The message as one frame and its bytes, or an error when it is larger than one may be. */
function encode(message: ClientMessage): { text: string; size: number } {
	let text = JSON.stringify(message);
	let size = new TextEncoder().encode(text).byteLength;
	if (size > WIRE.maxMessageBytes) {
		throw new Error("The message exceeds the agent connection's size limit.");
	}
	return { text, size };
}

/**
 * The most a turn keeps of its frames for a process that may take it over, in bytes of their JSON.
 * A turn past it can no longer be handed over: it ends with its link, as before the feature.
 */
const MAX_KEPT_BYTES = 32 * 1024 * 1024;

/** A message of a turn: each carries `seq` on a link that accepted `turn-handover`. */
type TurnFrame = ClientMessageOf<"tools" | "part" | "host-tool-call" | "turn-end">;

/** One link: how it sends, and the turns it runs. */
type Link = {
	send(message: ClientMessage): boolean;
	/** Sends a frame `encode` made; false when the link is no longer open. */
	sendText(text: string): boolean;
	turns: Map<string, TurnState>;
};

/**
 * With `turn-handover`: the number of a turn's last frame, and every frame after the latest
 * cursor a server gave, which the process that takes the turn over may need again, with their
 * bytes. `kept` is gone once those passed `MAX_KEPT_BYTES`.
 */
type Frames = {
	seq: number;
	kept?: Array<{ seq: number; text: string; size: number }>;
	size: number;
};

type TurnState = {
	key: string;
	session: string;
	turn: string;
	controller: AbortController;
	ended: boolean;
	calls: Map<string, (result: HostToolResult) => void>;
	/** A part being made to fit a frame, which what the turn sends next waits for. */
	outbox?: Promise<unknown>;
	/** The link its frames go to: the next one's once that link takes a handed-over turn back. */
	link: Link;
	frames?: Frames;
	/**
	 * With `turn-reattach`, the time its `turn` gave: a close with no handover hands the turn over
	 * at the server's last `turn-applied` cursor, for this long. Gone once its kept frames pass the
	 * cap, the server ends it, or a link without the feature takes it back.
	 */
	armed?: number;
	/** From a `turn-handover` until the `resumed` that lists or leaves out the turn. */
	handover?: {
		withinMs: number;
		/** Started as the link closes: gives the turn up unless a later link took it back. */
		timer?: ReturnType<typeof setTimeout>;
		/** No process took the turn back in time, or the one asked did not list it. */
		abandoned?: true;
	};
};

/**
 * Sends one of a turn's frames. With `turn-handover` each is numbered and kept for a process that
 * may take the turn over, and held back from the server once it handed the turn over. False when
 * nothing was sent.
 */
function sendFrame(state: TurnState, message: TurnFrame): boolean {
	let frames = state.frames;
	if (!frames) return state.link.send(message);
	let seq = frames.seq + 1;
	let { text, size } = encode({ ...message, seq });
	frames.seq = seq;
	if (frames.kept) {
		frames.kept.push({ seq, text, size });
		frames.size += size;
		if (frames.size > MAX_KEPT_BYTES) {
			// Past the cap it ends with its link as before the feature: at once if that has closed.
			frames.kept = undefined;
			state.armed = undefined;
			if (state.handover?.timer) {
				settleCalls(state, LINK_CLOSED);
				abandon(state);
			} else state.handover = undefined;
		}
	}
	return !state.handover && state.link.sendText(text);
}

/** Keeps only the frames after `after`, which a server has not applied, and counts their bytes. */
function keepAfter(frames: Frames, after: number): Array<{ text: string }> {
	let kept = frames.kept!.filter(frame => frame.seq > after);
	frames.kept = kept;
	frames.size = kept.reduce((sum, frame) => sum + frame.size, 0);
	return kept;
}

function forget(state: TurnState): void {
	if (state.link.turns.get(state.key) === state) state.link.turns.delete(state.key);
}

/** Ends a turn at the server's word: it is no longer handed over, and an ended one is forgotten. */
function stop(state: TurnState): void {
	state.handover = undefined;
	state.armed = undefined;
	state.controller.abort();
	if (state.ended) forget(state);
}

/** Gives up a handed-over turn no process took back: it is aborted, and sends nothing more. */
function abandon(state: TurnState): void {
	if (!state.handover || state.handover.abandoned) return;
	clearTimeout(state.handover.timer);
	state.handover.abandoned = true;
	// Nothing takes its frames now, however long a caller keeps the resumption that holds it.
	if (state.frames) {
		state.frames.kept = undefined;
		state.frames.size = 0;
	}
	state.controller.abort();
}

function hostFailure(message: string): HostToolResult {
	return { output: { error: message }, isError: true };
}

/** Settles each question as cancelled: the link that held it is gone and nothing will answer it. */
function cancelAsks(held: Iterable<[string, PendingAsk]>): void {
	for (let [request, ask] of held) {
		ask.settle({ type: "input-result", request, status: "cancelled", message: LINK_CLOSED });
	}
}

/** Text cut to the wire's limit for `message` and error fields. */
function note(text: string): string {
	return text.length > WIRE.maxNoteLength ? text.slice(0, WIRE.maxNoteLength) : text;
}

/** Whether a handler refused a session because it is still open on another machine. */
/** Whether a refused start says the session is held elsewhere: only to a server that takes it. */
function held(error: unknown, features: readonly string[]): boolean {
	return features.includes(WIRE.portableIdle)
		&& (error as { code?: unknown } | undefined)?.code === "session-held";
}

function reason(error: unknown): string {
	return note(error instanceof Error ? error.message : String(error));
}

function settleCalls(turn: TurnState, message: string): void {
	for (let resolve of turn.calls.values()) resolve(hostFailure(message));
	turn.calls.clear();
}

/** Attaches to one document as its Planner and serves the server's requests. */
export function connectAgent(options: AgentOptions): Promise<AgentClient> {
	let resumable = options.resumable !== false || options.resume !== undefined;
	let sessionForks = options.sessionForks ?? options.handlers.fork !== undefined;
	let socket = linkSocket(
		agentUrl(options.url),
		options.token,
		resumable,
		options.capabilities !== undefined,
		options.attachments === true,
		sessionForks,
		options.handlers.steer !== undefined,
		options.retryTurns === true,
		options.sessionChoice === true,
		options.handlers.ai !== undefined,
		options.handlers.aiCatalog !== undefined,
		options.catalogLaunches === true,
		options.accountIds === true,
		options.turnLaunches !== false,
	);
	let asks = new Map<string, PendingAsk>();
	let sessions = new Set<string>();
	let closing = Promise.withResolvers<LinkClosed>();
	let resumption = Promise.withResolvers<Resumption | undefined>();
	let attaching = Promise.withResolvers<AgentClient>();
	let attached = false;
	/** Whether the client is attached for good: `attached`, or `resumed` when it resumes. */
	let ready = false;
	/** Whether this link ended by choice or by the server's decision, so there is nothing to resume. */
	let ended = false;
	/** What the server said, just before closing, about when it expects to be back. */
	let restartWithin: number | undefined;
	/** The handed-over turns this link's `resume` named, which its `resumed` takes back or not. */
	let naming: TurnState[] = [];
	let link: Link = {
		send: message => link.sendText(encode(message).text),
		sendText(text) {
			if (socket.readyState !== WebSocket.OPEN) return false;
			socket.send(text);
			return true;
		},
		turns: new Map(),
	};
	let { turns, send } = link;

	function runTurn(message: ServerMessageOf<"turn">): void {
		let key = `${message.session}/${message.turn}`;
		// The server starts a session's next turn only once it has the last one's end, so the frames
		// an ended turn kept for a handover are no longer needed.
		for (let state of turns.values()) {
			if (state.ended && state.session === message.session) forget(state);
		}
		let state: TurnState = {
			key,
			session: message.session,
			turn: message.turn,
			controller: new AbortController(),
			ended: false,
			calls: new Map(),
			link,
			...(features.includes(WIRE.turnHandover) ? { frames: { seq: 0, kept: [], size: 0 } } : {}),
			...(features.includes(WIRE.turnReattach) && Number.isSafeInteger(message.reattachWithinMs)
					&& message.reattachWithinMs! >= 1
				? { armed: Math.min(message.reattachWithinMs!, WIRE.maxTurnReattachMs) }
				: {}),
		};
		turns.set(key, state);
		state.controller.signal.addEventListener(
			"abort",
			() => settleCalls(state, "The turn was aborted."),
			{ once: true },
		);
		let calls = 0;
		let context: TurnContext = {
			message,
			signal: state.controller.signal,
			emit: part => {
				if (state.ended) return;
				let made: ClientMessageOf<"part"> = {
					type: "part",
					session: message.session,
					turn: message.turn,
					part: part.type === "error" ? { ...part, error: note(part.error) } : part,
				};
				if (!state.outbox && !fitsWithoutImages(made)) {
					// Too large even without its images: it fails here, as it always has.
					sendFrame(state, made);
					return;
				}
				if (!state.outbox && bytes(made) <= WIRE.maxMessageBytes) {
					sendFrame(state, made);
					return;
				}
				// Made smaller off this call, so the parts after it wait their turn behind it.
				let outbox: Promise<unknown> = (state.outbox ?? Promise.resolve())
					.then(() => fitImages(made))
					.then(fitted => sendFrame(state, fitted))
					.catch(() => {})
					.finally(() => {
						if (state.outbox === outbox) state.outbox = undefined;
					});
				state.outbox = outbox;
			},
			offerTools: names =>
				sendFrame(state, {
					type: "tools",
					session: message.session,
					turn: message.turn,
					names,
				}),
			callHostTool: (toolName, input) => {
				if (state.ended || state.controller.signal.aborted) {
					return Promise.resolve(hostFailure("The turn has ended."));
				}
				if (state.outbox) {
					return state.outbox.then(() => context.callHostTool(toolName, input));
				}
				let toolCallId = `host-${++calls}-${crypto.randomUUID()}`;
				let result = Promise.withResolvers<HostToolResult>();
				state.calls.set(toolCallId, result.resolve);
				let sent: boolean;
				try {
					sent = sendFrame(state, {
						type: "host-tool-call",
						session: message.session,
						turn: message.turn,
						toolCallId,
						toolName,
						input: JSON.stringify(input ?? {}),
					});
				} catch (error) {
					state.calls.delete(toolCallId);
					return Promise.reject(error);
				}
				// A handed-over turn keeps the call for the process that takes the turn back, and so does
				// an armed one whose link is closing: its frame is kept, and the close hands it over.
				if (!sent && !state.handover && !(state.armed !== undefined && state.frames?.kept)) {
					state.calls.delete(toolCallId);
					return Promise.resolve(hostFailure(LINK_CLOSED));
				}
				return result.promise;
			},
			end: (status, text) => {
				if (state.ended) return;
				state.ended = true;
				// A turn with frames to give a process that takes it over keeps them until the server can
				// no longer hand it over.
				if (!state.frames) forget(state);
				settleCalls(state, "The turn has ended.");
				let finish = () =>
					sendFrame(state, {
						type: "turn-end",
						session: message.session,
						turn: message.turn,
						status,
						...(text === undefined ? {} : { message: note(text) }),
					});
				if (state.outbox) void state.outbox.then(finish).catch(() => {});
				else finish();
			},
		};
		Promise.resolve()
			.then(() => options.handlers.turn(context))
			.then(
				() => context.end(state.controller.signal.aborted ? "aborted" : "finished"),
				error => context.end("failed", reason(error)),
			);
	}

	/**
	 * What the resumption this link was given holds ends: its questions are cancelled and its
	 * handed-over turns given up.
	 */
	function endResumption(): void {
		cancelAsks(options.resume?.asks ?? []);
		for (let state of options.resume?.turns.values() ?? []) abandon(state);
	}

	/**
	 * The server refused or failed the link before it was ready. What a resumption holds ends with
	 * it, except when the refusal says Chopin could not decide (`retry`): the same resumption can
	 * succeed later, so its questions stay pending and its turns run on for the caller to try again.
	 */
	function failAttach(retry: boolean, error: Error): void {
		ended = true;
		if (!ready && !retry) endResumption();
		attaching.reject(error);
	}

	async function serve(message: ServerMessage): Promise<void> {
		switch (message.type) {
			case "start":
				try {
					await options.handlers.start?.(message);
					sessions.add(message.session);
					send({ type: "started", session: message.session });
				} catch (error) {
					send({
						type: "start-failed",
						session: message.session,
						message: reason(error),
						...(held(error, features) ? { code: "session-held" as const } : {}),
					});
				}
				return;
			case "fork":
				try {
					if (!options.handlers.fork) {
						throw new Error("This Planner does not support session forks.");
					}
					await options.handlers.fork(message);
					sessions.add(message.session);
					send({ type: "started", session: message.session });
				} catch (error) {
					send({
						type: "start-failed",
						session: message.session,
						message: reason(error),
						...(held(error, features) ? { code: "session-held" as const } : {}),
					});
				}
				return;
			case "turn":
				return runTurn(message);
			case "abort": {
				let state = turns.get(`${message.session}/${message.turn}`);
				if (state) stop(state);
				return;
			}
			case "turn-handover": {
				// The server applied the turn through `after` and takes nothing more of it: the rest is
				// kept for the process that takes it back, unless the turn already passed the cap.
				let state = turns.get(`${message.session}/${message.turn}`);
				if (!state?.frames?.kept) return;
				keepAfter(state.frames, message.after);
				state.handover = { withinMs: message.withinMs };
				return;
			}
			case "turn-applied": {
				// Storage has the armed turn through `after`: a process that takes it over needs only
				// what follows, and one that ended needs nothing more once storage has its last frame. A
				// cursor past the last frame sent, or for a turn not armed, counts for nothing.
				let state = turns.get(`${message.session}/${message.turn}`);
				if (
					state?.armed !== undefined && state.frames?.kept && !state.handover
					&& Number.isSafeInteger(message.after) && message.after <= state.frames.seq
				) {
					keepAfter(state.frames, message.after);
					if (state.ended && message.after === state.frames.seq) forget(state);
				}
				return;
			}
			case "steer": {
				let running = turns.get(`${message.session}/${message.turn}`);
				if (
					!options.handlers.steer || !running || running.ended
					|| running.controller.signal.aborted
				) {
					// Nothing of it reached the turn, and a server that takes `steer-unsent` hears so.
					send({
						type: "control-result",
						request: message.request,
						ok: false,
						message: "The turn has ended.",
						...(features.includes(WIRE.steerUnsent) ? { unsent: true as const } : {}),
					});
					return;
				}
				try {
					await options.handlers.steer(message);
					send({ type: "control-result", request: message.request, ok: true });
				} catch (error) {
					// The handler had it: how much of it the turn read is unknown.
					send({
						type: "control-result",
						request: message.request,
						ok: false,
						message: reason(error),
					});
				}
				return;
			}
			case "ai":
				if (!sessions.has(message.session)) return;
				try {
					await options.handlers.ai?.(message);
				} catch (error) {
					console.error("[agent] the session's AI grants could not be applied:", reason(error));
				}
				return;
			case "ai-catalog":
				try {
					await options.handlers.aiCatalog?.(message);
				} catch (error) {
					console.error("[agent] the link's catalog grants could not be applied:", reason(error));
				}
				return;
			case "host-tool-result": {
				let calls = turns.get(`${message.session}/${message.turn}`)?.calls;
				calls?.get(message.toolCallId)?.({
					output: message.output,
					isError: message.isError ?? false,
				});
				calls?.delete(message.toolCallId);
				return;
			}
			case "input-result":
				asks.get(message.request)?.settle(message);
				asks.delete(message.request);
				// Settled now or before: either way Chopin may stop keeping the result for this client.
				if (features.includes(WIRE.resumableSessions)) {
					send({ type: "input-received", request: message.request });
				}
				return;
			case "restarting":
				restartWithin = message.reconnectWithinMs;
				return;
			case "destroy":
				sessions.delete(message.session);
				for (let turn of turns.values()) {
					if (turn.session === message.session) stop(turn);
				}
				options.handlers.destroy?.(message);
				return;
			case "refused":
				return failAttach(
					message.retry === true,
					new AgentRefused(message.code, message.message, message.retry === true),
				);
			case "error":
				return failAttach(false, new Error(message.message));
			case "resumed": {
				// What the server gave back resumes here; what it did not give back has ended there.
				let held = options.resume;
				let returned = new Set(message.sessions.map(item => item.session));
				for (let { session, requests } of message.sessions) {
					sessions.add(session);
					for (let request of requests) {
						let ask = held?.asks.get(request);
						if (!ask) continue;
						ask.route = link;
						asks.set(request, ask);
						// Withdrawn while this link was being resumed, so its first cancel went nowhere.
						if (ask.withdrawn) send({ type: "input-cancel", request });
					}
				}
				cancelAsks([...held?.asks ?? []].filter(([request]) => !asks.has(request)));
				let cursors = new Map(
					(message.turns ?? []).map(item => [`${item.session}/${item.turn}`, item.after]),
				);
				for (let state of naming) {
					let after = cursors.get(state.key);
					if (after === undefined) abandon(state);
					else if (state.handover?.abandoned) {
						// Given up after this link named it: it ends where this process's cursor is.
						send({
							type: "turn-end",
							session: state.session,
							turn: state.turn,
							status: "aborted",
							seq: after + 1,
						});
					} else {
						// Taken back: every frame after the server's cursor again, in order, then live.
						clearTimeout(state.handover?.timer);
						state.handover = undefined;
						if (!features.includes(WIRE.turnReattach)) state.armed = undefined;
						state.link = link;
						turns.set(state.key, state);
						for (let frame of keepAfter(state.frames!, after)) link.sendText(frame.text);
					}
				}
				for (let session of held?.sessions ?? []) {
					if (!returned.has(session)) options.handlers.destroy?.({ type: "destroy", session });
				}
				ready = true;
				attaching.resolve(client);
				return;
			}
			case "attached":
				return;
		}
	}

	let attachedDocument: ServerMessageOf<"attached">["document"] | undefined;
	let features: readonly string[] = [];
	let client: AgentClient = {
		get document() {
			return attachedDocument!;
		},
		ask(session, input, inputOptions = {}) {
			let request = crypto.randomUUID();
			let { signal, ...placed } = inputOptions;
			let withdrawn = (text: string) =>
				Promise.resolve<ServerMessageOf<"input-result">>({
					type: "input-result",
					request,
					status: "cancelled",
					message: text,
				});
			if (signal?.aborted) return withdrawn("The question was withdrawn before it was asked.");
			let answered = Promise.withResolvers<ServerMessageOf<"input-result">>();
			let pending: PendingAsk = { session, settle: answered.resolve, route: link };
			asks.set(request, pending);
			let sent: boolean;
			try {
				sent = send({ type: "input-request", request, session, ...placed, input });
			} catch (error) {
				asks.delete(request);
				return Promise.reject(error);
			}
			if (!sent) {
				asks.delete(request);
				return withdrawn(LINK_CLOSED);
			}
			let cancel = () => {
				pending.withdrawn = true;
				// A link that is down cannot carry the cancellation: the ask ends here, and the next
				// link does not name it, which withdraws it in Chopin as a cancellation would.
				if (!pending.route.send({ type: "input-cancel", request })) {
					pending.settle({
						type: "input-result",
						request,
						status: "cancelled",
						message: "The question was withdrawn while the connection was down.",
					});
				}
			};
			signal?.addEventListener("abort", cancel, { once: true });
			return answered.promise.finally(() => signal?.removeEventListener("abort", cancel));
		},
		get features() {
			return features;
		},
		resumption: resumption.promise,
		report(catalog, catalogLaunch) {
			if (!features.includes(WIRE.capabilityCatalog)) return false;
			let named = catalogLaunch !== undefined && features.includes(WIRE.catalogLaunches);
			return send({ type: "capabilities", catalog, ...(named ? { catalogLaunch } : {}) });
		},
		send,
		detach() {
			ended = true;
			send({ type: "detach" });
			return closing.promise;
		},
		closed: closing.promise,
	};
	socket.addEventListener("open", () => {
		send({
			type: "attach",
			version: options.version ?? WIRE.version,
			document: options.document,
			...(options.checkout ? { checkout: options.checkout } : {}),
		});
	});
	let released = false;
	function release(reported: LinkClosed): void {
		if (released) return;
		released = true;
		let resuming = resumable && attached && !ended && features.includes(WIRE.resumableSessions);
		let handed = new Map<string, TurnState>();
		/** The longest an armed turn waits for a process to take it back. */
		let armedWithin: number | undefined;
		for (let turn of turns.values()) {
			// Closed with no handover, as when the server was killed: an armed turn is handed over at
			// the server's last `turn-applied` cursor, its kept frames being every one after it.
			if (resuming && !turn.handover && turn.armed !== undefined && turn.frames?.kept) {
				turn.handover = { withinMs: turn.armed };
				armedWithin = Math.max(armedWithin ?? 0, turn.armed);
			}
			if (resuming && turn.handover) {
				// It runs on, its calls open, for the process that takes it back in time.
				handed.set(turn.key, turn);
				turn.handover.timer ??= setTimeout(() => abandon(turn), turn.handover.withinMs);
				continue;
			}
			settleCalls(turn, LINK_CLOSED);
			turn.controller.abort();
		}
		turns.clear();
		let closed = restartWithin === undefined && armedWithin === undefined
			? reported
			: { ...reported, reconnectWithinMs: Math.max(restartWithin ?? 0, armedWithin ?? 0) };
		if (resuming) {
			// Unexpected: the questions stay pending for the next link to carry on. One withdrawn
			// meanwhile ended with its caller's wait; the next link just does not name it.
			cancelAsks([...asks].filter(([, ask]) => ask.withdrawn));
			resumption.resolve({ sessions: new Set(sessions), asks: new Map(asks), turns: handed });
		} else {
			cancelAsks(asks);
			resumption.resolve(undefined);
		}
		asks = new Map();
		attaching.reject(
			new Error(`The agent connection closed before attaching (${closed.code} ${closed.reason}).`),
		);
		closing.resolve(closed);
	}
	socket.addEventListener("message", event => {
		if (released) return;
		let message = serverMessage(event.data);
		if (!message) {
			let closed = { code: WIRE.malformedClose, reason: "malformed-message" };
			// A link that sends what cannot be read ends for good, whatever it kept.
			ended = true;
			if (!ready) endResumption();
			socket.close(closed.code, closed.reason);
			release(closed);
			return;
		}
		if (!attached) {
			if (message.type === "attached") {
				attached = true;
				attachedDocument = message.document;
				features = message.features ?? [];
				if (features.includes(WIRE.resumableSessions)) {
					// The first message of a resumable link: what this client still holds.
					let held = options.resume;
					let requests = new Map<string, string[]>();
					for (let [request, ask] of held?.asks ?? []) {
						if (ask.withdrawn) continue;
						requests.set(ask.session, [...requests.get(ask.session) ?? [], request]);
					}
					// A server that cannot take a turn back (one rolled back) has it given up here.
					for (let state of held?.turns.values() ?? []) {
						if (!state.handover || state.handover.abandoned) continue;
						if (features.includes(WIRE.turnHandover)) naming.push(state);
						else abandon(state);
					}
					send({
						type: "resume",
						sessions: [...held?.sessions ?? []].map(session => ({
							session,
							requests: requests.get(session) ?? [],
						})),
						...(naming.length > 0
							? { turns: naming.map(({ session, turn }) => ({ session, turn })) }
							: {}),
					});
				} else {
					endResumption();
					ready = true;
					attaching.resolve(client);
				}
				// After the `resume`, which must be a resumable link's first message.
				if (options.capabilities) client.report(options.capabilities);
				if (features.includes(WIRE.aiCatalog)) send({ type: "ai-catalog" });
			} else if (message.type === "refused") {
				failAttach(
					message.retry === true,
					new AgentRefused(message.code, message.message, message.retry === true),
				);
			}
			return;
		}
		void serve(message);
	});
	socket.addEventListener("close", event => release({ code: event.code, reason: event.reason }));
	return attaching.promise;
}
