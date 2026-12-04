/**
 * `/api/v1/agent`: where a client attaches as a document's Planner.
 *
 * The upgrade must offer the `chopin.agent.v1` WebSocket subprotocol, which the
 * server echoes; any other request is refused with 426 before anything else is
 * checked. The bearer is a GitHub token checked as hosted MCP checks it, before
 * the socket upgrades. The `attach` that follows names a document whose
 * repository its account can push to or administer, and makes that account the
 * document's Planner owner. Nothing is posted to the document by attaching or
 * refusing.
 *
 * The bearer may instead be a paired machine's Planner credential, which
 * attaches only the document it was issued for, with the machine's own GitHub
 * token and no browser sign-in (see `machine-planners.ts`).
 */

import {
	AGENT_FEATURES,
	AGENT_FEATURES_HEADER,
	AGENT_SUBPROTOCOL,
	LINK_CLOSE,
} from "@chopin/agent-link";

import { GUEST_PLANNER_OUTDATED } from "../../ai/payer";
import { AdmissionDenied } from "../../auth/admission";
import { ownOrigin } from "../../auth/config";
import { documentUrl } from "../../channels/document-url";
import { GitHubError } from "../../github/client";
import {
	DEFAULT_LINK_MAX_SILENCE_MS,
	DEFAULT_LINK_PING_MS,
	DEFAULT_LINK_TIMEOUT_MS,
} from "../../config";
import { MachineError } from "../../auth/machines";
import { locateDocument } from "../../mcp/hosted";
import { forbiddenMessage } from "./attachments";
import { AgentLink } from "./link";
import { machineUser } from "../../storage/model";
import { MachinePlanners } from "./machine-planners";

import type { CapabilityCatalog } from "@chopin/agent-link";
import type { ServerWebSocket } from "bun";
import type { HostedAuth } from "../../auth/routes";
import type { HostedCaller } from "../../mcp/hosted";
import type { PlannerAttachments } from "./attachments";
import type {
	AttachOutcome,
	LinkAi,
	LinkOptions,
	LinkSocket,
	PlannerSaving,
	PlannerTurnId,
	TurnStart,
} from "./link";
import type { MachineGrant } from "./machine-planners";

export type AgentAuth = Pick<HostedAuth, "admission" | "config" | "github" | "storage">;

function writable(repository: { permissions: { push: boolean; admin: boolean } }): boolean {
	return repository.permissions.push || repository.permissions.admin;
}

export type AgentSocketData = {
	agentLink: true;
	sidebar?: undefined;
	caller: HostedCaller;
	/** Set when the bearer was a paired machine's Planner credential rather than a GitHub token. */
	machine?: MachineGrant & { planners: MachinePlanners };
	/** The features the upgrade asked for that this server supports; absent when it asked for none. */
	features?: string[];
	link?: AgentLink;
	/** The link's liveness: any frame from the client is `heard`; `stop` ends its pings. */
	alive?: { heard(): void; stop(): void };
};

/**
 * AI launches for the people a link's sessions run for: each session's for the person who caused
 * the turn it runs, whoever's machine runs it; the link's catalog launch for the attached account,
 * which for a paired machine's Planner credential is the machine's owner. All are on that machine.
 * `accounts` asks for each provider's `account` in the grants, and is set only for a client that
 * offered `account-ids`.
 */
export type AgentAi = {
	/** Prepares a launch of `userId`'s accounts owned by the session `sessionId` (see `LinkAi.launch`). */
	launch(
		input: {
			userId: string;
			machineId?: string;
			machineTokenHash?: Uint8Array;
			channelId: string;
			sessionId: string;
			accounts?: true;
		},
	): ReturnType<LinkAi["launch"]>;
	/** Prepares a catalog launch owned by the link `linkId` (see `LinkAi.catalog`). */
	catalog?(
		input: {
			userId: string;
			machineId?: string;
			machineTokenHash?: Uint8Array;
			channelId: string;
			linkId: string;
			accounts?: true;
		},
	): ReturnType<LinkAi["launch"]>;
	end(launchId: string): void;
	/** Calls `listener` with a person's id whenever what a launch for them may be given changes. */
	onChanged(listener: (userId: string) => void): () => void;
	/**
	 * Calls `listener` with a catalog launch, and the person it is for, each time a request on it is
	 * refused as `account-changed` (see `LinkAi.stale`).
	 */
	onStaleCatalog?(listener: (launch: { launchId: string; userId: string }) => void): () => void;
	/** Hears that a session holds a launch now, or no longer does (see `LinkAi.held`). */
	held?(launchId: string, holding: boolean): void;
	/** The opaque id a person's grants name them by (see `LinkAi.person`). */
	person?(userId: string): string;
};

