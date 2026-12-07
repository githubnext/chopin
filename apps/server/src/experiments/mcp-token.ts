/**
 * MCP tokens: what a launch on a paired machine hands its own child processes (a backend's
 * stages, subagents and pool workers, a build's extensions) so they can use Chopin's tools at
 * `/mcp`, without the GitHub token, which is the GitHub App's and only reaches GitHub, and without
 * the credential the launch itself holds. A Planner credential can open the document's agent link
 * and a run credential can report the run's lifecycle; an MCP token can do neither. It reaches
 * only `/mcp`, only the documents of the launch it was minted for, and only while that launch
 * lasts.
 *
 * A token names its launch and is signed with a key derived from the deployment's own, so a server
 * that restarted checks it without having stored it. Each use asks again whether the launch is
 * live: a Planner's token stands only while the Planner credential it was minted from is stored
 * and unexpired (the Planner stopped on the machine, or the machine unpaired, deletes it), and a
 * run's only while Chopin still has the run on that machine.
 *
 * Tokens come in two versions. Chopin mints v2, and `/mcp` still takes v1 tokens minted before:
 * - v1, `chopin_mcp_…`: HMAC-SHA256 under one key, its audience implicit.
 * - v2: Ed25519, for exactly one audience (`AUDIENCES`), named in its `aud` claim, its prefix,
 *   its key and the bytes its signature covers, so a token for one audience never reads as
 *   another's or as v1. Each audience has numbered keys (`LAUNCH_KEYS`), and the token names the
 *   one that signed it by its ID, so a new key can sign while the old one still verifies.
 *   A v2 token is `<prefix><key ID><signature><payload>`, one base64url word: the key ID is 16 hex
 *   digits, the signature 86 characters, and the payload the JSON of `aud` and the launch.
 */

import {
	createHash,
	createHmac,
	hkdfSync,
	type KeyObject,
	sign,
	timingSafeEqual,
} from "node:crypto";

import {
	type Audience,
	AUDIENCES,
	readLaunchToken,
	runClaim,
	runClaimValue,
	sameAttempt,
	signedClaims,
	signedTag,
	text,
} from "../auth/launch-token-read";
import { derivedSigningKey, rawPublicKey, type SigningKey } from "../auth/signing-keys";
import { fail } from "./service";
import type { MachineOwner } from "../storage/model";
import type { CredentialPurpose, MachineMay } from "./machine-may";

const CONTEXT = "chopin:mcp-token:v1";
const PREFIX = "chopin_mcp_";
/** An HMAC-SHA256 signature in unpadded base64url. */
const SIGNATURE_LENGTH = 43;
/** The longest any launch token lasts, whatever it was minted from. */
export const LAUNCH_TOKEN_MS = 60 * 60_000;
/** How long a run's MCP token lasts; the connector asks for another before it ends. */
export const RUN_MCP_TOKEN_MS = LAUNCH_TOKEN_MS;

export { type Audience, AUDIENCES } from "../auth/launch-token-read";

/** The launch a token was minted for. */
export type McpLaunch =
	| {
		kind: "planner";
		machineId: string;
		documentId: string;
		/** The SHA-256 of the Planner credential it was minted from, in base64url. */
		credential: string;
		/** Who it acts as: the machine's owner, or the requester of a teammate's Planner there. */
		userId: string;
		expiresAt: number;
		/**
		 * The machine token it was minted with, its hash in base64url (see `McpTokens.mint`). A v1
		 * token minted before machine tokens were replaced has none.
		 */
		machineToken?: string;
	}
	| {
		kind: "run";
		machineId: string;
		documentId: string;
		runId: string;
		/**
		 * The attempt of the run it was minted for (an investigation's); the token's `runId` claim
		 * names it with the run (`runClaim`). None for a build's, or one minted before attempts were.
		 */
		attempt?: number;
		/** Who it acts as: the person who started the run. */
		userId: string;
		expiresAt: number;
		/**
		 * The machine token it was minted with, its hash in base64url (see `McpTokens.mint`). A v1
		 * token minted before machine tokens were replaced has none.
		 */
		machineToken?: string;
	};

