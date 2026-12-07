import { createHash } from "node:crypto";

import {
	COPILOT_API_VERSION,
	copilotClientHeaders,
} from "@bastani/atomic-ai/api/github-copilot-headers";

import { TwoClockMoment } from "../two-clocks";

/**
 * Copilot's model API, which routes each account to its own host. It takes a GitHub token itself,
 * as Copilot's own CLI and Atomic send one, from whichever app the token came from.
 */
export const COPILOT_MODEL_API = "https://api.githubcopilot.com";

/** What Copilot's model API is sent with a GitHub token itself: the integration Copilot's CLI is. */
export const COPILOT_RAW_TOKEN_HEADERS = { "copilot-integration-id": "copilot-developer-cli" };

/** How long Copilot's answer about a GitHub token is relied on before Copilot is asked again. */
export const COPILOT_ANSWER_MS = 30 * 60_000;

/** The longest Copilot's word on when to ask again is waited for. */
const MAX_RETRY_MS = 60 * 60_000;

/** How Copilot says an account can't use Copilot, in the body of its 403. */
const NOT_AUTHORIZED = /not authorized to use this copilot feature/i;

/** The most of a refusal's body that is read for what it says. */
const REFUSAL_BYTES = 4 * 1024;

/**
 * A GitHub token Copilot's model API refused to authenticate (401): revoked, expired, or a kind
 * Copilot doesn't take. It says nothing about the account, only that this token reaches no Copilot.
 */
export class CopilotTokenRefused extends Error {
	override name = "CopilotTokenRefused";
}

/**
 * Copilot's model API couldn't say whether it takes a GitHub token: it couldn't be reached, it
 * failed, or it refused for its rate limit. `retryAt` (milliseconds since the epoch) is when it said
 * to ask again, where it said.
 */
export class CopilotUnavailable extends Error {
	override name = "CopilotUnavailable";
	constructor(message: string, readonly retryAt?: number) {
		super(message);
	}
}

/** The most of a model list's answer that is read: Copilot's is some tens of kilobytes. */
const MODEL_LIST_BYTES = 4 * 1024 * 1024;

/**
 * Copilot's model list for an account, the body of its `GET /models` as JSON, and the host that
 * answered it (`baseUrl`, which Atomic's reading of the list depends on). Model metadata only.
 */
export type CopilotModelList = { list: unknown; baseUrl: string };

/**
 * What Copilot's model API takes for a GitHub token, relied on until `expiresAt` (milliseconds since
 * the epoch): the GitHub token itself (`raw`), sent to `COPILOT_MODEL_API` alone with
 * `COPILOT_RAW_TOKEN_HEADERS`, with the account's model list Copilot answered (`models`), where it
 * could be read; or a Copilot token, at `api` where it names the account's own host.
 */
export type CopilotToken = {
	token: string;
	expiresAt: number;
	api?: string;
	raw?: true;
	models?: CopilotModelList;
};

/**
 * What Copilot's model API takes for a GitHub token; undefined when Copilot says the account can't
 * use Copilot.
 */
export type CopilotTokenCheck = (githubToken: string) => Promise<CopilotToken | undefined>;

/**
 * The headers a model list is read with, as Atomic reads the account's list (its client's headers
 * and Copilot's API version, which decide what the list holds), with `token` as the bearer and,
 * for a GitHub token itself, the integration Copilot's CLI is.
 */
function listHeaders(token: string, raw: boolean): Headers {
	let headers = new Headers(copilotClientHeaders(token));
	headers.set("accept", "application/json");
	headers.set("authorization", `Bearer ${token}`);
	headers.set("x-github-api-version", COPILOT_API_VERSION);
	if (raw) {
		for (let [name, value] of Object.entries(COPILOT_RAW_TOKEN_HEADERS)) headers.set(name, value);
	}
	return headers;
}

/**
 * A model list's answer as JSON; undefined when it can't be read, is too long, or holds `secret`,
 * the token it was asked with, which nothing derived from it may carry.
 */
