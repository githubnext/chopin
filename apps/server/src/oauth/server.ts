import { createHash, createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import { answeringWithin, OUTSTANDING_CALLS } from "../storage/deadline";
import { SCOPE_WORDS } from "@chopin/protocol/connected-apps";

import { AdmissionDenied } from "../auth/admission";
import { ownOrigin } from "../auth/config";
import { GitHubError } from "../github/client";
import { StorageError } from "../storage/errors";
import { OAUTH_GRANT_IDLE_MS, OAUTH_GRANT_MAX_MS } from "../storage/model";
import { ClientDocuments, clientName, documentUrlProblem, namesDocument } from "./client-document";
import { DPOP_ALGORITHMS, readProof, STALE } from "./dpop";
import { escaped, page, problem } from "./page";
import { ACCESS_TOKEN_TYPE, EXCHANGE_PATHS, exchangeAsked, TOKEN_EXCHANGE } from "./exchange";
import { loopback, parsed, redirectMatches, redirectProblem } from "./redirects";
import { AGENT_SCOPES, BASELINE, granted, SCOPES } from "./scopes";
import {
	claimsAccessToken,
	CODE_MS,
	codeHash,
	DEVICE_GRANT,
	DEVICE_INTERVAL_SECONDS,
	DEVICE_MS,
	isChallenge,
	isCode,
	isDeviceCode,
	newCode,
	newDeviceCode,
	newUserCode,
	normalUserCode,
	OAuthTokens,
	REFRESH_GRACE_MS,
	verifies,
} from "./tokens";

import type { Admission } from "../auth/admission";
import type { AuthConfig } from "../auth/config";
import { decrypted, encrypted, imported } from "../auth/session";

import type { ConnectedApp, ConnectedAppList } from "@chopin/protocol/connected-apps";
import type { AuthenticatedSession, Sessions } from "../auth/session";
import type { GitHubUser } from "../github/client";
import type { Router } from "../http/router";
import type { OAuthClientRecord, OAuthDeviceRecord, OAuthGrantRecord } from "../storage/model";
import type { DPoPProof } from "./dpop";
import type { StorageAdapter } from "../storage/port";
import type { ExchangeAudience, ExchangeRefusal, TokenExchange } from "./exchange";
import type { DocumentFetching } from "./client-document";

/** Consent needs a GitHub sign-in this recent. */
export const FRESH_SIGN_IN_MS = 10 * 60_000;
const MAX_BODY_BYTES = 16 * 1024;
/** RFC 6749's `state` is printable ASCII; 512 characters holds any client's. */
const MAX_STATE_LENGTH = 512;
const MAX_REDIRECT_URIS = 4;
/** A client ID: what a registration may grow to, so a whole request fits a sign-in's cookie. */
const MAX_CLIENT_ID_LENGTH = 1_024;
/** How long a request waiting on a GitHub sign-in is kept. */
const RESUME_MS = 10 * 60_000;
/** Device authorizations waiting across the store: past this many, a new one is refused for now. */
const DEVICE_WAITING_LIMIT = 10_000;
/** Device authorizations this process starts a minute. */
const DEVICE_STARTS_PER_MINUTE = 600;
/** User codes a browser login may enter that match nothing waiting, in `WRONG_CODES_WINDOW_MS`. */
const WRONG_CODES_ALLOWED = 5;
const WRONG_CODES_WINDOW_MS = 10 * 60_000;

export { claimsAccessToken };

type Dependencies = {
	config: AuthConfig;
	storage: StorageAdapter;
	sessions: Sessions;
	admission: Admission;
	clock: () => Date;
	/**
	 * Sends the browser through GitHub's sign-in and back to `returnPath`. With `expectedUser`, a
	 * sign-in that returns another GitHub account is refused, and nobody is signed in by it.
	 */
	signIn: (returnPath: string, expectedUser?: string) => Promise<Response>;
	/** How apps that name themselves by URL are fetched; over the network by default. */
	clientDocuments?: DocumentFetching;
	/** How long a call to storage may wait before it answers 503: `STORAGE_DEADLINE_MS` by default. */
	storageDeadlineMs?: number;
};

/** The person a Chopin access token names, while its grant, their login and admission stand. */
export type OAuthPerson = {
	/** The grant the token was issued from: what a long-lived connection reads again to stay open. */
	grantId: string;
	/** The browser login that approved the grant: its sign-out ends the grant. */
	sessionId: string;
	user: GitHubUser;
	/** Their login's own GitHub token, held by the server: what Chopin's GitHub calls for them use. */
	githubToken: string;
	scopes: readonly string[];
};

export type OAuthServer = {
	/** `/mcp`, the resource tokens are issued for by default: `<origin>/mcp`, exactly. */
	readonly resource: string;
	/** Where `/mcp`'s metadata is served (RFC 9728). */
	readonly metadata: string;
	/** The agent link, the second resource: `<origin>/api/v1/agent`, and where its metadata is. */
	readonly agent: { readonly resource: string; readonly metadata: string };
	/**
	 * The person a `chopin_at_` bearer names at `resource` (`/mcp` unless named), or undefined when
	 * it names nobody there: a token issued for the other resource never verifies. Throws
	 * `TokenCheckUnavailable` when storage doesn't answer, and `AuthorizationPending` while GitHub's
	 * answer about the person is pending.
	 */
	accept(token: string, resource?: string): Promise<OAuthPerson | undefined>;
	/**
	 * The person grant `grantId` acts for at `resource` now, read from storage: undefined once the
	 * grant ended, the person has no held login, or GitHub refused them.
	 */
	current(grantId: string, resource: string): Promise<OAuthPerson | undefined>;
	/** A browser login is signing out: the grants it approved end first. */
	signingOut(sessionId: string): Promise<void>;
	/** Forgets ended grants and unused clients. */
	sweep(): Promise<number>;
	/**
	 * Serves token exchange (RFC 8693) at `/oauth/token` with `exchange`, for each of `audiences`'
	 * resources: a launch's credential, with its machine's token, for a token for one resource.
	 */
	serveExchange(exchange: TokenExchange, audiences: readonly ExchangeAudience[]): void;
};

/**
 * A client as its ID says it registered, or as the metadata document its ID names describes it.
 * `key` is what it is stored and compared under: a digest of its ID, the same size whatever the ID's.
 */
type Client = { id: string; key: string; name: string; redirectUris: string[]; device?: true };

function clientKey(id: string): string {
	return createHash("sha256").update(id).digest("base64url");
}

type Authorization = {
	client: Client;
	/** Where the answer goes: the one sent, or the client's only one when none was. */
	redirectUri: string;
	/** Whether the request named it, so the code's redemption must name it too (RFC 6749 4.1.3). */
	redirectSent: boolean;
	challenge: string;
	resource: string;
	scopes: string[];
	state?: string;
};

type Checked =
	| { kind: "ok"; authorization: Authorization }
	| { kind: "page"; response: Response }
	| { kind: "redirect"; redirectUri: string; state?: string; error: string; description: string };

function json(value: unknown, status = 200, headers: Record<string, string> = {}): Response {
	return Response.json(value, {
		status,
		headers: {
			"cache-control": "no-store",
			pragma: "no-cache",
			"x-content-type-options": "nosniff",
			...headers,
		},
	});
}

function oauthError(error: string, description: string, status = 400): Response {
	return json({ error, error_description: description }, status);
}

/**
 * A refused exchange's answer, with Chopin's own `reason` beside RFC 6749's error, so a connector
 * tells a run that is over from one to ask about again. A refusal to try again says when.
 */
function exchangeRefused(refused: ExchangeRefusal): Response {
	let status = refused.status ?? 400;
	return json(
		{
			error: refused.error,
			error_description: refused.description,
			...(refused.reason ? { chopin_error: refused.reason } : {}),
		},
		status,
		status === 503 ? { "retry-after": "5" } : {},
	);
}

/**
 * GitHub couldn't yet confirm whether the person still authorizes Chopin (a pending refusal,
 * `GitHubRefusalStore.pend`): nothing is approved, minted or served on their word until it does.
 */
export class AuthorizationPending extends Error {
	constructor() {
		super("GitHub couldn't confirm this person's authorization of Chopin just now");
	}
}

/**
 * Chopin's storage didn't answer while it checked an access token: the token may still be good, so
 * the app asks again later and keeps it, rather than signing in anew.
 */
export class TokenCheckUnavailable extends Error {
	constructor(options?: ErrorOptions) {
		super("Chopin couldn't check this sign-in just now. Try again shortly.", options);
	}
}

/** What a client that registered no name is called. */
const UNNAMED_APP = "An unnamed app";

/** A client's name inside a sentence: an unnamed one's starts in lower case there. */
function midSentence(name: string): string {
	return name === UNNAMED_APP ? "an unnamed app" : name;
}

/** How long a client waits before it asks again while a person's refusal is pending. */
export const PENDING_RETRY_S = 60;

/** How long an app waits before it asks again while Chopin's storage isn't answering. */
export const STORAGE_RETRY_S = 5;

/**
 * How long a call to storage that OAuth makes may wait: one PostgreSQL hasn't answered by then
 * fails as unavailable, so the request answers 503 rather than hanging.
 */
export const STORAGE_DEADLINE_MS = 3_000;

/**
 * The token and revocation endpoints' answer while Chopin's storage isn't answering: the outcome
 * isn't known, so the app keeps its tokens and asks again (RFC 7009 section 2.2.1).
 */
function storageDown(): Response {
	let response = oauthError("temporarily_unavailable", "Try again", 503);
	response.headers.set("retry-after", String(STORAGE_RETRY_S));
	return response;
}

/** The token endpoint's answer while the grant's person's refusal is pending: try again later. */
function pendingAnswer(): Response {
	let response = oauthError(
		"temporarily_unavailable",
		"GitHub couldn't confirm your authorization of Chopin just now. Try again in a few minutes.",
		503,
	);
	response.headers.set("retry-after", String(PENDING_RETRY_S));
	return response;
}

/** Metadata anyone may read, from any page. */
function metadata(value: unknown): Response {
	return Response.json(value, {
		headers: {
			"access-control-allow-origin": "*",
			"cache-control": "public, max-age=300",
			"x-content-type-options": "nosniff",
		},
	});
}

/**
 * The one value of a parameter: undefined when absent or sent empty, which RFC 6749 3.1 reads as
 * absent, and "" when sent more than once, which it forbids.
 */
function single(parameters: URLSearchParams, name: string): string | undefined {
	let values = parameters.getAll(name);
	if (values.length === 0) return undefined;
	return values.length === 1 ? values[0] || undefined : "";
}

/** Unauthenticated OAuth request bodies this process reads at once; more wait their turn as 503. */
const READING_AT_ONCE = 32;
/** How long a body may take to arrive in full. */
const READ_DEADLINE_MS = 10_000;
/** Registrations this process takes a minute: each costs only a signature, but anyone may ask. */
const REGISTRATIONS_PER_MINUTE = 600;
let reading = 0;

/** A body read whole, or the status that refuses it: too large, too slow, or too many at once. */
type Body = { text: string } | { refused: 408 | 413 | 503 };

/**
 * The body as text, read no further than `MAX_BODY_BYTES` whatever `Content-Length` says, within
 * `READ_DEADLINE_MS`, and only while fewer than `READING_AT_ONCE` are being read; it must be UTF-8.
 * Fairness between sources belongs to a trusted ingress: no forwarded address is read here.
 */
async function bodyText(request: Request): Promise<Body> {
	let declared = request.headers.get("content-length");
	if (declared && /^\d+$/.test(declared) && Number(declared) > MAX_BODY_BYTES) {
		return { refused: 413 };
	}
	if (reading >= READING_AT_ONCE) return { refused: 503 };
	let reader = request.body?.getReader();
	if (!reader) return { text: "" };
	reading++;
	let deadline: ReturnType<typeof setTimeout> | undefined;
	let late = new Promise<"late">(resolve => {
		deadline = setTimeout(() => resolve("late"), READ_DEADLINE_MS);
	});
	let chunks: Uint8Array[] = [];
	let length = 0;
	try {
		while (true) {
			let next = await Promise.race([reader.read(), late]);
			if (next === "late") {
				// Cancelling is started, never awaited: its cleanup can't hold the slot past the bound.
				void reader.cancel().catch(() => {});
				return { refused: 408 };
			}
			let { done, value } = next;
			if (done || !value) break;
			length += value.byteLength;
			if (length > MAX_BODY_BYTES) {
				void reader.cancel().catch(() => {});
				return { refused: 413 };
			}
			chunks.push(value);
		}
	} finally {
		clearTimeout(deadline);
		reading--;
		try {
			reader.releaseLock();
		} catch {
			// A read still pending on a cancelled stream keeps its lock; the stream goes with it.
		}
	}
	try {
		return { text: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) };
	} catch {
		return { refused: 413 };
	}
}