/** The AI launch a model relay token names, and where it runs. */
export type AiLaunchClaims = {
	machineId: string;
	documentId: string;
	/** The SHA-256 of the AI launch's own credential, in base64url. */
	launch: string;
	/** Whom the launch runs for. */
	userId: string;
	expiresAt: number;
	/** The hash, in base64url, of the machine token it was minted with. */
	machineToken: string;
};

/** The SHA-256 a Planner credential is stored under. */
export function credentialDigest(token: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(token).digest());
}

/** Whether a bearer is shaped as a launch's token for `/mcp`, v1 or v2, rather than a GitHub token. */
export function claimsMcpToken(token: string): boolean {
	return token.startsWith(PREFIX) || token.startsWith(AUDIENCES.mcp.prefix);
}

/**
 * Which of an audience's numbered keys signs v2 tokens, and which still verify them. A key is
 * rotated in two deploys: the first adds the new number to `verify`, the next moves `sign` to it.
 * The old number leaves `verify` once every token it signed has expired, an hour later at most.
 */
export type LaunchKeys = { sign: number; verify: readonly number[] };
export const LAUNCH_KEYS: LaunchKeys = { sign: 1, verify: [1] };

/** Each audience's v2 key, numbered `n`, derived from the deployment's own key. */
function launchKey(key: Uint8Array, audience: Audience, n: number): SigningKey {
	return derivedSigningKey(key, `chopin:launch-token:v2:${audience}:key-${n}`);
}

export class McpTokens {
	/** The v1 tokens' HMAC key. */
	#v1Key: Buffer;
	#origin: string;
	#signing = new Map<Audience, SigningKey>();
	/** Each audience's public keys that verify, by key ID. */
	#verifying = new Map<Audience, ReadonlyMap<string, KeyObject>>();

