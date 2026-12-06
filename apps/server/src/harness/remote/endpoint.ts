/**
 * `/api/v1/agent`: where a client attaches as a document's Planner.
 *
 * The upgrade must offer the `chopin.agent.v1` WebSocket subprotocol, which the
 * server echoes; any other request is refused with 426 before anything else is
 * checked. The agent link is an OAuth protected resource of its own: its bearer
 * is a token Chopin issued for `<origin>/api/v1/agent` (`chopin_at_…`), checked
 * before the socket upgrades, and a missing or ended one is answered with a
 * challenge naming its resource metadata (RFC 9728). The `attach` that follows
 * names a document whose repository its account can push to or administer, and
 * makes that account the document's Planner owner. Nothing is posted to the
 * document by attaching or refusing. A link attached with such a token rests on
 * its grant: every new session and turn, and a check every five minutes, reads
 * the grant again, and an ended grant closes the link.
 *
 * Until AGENT_GITHUB_BEARER=deny, the bearer may still be a person's GitHub
 * token, checked as hosted MCP checks it and logged as deprecated. It may also be
 * a paired machine's Planner credential, which attaches only the document it was
 * issued for, with the machine's own GitHub token and no browser sign-in (see
 * `machine-planners.ts`).
 */

import {
	AGENT_FEATURES,
	AGENT_FEATURES_HEADER,
	AGENT_SUBPROTOCOL,
	LINK_CLOSE,
} from "@chopin/agent-link";

import { GUEST_PLANNER_OUTDATED } from "../../ai/payer";
import {
	AuthorizationPending,
	PENDING_RETRY_S,
	STORAGE_RETRY_S,
	TokenCheckUnavailable,
} from "../../oauth/server";
import { ATTACH } from "../../oauth/scopes";
import { claimsAccessToken } from "../../oauth/tokens";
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
import { MachinePlanners } from "./machine-planners";

import type { CapabilityCatalog, ClientMessageOf } from "@chopin/agent-link";
import type { UnsavedThing } from "@chopin/protocol/reasons";
import type { ServerWebSocket } from "bun";
import type { HostedAuth } from "../../auth/routes";
import type { GitHubUser } from "../../github/client";
import type { HostedCaller } from "../../mcp/hosted";
import type { AttachRefusal, PlannerAttachments } from "./attachments";
import type {
	AttachOutcome,
	LinkAi,
	LinkOptions,
	LinkSocket,
	PlannerSaving,
	PlannerTurnId,
	TurnAdmission,
	TurnStart,
} from "./link";
import type { MachineGrant } from "./machine-planners";

export type AgentAuth = Pick<HostedAuth, "admission" | "config" | "github" | "storage" | "oauth">;

/** The grant a link attached with a Chopin-issued token rests on, and the login that approved it. */
export type LinkGrant = { id: string; sessionId: string };

function writable(repository: { permissions: { push: boolean; admin: boolean } }): boolean {
	return repository.permissions.push || repository.permissions.admin;
}

export type AgentSocketData = {
	agentLink: true;
	sidebar?: undefined;
	caller: HostedCaller;
	/** Set when the bearer was a paired machine's Planner credential rather than a GitHub token. */
	machine?: MachineGrant & { planners: MachinePlanners };
	/** Set when the bearer was a token Chopin issued for the agent link: the grant the link rests on. */
	grant?: LinkGrant;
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
	turnHeld?: (channelId: string, start: TurnStart) => Promise<TurnAdmission>;
	/**
	 * A document's attached Planner's client said whether its last turn, `turn`, is saved, and what
	 * it named as not saved where it isn't (`LinkOptions.flushed`).
	 */
	flushed?: (
		channelId: string,
		turn: PlannerTurnId,
		flushed: boolean,
		omitted?: UnsavedThing[],
	) => void;
	/**
	 * A document's attached Planner's client said whether the files of a background job's turn are
	 * saved (`LinkOptions.jobFlushed`).
	 */
	jobFlushed?: (channelId: string, session: string, turn: string, flushed: boolean) => void;
	snapshotStart?: (channelId: string, machineId: string) => Promise<string | undefined>;
	snapshotFlushed?: (
		channelId: string,
		machineId: string,
		chain: string,
		report: ClientMessageOf<"flushed">,
		job: boolean,
		late?: true,
	) => Promise<boolean>;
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
	/** Where links resting on a grant are kept, so an ending login rechecks them at once. */
	granted?: GrantedLinks;
	/** How long a check of a frame's grant may take (`LinkOptions.gateTimeoutMs`); tests shorten it. */
	gateTimeoutMs?: number;
	/** How long a takeover or a resume may keep frames waiting (`LinkOptions.pendingTimeoutMs`). */
	pendingTimeoutMs?: number;
};