async function listed(response: Response, secret: string): Promise<unknown> {
	try {
		let text = await response.text();
		if (text.length > MODEL_LIST_BYTES || text.includes(secret)) return undefined;
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

/**
 * Whether Copilot refused for its rate limit rather than for the token: a 429, or a 403 that says
 * when to try again (`Retry-After`) or that no request is left (`X-RateLimit-Remaining: 0`).
 */
function throttled(response: Response): boolean {
	return response.status === 429
		|| response.status === 403
			&& (response.headers.has("retry-after")
				|| response.headers.get("x-ratelimit-remaining")?.trim() === "0");
}

/**
 * Whether Copilot's answer to a request sent with a GitHub token says the token may no longer reach
 * Copilot: it refused to authenticate it (401), or refused the account (403), but not for its rate
 * limit.
 */
export function copilotRefusal(response: Response): boolean {
	return response.status === 401 || response.status === 403 && !throttled(response);
}

/**
 * When Copilot said to ask again, from its `Retry-After` (seconds or a date) or, out of requests,
 * its `X-RateLimit-Reset` (seconds since the epoch), never more than an hour away.
 */
function retryAt(response: Response, now: number): number | undefined {
	let after = response.headers.get("retry-after")?.trim();
	let at: number | undefined;
	if (after) {
		at = /^\d+$/.test(after) ? now + Number(after) * 1000 : Date.parse(after);
	} else if (response.headers.get("x-ratelimit-remaining")?.trim() === "0") {
		let reset = Number(response.headers.get("x-ratelimit-reset"));
		if (reset > 0) at = reset * 1000;
	}
	return at === undefined || !Number.isFinite(at) ? undefined : Math.min(at, now + MAX_RETRY_MS);
}

/**
 * Copilot's model list for the account `token` is for: the one its answer kept, else read from
 * the account's own Copilot host with the Copilot token (a GitHub token Copilot takes itself, only
 * from `COPILOT_MODEL_API`), as Atomic reads it, never once the token has expired and following no
 * redirect. Undefined when Copilot refuses it or the answer can't be read; nothing is logged.
 */
export async function copilotModels(
	token: CopilotToken,
	options: { copilotApi?: string; fetch?: typeof fetch; clock?: () => number } = {},
): Promise<CopilotModelList | undefined> {
	if (token.models) return token.models;
	let copilotApi = options.copilotApi ?? COPILOT_MODEL_API;
	let baseUrl = token.raw ? copilotApi : token.api ?? copilotApi;
	if (token.expiresAt <= (options.clock ?? Date.now)()) return undefined;
	let response = await (options.fetch ?? fetch)(`${baseUrl}/models`, {
		headers: listHeaders(token.token, token.raw === true),
		redirect: "manual",
		signal: AbortSignal.timeout(10_000),
	});
	if (!response.ok) {
		await response.body?.cancel();
		return undefined;
	}
	let list = await listed(response, token.token);
	return list === undefined ? undefined : { list, baseUrl };
}

/**
 * Asks Copilot's model API whether it takes `githubToken`, the person's GitHub sign-in or the token
 * they connected, by reading the account's model list with it, as Copilot's own CLI and Atomic send
 * a GitHub token: no question goes to GitHub's API, so none counts against the person's GitHub rate
 * limit. One answer says both whether the account has Copilot and which models it offers. Copilot
 * taking it is the GitHub token itself, relied on for `COPILOT_ANSWER_MS`, with the model list;
 * Copilot refusing the account (a 403 that says "not authorized to use this Copilot feature": no
 * Copilot subscription, or one that doesn't allow this) is undefined. Throws `CopilotTokenRefused`
 * when Copilot refuses to authenticate the token (401), and `CopilotUnavailable`, with when to ask
 * again where Copilot said, when it couldn't be asked, failed, refused for its rate limit, or
 * answered any other 403; neither says anything about the account.
 */
export function copilotTokenCheck(
	options: { copilotApi?: string; fetch?: typeof fetch; clock?: () => number } = {},
): CopilotTokenCheck {
	let send = options.fetch ?? fetch;
	let copilotApi = options.copilotApi ?? COPILOT_MODEL_API;
	let clock = options.clock ?? Date.now;
	return async githubToken => {
		let response: Response;
		try {
			response = await send(`${copilotApi}/models`, {
				headers: listHeaders(githubToken, true),
				redirect: "manual",
				signal: AbortSignal.timeout(10_000),
			});
		} catch {
			throw new CopilotUnavailable("Copilot's model API can't be reached");
		}
		if (response.ok) {
			// The account's own model list, kept with the answer for its model picker.
			let list = await listed(response, githubToken);
			return {
				token: githubToken,
				expiresAt: clock() + COPILOT_ANSWER_MS,
				raw: true,
				...(list === undefined ? {} : { models: { list, baseUrl: copilotApi } }),
			};
		}
		let answered = `Copilot's model API answered ${response.status} to the GitHub token`;
		if (response.status === 403 && !throttled(response)) {
			let said = await response.text().catch(() => "");
			if (NOT_AUTHORIZED.test(said.slice(0, REFUSAL_BYTES))) return undefined;
		} else await response.body?.cancel();
		if (response.status === 401) throw new CopilotTokenRefused(answered);
		throw new CopilotUnavailable(answered, retryAt(response, clock()));
	};
}

/**
 * Whether Copilot says the account of a GitHub token can't use Copilot (`check` answering none),
 * asked once for every caller at a time and held for `COPILOT_ANSWER_MS` by both `clock` and
 * `monotonic`, so neither a wall clock set back nor a suspend stretches it, as Copilot's other answers
 * about a token are, by a digest of the token: Copilot isn't asked each time someone opens History.
 * A question Copilot couldn't answer says nothing (false) and isn't held.
 */
export function heldCopilotRefusals(
	check: CopilotTokenCheck,
	clock: () => number = Date.now,
	monotonic: () => number = () => performance.now(),
): (githubToken: string) => Promise<boolean> {
	/** Each answer, held by both clocks from when it was asked (`TwoClockMoment`). */
	let held = new Map<string, { at: TwoClockMoment; refused: Promise<boolean> }>();
	let holds = (entry: { at: TwoClockMoment }) => entry.at.left(COPILOT_ANSWER_MS) > 0;
	return githubToken => {
		let key = createHash("sha256").update(githubToken).digest("hex");
		let entry = held.get(key);
		if (entry && holds(entry)) return entry.refused;
		for (let [other, old] of held) if (!holds(old)) held.delete(other);
		let asked = { at: new TwoClockMoment(clock, monotonic), refused: Promise.resolve(false) };
		asked.refused = check(githubToken).then(token => token === undefined, () => {
			if (held.get(key) === asked) held.delete(key);
			return false;
		});
		held.set(key, asked);
		return asked.refused;
	};
}