	/**
	 * `key` is the deployment's SESSION_ENCRYPTION_KEY; every signing key is derived from it.
	 * `origin` is the server's own, which each v2 token's `aud` starts with.
	 */
	constructor(key: Uint8Array, origin: string, keys: LaunchKeys = LAUNCH_KEYS) {
		this.#v1Key = Buffer.from(hkdfSync("sha256", key, "", CONTEXT, 32));
		this.#origin = origin;
		for (let audience of Object.keys(AUDIENCES) as Audience[]) {
			this.#signing.set(audience, launchKey(key, audience, keys.sign));
			this.#verifying.set(
				audience,
				new Map(keys.verify.map(n => {
					let { keyId, publicKey } = launchKey(key, audience, n);
					return [keyId, publicKey];
				})),
			);
		}
	}

	/**
	 * `audience`'s public keys that verify, each by its ID with its raw 32 bytes in base64url: what a
	 * process that only verifies that audience's tokens, such as the git proxy, is given.
	 */
	publicKeys(audience: Audience): { id: string; x: string }[] {
		return [...this.#verifying.get(audience)!].map(([id, key]) => ({
			id,
			x: rawPublicKey(key).toString("base64url"),
		}));
	}

	#signV1(payload: string) {
		return createHmac("sha256", this.#v1Key).update(payload).digest();
	}

	/**
	 * A v2 token for `launch`, for `audience` alone, signed with that audience's current key. Its
	 * `machineToken` binds it to the machine token it was minted with: once that is replaced, the
	 * token names no live launch.
	 */
	/**
	 * What `token` claims for `audience` when it verifies, whatever its expiry: for a caller that
	 * judges the expiry itself, on the clock that launch is timed by. Undefined when it doesn't
	 * verify.
	 */
	readClaims(token: string, audience: Audience): McpLaunch | undefined {
		return this.read(token, Number.MIN_SAFE_INTEGER, audience);
	}

	mint(launch: McpLaunch & { machineToken: string }, audience: Audience): string {
		let { path } = AUDIENCES[audience];
		let { machineId, documentId, userId, expiresAt, machineToken } = launch;
		let claims = {
			aud: this.#origin + path,
			kind: launch.kind,
			machineId,
			documentId,
			...launch.kind === "planner"
				? { credential: launch.credential }
				: { runId: runClaimValue(launch.runId, launch.attempt) },
			userId,
			expiresAt,
			machineToken,
		};
		return this.#signV2(audience, claims);
	}

	/** `claims` as a v2 token for `audience`, signed with that audience's current key. */
	#signV2(audience: Audience, claims: Record<string, unknown>): string {
		let { prefix } = AUDIENCES[audience];
		let payload = Buffer.from(JSON.stringify(claims), "utf8");
		let key = this.#signing.get(audience)!;
		let signature = sign(null, Buffer.concat([signedTag(audience), payload]), key.privateKey);
		return `${prefix}${key.keyId}${signature.toString("base64url")}${
			payload.toString("base64url")
		}`;
	}

	/**
	 * A token for the model relay, `<origin>/api/v1/ai`, that names one AI launch by its own
	 * credential's digest and stands in for that credential. Its `machineToken` binds it to the
	 * machine token it was minted with.
	 */
	mintAiLaunch(launch: AiLaunchClaims): string {
		let { machineId, documentId, launch: digest, userId, expiresAt, machineToken } = launch;
		return this.#signV2("ai", {
			aud: this.#origin + AUDIENCES.ai.path,
			kind: "ai-launch",
			machineId,
			documentId,
			launch: digest,
			userId,
			expiresAt,
			machineToken,
		});
	}

	/** The AI launch an unexpired model relay token this deployment signed names; undefined otherwise. */
	readAiLaunch(token: string, now: number): AiLaunchClaims | undefined {
		if (!Number.isFinite(now)) return undefined;
		let claims = signedClaims(token, "ai", this.#verifying.get("ai")!);
		if (!claims) return undefined;
		let { aud, kind, machineId, documentId, launch, userId, expiresAt, machineToken } = claims;
		if (
			aud !== this.#origin + AUDIENCES.ai.path || kind !== "ai-launch" || !text(machineId)
			|| !text(documentId) || !text(launch) || !text(userId) || !text(machineToken)
			|| typeof expiresAt !== "number" || !Number.isSafeInteger(expiresAt) || expiresAt <= now
		) return undefined;
		return { machineId, documentId, launch, userId, expiresAt, machineToken };
	}

	/**
	 * The launch an unexpired token this deployment signed for `audience` names: a v2 token for that
	 * audience, or for `/mcp`, a v1 token too. Anything else is refused.
	 */
	read(token: string, now: number, audience: Audience): McpLaunch | undefined {
		// A clock that reads no time would let every expiry pass.
		if (!Number.isFinite(now)) return undefined;
		if (audience === "mcp" && token.startsWith(PREFIX)) return this.#readV1(token, now);
		let aud = this.#origin + AUDIENCES[audience].path;
		return readLaunchToken(token, audience, aud, this.#verifying.get(audience)!, now);
	}

	#readV1(token: string, now: number): McpLaunch | undefined {
		if (token.length > 1024) return undefined;
		let body = token.slice(PREFIX.length);
		if (!/^[A-Za-z0-9_-]+$/.test(body)) return undefined;
		let given = Buffer.from(body.slice(0, SIGNATURE_LENGTH), "base64url");
		let payload = body.slice(SIGNATURE_LENGTH);
		let expected = this.#signV1(payload);
		if (!payload || given.length !== expected.length || !timingSafeEqual(given, expected)) {
			return undefined;
		}
		let [kind, machineId, documentId, which, userId, expires, machineToken, rest] = Buffer.from(
			payload,
			"base64url",
		).toString("utf8").split("\n");
		let expiresAt = Number(expires);
		if (
			!machineId || !documentId || !which || !userId || rest !== undefined
			|| !Number.isSafeInteger(expiresAt) || expiresAt <= now
		) return undefined;
		let bound = machineToken ? { machineToken } : {};
		if (kind === "planner") {
			return { kind, machineId, documentId, credential: which, userId, expiresAt, ...bound };
		}
		let run = kind === "run" ? runClaim(which) : undefined;
		if (run) return { kind: "run", machineId, documentId, ...run, userId, expiresAt, ...bound };
		return undefined;
	}
}