/**
 * The links attached with a Chopin-issued token, each with the grant it rests on. A login that
 * signs out here, or a person GitHub refused here, has those links rechecked at once instead of at
 * their next five-minute check: each reads its grant again, and closes when it ended.
 */
export class GrantedLinks {
	#links = new Map<AgentLink, { grant: LinkGrant; userId: string }>();

	add(link: AgentLink, grant: LinkGrant, userId: string): void {
		this.#links.set(link, { grant, userId });
	}

	delete(link: AgentLink): void {
		this.#links.delete(link);
	}

	/**
	 * The login `sessionId` ended, or its browser signed out of it: links on a grant it approved are
	 * rechecked now, and, when the person's every grant ended with it (a refusal, admission withdrawn,
	 * or signing them out everywhere), all of `userId`'s; with no `sessionId`, only those.
	 */
	ended(sessionId: string | undefined, userId?: string): void {
		for (let [link, held] of this.#links) {
			if (held.grant.sessionId === sessionId || held.userId === userId) void link.recheck();
		}
	}
}

const BEARER = /^Bearer ([A-Za-z0-9._~+/-]+=*)$/i;

/** Only what RFC 6750 lets a challenge's quoted words hold. */
function quotable(value: string): string {
	return value.replace(/[^\x20\x21\x23-\x5b\x5d-\x7e]/g, "");
}

/**
 * The `Bearer` challenge of the agent link: in the server's realm and, where Chopin is the
 * authorization server, naming the link's own resource metadata (RFC 9728 section 5.1), its scope
 * when no token came, and why a token that came no longer works.
 */
function challenge(
	auth: Pick<AgentAuth, "config" | "oauth">,
	why?: { error: "invalid_token" | "insufficient_scope"; description: string },
): string {
	if (!auth.oauth) return "Bearer";
	let header = `Bearer realm="${quotable(auth.config.origin)}", resource_metadata="${
		quotable(auth.oauth.agent.metadata)
	}"`;
	if (!why) return `${header}, scope="${ATTACH}"`;
	let scope = why.error === "insufficient_scope" ? `, scope="${ATTACH}"` : "";
	return `${header}, error="${why.error}"${scope}, error_description="${
		quotable(why.description)
	}"`;
}

function refusal(
	status: number,
	text: string,
	authenticate?: string,
): Response {
	let headers = new Headers({
		"cache-control": "no-store",
		"x-content-type-options": "nosniff",
	});
	if (status === 401 || authenticate) headers.set("www-authenticate", authenticate ?? "Bearer");
	return new Response(text, { status, headers });
}

/** A token that names nobody here any more: 401, with why in the challenge and the body alike. */
function invalidToken(auth: Pick<AgentAuth, "config" | "oauth">, description: string): Response {
	return refusal(401, description, challenge(auth, { error: "invalid_token", description }));
}

/**
 * What a Planner credential storage holds no live one for is answered: one past its 15 minutes,
 * withdrawn, or never issued, which the holder can't tell apart and needn't. A pool runner's
 * connector writes a fresh one before each expires, for its backend to read before it reconnects.
 */
export const PLANNER_CREDENTIAL_REFUSED = "This Planner credential has expired or isn't valid any "
	+ "more. Read CHOPIN_PLANNER_TOKEN_FILE again and connect with the credential in it.";

