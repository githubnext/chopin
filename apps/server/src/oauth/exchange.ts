/**
 * Token exchange (RFC 8693) at `/oauth/token`: how a pool machine trades a launch's own credential for
 * a token that reaches one Chopin resource. The subject is the launch's credential, the actor is the
 * machine's own token, and the answer is an access token for the one resource asked for.
 */

import {
	ACCESS_TOKEN_TYPE,
	AI_LAUNCH_CREDENTIAL_TYPE,
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
} from "@chopin/protocol/token-exchange";

export {
	ACCESS_TOKEN_TYPE,
	AI_LAUNCH_CREDENTIAL_TYPE,
	MACHINE_TOKEN_TYPE,
	PLANNER_CREDENTIAL_TYPE,
	RUN_CREDENTIAL_TYPE,
	TOKEN_EXCHANGE,
} from "@chopin/protocol/token-exchange";

/** The longest subject or actor token read, as `/api/connector/mcp-token` reads a credential. */
const MAX_TOKEN_LENGTH = 1_024;

/**
 * The resources an exchange issues tokens for: `<origin>/mcp`, `<origin>/api/v1/ai`, and
 * `<origin>/git` where the server serves its git proxy.
 */
export type ExchangeAudience = "mcp" | "ai" | "git";

/** Where each audience's resource is, after the origin. */
export const EXCHANGE_PATHS: Readonly<Record<ExchangeAudience, string>> = {
	mcp: "/mcp",
	ai: "/api/v1/ai",
	git: "/git",
};

/** The launch credential an exchange presents as its subject. */
export type ExchangeSubject = { planner: string } | { run: string } | { aiLaunch: string };

/** Which audiences each subject type is exchanged for. */
const SUBJECTS: ReadonlyMap<
	string,
	{ audiences: readonly ExchangeAudience[]; subject: keyof Subjects }
> = new Map([
	[PLANNER_CREDENTIAL_TYPE, { audiences: ["mcp", "git"], subject: "planner" }],
	[RUN_CREDENTIAL_TYPE, { audiences: ["mcp", "git"], subject: "run" }],
	[AI_LAUNCH_CREDENTIAL_TYPE, { audiences: ["ai"], subject: "aiLaunch" }],
]);
type Subjects = { planner: string; run: string; aiLaunch: string };

/** A token exchange as asked: one resource, the launch's credential and the machine's token. */
export type ExchangeAsked = {
	audience: ExchangeAudience;
	subject: ExchangeSubject;
	/** The machine token the request presents as its actor: who is asking. */
	actorToken: string;
	/** The request itself, whose headers say the connector's protocol and how it runs agents. */
	request: Request;
};

/**
 * Why an exchange was refused, as RFC 6749 section 5.2 says it: `error`, `error_description` and the
 * status. `reason` is Chopin's own word for it, the same a connector route answers, so a connector
 * tells a run that is over from one to ask about again.
 */
export type ExchangeRefusal = {
	error: string;
	description: string;
	status?: number;
	reason?: string;
};

export type ExchangeIdentity = { login: string; id: number; name: string; email: string };

/** What an exchange answers: the token and when it expires (milliseconds since the epoch), or why not. */
export type ExchangeAnswer =
	| {
		token: string;
		expiresAt: number;
		/** For `/git` exchanges: the App bot commit identity and verified requester, so `github-tools` launches need no `/api/connector/github-token` call. */
		identity?: ExchangeIdentity;
		starter?: ExchangeIdentity;
	}
	| { refused: ExchangeRefusal };

/** Mints what an exchange asked for; it never throws. */
export type TokenExchange = (asked: ExchangeAsked) => Promise<ExchangeAnswer>;

/**
 * The exchange a token request's form asks for, or why it is refused before anything is looked up.
 * Every parameter may appear once; `resources` maps each resource this server issues tokens for to
 * its audience.
 */
export function exchangeAsked(
	form: URLSearchParams,
	resources: ReadonlyMap<string, ExchangeAudience>,
	request: Request,
): ExchangeAsked | { refused: ExchangeRefusal } {
	let refused = (error: string, description: string) => ({ refused: { error, description } });
	let served = [...resources.keys()].join(" or ");
	if (form.getAll("resource").length > 1) {
		return refused("invalid_target", `Ask for one resource at a time: ${served}`);
	}
	for (
		let name of [
			"audience",
			"subject_token",
			"subject_token_type",
			"actor_token",
			"actor_token_type",
			"requested_token_type",
			"scope",
		]
	) {
		if (form.getAll(name).length > 1) return refused("invalid_request", `${name} is repeated`);
	}
	let value = (name: string) => form.get(name) || undefined;
	if (value("scope") !== undefined) {
		return refused(
			"invalid_scope",
			"A launch's token carries its launch's own access; ask without scope",
		);
	}
	let requested = value("requested_token_type");
	if (requested !== undefined && requested !== ACCESS_TOKEN_TYPE) {
		return refused("invalid_request", `requested_token_type must be ${ACCESS_TOKEN_TYPE}`);
	}
	let resource = value("resource");
	if (resource === undefined) return refused("invalid_request", `resource is required: ${served}`);
	let audience = resources.get(resource);
	if (!audience) return refused("invalid_target", `This Chopin issues tokens for ${served}`);
	let named = value("audience");
	if (named !== undefined && named !== resource) {
		return refused("invalid_target", "audience, when sent, must be the resource itself");
	}
	let subjectToken = value("subject_token");
	let subjectType = value("subject_token_type");
	if (!subjectToken || !subjectType) {
		return refused("invalid_request", "subject_token and subject_token_type are required");
	}
	let subject = SUBJECTS.get(subjectType);
	if (!subject) {
		return refused(
			"invalid_request",
			`subject_token_type must be one of ${[...SUBJECTS.keys()].join(", ")}`,
		);
	}
	if (!subject.audiences.includes(audience)) {
		let paths = subject.audiences.map(one => EXCHANGE_PATHS[one]).join(" or ");
		return refused(
			"invalid_target",
			`A ${subjectType} is exchanged only for the resource at ${paths}`,
		);
	}
	let actorToken = value("actor_token");
	if (!actorToken) {
		return refused("invalid_request", "actor_token is required: the machine's own token");
	}
	if (value("actor_token_type") !== MACHINE_TOKEN_TYPE) {
		return refused("invalid_request", `actor_token_type must be ${MACHINE_TOKEN_TYPE}`);
	}
	if (subjectToken.length > MAX_TOKEN_LENGTH || actorToken.length > MAX_TOKEN_LENGTH) {
		return refused("invalid_request", "subject_token or actor_token is too long");
	}
	let credential = { [subject.subject]: subjectToken } as ExchangeSubject;
	return { audience, subject: credential, actorToken, request };
}