/** What minting checks a launch's own credential against. */
export type McpTokenSources = {
	tokens: McpTokens;
	now(): number;
	/**
	 * The stored Planner credential with this digest while it is unexpired, and `at`, the time it was
	 * judged unexpired at: storage's own clock, the database's, which stamped it. A Planner's token is
	 * timed on that clock too, so a process whose clock runs ahead or behind neither refuses a live
	 * credential nor mints a token another process reads as expired. Without `at`, this process's.
	 */
	plannerCredential(digest: Uint8Array): Promise<
		| { machineId: string; channelId: string; expiresAt: Date; requester?: string; at?: number }
		| undefined
	>;
	/**
	 * The run a run credential this server issued names, the machine it was issued to, and the
	 * attempt of the run it was issued for, when the run can start again (an investigation's).
	 */
	runCredential(
		token: string,
	): { runId: string; documentId: string; machineId?: string; attempt?: number } | undefined;
	/**
	 * The run as Chopin has it while it is live: who started it, the machine it went to, and how many
	 * times it started under its ID, when it can start again.
	 */
	run(id: string, documentId: string): Promise<
		{ starter: string; documentId?: string; machineId?: string; attempt?: number } | undefined
	>;
	/** Throws unless Chopin still vouches for `userId`, whom a run's or a Planner's token acts as. */
	vouch?(userId: string): Promise<void>;
	/** The one gate every credential a machine is handed, and every use of a live one, passes. */
	machineMay: MachineMay;
};

/**
 * An MCP token for the launch a paired machine's own credential is for: `planner`, a Planner
 * credential issued to this machine, or `run`, a run credential of a run Chopin has on it now.
 * A Planner's token lasts as long as its credential, an hour at most, and acts as the person the
 * credential was issued for (a teammate's Planner's requester) or else the machine's owner; a run's
 * lasts an hour. It never outlasts, nor reaches further than, the credential it was minted from.
 */
export async function mintMcpToken(
	sources: McpTokenSources,
	machine: { id: string; owner: MachineOwner; tokenHash: Uint8Array },
	from: { planner: string } | { run: string },
	/** The resource it is for: `/mcp`, or the git proxy's `/git`, with the same checks. */
	audience: "mcp" | "git" = "mcp",
): Promise<{ token: string; expiresAt: number; documentId: string; userId: string }> {
	let machineToken = Buffer.from(machine.tokenHash).toString("base64url");
	let now = sources.now();
	if ("planner" in from) {
		let digest = credentialDigest(from.planner);
		let issued = await sources.plannerCredential(digest);
		// Judged, and its token timed, on the clock the credential was stamped by.
		let at = issued?.at ?? now;
		if (!issued || issued.machineId !== machine.id || issued.expiresAt.getTime() <= at) {
			fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
		}
		let expiresAt = Math.min(issued.expiresAt.getTime(), at + LAUNCH_TOKEN_MS);
		// A Planner is always someone's: whose request placed it on its pool machine.
		let userId = issued.requester;
		if (userId === undefined) {
			fail("credential-invalid", "That Planner credential isn't one Chopin gave this machine.");
		}
		if (!await sources.machineMay(machine.id, "mcp-token", issued.channelId, userId)) {
			fail("run-unknown", "Chopin no longer runs this document's Planner on this machine.");
		}
		// It rests on Chopin still vouching for whom it acts as.
		await sources.vouch?.(userId);
		let token = sources.tokens.mint({
			kind: "planner",
			machineId: machine.id,
			documentId: issued.channelId,
			credential: Buffer.from(digest).toString("base64url"),
			userId,
			expiresAt,
			machineToken,
		}, audience);
		return { token, expiresAt, documentId: issued.channelId, userId };
	}
	let run = await liveRun(sources, machine, from.run, "mcp-token");
	await sources.vouch?.(run.userId);
	let expiresAt = now + RUN_MCP_TOKEN_MS;
	let token = sources.tokens.mint({
		kind: "run",
		machineId: machine.id,
		...run,
		expiresAt,
		machineToken,
	}, audience);
	return { token, expiresAt, documentId: run.documentId, userId: run.userId };
}