/** How often refused Planner credentials are logged, at most. */
const CREDENTIAL_LOG_MS = 60_000;
/** For each process's Planner credentials (`MachinePlanners`), those refused since its last line. */
const credentialsRefused = new WeakMap<object, { count: number; loggedAt: number }>();
/** Whose refusals are tallied where no `MachinePlanners` redeems any. */
const NO_PLANNERS = {};

/**
 * Logs, at most once a minute of elapsed time (whatever the wall clock is set to meanwhile), how
 * many Planner credentials `planners` refused since the last line, so a backend retrying a dead one
 * every second says so without flooding the log. Neither a credential nor its digest is logged.
 */
function plannerCredentialRefused(planners: object = NO_PLANNERS): void {
	let tally = credentialsRefused.get(planners) ?? { count: 0, loggedAt: Number.NEGATIVE_INFINITY };
	credentialsRefused.set(planners, tally);
	tally.count++;
	let now = performance.now();
	if (now - tally.loggedAt < CREDENTIAL_LOG_MS) return;
	console.warn(
		`[agent] refused ${tally.count} Planner link(s) whose credential had expired or `
			+ "wasn't valid: a backend should read CHOPIN_PLANNER_TOKEN_FILE again before it reconnects",
	);
	tally.count = 0;
	tally.loggedAt = now;
}

/** When each person was last logged reaching the agent link with a GitHub token, by user id. */
const deprecationsLogged = new Map<string, number>();
const DEPRECATION_LOG_MS = 60 * 60_000;