export type AgentHooks = {
	/** One Planner per document, and its ownership. */
	attachments: PlannerAttachments;
	/** A document being deleted cannot be attached. */
	unavailable?: (channelId: string) => boolean;
	/**
	 * Why a document's attached Planner doesn't start turn `turn` now (its pool runner closes);
	 * nothing when it may (`LinkOptions.turnHeld`).
	 */
	turnHeld?: (channelId: string, start: TurnStart) => Promise<string | undefined>;
	/**
	 * A document's attached Planner's client said whether its last turn, `turn`, is saved
	 * (`LinkOptions.flushed`).
	 */
	flushed?: (channelId: string, turn: PlannerTurnId, flushed: boolean) => void;
	/**
	 * A document's attached Planner's client said whether the files of a background job's turn are
	 * saved (`LinkOptions.jobFlushed`).
	 */
	jobFlushed?: (channelId: string, session: string, turn: string, flushed: boolean) => void;
	/**
	 * What the server recorded of what a document's Planner ran on `machineId`, which a link
	 * attaching from that machine takes as what it ran (`AttachOutcome.saving`).
	 */
	saving?: (channelId: string, machineId: string) => Promise<PlannerSaving | undefined>;
	/** Observes attached links. */
	register?: LinkOptions["register"];
	/**
	 * A document's attached client reported what it offers, which may be nothing now: `reported` is
	 * what it reported and the account it attached for.
	 */
	catalogChanged?: (
		channelId: string,
		reported: { userId: string; catalog: CapabilityCatalog | undefined },
	) => void;
	timeoutMs?: number;
	revalidateEveryMs?: number;
	/** How long before a session held on another machine is started again (`SESSION_HELD_RETRY_MS`). */
	sessionHeldRetryMs?: number;
	/** How long a `portable-idle` client has to answer a start (`RESTORE_TIMEOUT_MS`). */
	restoreTimeoutMs?: number;
	/** How often the link is sent a protocol ping. */
	pingEveryMs?: number;
	/**
	 * How long the link may send nothing, not even a pong, and read none of what the
	 * server queued for it, before it is closed as dropped.
	 */
	pongTimeoutMs?: number;
	/**
	 * How long the link may send nothing at all, however much of the server's
	 * queue drains meanwhile, before it is closed as dropped. 15 minutes by default.
	 */
	maxSilenceMs?: number;
	/** Hands a client that offered `ai-credentials` what its sessions call models with. */
	ai?: AgentAi;
	/** See `LinkOptions.sharedSetup`: a test's, never a deployment's. */
	sharedSetup?: true;
	/** How soon a link's catalog launch is prepared again (see `LinkOptions.aiRetryMs`). */
	aiRetryMs?: number;
};

const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i;