/**
 * The run a run credential names, while Chopin has it on `machine` now, and the person it acts for:
 * whoever started it, on their own machine or a teammate's. Throws otherwise. Chopin has the run on
 * `machine` only while the run's own record names it now: neither the connection that was handed
 * the credential nor a document's runner lease places a run there.
 *
 * Given `starter`, whom an earlier check found the run acts for, the machine's gate is asked first
 * and the run's own record read last: a run that moves or ends while the machine is read is refused.
 * `attempt`, read with the run, is how many times the run started under its ID: a credential issued
 * for another attempt than the run's now is refused.
 */
export async function liveRun(
	sources: Pick<McpTokenSources, "runCredential" | "run" | "machineMay">,
	machine: { id: string },
	credential: string,
	purpose: CredentialPurpose,
	starter?: string,
): Promise<{ runId: string; documentId: string; userId: string; attempt?: number }> {
	let named = sources.runCredential(credential);
	if (!named || (named.machineId !== undefined && named.machineId !== machine.id)) {
		fail("credential-invalid", "That run credential isn't one Chopin gave this machine.");
	}
	if (
		starter !== undefined
		&& !await sources.machineMay(machine.id, purpose, named.documentId, starter)
	) fail("run-unknown", "Chopin has no such run on this machine now.");
	let run = await sources.run(named.runId, named.documentId);
	// A credential of an earlier attempt of a run that started again under its ID gets nothing of
	// the next one's.
	if (
		!run || run.machineId !== machine.id
		|| (run.documentId !== undefined && run.documentId !== named.documentId)
		|| (starter !== undefined && run.starter !== starter) || named.attempt !== run.attempt
	) fail("run-unknown", "Chopin has no such run on this machine now.");
	if (
		starter === undefined
		&& !await sources.machineMay(machine.id, purpose, named.documentId, run.starter)
	) fail("run-unknown", "Chopin has no such run on this machine now.");
	return {
		runId: named.runId,
		documentId: named.documentId,
		userId: run.starter,
		...(run.attempt === undefined ? {} : { attempt: run.attempt }),
	};
}

/**
 * The launch an MCP token names, while that launch is live: its Planner credential still stored
 * and unexpired, or its run still Chopin's on that machine, as the run's record names it, which
 * may still hold it, at the attempt the token was minted for. Undefined otherwise.
 */
export async function liveMcpLaunch(
	sources: Omit<McpTokenSources, "runCredential">,
	token: string,
): Promise<McpLaunch | undefined> {
	let now = sources.now();
	// Its expiry is judged below, on the clock its kind is timed by: a Planner's on its credential's.
	let launch = sources.tokens.readClaims(token, "mcp");
	if (!launch || (launch.kind === "run" && launch.expiresAt <= now)) return undefined;
	// The machine it is on may still hold it, by the one gate every credential passes.
	if (!await sources.machineMay(launch.machineId, "mcp-token", launch.documentId, launch.userId)) {
		return undefined;
	}
	if (launch.kind === "planner") {
		let issued = await sources.plannerCredential(
			new Uint8Array(Buffer.from(launch.credential, "base64url")),
		);
		let at = issued?.at ?? now;
		return issued && issued.machineId === launch.machineId
				&& issued.channelId === launch.documentId && issued.expiresAt.getTime() > at
				&& launch.expiresAt > at
			? launch
			: undefined;
	}
	let run = await sources.run(launch.runId, launch.documentId);
	return run && run.starter === launch.userId && run.machineId === launch.machineId
			&& (run.documentId === undefined || run.documentId === launch.documentId)
			&& sameAttempt(launch.attempt, run.attempt)
		? launch
		: undefined;
}