/** Logs, at most hourly per person, that a GitHub token reached the agent link as a bearer. */
function deprecatedBearer(user: GitHubUser): void {
	let now = Date.now();
	if (now - (deprecationsLogged.get(user.id) ?? 0) < DEPRECATION_LOG_MS) return;
	deprecationsLogged.set(user.id, now);
	console.warn(
		`[agent] ${user.login} attached with a GitHub token, which is deprecated: their client should `
			+ "sign in to Chopin instead (AGENT_GITHUB_BEARER=deny refuses it)",
	);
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

/** Every feature the protocol names. */
const SUPPORTED_FEATURES = new Set<string>(Object.values(AGENT_FEATURES));

/**
 * The supported features the request's `Chopin-Agent-Features` header names, if it has one. A turn
 * is handed over only to a client whose sessions outlive its link, so `turn-handover` is named only
 * beside `resumable-sessions`, and a turn is armed only for a client that takes handed-over turns
 * back, so `turn-reattach` only beside `turn-handover`; `steer-unsent` only beside `steer-turn`.
 */
function requestedFeatures(request: Request): { features?: string[] } {
	let header = request.headers.get(AGENT_FEATURES_HEADER);
	if (header === null) return {};
	let named = new Set(header.split(",").map(feature => feature.trim()));
	if (!named.has(AGENT_FEATURES.resumableSessions)) named.delete(AGENT_FEATURES.turnHandover);
	if (!named.has(AGENT_FEATURES.turnHandover)) named.delete(AGENT_FEATURES.turnReattach);
	if (!named.has(AGENT_FEATURES.steerTurn)) named.delete(AGENT_FEATURES.steerUnsent);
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
	if (!token) return refusal(401, "unauthorized", challenge(auth));
	let host = new URL(auth.config.origin).host;
	try {
		// A token Chopin issued for the agent link names a person through their grant; one issued for
		// `/mcp` never verifies here. Their GitHub reads use their own login's token, held here.
		if (claimsAccessToken(token)) {
			let person = await auth.oauth?.accept(token, auth.oauth.agent.resource);
			if (!person) {
				return invalidToken(
					auth,
					`This app's sign-in to ${host} has ended or expired, or is for another of its services. Sign in again.`,
				);
			}
			if (!person.scopes.includes(ATTACH)) {
				let description = `Attaching as a Planner needs the ${ATTACH} scope.`;
				return refusal(
					403,
					description,
					challenge(auth, { error: "insufficient_scope", description }),
				);
			}
			let user = await auth.admission.user(person.githubToken);
			if (user.id !== person.user.id) {
				return invalidToken(auth, `This app's sign-in to ${host} has ended. Sign in again.`);
			}
			return {
				agentLink: true,
				caller: { oauthToken: person.githubToken, user, scopes: person.scopes },
				grant: { id: person.grantId, sessionId: person.sessionId },
				...requestedFeatures(request),
			};
		}
		if (MachinePlanners.claims(token)) {
			let grant = await planners?.redeem(token);
			if (!grant) {
				plannerCredentialRefused(planners);
				return invalidToken(auth, PLANNER_CREDENTIAL_REFUSED);
			}
			// A Planner is always its requester's.
			let userId = grant.requester;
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
		// A GitHub App installation token reaches GitHub only, and a launch's other Chopin
		// credentials reach their own doors: none names a person here.
		if (token.startsWith("ghs_") || token.startsWith("chopin_")) {
			return invalidToken(
				auth,
				`This token can't attach to ${host}. Sign in to Chopin and try again.`,
			);
		}
		if (auth.config.refuseAgentGitHubBearer) {
			return invalidToken(
				auth,
				`${host} no longer takes a GitHub token here. Update your client, then sign in to Chopin with it.`,
			);
		}
		let user = await auth.admission.user(token);
		deprecatedBearer(user);
		return {
			agentLink: true,
			caller: { oauthToken: token, user },
			...requestedFeatures(request),
		};
	} catch (err) {
		if (err instanceof MachineError) return refusal(401, "unauthorized");
		if (err instanceof AdmissionDenied) return refusal(403, "forbidden");
		// GitHub hasn't confirmed the person's authorization yet: nothing attaches until it does.
		if (err instanceof AuthorizationPending) {
			let pending = refusal(503, err.message);
			pending.headers.set("retry-after", String(PENDING_RETRY_S));
			return pending;
		}
		// The app's token may still be good: it keeps it and attaches again, rather than signing in.
		if (err instanceof TokenCheckUnavailable) {
			let unavailable = refusal(503, err.message);
			unavailable.headers.set("retry-after", String(STORAGE_RETRY_S));
			return unavailable;
		}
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
	grant?: LinkGrant,
): AgentLink {
	let channelId: string | undefined;
	let snapshotChain: string | undefined;
	let link: AgentLink;
	// A machine's credential names its document: one the link names by its id or its address is read
	// without asking GitHub for the repository again (see `MachinePlanners.granted`).
	let locate = async (document: string) =>
		machine
			? await machine.planners.granted(machine, document)
				?? await machine.planners.locate(machine, document)
			: await locateDocument(auth, caller, document);
	let agentResource = auth.oauth?.agent.resource;
	/**
	 * Whether the grant a Chopin-issued token rests on still stands, for the same person and with its
	 * scope, read from storage now; the person's held login's current GitHub token becomes the
	 * caller's. `admitted` also checks the person's admission, as attaching does.
	 */
	async function granted(admitted: boolean): Promise<boolean> {
		if (!grant) return true;
		let person = agentResource ? await auth.oauth?.current(grant.id, agentResource) : undefined;
		if (!person || person.user.id !== caller.user.id || !person.scopes.includes(ATTACH)) {
			return false;
		}
		caller.oauthToken = person.githubToken;
		if (!admitted) return true;
		await auth.admission.user(caller.oauthToken);
		// The grant again after admission's wait, read last: one revoked meanwhile doesn't pass.
		let still = await auth.oauth?.current(grant.id, agentResource!);
		if (!still || still.user.id !== caller.user.id || !still.scopes.includes(ATTACH)) return false;
		caller.oauthToken = still.githubToken;
		return true;
	}
	/** An attach, or a takeover, by a caller whose grant ended: refused, nothing taken. */
	async function ended(): Promise<AttachRefusal | undefined> {
		try {
			if (await granted(true)) return undefined;
		} catch (err) {
			if (!revoked(err)) throw err;
		}
		return {
			ok: false,
			code: "access-revoked",
			message: "This app's sign-in to Chopin has ended. Sign in again.",
		};
	}
	async function attach(message: { document: string }): Promise<AttachOutcome> {
		let refused = await ended();
		if (refused) return refused;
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
		let blocked = machine ? await hooks.snapshotStart?.(channel.id, machine.machine.id) : undefined;
		if (blocked) return { ok: false, code: "unavailable", message: blocked };
		let login = machine ? await machine.planners.login(machine) : undefined;
		// Read again just before the document's Planner changes, after the reads above waited.
		let lapsed = await ended();
		if (lapsed) return lapsed;
		let granted = await hooks.attachments.attach({
			channelId: channel.id,
			repository: { id: repository.id, owner: repository.owner, name: repository.name },
			user: { id: caller.user.id, login: caller.user.login },
			...(login
				? { login, machine: machine!.machine.label, machineId: machine!.machine.id }
				: {}),
			// The grant is read again in the document's queue, last before this link takes it.
			...(grant ? { authority: ended } : {}),
		}, link);
		if (!granted.ok) return granted;
		let document = { id: channel.id, title: channel.title, repository: fullName, url };
		let recorded = machine ? await hooks.saving?.(channel.id, machine.machine.id) : undefined;
		snapshotChain = recorded?.snapshotChain;
		let saving = recorded ? { saving: recorded } : {};
		if (granted.takeover) {
			let { takeover } = granted;
			return {
				ok: true,
				document,
				...saving,
				takeover: async names => {
					let refusal = await ended();
					if (refusal) return refusal;
					let taken = await takeover(names);
					if (!taken.ok) return taken;
					channelId = channel.id;
					return {
						ok: true,
						document,
						detach: taken.detach,
						...(taken.claim ? { claim: taken.claim } : {}),
						...(taken.settled ? { settled: taken.settled } : {}),
						lapse: taken.lapse,
						...(taken.keep ? { keep: taken.keep } : {}),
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
			...(granted.claim ? { claim: granted.claim } : {}),
			...(granted.settled ? { settled: granted.settled } : {}),
			lapse: granted.lapse,
			...(granted.keep ? { keep: granted.keep } : {}),
		};
	}
	async function revalidate(): Promise<boolean> {
		if (!channelId) return false;
		try {
			if (machine) await machine.planners.current(machine);
			// The grant as stored now, for the same person and still with its scope: an ended grant, a
			// login gone or refused, ends the link. The login's token may have been renewed since.
			else if (grant) {
				if (!await granted(true)) return false;
			} else await auth.admission.user(caller.oauthToken);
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
		// Each frame that acts for the person reads their grant first: a grant ended mid-turn stops
		// the next tool call or question, not only the next turn.
		...(grant ? { gate: () => granted(false) } : {}),
		...(hooks.gateTimeoutMs === undefined ? {} : { gateTimeoutMs: hooks.gateTimeoutMs }),
		...(hooks.pendingTimeoutMs === undefined ? {} : { pendingTimeoutMs: hooks.pendingTimeoutMs }),
		turnHeld: async start =>
			channelId === undefined ? undefined : await hooks.turnHeld?.(channelId, start),
		flushed: (turn, flushed, omitted) => {
			if (channelId !== undefined) hooks.flushed?.(channelId, turn, flushed, omitted);
		},
		jobFlushed: (session, turn, flushed) => {
			if (channelId !== undefined) hooks.jobFlushed?.(channelId, session, turn, flushed);
		},
		...(auth.config.snapshotImages && machine?.machine.owner.kind === "pool"
				&& machineId !== undefined
			? {
				snapshotFlushed: async (report: ClientMessageOf<"flushed">, job: boolean, late?: true) =>
					channelId !== undefined && snapshotChain !== undefined
					&& (await hooks.snapshotFlushed?.(channelId, machineId, snapshotChain, report, job, late)
						?? false),
			}
			: {}),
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
		ws.data.grant,
	);
	ws.data.link = link;
	let grant = ws.data.grant;
	if (grant) hooks.granted?.add(link, grant, ws.data.caller.user.id);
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
			hooks.granted?.delete(link);
		},
	};
}