function refusal(status: number, text: string): Response {
	let headers = new Headers({
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	if (status === 401) headers.set("www-authenticate", "Bearer");
	return new Response(text, { status, headers });
}

function revoked(err: unknown): boolean {
	return err instanceof AdmissionDenied || err instanceof MachineError
		|| err instanceof GitHubError && err.status === 401;
}

/**
 * The headers an admitted upgrade is answered with. Bun would otherwise echo the
 * first subprotocol the client offered, whatever it is.
 */
export const AGENT_UPGRADE_HEADERS = { "sec-websocket-protocol": AGENT_SUBPROTOCOL };

/** Whether `request` offers the agent subprotocol, among any others. */
function offersSubprotocol(request: Request): boolean {
	let offered = request.headers.get("sec-websocket-protocol") ?? "";
	return offered.split(",").some(protocol => protocol.trim() === AGENT_SUBPROTOCOL);
}

const SUPPORTED_FEATURES = new Set<string>(Object.values(AGENT_FEATURES));

/**
 * The supported features the request's `Chopin-Agent-Features` header names, if it has one. A turn
 * is handed over only to a client whose sessions outlive its link, so `turn-handover` is named only
 * beside `resumable-sessions`.
 */
function requestedFeatures(request: Request): { features?: string[] } {
	let header = request.headers.get(AGENT_FEATURES_HEADER);
	if (header === null) return {};
	let named = new Set(header.split(",").map(feature => feature.trim()));
	if (!named.has(AGENT_FEATURES.resumableSessions)) named.delete(AGENT_FEATURES.turnHandover);
	return { features: [...SUPPORTED_FEATURES].filter(feature => named.has(feature)) };
}

function subprotocolRequired(): Response {
	return Response.json(
		{ code: "subprotocol-required", supported: [AGENT_SUBPROTOCOL] },
		{
			status: 426,
			headers: {
				"cache-control": "no-store",
				"x-content-type-options": "nosniff",
				upgrade: "websocket",
			},
		},
	);
}

/**
 * The caller for an upgrade request, or the HTTP refusal; nothing is upgraded on refusal.
 * A server that does not run the remote Planner answers 404 rather than its web client.
 * Upgrade an admitted request with `AGENT_UPGRADE_HEADERS`.
 */
export async function admitAgent(
	request: Request,
	auth: AgentAuth,
	enabled = true,
	planners?: MachinePlanners,
): Promise<Response | AgentSocketData> {
	if (!enabled) return refusal(404, "This Chopin does not accept agent connections.");
	if (!offersSubprotocol(request)) return subprotocolRequired();
	let origin = request.headers.get("origin");
	if (origin !== null && !ownOrigin(auth.config, origin)) {
		return refusal(403, "origin is not allowed");
	}
	let token = request.headers.get("authorization")?.match(BEARER)?.[1];
	if (!token) return refusal(401, "unauthorized");
	try {
		if (MachinePlanners.claims(token)) {
			let grant = await planners?.redeem(token);
			if (!grant) return refusal(401, "unauthorized");
			// A teammate's Planner on the machine is its requester's, never the machine owner's.
			let userId = grant.requester ?? machineUser(grant.machine);
			// A pool machine's Planner is always its requester's.
			if (userId === undefined) return refusal(401, "unauthorized");
			let user = await auth.storage.users.get(userId);
			return {
				agentLink: true,
				caller: {
					oauthToken: "",
					user: { id: userId, login: user?.login ?? "", avatarUrl: "" },
				},
				machine: { ...grant, planners: planners! },
				...requestedFeatures(request),
			};
		}
		return {
			agentLink: true,
			caller: { oauthToken: token, user: await auth.admission.user(token) },
			...requestedFeatures(request),
		};
	} catch (err) {
		if (err instanceof MachineError) return refusal(401, "unauthorized");
		if (err instanceof AdmissionDenied) return refusal(403, "forbidden");
		if (err instanceof GitHubError) {
			if (err.status === 401) return refusal(401, "unauthorized");
			if (err.status === 429 || err.status >= 500) {
				return refusal(503, "GitHub access is temporarily unavailable");
			}
		}
		console.error("[agent] admission failed:", err);
		return refusal(500, "Agent connection request failed");
	}
}

/**
 * A link for one admitted caller, attaching only documents whose repository it can write. A
 * machine's link reads GitHub with the machine's own token and attaches only its grant's document.
 */
export function agentLink(
	caller: HostedCaller,
	auth: AgentAuth,
	socket: LinkSocket,
	hooks: AgentHooks,
	machine?: AgentSocketData["machine"],
	features?: string[],
): AgentLink {
	let channelId: string | undefined;
	let link: AgentLink;
	// A machine's credential names its document: one the link names by its id or its address is read
	// without asking GitHub for the repository again (see `MachinePlanners.granted`).
	let locate = async (document: string) =>
		machine
			? await machine.planners.granted(machine, document)
				?? await machine.planners.locate(machine, document)
			: await locateDocument(auth, caller, document);
	async function attach(message: { document: string }): Promise<AttachOutcome> {
		let located = await locate(message.document);
		if (located === "forbidden") {
			return {
				ok: false,
				code: "repository-forbidden",
				message: "Your GitHub account cannot read this document's repository.",
			};
		}
		if (!located || hooks.unavailable?.(located.channel.id)) {
			return {
				ok: false,
				code: "document-unavailable",
				message: "No document matches that id or URL.",
			};
		}
		let { channel, repository } = located;
		if (machine && channel.id !== machine.channelId) {
			return {
				ok: false,
				code: "repository-forbidden",
				message: "This credential was issued for another document.",
			};
		}
		if (channel.archivedAt) {
			return { ok: false, code: "document-archived", message: "This document is archived." };
		}
		let fullName = `${repository.owner}/${repository.name}`;
		if (!writable(repository)) {
			return { ok: false, code: "repository-forbidden", message: forbiddenMessage(fullName) };
		}
		let url = new URL(await documentUrl(channel, auth.storage.channels), auth.config.origin).href;
		// A teammate's Planner runs every turn on that turn's own person's AI accounts, so a client
		// that would run them on its machine's own setup, or one person's launch, never holds it
		// (but on a test's link built to share its setup, `perPerson` false).
		if (machine?.requester !== undefined && link.perPerson && !link.turnLaunches) {
			return {
				ok: false,
				code: "unsupported-version",
				message: GUEST_PLANNER_OUTDATED,
			};
		}
		let login = machine ? await machine.planners.login(machine) : undefined;
		let granted = await hooks.attachments.attach({
			channelId: channel.id,
			repository: { id: repository.id, owner: repository.owner, name: repository.name },
			user: { id: caller.user.id, login: caller.user.login },
			...(login
				? { login, machine: machine!.machine.label, machineId: machine!.machine.id }
				: {}),
		}, link);
		if (!granted.ok) return granted;
		let document = { id: channel.id, title: channel.title, repository: fullName, url };
		let recorded = machine ? await hooks.saving?.(channel.id, machine.machine.id) : undefined;
		let saving = recorded ? { saving: recorded } : {};
		if (granted.takeover) {
			let { takeover } = granted;
			return {
				ok: true,
				document,
				...saving,
				takeover: async names => {
					let taken = await takeover(names);
					if (!taken.ok) return taken;
					channelId = channel.id;
					return {
						ok: true,
						document,
						detach: taken.detach,
						claim: taken.claim,
						lapse: taken.lapse,
					};
				},
			};
		}
		channelId = channel.id;
		return {
			ok: true,
			document,
			...saving,
			detach: granted.detach,
			claim: granted.claim,
			lapse: granted.lapse,
		};
	}
	async function revalidate(): Promise<boolean> {
		if (!channelId) return false;
		try {
			if (machine) await machine.planners.current(machine);
			else await auth.admission.user(caller.oauthToken);
			let located = await locate(channelId);
			return typeof located === "object" && located.channel.id === channelId
				&& writable(located.repository)
				&& !located.channel.archivedAt && !hooks.unavailable?.(channelId)
				&& await hooks.attachments.verify(channelId, link);
		} catch (err) {
			if (revoked(err)) return false;
			throw err;
		}
	}
	let ai = hooks.ai;
	let userId = caller.user.id;
	let machineId = machine?.machine.id;
	// Who the catalog launch is for, the machine every launch is on, and whether their grants name
	// each provider's account. A session's launch is for the person who caused its turn instead.
	let launchedFor = {
		userId,
		...(machine
			? { machineId: machine.machine.id, machineTokenHash: machine.machine.tokenHash }
			: {}),
		...(features?.includes(AGENT_FEATURES.accountIds) ? { accounts: true as const } : {}),
	};
	link = new AgentLink(socket, {
		attach,
		revalidate,
		turnHeld: async start =>
			channelId === undefined ? undefined : await hooks.turnHeld?.(channelId, start),
		flushed: (turn, flushed) => {
			if (channelId !== undefined) hooks.flushed?.(channelId, turn, flushed);
		},
		jobFlushed: (session, turn, flushed) => {
			if (channelId !== undefined) hooks.jobFlushed?.(channelId, session, turn, flushed);
		},
		...(ai
			? {
				ai: {
					launch: (channelId, sessionId, person) =>
						ai.launch({ ...launchedFor, userId: person, channelId, sessionId }),
					...(ai.catalog
						? {
							catalog: (channelId: string, linkId: string) =>
								ai.catalog!({ ...launchedFor, channelId, linkId }),
						}
						: {}),
					end: launchId => ai.end(launchId),
					watch: changed =>
						ai.onChanged(person => {
							if (person === userId) changed();
						}),
					watchFor: (watched, changed) =>
						ai.onChanged(person => {
							if (person === watched) changed();
						}),
					...(ai.person ? { person: (person: string) => ai.person!(person) } : {}),
					...(ai.onStaleCatalog
						? {
							stale: (refused: (launchId: string) => void) =>
								ai.onStaleCatalog!(launch => {
									if (launch.userId === userId) refused(launch.launchId);
								}),
						}
						: {}),
					...(ai.held ? { held: (launchId, holding) => ai.held!(launchId, holding) } : {}),
				},
			}
			: {}),
		register: hooks.register,
		timeoutMs: hooks.timeoutMs,
		revalidateEveryMs: hooks.revalidateEveryMs,
		...(hooks.aiRetryMs === undefined ? {} : { aiRetryMs: hooks.aiRetryMs }),
		...(hooks.sessionHeldRetryMs === undefined
			? {}
			: { sessionHeldRetryMs: hooks.sessionHeldRetryMs }),
		...(hooks.restoreTimeoutMs === undefined ? {} : { restoreTimeoutMs: hooks.restoreTimeoutMs }),
		features,
		identity: { userId, ...(machineId ? { machineId } : {}) },
		...(hooks.sharedSetup ? { sharedSetup: true as const } : {}),
		catalogChanged: () => {
			if (channelId) hooks.catalogChanged?.(channelId, { userId, catalog: link.catalog });
		},
	});
	return link;
}

export function isAgentSocket(
	ws: ServerWebSocket<unknown>,
): ws is ServerWebSocket<AgentSocketData> {
	return (ws.data as { agentLink?: unknown } | undefined)?.agentLink === true;
}

/**
 * Opens the link and starts its protocol pings. The socket's `message` and
 * `pong` handlers call `alive.heard()`, and its `close` handler `alive.stop()`.
 */
export function openAgentSocket(
	ws: ServerWebSocket<AgentSocketData>,
	auth: AgentAuth,
	hooks: AgentHooks,
): void {
	let link = agentLink(
		ws.data.caller,
		auth,
		{
			send: text => void ws.send(text),
			close: (code, reason) => ws.close(code, reason),
		},
		hooks,
		ws.data.machine,
		ws.data.features,
	);
	ws.data.link = link;
	// A network that silently goes away sends no FIN or RST. Bun's server-wide
	// idle timeout is two minutes and every send resets it, so a link the server
	// keeps writing to would stay attached and its document's turns go nowhere.
	//
	// A client slow to read leaves the server's frames queued, and Bun drops
	// control frames, pings included, while that queue is over its limit; an
	// empty ping returns the same whether it was sent or dropped. So a ping goes
	// out only once the queue is empty, and a queue that shrank since it was last
	// looked at defers the close by another timeout.
	//
	// A shrinking queue does not prove the client reads it: the kernel's buffers
	// or a proxy in front of it may be what drains it. So that deferral never runs
	// past `maxSilenceMs` after the client last sent anything; a client reading a
	// long backlog must send something, such as the pongs that follow it, by then.
	let timeoutMs = hooks.pongTimeoutMs ?? DEFAULT_LINK_TIMEOUT_MS;
	let maxSilenceMs = hooks.maxSilenceMs ?? DEFAULT_LINK_MAX_SILENCE_MS;
	let heard = Date.now();
	let progressed = heard;
	let backlog = 0;
	function reading(): void {
		let previous = backlog;
		backlog = ws.getBufferedAmount();
		if (backlog < previous) progressed = Date.now();
	}
	let pinging = setInterval(() => {
		reading();
		if (backlog === 0) ws.ping();
	}, hooks.pingEveryMs ?? DEFAULT_LINK_PING_MS);
	let deadline: ReturnType<typeof setTimeout>;
	function expire(): void {
		reading();
		let due = Math.min(progressed + timeoutMs, heard + maxSilenceMs);
		let left = due - Date.now();
		if (left > 0) deadline = setTimeout(expire, left);
		else link.close(LINK_CLOSE.unresponsive, "unresponsive");
	}
	deadline = setTimeout(expire, Math.min(timeoutMs, maxSilenceMs));
	ws.data.alive = {
		heard() {
			heard = progressed = Date.now();
		},
		stop() {
			clearInterval(pinging);
			clearTimeout(deadline);
		},
	};
}