/** The answer to a body refused, as the token endpoints give their errors. */
function bodyRefused(refused: 408 | 413 | 503, error = "invalid_request"): Response {
	if (refused === 503) {
		let response = oauthError(
			"temporarily_unavailable",
			"Too many requests at once; try again",
			503,
		);
		response.headers.set("retry-after", "1");
		return response;
	}
	return oauthError(
		error,
		refused === 408 ? "The body took too long to arrive" : "The body is too large or not UTF-8",
		refused,
	);
}

/** A form body's parameters, or the answer that refuses it. */
async function formBody(request: Request): Promise<URLSearchParams | Response> {
	let type = request.headers.get("content-type") ?? "";
	if (!/^application\/x-www-form-urlencoded(?:\s*;|$)/i.test(type)) {
		return oauthError("invalid_request", "The body must be form-encoded");
	}
	let body = await bodyText(request);
	return "refused" in body ? bodyRefused(body.refused) : new URLSearchParams(body.text);
}

/** An authorization request's parameters, as the consent page and a sign-in carry them. */
function parameters(authorization: Authorization): Map<string, string> {
	return new Map([
		["response_type", "code"],
		["client_id", authorization.client.id],
		...(authorization.redirectSent
			? [["redirect_uri", authorization.redirectUri] as [string, string]]
			: []),
		["code_challenge", authorization.challenge],
		["code_challenge_method", "S256"],
		["resource", authorization.resource],
		["scope", authorization.scopes.join(" ")],
		...(authorization.state ? [["state", authorization.state] as [string, string]] : []),
	]);
}

/** Register Chopin's OAuth authorization server and `/mcp`'s protected resource metadata. */
export function registerOAuthRoutes(router: Router, dependencies: Dependencies): OAuthServer {
	let { config, clock } = dependencies;
	// A PostgreSQL that stops answering doesn't hold a request: each call answers within the deadline,
	// or fails as unavailable, which every route answers with 503 and Retry-After.
	let deadline = dependencies.storageDeadlineMs ?? STORAGE_DEADLINE_MS;
	// On connections of its own, which are reopened when they stay stuck through a long hang
	// (`StorageAdapter.detached`), without touching any other caller's.
	let detached = dependencies.storage.detached?.();
	let storage = answeringWithin(
		deadline,
		"PostgreSQL didn't answer an OAuth request",
		OUTSTANDING_CALLS,
		detached ? { recycle: detached.recycle } : undefined,
	)(detached?.storage ?? dependencies.storage);
	// The person a token or a page acts for, whose sign-in may be read from PostgreSQL or renewed
	// at GitHub: within the same time.
	let sessions = answeringWithin(deadline, "A sign-in an OAuth request needed didn't answer")(
		dependencies.sessions,
	);
	let origin = config.origin;
	let resource = `${origin}/mcp`;
	let resourceMetadata = `${origin}/.well-known/oauth-protected-resource/mcp`;
	let agentResource = `${origin}/api/v1/agent`;
	let agentMetadata = `${origin}/.well-known/oauth-protected-resource/api/v1/agent`;
	/** Every resource this Chopin issues tokens for, `/mcp` first, as the default. */
	let resources = [resource, agentResource];
	let tokens = new OAuthTokens(config.encryptionKey);
	/**
	 * Now on the clock OAuth's stored times are kept on: the database's, which every process
	 * sharing it reads alike, so a code's minute, a refresh token's grace, a device code's ten
	 * minutes and a grant's 30 and 90 days last as long whichever process writes or judges them;
	 * this process's clock when storage is kept in it. Tokens and DPoP proofs are made and read on
	 * this process's clock.
	 */
	let storedNow: () => Promise<Date> = storage.now
		? storage.now.bind(storage)
		: async () => clock();
	let userCodeKey = Buffer.from(
		hkdfSync("sha256", config.encryptionKey, "", "chopin:oauth-user-code:v1", 32),
	);
	/** The form a user code is stored and looked up in: a keyed digest of its normal form. */
	let userCodeDigest = (normal: string) =>
		new Uint8Array(createHmac("sha256", userCodeKey).update(normal).digest());
	/** The scopes a grant at `target` holds for `requested`: the agent link's is always its one scope. */
	let scopesAt = (target: string, requested: string | undefined) =>
		target === agentResource ? [...AGENT_SCOPES] : granted(requested);
	/** Token exchange, once the server that mints launch tokens serves it, and the resources it issues for. */
	let exchange: { mint: TokenExchange; resources: Map<string, ExchangeAudience> } | undefined;
	let documents = new ClientDocuments({ ...dependencies.clientDocuments, origin, clock });
	let consentKey = Buffer.from(
		hkdfSync("sha256", config.encryptionKey, "", "chopin:oauth-consent:v1", 32),
	);
	let resumeKey = imported(
		new Uint8Array(hkdfSync("sha256", config.encryptionKey, "", "chopin:oauth-resume:v1", 32)),
	);
	let secure = new URL(origin).protocol === "https:";
	let resumeName = secure ? "__Host-chopin_oauth_resume" : "chopin_oauth_resume";

	function standing(grant: OAuthGrantRecord, now: Date): boolean {
		return grant.generation > 0
			&& !grant.endedAt
			&& now.getTime() - grant.usedAt.getTime() < OAUTH_GRANT_IDLE_MS
			&& now.getTime() - grant.createdAt.getTime() < OAUTH_GRANT_MAX_MS;
	}

	/**
	 * The login a grant's person acts through, while they have one and GitHub hasn't refused them.
	 * Throws `AuthorizationPending` while their refusal is pending.
	 */
	async function login(userId: string): Promise<AuthenticatedSession | undefined> {
		let status = await storage.githubRefusals.status(userId);
		if (status.refusedAt) return undefined;
		if (status.pending) throw new AuthorizationPending();
		return sessions.forUser(userId);
	}

	/** Whether GitHub's answer about the person's authorization is pending. */
	async function pending(userId: string): Promise<boolean> {
		return !!(await storage.githubRefusals.status(userId)).pending;
	}

	function consentToken(sessionId: string, authorization: Authorization): string {
		// JSON, so no value a client chose can stand in for a boundary between two of them.
		return createHmac("sha256", consentKey).update(JSON.stringify([
			sessionId,
			authorization.client.id,
			// An app named by URL gives its own name, which may change between the page and the
			// approval: the approval holds for the name the page showed.
			authorization.client.name,
			authorization.redirectUri,
			authorization.redirectSent,
			authorization.challenge,
			authorization.resource,
			authorization.scopes,
			authorization.state ?? null,
		])).digest("base64url");
	}

	function consentMatches(sessionId: string, authorization: Authorization, presented: string) {
		let expected = Buffer.from(consentToken(sessionId, authorization));
		let actual = Buffer.from(presented);
		return actual.length === expected.length && timingSafeEqual(actual, expected);
	}

	/** An authorization response at the client's redirect URI, always naming the issuer (RFC 9207). */
	function answer(redirectUri: string, values: Record<string, string | undefined>): Response {
		let target = new URL(redirectUri);
		for (let [name, value] of Object.entries(values)) {
			if (value !== undefined) target.searchParams.set(name, value);
		}
		target.searchParams.set("iss", origin);
		return new Response(null, {
			status: 303,
			headers: {
				location: target.href,
				"cache-control": "no-store",
				"referrer-policy": "no-referrer",
			},
		});
	}

	function refusal(checked: Extract<Checked, { kind: "redirect" }>): Response {
		return answer(checked.redirectUri, {
			error: checked.error,
			error_description: checked.description,
			state: checked.state,
		});
	}

	/** The client a client ID Chopin issued names. */
	function registered(id: string | undefined): Client | undefined {
		let claims = id ? tokens.readClient(id) : undefined;
		return claims && {
			id: id!,
			key: clientKey(id!),
			name: claims.name,
			redirectUris: claims.redirectUris,
			...(claims.device ? { device: true as const } : {}),
		};
	}

	/**
	 * The key a client ID's grants are kept under, for an ID Chopin issued or one naming a metadata
	 * document, and whether it is the latter. Nothing is read: codes and grants bind the client.
	 */
	function known(
		id: string | undefined,
	): { key: string; byDocument: boolean; device?: true } | undefined {
		if (id !== undefined && namesDocument(id)) {
			return documentUrlProblem(id, origin) ? undefined : { key: clientKey(id), byDocument: true };
		}
		let client = registered(id);
		return client && {
			key: client.key,
			byDocument: false,
			...(client.device ? { device: true as const } : {}),
		};
	}

	/**
	 * The app an authorization request names: one that registered with Chopin, or one that names
	 * itself by the URL of its metadata document, read from there now. A document that can't be
	 * used gets a page, never an answer at a redirect URI it lists.
	 */
	async function named(clientId: string | undefined): Promise<Client | Response> {
		if (clientId !== undefined && /^http:\/\//i.test(clientId)) {
			return problem(
				"This app's client ID isn't an HTTPS address",
				"A client ID that is a web address must use HTTPS. Ask the app's developer to publish its "
					+ "description at an https:// address.",
			);
		}
		if (clientId === undefined || !namesDocument(clientId)) {
			return registered(clientId) ?? problem(
				"This app isn't registered with Chopin",
				"Ask the app to connect to Chopin again, so it registers itself first.",
			);
		}
		let resolved = await documents.resolve(clientId);
		if (resolved.kind === "client") return { ...resolved.client, key: clientKey(clientId) };
		if (resolved.kind === "refused") {
			return problem("Chopin can't use this app's description", resolved.why);
		}
		let unavailable = problem(
			"Chopin couldn't read this app's description",
			`${resolved.why} Try again in a minute.`,
			503,
		);
		unavailable.headers.set("retry-after", "60");
		return unavailable;
	}

	/** Checks an authorization request in the order RFC 6749 4.1.2.1 asks. */
	async function check(parameters: URLSearchParams): Promise<Checked> {
		let client = await named(single(parameters, "client_id"));
		if (client instanceof Response) return { kind: "page", response: client };
		let presented = single(parameters, "redirect_uri");
		let redirectUri = presented === undefined && client.redirectUris.length === 1
			? client.redirectUris[0]
			: client.redirectUris.find(registered => presented && redirectMatches(registered, presented))
				&& presented;
		if (!redirectUri) {
			return {
				kind: "page",
				response: problem(
					"This sign-in request can't be answered",
					"The address the app asked Chopin to send you back to isn't one it registered.",
				),
			};
		}
		let state = single(parameters, "state");
		let fail = (error: string, description: string): Checked => ({
			kind: "redirect",
			redirectUri,
			...(state ? { state } : {}),
			error,
			description,
		});
		if (
			state !== undefined
			&& (state === "" || state.length > MAX_STATE_LENGTH || !/^[\x20-\x7e]+$/.test(state))
		) {
			return fail("invalid_request", "state is repeated, too long, or not printable ASCII");
		}
		if (single(parameters, "response_type") !== "code") {
			return fail("unsupported_response_type", "Only the authorization code flow is supported");
		}
		let challenge = single(parameters, "code_challenge");
		if (
			!challenge || !isChallenge(challenge)
			|| single(parameters, "code_challenge_method") !== "S256"
		) {
			return fail("invalid_request", "A PKCE code_challenge with the S256 method is required");
		}
		let requested = single(parameters, "resource");
		if (requested === "") return fail("invalid_request", "resource is repeated");
		if (requested !== undefined && !resources.includes(requested)) {
			return fail("invalid_target", `The resources are ${resources.join(" and ")}`);
		}
		let target = requested ?? resource;
		let scope = single(parameters, "scope");
		if (scope === "") return fail("invalid_request", "scope is repeated");
		return {
			kind: "ok",
			authorization: {
				client,
				redirectUri,
				redirectSent: presented !== undefined,
				challenge,
				resource: target,
				scopes: scopesAt(target, scope),
				...(state ? { state } : {}),
			},
		};
	}

	/** The signed-in person, if any, and whether they signed in to GitHub in the last ten minutes. */
	async function signedIn(
		request: Request,
	): Promise<{ authenticated?: AuthenticatedSession; fresh: boolean }> {
		let authenticated = await sessions.authenticate(request).catch(err => {
			if (err instanceof GitHubError && err.status === 401) return undefined;
			throw err;
		});
		if (!authenticated) return { fresh: false };
		// A login is made on the clock GitHub's refusals are ordered by (`Sessions.stamp`), the
		// database's, as `storedNow` reads it.
		let age = (await storedNow()).getTime() - authenticated.session.createdAt.getTime();
		return { authenticated, fresh: age >= 0 && age <= FRESH_SIGN_IN_MS };
	}

	/**
	 * The person signs in to GitHub again and comes back to this request, which a sealed cookie
	 * keeps meanwhile, so no request is too long to come back to. Whoever is signed in now must be
	 * whom GitHub returns.
	 */
	async function signInAgain(
		authorization: Authorization,
		current?: AuthenticatedSession,
	): Promise<Response> {
		let id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
		let expiresAt = new Date(clock().getTime() + RESUME_MS);
		let sealed = await encrypted(await resumeKey, `chopin:oauth-resume:v1:${origin}`, {
			id,
			expiresAt: expiresAt.toISOString(),
			parameters: [...parameters(authorization)],
		});
		let response = await dependencies.signIn(`/oauth/authorize?resume=${id}`, current?.user.id);
		let headers = new Headers(response.headers);
		headers.append(
			"set-cookie",
			resumeCookie(Buffer.from(sealed).toString("base64url"), RESUME_MS),
		);
		return new Response(response.body, { status: response.status, headers });
	}

	function resumeCookie(value: string, maxAge: number): string {
		return [
			`${resumeName}=${value}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Lax",
			`Max-Age=${Math.floor(maxAge / 1_000)}`,
			...(secure ? ["Secure"] : []),
		].join("; ");
	}

	/** The request a sign-in came back to, kept under `id`, while it is. */
	async function resumed(request: Request, id: string): Promise<URLSearchParams | undefined> {
		let cookie = request.headers.get("cookie")?.split(";").map(part => part.trim())
			.filter(part => part.startsWith(`${resumeName}=`));
		if (cookie?.length !== 1) return undefined;
		try {
			let value = decrypted(
				await resumeKey,
				`chopin:oauth-resume:v1:${origin}`,
				new Uint8Array(Buffer.from(cookie[0]!.slice(resumeName.length + 1), "base64url")),
			);
			let kept = (await value) as { id?: unknown; expiresAt?: unknown; parameters?: unknown };
			if (
				kept.id !== id || typeof kept.expiresAt !== "string"
				|| new Date(kept.expiresAt) <= clock() || !Array.isArray(kept.parameters)
			) return undefined;
			return new URLSearchParams(kept.parameters as [string, string][]);
		} catch {
			return undefined;
		}
	}

	async function admitted(authenticated: AuthenticatedSession): Promise<boolean> {
		try {
			let { value } = await sessions.use(
				authenticated,
				token => dependencies.admission.user(token),
			);
			return value.id === authenticated.user.id;
		} catch (err) {
			if (err instanceof AdmissionDenied) return false;
			if (err instanceof GitHubError && err.status === 401) return false;
			throw err;
		}
	}

	function consentPage(
		authenticated: AuthenticatedSession,
		authorization: Authorization,
	): Response {
		let target = new URL(authorization.redirectUri);
		let host = target.host;
		let local = loopback(target);
		let fields: Record<string, string> = {
			...Object.fromEntries(parameters(authorization)),
			consent: consentToken(authenticated.session.id, authorization),
		};
		let hidden = Object.entries(fields)
			.map(([name, value]) => `<input type="hidden" name="${name}" value="${escaped(value)}">`)
			.join("");
		let name = escaped(authorization.client.name);
		let source = namesDocument(authorization.client.id)
			? `<p class="muted">Chopin read this app's details from <strong>${
				escaped(new URL(authorization.client.id).host)
			}</strong>. The name is the one the app gives itself.</p>\n`
			: "";
		let body = `<h1>Connect ${escaped(midSentence(authorization.client.name))} to Chopin?</h1>
${source}<p>${name} will act as <strong>${escaped(authenticated.user.login)}</strong> at ${
			escaped(resourceWords(authorization.resource))
		}. It will be able to:</p>
<ul>${
			authorization.scopes.map(scope => `<li>${escaped(SCOPE_WORDS[scope] ?? scope)}</li>`).join("")
		}</ul>
<p class="muted">${name} is the name the app gave itself. After you approve, Chopin sends you back to ${
			escaped(host)
		}.</p>
${
			local
				? `<p class="warn">That address is on this computer: approve only if you just started this from an app you trust here.</p>`
				: ""
		}
<p class="muted">You can disconnect it at any time under Connected apps in your Chopin account menu. It also disconnects when you sign out of this browser session, when this sign-in ends early (as when Chopin no longer admits you or GitHub stops taking it), and after 30 days unused or 90 days after you approve, whichever comes first.</p>
<form method="post" action="/oauth/authorize">${hidden}
<button type="submit" name="decision" value="deny">Cancel</button>
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
</form>`;
		return page(`Connect ${midSentence(authorization.client.name)}`, body, 200, [target.origin]);
	}

	/** A resource as the consent pages name it: its address, and for the agent link what it is. */
	function resourceWords(target: string): string {
		return target === agentResource
			? `${target}, where a computer attaches as a document's Planner`
			: target;
	}

	router.on("GET", "/.well-known/oauth-protected-resource/mcp", () => metadata(resourceDocument()));
	router.on("GET", "/.well-known/oauth-protected-resource", () => metadata(resourceDocument()));
	function resourceDocument() {
		return {
			resource,
			authorization_servers: [origin],
			scopes_supported: [...BASELINE],
			bearer_methods_supported: ["header"],
			resource_name: "Chopin",
		};
	}
	router.on("GET", "/.well-known/oauth-protected-resource/api/v1/agent", () =>
		metadata({
			resource: agentResource,
			authorization_servers: [origin],
			scopes_supported: [...AGENT_SCOPES],
			bearer_methods_supported: ["header"],
			resource_name: "Chopin agent link",
		}));

	router.on("GET", "/.well-known/oauth-authorization-server", () =>
		metadata({
			issuer: origin,
			authorization_endpoint: `${origin}/oauth/authorize`,
			token_endpoint: `${origin}/oauth/token`,
			registration_endpoint: `${origin}/oauth/register`,
			revocation_endpoint: `${origin}/oauth/revoke`,
			device_authorization_endpoint: `${origin}/oauth/device_authorization`,
			response_types_supported: ["code"],
			response_modes_supported: ["query"],
			grant_types_supported: [
				"authorization_code",
				"refresh_token",
				DEVICE_GRANT,
				...(exchange ? [TOKEN_EXCHANGE] : []),
			],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
			revocation_endpoint_auth_methods_supported: ["none"],
			authorization_response_iss_parameter_supported: true,
			client_id_metadata_document_supported: true,
			dpop_signing_alg_values_supported: [...DPOP_ALGORITHMS],
			scopes_supported: [...SCOPES, ...AGENT_SCOPES, "offline_access"],
		}));

	// Registering stores nothing: the client ID carries what was registered, signed, and a client is
	// stored only once a person approves it. So anyone may register without filling the database.
	let registrations: number[] = [];
	router.on("POST", "/oauth/register", async request => {
		let at = clock().getTime();
		registrations = registrations.filter(time => time > at - 60_000);
		if (registrations.length >= REGISTRATIONS_PER_MINUTE) {
			let response = oauthError(
				"temporarily_unavailable",
				"Too many registrations; try again",
				429,
			);
			response.headers.set("retry-after", "60");
			return response;
		}
		registrations.push(at);
		let read = await bodyText(request);
		if ("refused" in read) return bodyRefused(read.refused, "invalid_client_metadata");
		let body: unknown;
		try {
			body = JSON.parse(read.text);
		} catch {
			return oauthError("invalid_client_metadata", "The body must be a JSON object");
		}
		if (!body || typeof body !== "object" || Array.isArray(body)) {
			return oauthError("invalid_client_metadata", "The body must be a JSON object");
		}
		let metadata = body as Record<string, unknown>;
		let grants = metadata.grant_types;
		let known = new Set(["authorization_code", "refresh_token", DEVICE_GRANT]);
		if (
			grants !== undefined
			&& (!Array.isArray(grants) || grants.some(grant => !known.has(grant as string)))
		) {
			return oauthError(
				"invalid_client_metadata",
				`grant_types may hold only authorization_code, refresh_token and ${DEVICE_GRANT}`,
			);
		}
		// RFC 7591 section 2: no grant_types means authorization_code alone.
		let wanted = (grants as string[] | undefined) ?? ["authorization_code"];
		let codes = wanted.includes("authorization_code");
		let device = wanted.includes(DEVICE_GRANT);
		if (!codes && !device) {
			return oauthError(
				"invalid_client_metadata",
				`grant_types must hold authorization_code or ${DEVICE_GRANT}`,
			);
		}
		let uris = metadata.redirect_uris;
		if (codes) {
			if (
				!Array.isArray(uris) || uris.length === 0 || uris.length > MAX_REDIRECT_URIS
				|| uris.some(uri => typeof uri !== "string")
			) {
				return oauthError("invalid_redirect_uri", "redirect_uris must list one to four URIs");
			}
			for (let uri of uris as string[]) {
				let why = redirectProblem(uri);
				if (why) return oauthError("invalid_redirect_uri", `${uri.slice(0, 200)} ${why}`);
			}
		} else if (uris !== undefined && (!Array.isArray(uris) || uris.length > 0)) {
			// A client that only signs in on another device is never sent anywhere.
			return oauthError(
				"invalid_redirect_uri",
				"A client using only the device grant registers no redirect_uris",
			);
		}
		let responses = metadata.response_types;
		if (
			responses !== undefined
			&& (!Array.isArray(responses)
				|| responses.some(response => response !== "code")
				|| (!codes && responses.length > 0))
		) {
			return oauthError(
				"invalid_client_metadata",
				codes
					? "response_types may hold only code"
					: "A client using only the device grant registers no response_types",
			);
		}
		let name = typeof metadata.client_name === "string" ? clientName(metadata.client_name) : "";
		let now = clock();
		let client = {
			name: name || UNNAMED_APP,
			redirectUris: codes ? [...new Set(uris as string[])] : [],
			...(device ? { device: true as const } : {}),
		};
		let clientId = tokens.client({ ...client, issuedAt: now });
		if (clientId.length > MAX_CLIENT_ID_LENGTH) {
			return oauthError(
				"invalid_client_metadata",
				"The registration is too large; send fewer or shorter redirect URIs",
			);
		}
		return json({
			client_id: clientId,
			client_id_issued_at: Math.floor(now.getTime() / 1_000),
			client_name: client.name,
			redirect_uris: client.redirectUris,
			grant_types: [
				...(codes ? ["authorization_code"] : []),
				"refresh_token",
				...(device ? [DEVICE_GRANT] : []),
			],
			response_types: codes ? ["code"] : [],
			token_endpoint_auth_method: "none",
		}, 201);
	});

	router.on("GET", "/oauth/authorize", (request, url) =>
		unavailableAsPage(async () => {
			let resume = single(url.searchParams, "resume");
			let asked = resume ? await resumed(request, resume) : url.searchParams;
			if (!asked) {
				return problem(
					"This sign-in request has expired",
					"It waited too long, or another one started in this browser. Start again from the app.",
				);
			}
			let checked = await check(asked);
			if (checked.kind === "page") return checked.response;
			if (checked.kind === "redirect") return refusal(checked);
			let { authenticated, fresh } = await signedIn(request);
			if (!authenticated || !fresh) {
				// Back from GitHub and still not signed in afresh: never send the browser round again.
				if (resume) return problem("Chopin couldn't sign you in", "Start again from the app.");
				return signInAgain(checked.authorization, authenticated);
			}
			let response = await admitted(authenticated)
				? consentPage(authenticated, checked.authorization)
				: answer(checked.authorization.redirectUri, {
					error: "access_denied",
					error_description: "This Chopin doesn't admit your GitHub account",
					state: checked.authorization.state,
				});
			if (resume) response.headers.append("set-cookie", resumeCookie("", 0));
			return response;
		}));

	router.on("POST", "/oauth/authorize", request => unavailableAsPage(() => approve(request)));

	async function approve(request: Request): Promise<Response> {
		if (!ownOrigin(config, request.headers.get("origin"))) {
			return problem(
				"This approval didn't come from Chopin's page",
				"Start again from the app.",
				403,
			);
		}
		let form = await formBody(request);
		if (form instanceof Response) {
			// The same outcome as every OAuth body, as a page: busy, too slow, too large, or not a form.
			if (form.status === 503) {
				let busy = problem("Chopin is busy", "Try approving again in a moment.", 503);
				busy.headers.set("retry-after", form.headers.get("retry-after") ?? "1");
				return busy;
			}
			return problem(
				"This approval can't be read",
				form.status === 408
					? "It took too long to arrive. Start again from the app."
					: "Start again from the app.",
				form.status,
			);
		}
		let checked = await check(form);
		if (checked.kind === "page") return checked.response;
		if (checked.kind === "redirect") return refusal(checked);
		let authorization = checked.authorization;
		let { authenticated, fresh } = await signedIn(request);
		let consent = single(form, "consent");
		if (
			!authenticated || !fresh || !consent
			|| !consentMatches(authenticated.session.id, authorization, consent)
		) {
			return problem(
				"This approval has expired",
				"Approving needs a GitHub sign-in from the last ten minutes. Start again from the app.",
				403,
			);
		}
		if (single(form, "decision") !== "approve") {
			return answer(authorization.redirectUri, {
				error: "access_denied",
				error_description: "The person declined",
				state: authorization.state,
			});
		}
		if (!await admitted(authenticated)) {
			return answer(authorization.redirectUri, {
				error: "access_denied",
				error_description: "This Chopin doesn't admit your GitHub account",
				state: authorization.state,
			});
		}
		let now = await storedNow();
		let { code, hash } = newCode();
		let stored = await storage.oauth.approve({
			id: crypto.randomUUID(),
			userId: authenticated.user.id,
			clientId: authorization.client.key,
			resource: authorization.resource,
			scopes: authorization.scopes,
			sessionId: authenticated.session.id,
			createdAt: now,
			codeHash: hash,
			codeChallenge: authorization.challenge,
			// What the request sent, empty when it sent none: what the redemption must send.
			redirectUri: authorization.redirectSent ? authorization.redirectUri : "",
			codeExpiresAt: new Date(now.getTime() + CODE_MS),
			generation: 0,
			usedAt: now,
		}, {
			id: authorization.client.key,
			name: authorization.client.name,
			redirectUris: authorization.client.redirectUris,
			createdAt: now,
			usedAt: now,
		});
		if (!stored) {
			// GitHub couldn't confirm the person yet: a later try can succeed (RFC 6749 4.1.2.1).
			if (await pending(authenticated.user.id)) {
				return answer(authorization.redirectUri, {
					error: "temporarily_unavailable",
					error_description:
						"GitHub couldn't confirm your authorization of Chopin just now. Try again in a few minutes.",
					state: authorization.state,
				});
			}
			// The login signed out, or GitHub refused the person, while this approval was recorded.
			return answer(authorization.redirectUri, {
				error: "access_denied",
				error_description: "Your Chopin sign-in ended before the approval was saved",
				state: authorization.state,
			});
		}
		return answer(authorization.redirectUri, { code, state: authorization.state });
	}

	/** A sign-in page that GitHub or storage can't serve just now asks the person to try again. */
	async function unavailableAsPage(serve: () => Promise<Response>): Promise<Response> {
		try {
			return await serve();
		} catch (err) {
			let transient = (err instanceof GitHubError && (err.status === 429 || err.status >= 500))
				|| err instanceof StorageError;
			if (!transient) throw err;
			let response = problem(
				"Chopin can't finish this just now",
				"GitHub or Chopin's storage didn't answer. Try again in a minute.",
				503,
			);
			response.headers.set("retry-after", "30");
			return response;
		}
	}

	function issued(
		grant: OAuthGrantRecord,
		generation: number,
		now: Date,
		scopes: readonly string[] = grant.scopes,
	): Response {
		let access = tokens.access(grant.id, grant.resource, scopes, now);
		return json({
			access_token: access.token,
			token_type: "Bearer",
			expires_in: Math.round((access.expiresAt.getTime() - now.getTime()) / 1_000),
			refresh_token: tokens.refresh(grant.id, generation),
			scope: scopes.join(" "),
		});
	}

	/**
	 * Records the use of the request's DPoP proof, before anything else it changes, or answers why
	 * it can't be used: it was used before, by this process or another, or its window closed while
	 * the request waited. The window is checked again once the write is done, so however long the
	 * write waited, a proof it recorded late is still refused.
	 */
	async function spend(proof: DPoPProof | undefined): Promise<Response | undefined> {
		if (!proof) return undefined;
		let stale = () => clock() >= proof.validUntil;
		if (stale()) return oauthError("invalid_dpop_proof", STALE);
		if (!await storage.oauth.spendProof(proof.digest, proof.rememberUntil)) {
			return oauthError("invalid_dpop_proof", "This DPoP proof was used before; make a new one");
		}
		return stale() ? oauthError("invalid_dpop_proof", STALE) : undefined;
	}

	async function redeemCode(
		form: URLSearchParams,
		clientId: string,
		proof: DPoPProof | undefined,
	): Promise<Response> {
		let code = single(form, "code");
		let verifier = single(form, "code_verifier");
		let redirectUri = single(form, "redirect_uri");
		let requested = single(form, "resource");
		if (!code || !isCode(code) || !verifier) {
			return oauthError("invalid_request", "code and code_verifier are required");
		}
		let now = await storedNow();
		let grant = await storage.oauth.byCode(codeHash(code));
		if (!grant || grant.clientId !== clientId) {
			return oauthError("invalid_grant", "The code is not one this app was given");
		}
		// Every binding first: a request that can't prove it holds the code's verifier, redirect and
		// resource changes nothing, so it can't end a grant someone else redeemed.
		if ((redirectUri ?? "") !== grant.redirectUri) {
			return oauthError("invalid_grant", "redirect_uri differs from the authorization request's");
		}
		if (requested !== undefined && requested !== grant.resource) {
			return oauthError("invalid_target", "resource differs from the authorization request's");
		}
		if (!verifies(verifier, grant.codeChallenge)) {
			return oauthError("invalid_grant", "code_verifier doesn't match the code_challenge");
		}
		// A grant that ended, or a code never redeemed in time, takes nothing more, not even a proof.
		if (grant.endedAt) return oauthError("invalid_grant", "The code was already used");
		if (grant.generation === 0 && grant.codeExpiresAt <= now) {
			return oauthError("invalid_grant", "The code has expired");
		}
		let refused = await spend(proof);
		if (refused) return refused;
		if (grant.generation > 0) {
			// A code redeemed twice: whoever holds the first answer may not be its rightful client.
			// That holds for a grant bound to a key too, whoever brings it back: the first to redeem
			// chose the key, and may have been a thief holding the code and its verifier.
			await storage.oauth.revoke(grant.id, now);
			return oauthError("invalid_grant", "The code was already used");
		}
		if (grant.codeExpiresAt <= now) return oauthError("invalid_grant", "The code has expired");
		// Before the code is spent: a write failing after it would leave the app a code that ends its
		// grant when it asks again.
		await storage.oauth.useClient(clientId, now);
		// With a DPoP proof, the grant is bound to its key for life (RFC 9449 section 5).
		let redeemed = await storage.oauth.redeem(grant.id, now, proof?.jkt);
		// Nothing is minted while GitHub's answer about the person is pending, and nothing changes:
		// the code stays good until it expires.
		if (redeemed === "pending") return pendingAnswer();
		if (!redeemed) {
			await storage.oauth.revoke(grant.id, now);
			return oauthError("invalid_grant", "The code was already used");
		}
		return issued(grant, 1, clock());
	}

	async function refresh(
		form: URLSearchParams,
		clientId: string,
		proof: DPoPProof | undefined,
	): Promise<Response> {
		let presented = single(form, "refresh_token");
		let claims = presented ? tokens.readRefresh(presented) : undefined;
		if (!claims) return oauthError("invalid_grant", "The refresh token is not one Chopin issued");
		let requested = single(form, "resource");
		let scope = single(form, "scope");
		for (let attempt = 0; attempt < 3; attempt++) {
			let now = await storedNow();
			let grant = await storage.oauth.grant(claims.grantId);
			if (!grant || grant.clientId !== clientId || grant.generation === 0 || grant.endedAt) {
				return oauthError("invalid_grant", "The grant has ended");
			}
			if (attempt === 0) {
				// A grant bound to a key answers only a proof by that key, and changes nothing for
				// anyone else: its refresh tokens alone are no use to whoever copied them. The key
				// never changes once set, so the first read decides for every attempt.
				if (grant.dpopJkt && proof?.jkt !== grant.dpopJkt) {
					return oauthError(
						"invalid_grant",
						"This refresh token is bound to a key: send a DPoP proof made with it",
					);
				}
				let refused = await spend(proof);
				if (refused) return refused;
			}
			if (!resources.includes(grant.resource)) {
				// Approved for this Chopin at an address it has moved from: connect again here.
				await storage.oauth.revoke(grant.id, now);
				return oauthError(
					"invalid_grant",
					`Chopin is now at ${origin}; connect again`,
				);
			}
			if (requested !== undefined && requested !== grant.resource) {
				return oauthError("invalid_target", `This grant is for ${grant.resource} only`);
			}
			// A narrower scope is honoured in the access token; the grant, and its refresh token, keep
			// what the person approved (RFC 6749 section 6).
			if (scope === "") return oauthError("invalid_request", "scope is repeated");
			let asked = scope?.split(" ").filter(value => value && value !== "offline_access");
			if (asked?.some(value => !grant.scopes.includes(value))) {
				return oauthError("invalid_scope", "A refresh can't add scopes the person didn't approve");
			}
			// Scopes named, but none Chopin knows: the least a grant holds at its resource, as at
			// authorization. The agent link's grants hold their one scope whatever is named.
			let scopes = scope === undefined ? grant.scopes : scopesAt(grant.resource, asked!.join(" "));
			if (!standing(grant, now)) {
				await storage.oauth.revoke(grant.id, now);
				return oauthError("invalid_grant", "The grant has expired; sign in again");
			}
			if (claims.generation < grant.generation - 1 || claims.generation > grant.generation) {
				// An older refresh token: it was stolen, or this client lost track of its own.
				if (claims.generation < grant.generation) await storage.oauth.revoke(grant.id, now);
				return oauthError("invalid_grant", "The refresh token was already used");
			}
			// While GitHub's answer about the person is pending, a refresh that would otherwise succeed
			// mints nothing, and the client keeps its refresh token to ask again: never invalid_grant
			// for this. A token found reused above has ended the grant first.
			if (claims.generation === grant.generation - 1) {
				let rotatedAt = grant.rotatedAt?.getTime() ?? 0;
				if (now.getTime() - rotatedAt > REFRESH_GRACE_MS) {
					await storage.oauth.revoke(grant.id, now);
					return oauthError("invalid_grant", "The refresh token was already used");
				}
				// The client lost the answer to its refresh: the same successor, again, while the grant is
				// still at it, read with whether the person's refusal is pending. Nothing is written, so a
				// revocation that lands just after this read still holds: every token answered here reads
				// the grant again at its first use and its next refresh.
				let stands = await storage.oauth.standsAt(grant.id, grant.generation);
				if (stands === "pending") return pendingAnswer();
				if (!stands) continue;
				return issued(grant, grant.generation, clock(), scopes);
			}
			let rotated = await storage.oauth.rotate(grant.id, grant.generation, now);
			if (rotated === "pending") return pendingAnswer();
			if (rotated) {
				await storage.oauth.useClient(clientId, now);
				return issued(grant, grant.generation + 1, clock(), scopes);
			}
		}
		return oauthError("temporarily_unavailable", "The grant is changing; try again", 503);
	}

	// The device authorization grant (RFC 8628): a client without a browser shows a user code, a person
	// enters it on Chopin's page in any browser and decides, and the client polls with its device code.
	let deviceStarts: number[] = [];
	router.on("POST", "/oauth/device_authorization", async request => {
		let at = clock().getTime();
		deviceStarts = deviceStarts.filter(time => time > at - 60_000);
		if (deviceStarts.length >= DEVICE_STARTS_PER_MINUTE) {
			let response = oauthError("temporarily_unavailable", "Too many sign-ins; try again", 429);
			response.headers.set("retry-after", "60");
			return response;
		}
		deviceStarts.push(at);
		let form = await formBody(request);
		if (form instanceof Response) return form;
		let client = registered(single(form, "client_id"));
		if (!client) return oauthError("invalid_client", "Unknown client_id", 401);
		if (!client.device) {
			return oauthError(
				"unauthorized_client",
				`This app didn't register for ${DEVICE_GRANT}; register it with that grant type`,
			);
		}
		let requested = single(form, "resource");
		if (requested === "") return oauthError("invalid_request", "resource is repeated");
		if (requested !== undefined && !resources.includes(requested)) {
			return oauthError("invalid_target", `The resources are ${resources.join(" and ")}`);
		}
		let scope = single(form, "scope");
		if (scope === "") return oauthError("invalid_request", "scope is repeated");
		let target = requested ?? resource;
		try {
			let now = await storedNow();
			// A new user code may collide with one still kept: a fresh pair then, a few times at most.
			for (let attempt = 0; attempt < 3; attempt++) {
				let device = newDeviceCode();
				let userCode = newUserCode();
				let stored: OAuthDeviceRecord = {
					deviceHash: device.hash,
					userCode: userCodeDigest(normalUserCode(userCode)!),
					clientId: client.key,
					clientName: client.name,
					resource: target,
					scopes: scopesAt(target, scope),
					createdAt: now,
					expiresAt: new Date(now.getTime() + DEVICE_MS),
					intervalSeconds: DEVICE_INTERVAL_SECONDS,
				};
				let started;
				try {
					started = await storage.oauth.startDevice(stored, DEVICE_WAITING_LIMIT);
				} catch (err) {
					if (err instanceof StorageError && err.failure === "conflict") continue;
					throw err;
				}
				if (!started) break;
				let verification = `${origin}/oauth/device`;
				return json({
					device_code: device.code,
					user_code: userCode,
					verification_uri: verification,
					verification_uri_complete: `${verification}?user_code=${userCode}`,
					expires_in: Math.round(DEVICE_MS / 1_000),
					interval: DEVICE_INTERVAL_SECONDS,
				});
			}
		} catch (err) {
			if (!(err instanceof StorageError)) throw err;
		}
		let response = oauthError(
			"temporarily_unavailable",
			"Too many sign-ins are waiting; try again in a minute",
			503,
		);
		response.headers.set("retry-after", "60");
		return response;
	});

	let deviceResumeName = secure ? "__Host-chopin_oauth_device" : "chopin_oauth_device";
	let deviceResumeContext = `chopin:oauth-device:v1:${origin}`;

	function deviceCookie(value: string, maxAge: number): string {
		return [
			`${deviceResumeName}=${value}`,
			"Path=/",
			"HttpOnly",
			"SameSite=Lax",
			`Max-Age=${Math.floor(maxAge / 1_000)}`,
			...(secure ? ["Secure"] : []),
		].join("; ");
	}

	/** The user code a browser brought, kept in a sealed cookie under `id` so no address carries it. */
	async function keptCode(request: Request, id: string): Promise<string | undefined> {
		let cookie = request.headers.get("cookie")?.split(";").map(part => part.trim())
			.filter(part => part.startsWith(`${deviceResumeName}=`));
		if (cookie?.length !== 1) return undefined;
		try {
			let kept = (await decrypted(
				await resumeKey,
				deviceResumeContext,
				new Uint8Array(Buffer.from(cookie[0]!.slice(deviceResumeName.length + 1), "base64url")),
			)) as { id?: unknown; expiresAt?: unknown; code?: unknown };
			if (
				kept.id !== id || typeof kept.expiresAt !== "string"
				|| new Date(kept.expiresAt) <= clock() || typeof kept.code !== "string"
			) return undefined;
			return kept.code;
		} catch {
			return undefined;
		}
	}

	/** Answers with `response` after keeping `code` in the sealed cookie for the page at `id`. */
	async function keepCode(code: string, id: string, response: Response): Promise<Response> {
		let sealed = await encrypted(await resumeKey, deviceResumeContext, {
			id,
			expiresAt: new Date(clock().getTime() + RESUME_MS).toISOString(),
			code,
		});
		let headers = new Headers(response.headers);
		headers.append(
			"set-cookie",
			deviceCookie(Buffer.from(sealed).toString("base64url"), RESUME_MS),
		);
		return new Response(response.body, { status: response.status, headers });
	}

	/**
	 * Each browser login's user code lookups in the last ten minutes, by when, less those that matched
	 * a sign-in waiting. A lookup takes its place before it reads storage and gives it back once it
	 * matched, so lookups made at once can't pass the bound together.
	 */
	let codeLookups = new Map<string, number[]>();
	function lookupsOf(sessionId: string): number[] {
		let since = clock().getTime() - WRONG_CODES_WINDOW_MS;
		let recent = (codeLookups.get(sessionId) ?? []).filter(time => time > since);
		if (recent.length) codeLookups.set(sessionId, recent);
		else codeLookups.delete(sessionId);
		return recent;
	}
	/** A place for one more lookup by `sessionId`, or undefined once its five are taken. */
	function reserveLookup(sessionId: string): { at: number } | undefined {
		// Keeps the map bounded: logins with no recent lookup are dropped first.
		if (codeLookups.size > 10_000) {
			for (let id of codeLookups.keys()) lookupsOf(id);
		}
		let recent = lookupsOf(sessionId);
		if (recent.length >= WRONG_CODES_ALLOWED) return undefined;
		let place = { at: clock().getTime() };
		codeLookups.set(sessionId, [...recent, place.at]);
		return place;
	}
	function giveBackLookup(sessionId: string, place: { at: number }): void {
		let recent = codeLookups.get(sessionId) ?? [];
		let index = recent.indexOf(place.at);
		if (index >= 0) recent.splice(index, 1);
	}

	function codeEntryPage(typed: string | undefined, problemText?: string, status = 200): Response {
		let body = `<h1>Connect a device to Chopin</h1>
<p>Enter the code your device shows. It looks like <strong>BCDF-GHJK</strong>.</p>
${problemText ? `<p class="warn">${escaped(problemText)}</p>` : ""}
<form method="post" action="/oauth/device" class="stacked">
<label for="user_code">Code</label>
<input id="user_code" name="user_code" autocomplete="off" autocapitalize="characters" spellcheck="false" maxlength="16" value="${
			escaped(typed ?? "")
		}" required>
<button type="submit" class="primary">Continue</button>
</form>`;
		return page("Connect a device to Chopin", body, status, [origin]);
	}

	/**
	 * What a device consent page carries. `consent` ties this login to the code it looked up and is
	 * checked before anything is read, so a decision can't look up codes its login never entered;
	 * `request` ties it to exactly the request the page showed, checked once that is read.
	 */
	function deviceConsentToken(sessionId: string, code: string): string {
		return createHmac("sha256", consentKey).update(JSON.stringify(["device-code", sessionId, code]))
			.digest("base64url");
	}
	function tokenMatches(expected: string, presented: string | undefined): boolean {
		let wanted = Buffer.from(expected);
		let actual = Buffer.from(presented ?? "");
		return actual.length === wanted.length && timingSafeEqual(actual, wanted);
	}
	function deviceRequestToken(sessionId: string, waiting: OAuthDeviceRecord): string {
		return createHmac("sha256", consentKey).update(JSON.stringify([
			"device",
			sessionId,
			Buffer.from(waiting.deviceHash).toString("base64url"),
			waiting.clientId,
			waiting.resource,
			waiting.scopes,
			waiting.expiresAt.toISOString(),
		])).digest("base64url");
	}

	function deviceConsentPage(
		authenticated: AuthenticatedSession,
		waiting: OAuthDeviceRecord,
		code: string,
	): Response {
		let shown = `${code.slice(0, 4)}-${code.slice(4)}`;
		let name = escaped(waiting.clientName);
		let body = `<h1>Connect ${escaped(midSentence(waiting.clientName))} on another device?</h1>
<p>${name} will act as <strong>${escaped(authenticated.user.login)}</strong> at ${
			escaped(resourceWords(waiting.resource))
		}. It will be able to:</p>
<ul>${waiting.scopes.map(scope => `<li>${escaped(SCOPE_WORDS[scope] ?? scope)}</li>`).join("")}</ul>
<p>Approve only if you started this sign-in yourself, on a device you control, and it shows <strong>${shown}</strong>.</p>
<p class="warn">Never approve a code someone else sent you: it would let their device act as you.</p>
<p class="muted">You can disconnect it at any time under Connected apps in your Chopin account menu. It also disconnects when you sign out of this browser session, when this sign-in ends early (as when Chopin no longer admits you or GitHub stops taking it), and after 30 days unused or 90 days after you approve, whichever comes first.</p>
<form method="post" action="/oauth/device/decide">
<input type="hidden" name="user_code" value="${escaped(code)}">
<input type="hidden" name="consent" value="${
			escaped(deviceConsentToken(authenticated.session.id, code))
		}">
<input type="hidden" name="request" value="${
			escaped(deviceRequestToken(authenticated.session.id, waiting))
		}">
<button type="submit" name="decision" value="deny">Cancel</button>
<button type="submit" name="decision" value="approve" class="primary">Approve</button>
</form>`;
		return page(`Connect ${midSentence(waiting.clientName)}`, body, 200, [origin]);
	}

	router.on("GET", "/oauth/device", (request, url) =>
		unavailableAsPage(async () => {
			let typed = single(url.searchParams, "user_code");
			if (typed !== undefined) {
				// Off the address at once: the code stays in a sealed cookie, not in history or referrers.
				let id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
				let moved = new Response(null, {
					status: 303,
					headers: {
						location: `/oauth/device?resume=${id}`,
						"cache-control": "no-store",
						"referrer-policy": "no-referrer",
					},
				});
				return keepCode(typed.slice(0, 32), id, moved);
			}
			let resume = single(url.searchParams, "resume");
			let kept = resume ? await keptCode(request, resume) : undefined;
			let { authenticated, fresh } = await signedIn(request);
			if (!authenticated || !fresh) {
				// Back from GitHub and still not signed in afresh: never send the browser round again.
				if (single(url.searchParams, "signed") !== undefined) {
					return problem("Chopin couldn't sign you in", "Start again on your device.");
				}
				let id = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("base64url");
				let response = await dependencies.signIn(
					`/oauth/device?resume=${id}&signed=1`,
					authenticated?.user.id,
				);
				return kept === undefined ? response : keepCode(kept, id, response);
			}
			if (!await admitted(authenticated)) {
				return problem(
					"This Chopin doesn't admit your GitHub account",
					"Ask whoever runs this Chopin to admit it, then start again on your device.",
					403,
				);
			}
			let response = codeEntryPage(kept);
			if (resume) response.headers.append("set-cookie", deviceCookie("", 0));
			return response;
		}));

	/** The signed-in, fresh, admitted person a device page posts for, or the page that refuses it. */
	async function devicePoster(
		request: Request,
	): Promise<{ authenticated: AuthenticatedSession; form: URLSearchParams } | Response> {
		if (!ownOrigin(config, request.headers.get("origin"))) {
			return problem(
				"This didn't come from Chopin's page",
				"Open the address your device shows and start again.",
				403,
			);
		}
		let form = await formBody(request);
		if (form instanceof Response) {
			return problem(
				"This can't be read",
				"Start again on your device.",
				form.status === 503 ? 503 : 400,
			);
		}
		let { authenticated, fresh } = await signedIn(request);
		if (!authenticated || !fresh) {
			return problem(
				"Your sign-in has expired",
				"Connecting a device needs a GitHub sign-in from the last ten minutes. Open the address your device shows again.",
				403,
			);
		}
		if (!await admitted(authenticated)) {
			return problem(
				"This Chopin doesn't admit your GitHub account",
				"Ask whoever runs this Chopin to admit it, then start again on your device.",
				403,
			);
		}
		return { authenticated, form };
	}

	/** The device authorization still waiting under a typed user code, or why there is none. */
	async function waitingFor(
		typed: string | undefined,
	): Promise<{ code: string; waiting: OAuthDeviceRecord } | undefined> {
		let code = typed === undefined ? undefined : normalUserCode(typed);
		let waiting = code ? await storage.oauth.deviceByUserCode(userCodeDigest(code)) : undefined;
		if (!code || !waiting || waiting.decision || waiting.expiresAt <= await storedNow()) {
			return undefined;
		}
		return { code, waiting };
	}

	router.on("POST", "/oauth/device", request =>
		unavailableAsPage(async () => {
			let posted = await devicePoster(request);
			if (posted instanceof Response) return posted;
			let { authenticated, form } = posted;
			let sessionId = authenticated.session.id;
			let place = reserveLookup(sessionId);
			if (!place) {
				return problem(
					"Too many codes didn't match",
					"Wait ten minutes, then enter the code your device shows now.",
					429,
				);
			}
			let typed = single(form, "user_code");
			let found = await waitingFor(typed);
			if (found) giveBackLookup(sessionId, place);
			else {
				return codeEntryPage(
					typed,
					"That code doesn't match a sign-in waiting here, or it has expired. Check it, or start again on your device for a new one.",
					400,
				);
			}
			return deviceConsentPage(authenticated, found.waiting, found.code);
		}));

	router.on("POST", "/oauth/device/decide", request =>
		unavailableAsPage(async () => {
			let posted = await devicePoster(request);
			if (posted instanceof Response) return posted;
			let { authenticated, form } = posted;
			let sessionId = authenticated.session.id;
			let notShown = () =>
				problem(
					"This approval has expired",
					"Approving needs the page Chopin showed this browser. Open the address your device shows again.",
					403,
				);
			let stale = () =>
				problem(
					"This sign-in can't be decided any more",
					"It expired, or it was already approved or cancelled. Start again on your device.",
				);
			// Before anything is read: only a code this login looked up through the bounded page is
			// decided here, and any other is answered the same whether or not such a code is waiting.
			let code = normalUserCode(single(form, "user_code") ?? "");
			if (!code || !tokenMatches(deviceConsentToken(sessionId, code), single(form, "consent"))) {
				return notShown();
			}
			let found = await waitingFor(code);
			if (!found) return stale();
			let { waiting } = found;
			if (!tokenMatches(deviceRequestToken(sessionId, waiting), single(form, "request"))) {
				return notShown();
			}
			let now = await storedNow();
			if (single(form, "decision") !== "approve") {
				// A cancel that came after another decision, or after the expiry, changed nothing.
				if (!await storage.oauth.denyDevice(waiting.deviceHash, now)) return stale();
				return page(
					"Cancelled",
					`<h1>Cancelled</h1><p>${
						escaped(waiting.clientName)
					} won't be connected. You can close this page.</p>`,
				);
			}
			let outcome = await storage.oauth.approveDevice(waiting.deviceHash, {
				id: crypto.randomUUID(),
				userId: authenticated.user.id,
				clientId: waiting.clientId,
				resource: waiting.resource,
				scopes: waiting.scopes,
				sessionId: authenticated.session.id,
				createdAt: now,
				// The device code redeems the grant: its digest is the grant's code, until the request expires.
				codeHash: waiting.deviceHash,
				codeChallenge: "",
				redirectUri: "",
				codeExpiresAt: waiting.expiresAt,
				generation: 0,
				usedAt: now,
			}, {
				id: waiting.clientId,
				name: waiting.clientName,
				redirectUris: [],
				createdAt: now,
				usedAt: now,
			});
			if (outcome === "decided") return stale();
			if (outcome === "refused" && await pending(authenticated.user.id)) {
				return problem(
					"GitHub couldn't confirm your authorization of Chopin just now",
					"Try again in a few minutes, from your device.",
					503,
				);
			}
			if (outcome === "refused") {
				return problem(
					"Your Chopin sign-in ended before the approval was saved",
					"Sign in again, then start again on your device.",
					403,
				);
			}
			return page(
				"Connected",
				`<h1>Connected</h1><p>${escaped(waiting.clientName)} is connected as <strong>${
					escaped(authenticated.user.login)
				}</strong>. Return to your device; you can close this page.</p>`,
			);
		}));

	/** A device client's poll: pending, slow down, denied, expired, or its tokens, once. */
	async function redeemDevice(
		form: URLSearchParams,
		client: Pick<Client, "key" | "device">,
		proof: DPoPProof | undefined,
	): Promise<Response> {
		if (!client.device) {
			return oauthError("unauthorized_client", `This app didn't register for ${DEVICE_GRANT}`);
		}
		let code = single(form, "device_code");
		if (!code || !isDeviceCode(code)) {
			return oauthError("invalid_request", "device_code is required");
		}
		let deviceHash = codeHash(code);
		let waiting = await storage.oauth.device(deviceHash);
		if (!waiting || waiting.clientId !== client.key) {
			return oauthError("invalid_grant", "The device code is not one this app was given");
		}
		let requested = single(form, "resource");
		if (requested !== undefined && requested !== waiting.resource) {
			return oauthError("invalid_target", "resource differs from the device authorization's");
		}
		let now = await storedNow();
		if (waiting.decision === "denied") return oauthError("access_denied", "The person declined");
		if (waiting.decision === "approved") {
			let grant = waiting.grantId ? await storage.oauth.grant(waiting.grantId) : undefined;
			if (!grant || grant.endedAt) return oauthError("invalid_grant", "The grant has ended");
			if (grant.generation === 0 && grant.codeExpiresAt <= now) {
				return oauthError("expired_token", "The device code has expired; start again");
			}
			// A device code is a code: its proof is spent once, before anything changes, so a proof
			// sent again changes nothing, and it binds the grant to its key, as an authorization code's
			// does.
			let refused = await spend(proof);
			if (refused) return refused;
			if (grant.generation > 0) {
				// A device code redeemed twice: whoever holds the first answer may not be this client.
				await storage.oauth.revoke(grant.id, now);
				return oauthError("invalid_grant", "The device code was already used");
			}
			// Before the code is spent, as for an authorization code.
			await storage.oauth.useClient(client.key, now);
			let redeemed = await storage.oauth.redeem(grant.id, now, proof?.jkt);
			// While GitHub's answer about the person is pending, nothing is minted and nothing changes:
			// the device polls again.
			if (redeemed === "pending") return pendingAnswer();
			if (!redeemed) {
				await storage.oauth.revoke(grant.id, now);
				return oauthError("invalid_grant", "The device code was already used");
			}
			return issued(grant, 1, clock());
		}
		if (waiting.expiresAt <= now) {
			return oauthError("expired_token", "The device code has expired; start again");
		}
		let polled = await storage.oauth.pollDevice(deviceHash, now);
		if (polled?.slowDown) {
			return json({
				error: "slow_down",
				error_description: `Poll at most every ${polled.intervalSeconds} seconds`,
				interval: polled.intervalSeconds,
			}, 400);
		}
		return oauthError("authorization_pending", "Waiting for the person to approve");
	}

	/** A launch's token for one resource, for its credential and its machine's token (RFC 8693). */
	async function exchanged(form: URLSearchParams, request: Request): Promise<Response> {
		if (!exchange) {
			return oauthError("unsupported_grant_type", "This Chopin doesn't exchange launch tokens");
		}
		let asked = exchangeAsked(form, exchange.resources, request);
		if ("refused" in asked) return exchangeRefused(asked.refused);
		let answer = await exchange.mint(asked);
		if ("refused" in answer) return exchangeRefused(answer.refused);
		let left = Math.floor((answer.expiresAt - clock().getTime()) / 1_000);
		// Its credential ran out while the token was made: a token no use could take is no answer.
		if (left <= 0) {
			return exchangeRefused({
				error: "invalid_grant",
				description: "The credential expired while its token was made; ask with a renewed one",
				reason: "credential-invalid",
			});
		}
		return json({
			access_token: answer.token,
			issued_token_type: ACCESS_TOKEN_TYPE,
			token_type: "Bearer",
			expires_in: left,
			...(answer.identity ? { identity: answer.identity } : {}),
			...(answer.starter ? { starter: answer.starter } : {}),
		});
	}

	router.on("POST", "/oauth/token", async request => {
		let form = await formBody(request);
		if (form instanceof Response) return form;
		// The machine's own token authenticates an exchange (RFC 8693 section 2.1): no client is.
		if (single(form, "grant_type") === TOKEN_EXCHANGE) return await exchanged(form, request);
		let client = known(single(form, "client_id"));
		if (!client) return oauthError("invalid_client", "Unknown client_id", 401);
		if (
			client.byDocument
			&& (form.has("client_secret") || form.has("client_assertion")
				|| request.headers.has("authorization"))
		) {
			// Such an app is a public client, so a request that authenticates it is refused, as the
			// client ID metadata document draft asks.
			return oauthError(
				"invalid_client",
				"This app's token requests carry no client authentication",
				401,
			);
		}
		let dpop = await readProof(request, `${origin}/oauth/token`, clock());
		if (dpop.kind === "invalid") return oauthError("invalid_dpop_proof", dpop.description);
		let proof = dpop.kind === "valid" ? dpop.proof : undefined;
		try {
			let grantType = single(form, "grant_type");
			if (grantType === "authorization_code") {
				return await redeemCode(form, client.key, proof);
			}
			if (grantType === "refresh_token") return await refresh(form, client.key, proof);
			if (grantType === DEVICE_GRANT) return await redeemDevice(form, client, proof);
			return oauthError(
				"unsupported_grant_type",
				exchange
					? `Only authorization_code, refresh_token, ${DEVICE_GRANT} and token exchange`
					: `Only authorization_code, refresh_token and ${DEVICE_GRANT}`,
			);
		} catch (err) {
			if (err instanceof StorageError) return storageDown();
			throw err;
		}
	});

	/** The signed-in person asking, or the answer to give instead: 401 or a retry. */
	async function askingPerson(request: Request): Promise<AuthenticatedSession | Response> {
		try {
			return await sessions.authenticate(request)
				?? json({ error: "authentication required" }, 401);
		} catch (err) {
			return unavailable(err);
		}
	}

	function unavailable(err: unknown): Response {
		if (err instanceof GitHubError && err.status === 401) {
			return json({ error: "authentication required" }, 401);
		}
		if (
			(err instanceof StorageError && err.failure === "unavailable")
			|| (err instanceof GitHubError && (err.status === 429 || err.status >= 500))
		) {
			return json({ error: "try again" }, 503, { "retry-after": "1" });
		}
		throw err;
	}

	/**
	 * Whether `grant` can still act for its person, at this Chopin's `/mcp` or its agent link, as
	 * accepting and refreshing decide.
	 */
	function acting(grant: OAuthGrantRecord, now: Date): boolean {
		return standing(grant, now) && resources.includes(grant.resource);
	}

	function connectedApp(
		grant: OAuthGrantRecord,
		client: OAuthClientRecord | undefined,
		sessionId: string,
	) {
		// An authorization that named no redirect went to the client's one registered redirect. A
		// redirect that can't be read still lists the grant, so the person can disconnect it.
		let target = parsed(
			grant.redirectUri || (client?.redirectUris.length === 1 ? client.redirectUris[0]! : ""),
		);
		return {
			id: grant.id,
			name: client?.name ?? "An unnamed app",
			redirectHost: target?.host ?? "",
			loopback: !!target && loopback(target),
			scopes: [...grant.scopes],
			approvedAt: grant.createdAt.toISOString(),
			lastUsedAt: grant.usedAt.toISOString(),
			thisSession: grant.sessionId === sessionId,
			acknowledged: !!grant.acknowledgedAt,
		} satisfies ConnectedApp;
	}

	/** One of the asking person's grants that can still act, or the answer to give instead. */
	async function own(
		request: Request,
		id: string,
	): Promise<{ asking: AuthenticatedSession; grant: OAuthGrantRecord; now: Date } | Response> {
		if (!ownOrigin(config, request.headers.get("origin"))) {
			return json({ error: "origin is not allowed" }, 403);
		}
		let asking = await askingPerson(request);
		if (asking instanceof Response) return asking;
		let read = await storage.oauth.grantNow(id, clock()).catch(unavailable);
		if (read instanceof Response) return read;
		if (!read || read.grant.userId !== asking.user.id) {
			return json({ error: "no such connected app" }, 404);
		}
		return { asking, ...read };
	}

	router.on("GET", "/api/oauth/grants", async request => {
		let asking = await askingPerson(request);
		if (asking instanceof Response) return asking;
		try {
			let now = await storedNow();
			let grants = (await storage.oauth.list(asking.user.id)).filter(grant => acting(grant, now));
			let clients = new Map<string, OAuthClientRecord | undefined>();
			for (let grant of grants) {
				if (!clients.has(grant.clientId)) {
					clients.set(grant.clientId, await storage.oauth.client(grant.clientId));
				}
			}
			return json(
				{
					grants: grants.map(grant =>
						connectedApp(grant, clients.get(grant.clientId), asking.session.id)
					),
				} satisfies ConnectedAppList,
			);
		} catch (err) {
			return unavailable(err);
		}
	});

	router.on("DELETE", "/api/oauth/grants/:id", async (request, _url, params) => {
		let found = await own(request, params.id!);
		if (found instanceof Response) return found;
		try {
			await storage.oauth.revoke(found.grant.id, clock());
		} catch (err) {
			return unavailable(err);
		}
		return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
	});

	router.on("POST", "/api/oauth/grants/:id/acknowledge", async (request, _url, params) => {
		let found = await own(request, params.id!);
		if (found instanceof Response) return found;
		let { asking, grant, now } = found;
		if (!acting(grant, now)) return json({ error: "no such connected app" }, 404);
		if (grant.sessionId === asking.session.id) {
			// The browser that approved it saw the consent page; the notice is for the others.
			return json({ error: "acknowledge it from another browser session" }, 409);
		}
		try {
			await storage.oauth.acknowledge(grant.id, now);
		} catch (err) {
			return unavailable(err);
		}
		return new Response(null, { status: 204, headers: { "cache-control": "no-store" } });
	});

	router.on("POST", "/oauth/revoke", async request => {
		let form = await formBody(request);
		if (form instanceof Response) return form;
		let token = single(form, "token");
		let client = known(single(form, "client_id"));
		if (!token) return oauthError("invalid_request", "token is required");
		let now = clock();
		let dpop = await readProof(request, `${origin}/oauth/revoke`, now);
		if (dpop.kind === "invalid") return oauthError("invalid_dpop_proof", dpop.description);
		let refreshClaims = tokens.readRefresh(token);
		let grantId = refreshClaims?.grantId
			?? resources.map(target => tokens.readAccess(token, target, now)?.grantId).find(Boolean);
		try {
			let grant = grantId ? await storage.oauth.grant(grantId) : undefined;
			// RFC 7009: an unknown or already ended token is answered as revoked.
			if (!grant || grant.clientId !== client?.key || grant.endedAt) return json({});
			if (refreshClaims && grant.dpopJkt) {
				// A bound grant's refresh token alone ends nothing, as it refreshes nothing. A live
				// access token still revokes its grant: whoever holds one can act for its hour anyway.
				let proof = dpop.kind === "valid" ? dpop.proof : undefined;
				if (proof?.jkt !== grant.dpopJkt) {
					return oauthError(
						"invalid_dpop_proof",
						"This refresh token is bound to a key: send a DPoP proof made with it",
					);
				}
				let refused = await spend(proof);
				if (refused) return refused;
			}
			await storage.oauth.revoke(grant.id, now);
		} catch (err) {
			// Answered as revoked, the app would forget a grant that may still act for its person.
			if (err instanceof StorageError) return storageDown();
			throw err;
		}
		return json({});
	});

	/** Who `grantId` acts for at `target` now, with at most `scopes`: read from storage each time. */
	async function person(
		grantId: string,
		target: string,
		scopes?: readonly string[],
	): Promise<OAuthPerson | undefined> {
		// Each read of the grant comes with the store's time, which judges its 30 and 90 days.
		let read = await storage.oauth.grantNow(grantId, clock());
		if (!read || read.grant.resource !== target || !standing(read.grant, read.now)) {
			return undefined;
		}
		let { grant } = read;
		let held = await login(grant.userId);
		if (!held || held.user.id !== grant.userId) return undefined;
		// The grant again, the last thing read: one revoked while the login was found doesn't pass.
		let still = await storage.oauth.grantNow(grantId, clock());
		if (!still || still.grant.userId !== grant.userId || !standing(still.grant, still.now)) {
			return undefined;
		}
		return {
			grantId: grant.id,
			sessionId: grant.sessionId,
			user: { id: held.user.id, login: held.user.login, avatarUrl: held.user.avatarUrl },
			githubToken: held.access.token,
			scopes: (scopes ?? grant.scopes).filter(scope => grant.scopes.includes(scope)),
		};
	}

	return {
		resource,
		metadata: resourceMetadata,
		agent: { resource: agentResource, metadata: agentMetadata },
		async accept(token, target = resource) {
			if (!resources.includes(target)) return undefined;
			let claims = tokens.readAccess(token, target, clock());
			if (!claims) return undefined;
			try {
				return await person(claims.grantId, target, claims.scopes);
			} catch (err) {
				if (err instanceof StorageError) throw new TokenCheckUnavailable({ cause: err });
				throw err;
			}
		},
		current: (grantId, target) => person(grantId, target),
		async signingOut(sessionId) {
			await storage.oauth.signOut(sessionId, clock());
		},
		// As of the earlier clock: forgetting a row late is always safe, so neither a process's clock
		// nor the database's running ahead forgets a code or a DPoP proof early.
		async sweep() {
			let now = clock();
			// A clean-up, not a request: it may take as long as it takes.
			let stored = dependencies.storage.now ? await dependencies.storage.now() : now;
			return dependencies.storage.oauth.sweep(stored < now ? stored : now);
		},
		serveExchange(mint, audiences) {
			exchange = {
				mint,
				resources: new Map(
					audiences.map(audience => [origin + EXCHANGE_PATHS[audience], audience]),
				),
			};
		},
	};
}
