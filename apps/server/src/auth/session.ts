import { createHash, hkdfSync, timingSafeEqual } from "node:crypto";

import { GitHubError, GitHubTokenError } from "../github/client";

import { CredentialFormFenced, StorageError } from "../storage/errors";
import {
	CredentialKeyUnavailable,
	CredentialSealer,
	decrypted,
	encrypted,
	imported,
	warmAll,
} from "./sealing";
import { REVOCATION_LOGINS } from "../storage/port";
import { SUPERSEDED, whileStill } from "../external-calls";
import { KeyVaultHold } from "./key-vault-hold";
import type { HoldPlace } from "./key-vault-hold";

import type { GitHubTokenGrant } from "../github/client";
import type { CustodyIntent, OwedRevocation, SealedValue, StorageAdapter } from "../storage/port";
import type { MoveOutcome } from "./credential-moves";
import type { CredentialVault, PreparedSeal } from "./sealing";
import type {
	Lease,
	LoginRest,
	RestTurn,
	SessionCredentials,
	StoredWebSession,
	UserRecord,
	WebSession,
} from "../storage/model";

const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1_000;
/** How many stored logins a takeover opens, or checks again, at once. */
const RESTORE_AT_ONCE = 16;
/**
 * At most this many logins ended while a restore of every stored login runs are told apart
 * (`#endedHere`): past it, that restore holds none of those it opened, as any may have ended.
 */
const ENDED_KEPT = 10_000;
/** How long a restored login whose admission GitHub couldn't check waits first, then at most. */
const VET_FIRST_WAIT_MS = 30_000;
const VET_MAX_WAIT_MS = 10 * 60_000;
/** How many times a sign-out reads a login that changed while it was read, before it asks again. */
const SIGN_OUT_READS = 3;
/**
 * How many of the tokens refreshed last among a person's newest sign-ins (`REVOCATION_LOGINS`)
 * GitHub is asked about, and for how long. Past that, a no is taken: at worst they sign in again.
 */
const AUTHORIZATION_CHECKS = 3;
const AUTHORIZATION_CHECK_MS = 3_000;
/**
 * How long work resting on a login must be seen not running, by this process's own looks, before
 * its rest goes (`sweep`): a pool runner's recovery time, so a Planner whose link drops and comes
 * back within it keeps its login, and longer than the gap between a turn ending and its save.
 */
export const REST_QUIET_MS = 2 * 60_000;
/** How often an ended login's token is tried to be revoked at GitHub, the wait growing fourfold. */
const REVOKE_ATTEMPTS = 5;
const REVOKE_BACKOFF_MS = 250;
/**
 * How many of a person's other logins GitHub is asked about at most, newest first, when it refuses
 * one login's refresh token, and how long that may take in all (`#askGitHub`). With more left
 * unasked, the refused login ends alone.
 */
const REFUSAL_CHECKS = 3;
const REFUSAL_CHECK_MS = 20_000;
/** How long a refusal stays pending (`settlePending`) before it is recorded as one, failing closed. */
const PENDING_REFUSAL_MS = 24 * 60 * 60_000;
/** How long GitHub is left before it is asked again about a pending refusal, then at most. */
const PENDING_FIRST_WAIT_MS = 5 * 60_000;
const PENDING_MAX_WAIT_MS = 60 * 60_000;
/**
 * How often, at most, admission checks read the database's clock to say when GitHub last took a
 * login (`#admitted`), counting on from it on the monotonic clock between.
 */
const ADMITTED_STAMP_MS = 30_000;

/**
 * What GitHub says of a person's authorization, asked about their logins (`#askGitHub`): refused,
 * as of the latest it took any of those logins; standing, as GitHub said at that time; or unsure,
 * and why.
 */
type Verdict =
	| { refused: Date; evidence: MemorySession[] }
	| { stands: Date }
	| { unsure: UnsureCause; detail?: string };

/**
 * Why GitHub's answer about a person was unsure, as a pending refusal keeps it (`pend`), and what the
 * log says of each; what failed is said in the log alone.
 */
const UNSURE = {
	"no-sign-in": "no sign-in of theirs to ask about",
	"check-unavailable": "GitHub can't be asked whether their authorization stands",
	"refreshing": "a sign-in of theirs is being refreshed or near its end",
	"changed": "a sign-in of theirs changed while GitHub was asked",
	"unasked": "GitHub was asked about some of their other sign-ins, not all",
	"storage-unanswered": "storage didn't say in time",
	"github-unanswered": "GitHub didn't say in time whether their authorization stands",
	"refresh-under-way": "a refresh of theirs is under way",
	"webhook-unconfirmed":
		"GitHub's webhook said they revoked the App, which GitHub couldn't confirm yet",
} as const;
type UnsureCause = keyof typeof UNSURE;

/** What the log says of an unsure answer. */
function unsureText(verdict: { unsure: UnsureCause; detail?: string }): string {
	return verdict.detail ? `${UNSURE[verdict.unsure]} (${verdict.detail})` : UNSURE[verdict.unsure];
}

/** What `work` settles to, or undefined where `ms` pass first. */
async function within<T>(
	work: Promise<T>,
	ms: number,
): Promise<{ value: T } | { error: unknown } | undefined> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			work.then(value => ({ value }), (error: unknown) => ({ error })),
			new Promise<undefined>(resolve => {
				timer = setTimeout(() => resolve(undefined), Math.max(0, ms));
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** A sign-in storage keeps that this deployment can't open: what it rests on can't be told. */
function unreadable(): StorageError {
	return new StorageError("unavailable", "a sign-in storage keeps can't be read");
}

/** What a document's Planner's work rests on a login as: the sign-in it runs on, or its payer's. */
const WORK_PREFIXES = ["planner:", "payer:"] as const;

/** The work a document's Planner's turns are, resting on the login they run on (`Sessions.rest`). */
export function plannerWork(channelId: string): string {
	return `${WORK_PREFIXES[0]}${channelId}`;
}

/**
 * The work a document's Planner's turn is for the person who caused it, resting on their own login,
 * whose GitHub sign-in may pay for its model calls (`Sessions.rest`).
 */
export function payerWork(channelId: string): string {
	return `${WORK_PREFIXES[1]}${channelId}`;
}

/** The document a Planner's work (`plannerWork`, `payerWork`) is of; none for any other work. */
export function workDocument(work: string): string | undefined {
	let prefix = WORK_PREFIXES.find(candidate => work.startsWith(candidate));
	return prefix ? work.slice(prefix.length) : undefined;
}

function copyRest(rest: LoginRest): LoginRest {
	return { ...rest, turn: { ...rest.turn } };
}

/**
 * Whether `userId` was signed out everywhere since a launch of theirs began
 * (`SessionStore.deleteForUser`): that launch is refused for good, after a restart and after they
 * sign in again. While their sign-out everywhere is still being finished, every launch of theirs is
 * refused. A launch that kept the sign-out generation it read before its person's sign-in was last
 * checked for it (`generation`) is refused once theirs has grown, whatever any clock says. One that
 * kept none, as one written before generations were kept, is judged by its start: refused when
 * signed out at or after `startedAt`, or when its start isn't known.
 */
export async function signedOutSince(
	storage: Pick<StorageAdapter, "sessions">,
	userId: string,
	startedAt: Date | number | undefined,
	generation?: number,
): Promise<boolean> {
	let { at, generation: now } = await storage.sessions.signOutStanding(userId);
	if (at === "pending") return true;
	if (generation !== undefined) return now > generation;
	if (!at) return false;
	return startedAt === undefined || new Date(startedAt).getTime() <= at.getTime();
}

/**
 * `userId`'s sign-out generation now (`SessionStore.signOutStanding`), for a launch to keep: read
 * before its person's sign-in is last checked for it, so signing them out everywhere after that
 * refuses it (`signedOutSince`).
 */
export async function signOutGeneration(
	storage: Pick<StorageAdapter, "sessions">,
	userId: string,
): Promise<number> {
	return (await storage.sessions.signOutStanding(userId)).generation;
}

/** A sign-out or sign-in only the writer can make last, refused as unavailable so it is asked again. */
function pastLease(): StorageError {
	return new StorageError("unavailable", "this process no longer holds the writer lease");
}

/** Runs `work` over `items`, `limit` at a time, each with its index. */
async function atMost<T>(
	limit: number,
	items: readonly T[],
	work: (item: T, index: number) => Promise<void>,
): Promise<void> {
	let next = 0;
	let worker = async () => {
		while (next < items.length) {
			let index = next++;
			await work(items[index]!, index);
		}
	};
	await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}
const ATTEMPT_TTL_MS = 10 * 60 * 1_000;
const REFRESH_EARLY_MS = 5 * 60 * 1_000;
const SECRET_BYTES = 32;
const SESSION_CONTEXT = "chopin:hosted-session:v1";
/**
 * What a login's credentials are handed over for (`#handOver`): a browser's request, its cookie's
 * secret checked; a person's grant or work (`forUser`); the work resting on a signed-out login, for
 * that very rest; or a caller naming the login by its ID (`resolve`, `inspect`, `use`).
 */
type UseScope =
	| { kind: "browser" }
	| { kind: "person" }
	| { kind: "rest"; rest: LoginRest }
	| { kind: "id" };

/** How often `forUser` tries again a person's stored login Key Vault couldn't open, at most. */
const REOPEN_EVERY_MS = 30_000;

export { decrypted, encrypted, imported } from "./sealing";

const encoder = new TextEncoder();

type Clock = () => Date;

export type SessionAccess = {
	token: string;
	expiresAt: Date;
	revision: number;
};

export type AuthenticatedSession = {
	session: WebSession;
	user: UserRecord;
	access: SessionAccess;
};

export type IssuedSession = {
	id: string;
	cookie: string;
	expiresAt: Date;
};

/** A sign-in made ready before its code is redeemed (`Sessions.signingIn`). */
export type SignIn = { id: string; attempt: string; sealing: PreparedSeal };

/**
 * Storage didn't say whether it kept a sign-in's login, even when asked again: what GitHub gave
 * may be that login's, so it isn't revoked, and the sign-in's custody record stands as unknown.
 */
export class SignInUnsettled extends StorageError {
	constructor(message: string, options?: ErrorOptions) {
		super("unavailable", message, options);
		this.name = "SignInUnsettled";
	}
}

export type OAuthAttempt = {
	state: string;
	verifier: string;
	challenge: string;
	cookie: string;
	expiresAt: Date;
};

type StoredAttempt = {
	v: 1;
	state: string;
	verifier: string;
	expiresAt: string;
	returnPath?: string;
	/** The GitHub account this sign-in must return; another is refused. */
	expectedUser?: string;
};

type MemorySession = {
	session: WebSession;
	user: UserRecord;
	secretHash: Uint8Array;
	accessToken: string;
	accessExpiresAt: Date;
	refreshToken: string;
	refreshExpiresAt: Date;
	revision: number;
	/**
	 * When GitHub last took this login's authorization: its sign-in, a refresh, or a check its token
	 * passed. A refusal GitHub gives it later says nothing about a sign-in of theirs after this.
	 */
	validAt: Date;
	/**
	 * When GitHub gave the authorization it rests on: its code began to be exchanged, or, restored,
	 * no later than its sign-in. Refreshing it keeps it.
	 */
	authorizedAt: Date;
	/**
	 * Whether its times were taken on the refusals' clock (`Sessions.stamp`) from its sign-in on.
	 * One sealed before that keeps its times from a process's clock however often it is sealed again.
	 */
	stampedOn: "database" | "process";
	/** A delegated login's GitHub token comes from here instead of its own refresh token. */
	source?: DelegatedSource;
};

/**
 * Where a delegated login reads its GitHub access token: the current one, or a fresh one when
 * `rejected` is the token GitHub refused. A terminal `GitHubTokenError` ends the login.
 */
export type DelegatedSource = (rejected?: string) => Promise<{ token: string; expiresAt: Date }>;

/**
 * Whose login ended, and why when it wasn't its browser's sign-out or its time: GitHub refused their
 * authorization (`refused`, a refreshed token answered with 401 or a refresh token GitHub ended),
 * Chopin no longer admits them (`not-admitted`), or they, or an operator, signed them out
 * everywhere (`everywhere`). Each ends every login of theirs and what rests on them. `before`: where
 * the refusal was recorded elsewhere and found here at that time, only what was minted on their word
 * by then ends with it.
 */
export type SessionEnd = {
	userId: string;
	because?: "refused" | "not-admitted" | "everywhere";
	before?: Date;
};

type SessionOptions = {
	persistence?: {
		key: Uint8Array;
		origin: string;
		/** Origins the deployment moved from; a session stored under one is moved to `origin`. */
		previousOrigins?: readonly string[];
		clientId: string;
		/** The Key Vault key logins' GitHub tokens are sealed under (CREDENTIAL_KEY_VAULT_KEY). */
		vault?: CredentialVault;
	};
	refresh?: (refreshToken: string) => Promise<GitHubTokenGrant>;
	authorize?: (user: UserRecord, accessToken: string) => Promise<boolean>;
	/**
	 * Revokes a user's GitHub token at GitHub: what an ended login's token comes to, so nobody can
	 * use it again (`GitHub.revokeToken`).
	 */
	revokeToken?: (accessToken: string) => Promise<"revoked" | "unknown" | void>;
	/**
	 * Whether GitHub still knows a user's access token (`GitHub.checkToken`): what tells a person's
	 * refused authorization from one of their logins' refresh tokens spent elsewhere.
	 */
	checkToken?: (accessToken: string) => Promise<boolean>;
	/**
	 * Whether this process holds the writer lease now. One that doesn't records no refusal, deletes
	 * no login and revokes nothing at GitHub as a login ends here: that is the next writer's to do.
	 */
	writer?: () => boolean;
	/**
	 * The writer lease this process holds, which a login's delete is fenced by: past it, storage
	 * deletes nothing, so a process that took the lease and restored the login keeps it until its
	 * own sign-out.
	 */
	lease?: () => Lease;
	beforeRefresh?: (sessionId: string, revision: number) => Promise<void>;
	onRevoked?: (sessionId: string, ended?: SessionEnd) => Promise<void>;
	/**
	 * A browser signed out of a login while `works` rested on it: the login is kept, without its
	 * cookie, only for them (`rest`), and ends once none is left. What else rests on the login ends now.
	 */
	onSignedOut?: (sessionId: string, works: readonly string[]) => Promise<void>;
	/**
	 * A person was signed out everywhere: what was minted on their word ends, once, whatever logins
	 * they had (`Sessions.signOutEverywhere`).
	 */
	onSignedOutEverywhere?: (userId: string) => Promise<void>;
	/**
	 * Storage no longer keeps a login this process ended: told after its delete committed, which
	 * also ended the apps it approved (`SessionStore.delete`), so what rests on those apps can read
	 * them ended. Not told for a delete owed past the writer lease, which the next writer makes.
	 */
	onDeleted?: (sessionId: string, ended?: SessionEnd) => void;
	/**
	 * Whether the turn a rest was written for still runs, or its files aren't saved: what keeps a login
	 * signed out of serving it (`forWork`), and its rest from going (`sweep`). Without it, every
	 * rest's turn counts as running.
	 */
	workRunning?: (rest: LoginRest) => boolean;
	/**
	 * Whether `launchId` is the AI launch the session of the turn a rest was written for holds now:
	 * the one it renewed the turn's launch to, which serves that turn as the one it started with does.
	 */
	launchCurrent?: (rest: LoginRest, launchId: string) => boolean;
	invalidate?: (accessToken: string) => void;
	persist?: (sessionId: string, grant: GitHubTokenGrant, revision: number) => Promise<void>;
	cookieSuffix?: string;
	/**
	 * The renewals this process holds while Key Vault doesn't answer, as a retirement refused their
	 * store (`KeyVaultHold`): one for the process, shared with every other kind of credential.
	 */
	hold?: KeyVaultHold;
};

/**
 * How long a GitHub App's user access token lives: what a renewal asked for now would bring, so no
 * renewal is asked for once Key Vault has gone unanswered longer than that (`KeyVaultHold.admit`).
 */
const ACCESS_LIFETIME_MS = 8 * 60 * 60_000;

/**
 * How ending a login went: ended for good (`revoked`); only let go of here, past the writer lease,
 * for the next writer to end (`released`); or it had already changed or gone from this process.
 */
type Rejection = "revoked" | "released" | "changed" | "missing";

function random(bytes: number): Uint8Array {
	let value = new Uint8Array(bytes);
	crypto.getRandomValues(value);
	return value;
}

function base64(value: Uint8Array): string {
	return Buffer.from(value).toString("base64url");
}

function decoded(value: string): Uint8Array | undefined {
	if (!value || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined;
	try {
		let bytes = new Uint8Array(Buffer.from(value, "base64url"));
		return bytes.length > 0 && base64(bytes) === value ? bytes : undefined;
	} catch {
		return undefined;
	}
}

/** A refresh token's SHA-256, to tell whether one was presented without keeping it. */
function digest(token: string): string {
	return createHash("sha256").update(token).digest("base64");
}

/**
 * A claim, for one attempt, that it presents `token` to GitHub (`SessionStore.present`): the token's
 * SHA-256, then bytes of the attempt's own.
 */
function claimFor(token: string): Uint8Array {
	let claim = new Uint8Array(48);
	claim.set(createHash("sha256").update(token).digest());
	claim.set(crypto.getRandomValues(new Uint8Array(16)), 32);
	return claim;
}

/**
 * How long, by storage's clock, an attempt that claimed an ended login's refresh token has to keep in
 * what storage owes what GitHub gave it (`restage`), or to clear its claim, before another writer
 * takes its claim over as one whose outcome nothing recorded (`revocationsOwed.reclaim`). An attempt's process that has lost the writer lease exits
 * within seconds, so only one paused for longer is still waiting on GitHub's answer then. Taking
 * its claim over presents a token that attempt may have spent: GitHub refuses it, which ends what is
 * owed, and that attempt, once it reads its answer, ends what GitHub gave it itself (`#endOrphan`).
 * Neither alternative is safe: removing the row on the claim alone loses a grant whose attempt died
 * before asking GitHub, and never presenting a claimed token leaves that grant live.
 */
const CLAIM_SETTLE_MS = 2 * 60_000;

/**
 * A grant GitHub gave for an ended login, by a refresh its attempt claimed (`claim`, at the login's
 * `revision`) and sent at `askedAt`, from when its tokens' lifetimes count, with what seals it where
 * that login's revocation is owed.
 */
type OwedGrant = {
	session: WebSession;
	secretHash: Uint8Array;
	revision: number;
	claim: Uint8Array;
	grant: GitHubTokenGrant;
	askedAt: Date;
	authorizedAt: Date | undefined;
	/** The custody record of the attempt GitHub gave it to: settled as it is kept, or revoked. */
	attempt?: string;
};

/**
 * A grant an attempt here holds alone (`#endOrphan`), and the one of its grants whose refresh token
 * went to GitHub, marked before it went: that token is never presented again. Where GitHub's answer
 * to it was lost, the grant is let go of, unresolved.
 */
type Orphan = { owed: OwedGrant; ending?: Promise<boolean>; presented?: GitHubTokenGrant };

/** How many owed revocations a pass of `revokeOwed` works through, at most. */
const OWED_AT_ONCE = 20;
/** How long an owed revocation that failed waits before it is tried again, doubling up to the most. */
const OWED_FIRST_WAIT_MS = 15_000;
const OWED_MAX_WAIT_MS = 60 * 60_000;

function hash(value: Uint8Array): Uint8Array {
	return new Uint8Array(createHash("sha256").update(value).digest());
}

function equal(left: Uint8Array, right: Uint8Array): boolean {
	return left.length === right.length && timingSafeEqual(left, right);
}

function values(request: Request, name: string): string[] {
	let header = request.headers.get("cookie");
	if (!header) return [];
	let found: string[] = [];
	for (let part of header.split(";")) {
		let separator = part.indexOf("=");
		if (separator < 0 || part.slice(0, separator).trim() !== name) continue;
		found.push(part.slice(separator + 1).trim());
	}
	return found;
}

function serialized(
	name: string,
	value: string,
	expiresAt: Date,
	secure: boolean,
	path = "/",
	maxAge = Math.max(0, Math.floor((expiresAt.getTime() - Date.now()) / 1_000)),
): string {
	let attributes = [
		`${name}=${value}`,
		`Path=${path}`,
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${maxAge}`,
		`Expires=${expiresAt.toUTCString()}`,
	];
	if (secure) attributes.push("Secure");
	return attributes.join("; ");
}

function cleared(name: string, secure: boolean, path = "/"): string {
	return serialized(name, "", new Date(0), secure, path, 0);
}

function attempt(value: unknown): StoredAttempt | undefined {
	if (!value || typeof value !== "object") return undefined;
	let record = value as Record<string, unknown>;
	if (
		record.v !== 1
		|| typeof record.state !== "string"
		|| typeof record.verifier !== "string"
		|| typeof record.expiresAt !== "string"
		|| (record.returnPath !== undefined && typeof record.returnPath !== "string")
		|| (record.expectedUser !== undefined && typeof record.expectedUser !== "string")
	) return undefined;
	let stored: StoredAttempt = {
		v: 1,
		state: record.state,
		verifier: record.verifier,
		expiresAt: record.expiresAt,
	};
	if (typeof record.returnPath === "string") stored.returnPath = record.returnPath;
	if (typeof record.expectedUser === "string") stored.expectedUser = record.expectedUser;
	return stored;
}

/**
 * GitHub refused the person's authorization while a sign-in on it was under way: that sign-in is
 * refused, and the next one, on a new authorization, goes through.
 */
export class AuthorizationEnded extends Error {
	constructor() {
		super("GitHub ended the authorization this sign-in used while it was under way");
		this.name = "AuthorizationEnded";
	}
}

/** Browser sessions with optional encrypted persistence and process-local Planner access. */
export class Sessions {
	readonly #storage: StorageAdapter;
	readonly #secure: boolean;
	readonly #clock: Clock;
	readonly #options: SessionOptions;
	readonly #key: Promise<CryptoKey> | undefined;
	/** What each login handed over was handed over for, as `use` hands it over again. */
	readonly #scopes = new WeakMap<AuthenticatedSession, UseScope>();
	/** What seals and opens stored logins' GitHub tokens. */
	readonly #sealer: CredentialSealer | undefined;
	/** Renewals held while Key Vault doesn't answer, after a retirement refused their store. */
	readonly #hold: KeyVaultHold;
	/**
	 * Stored logins `restoreSealed` couldn't open because Key Vault couldn't open them, by person:
	 * `forUser` tries them again, at most every `REOPEN_EVERY_MS`, rather than saying there is none,
	 * and so does `sweep`, for every person, so that a login kept for a turn ends once its turn has.
	 */
	readonly #unopenedByUser = new Map<string, Set<string>>();
	/** How many logins `restoreSealed` has held here, each counted as it is held. */
	#restoredCount = 0;
	readonly #reopenedAt = new Map<string, number>();
	#sweptOpenAt = -Infinity;
	/** `sweep`'s try at opening them again, while it runs. */
	#sweepOpening: Promise<void> | undefined;
	readonly #reopening = new Map<string, Promise<number>>();
	readonly #sessions = new Map<string, MemorySession>();
	readonly #restores = new Map<string, Promise<MemorySession | undefined>>();
	readonly #refreshes = new Map<string, Promise<MemorySession | undefined>>();
	/**
	 * Logins restored from storage without their browser (`restoreSealed`) whose person's admission
	 * hasn't been checked again yet: none of them counts as signed in until it has (`#resolve`).
	 */
	readonly #unvetted = new Set<string>();
	/** Checks of unvetted logins under way, by login. */
	readonly #vetting = new Map<string, Promise<void>>();
	/** Where a check couldn't be made (GitHub failed): how often in a row, and not before when again. */
	readonly #vetWaits = new Map<string, { failures: number; retryAt: number }>();
	/** Every check `restoreSealed` started (`vetted`). */
	#vettingAll: Promise<void> = Promise.resolve();
	/** Revocations at GitHub of ended logins' tokens under way (`revocations`). */
	readonly #revoking = new Set<Promise<void>>();
	/**
	 * Each login GitHub has been asked to renew whose answer this process hasn't finished with,
	 * settled once the renewal has kept GitHub's grant as the login's or revoked it.
	 */
	readonly #renewals = new Map<string, Promise<void>>();
	/**
	 * A digest of the refresh token each login's last renewal presented to GitHub, kept until the
	 * login ends or a later revision replaces it: spent, refused, or with its answer lost, that token
	 * is never presented again to revoke the login.
	 */
	readonly #presented = new Map<string, string>();
	/** Ended logins whose grant this process is revoking at GitHub now. */
	readonly #revokingHere = new Set<string>();
	/**
	 * Logins a renewal here claimed the refresh token of (`SessionStore.present`), each settled once
	 * that renewal has kept its claim or cleared it.
	 */
	readonly #markedHere = new Map<string, Promise<void>>();
	/**
	 * Grants GitHub gave this process for ended logins that storage couldn't keep where their
	 * revocation is owed, nor GitHub revoke yet, by login: each held here until a pass of
	 * `revokeOwed` keeps it there and revokes it, rather than its claim being taken for done.
	 */
	readonly #unkept = new Map<string, OwedGrant & { revoking: boolean }>();
	/**
	 * Grants GitHub gave an attempt here whose claim another writer took over, or whose login storage
	 * owes nothing for any more, by access token: ended from here, as nothing else holds them, and
	 * tried again until they are, or until GitHub's answer to the refresh token one presented was lost,
	 * when it is let go of (`#endOrphan`).
	 */
	readonly #orphans = new Map<string, Orphan>();
	/**
	 * Revocations by refresh under way here, each until what GitHub answered is kept in what storage
	 * owes, or held here: what a drain waits for before the lease goes (`settled`).
	 */
	readonly #keeping = new Set<Promise<void>>();
	/** `sweep`'s pass over what storage owes for ended logins, while it runs. */
	#owing: Promise<void> | undefined;
	readonly #revocations = new Map<string, Promise<boolean>>();
	/**
	 * Logins ended here whose storage delete is still to be made, each with when it was decided to
	 * end: what the delete is made as, so one decided before its expiry ends the apps it approved
	 * however late the delete comes (`SessionStore.delete`).
	 */
	readonly #pendingDeletes = new Map<string, Date>();
	/** Each person's decision under way on whether GitHub refused them, one at a time (`#endRefused`). */
	readonly #deciding = new Map<string, Promise<void>>();
	/**
	 * By person, when GitHub last took a login of theirs that ended alone after GitHub refused its
	 * refresh token (`#endRefused`): a refusal recorded for them later covers that login too.
	 */
	readonly #refusedAlone = new Map<string, Date>();
	/** Each person's end, after another process recorded GitHub refusing them, under way (`recheckRefusals`). */
	readonly #endingRefused = new Map<string, Promise<void>>();
	/**
	 * People whose refusal storage is ending now (`revokedAtGitHub`), with how many of those ends are
	 * under way: storage may already have deleted a login of theirs, so none held here is served
	 * meanwhile, one that joins this process meanwhile too.
	 */
	readonly #refusing = new Map<string, number>();
	/**
	 * People whose refusal storage was ending when that delete failed without an answer
	 * (`revokedAtGitHub`), or whose sign-in was stored or restored while such a delete could remove
	 * it (`issue`, `delegate`, `#unseal`, `restoreSealed`): storage may have deleted logins of theirs
	 * all the same, or may yet, so none held here is served until an end of theirs begun since gets
	 * storage's answer (`#recheckRefusals` makes this one again). Each with that end, and how many
	 * ends had begun here as it failed.
	 */
	readonly #unanswered = new Map<
		string,
		{ before: Date; notAfter: Date | undefined; failedAt: number }
	>();
	/** How many ends of refused people (`revokedAtGitHub`) have begun here. */
	#endsBegun = 0;
	/**
	 * Each person's latest end begun here (`revokedAtGitHub`), with its `before` and `notAfter`,
	 * kept while an end of theirs or any login joining memory (`#joining`) is under way.
	 */
	readonly #lastEnd = new Map<
		string,
		{ begun: number; before: Date; notAfter: Date | undefined }
	>();
	/** How many logins of each person are being stored or restored on their way into `#sessions`. */
	readonly #joining = new Map<string, number>();
	/** The `recheckRefusals` under way. */
	#rechecking: Promise<void> | undefined;
	/** Where GitHub couldn't say about a pending refusal: how often in a row, and not before when again. */
	readonly #pendingWaits = new Map<string, { failures: number; retryAt: number }>();
	/**
	 * The refusals' clock as this process last read it (`stamp`), and its monotonic clock just before
	 * it asked: counting on from it, that clock reads no earlier than the database's.
	 */
	#read: { database: number; monotonic: number } | undefined;
	/** When an admission check last asked to read the refusals' clock (`#admitted`), monotonic. */
	#admissionRead = -Infinity;
	/**
	 * Logins, by ID and proof, not restored because they were sealed before their times were taken
	 * on the refusals' clock, for a person GitHub has refused since (`#unseal`): their browser is told
	 * to sign in again (`signInAgain`).
	 */
	readonly #sealedBefore = new Set<string>();
	/** The people whose pending refusal is being recorded as one (`settlePending`). */
	readonly #agingOut = new Set<string>();
	/**
	 * Logins whose browser signed out while work rested on them (`revoke`), by when: kept, without
	 * their cookie, only for that work, which no new work joins.
	 */
	readonly #held = new Map<string, Date>();
	/** Sign-outs under way here, or owed, whose login no browser request uses meanwhile. */
	readonly #signingOut = new Set<string>();
	/** How many times this process has finished signing someone out everywhere. */
	#everywhereCount = 0;
	/** How many logins this process has ended (`#ended`). */
	#endings = 0;
	/**
	 * The logins ended here while a restore of every stored login runs (`restoreSealed`), each by the
	 * number of its ending (`#endings`), so that restore doesn't hold one ended after it read it. Kept
	 * only while one runs that began before it ended, and at most `ENDED_KEPT` at once.
	 */
	readonly #endedHere = new Map<string, number>();
	/** The `#endings` each restore that runs now began at. */
	readonly #restoring: number[] = [];
	/** The `#endings` at which `#endedHere` was full, after which no login ended here is told apart. */
	#endedLost = -1;
	/**
	 * Each person signed out everywhere here: which of those times was their last, how many of
	 * their sign-outs everywhere are under way, and how many this process is still finishing.
	 */
	readonly #everywhere = new Map<
		string,
		{ last: number; underWay: number; finishing: number }
	>();
	/**
	 * Sign-outs whose write failed while this process held the writer lease: its clean-up makes them
	 * (`cleanupExpired`), as the browser's own retry would.
	 */
	readonly #owedSignOuts = new Set<string>();
	/** The turns resting on each login (`rest`), each with the id of its latest write. */
	readonly #rests = new Map<string, LoginRest[]>();
	/**
	 * Each agent session's starts of a turn (`rest`) whose outcome isn't known here yet: one whose
	 * write is under way (`pending`), or one whose write may have landed though its answer never came
	 * (`unanswered`). Storage may already have let go of the session's other turns' rests, so those
	 * serve and renew nothing while any is there (`#movedOn`). An unanswered one stays until a start
	 * of that session storage takes, or the sweep finds none of the turns it denies resting here.
	 */
	readonly #starts = new Map<string, { turn: string; unanswered: boolean }[]>();
	/**
	 * Each agent session's starts, one after another (`rest`): a start's write, its answer and what
	 * this process keeps of it are done before the session's next start writes, so what storage
	 * answers is taken here in the order storage took it.
	 */
	readonly #startsInOrder = new Map<string, Promise<void>>();
	/** Since when this process has seen each rest's turn not running (`sweep`), by its write. */
	readonly #quiet = new Map<string, number>();
	#refreshing = true;
	#migrated = false;
	readonly cookieName: string;

	constructor(
		storage: StorageAdapter,
		secure: boolean,
		clock: Clock = () => new Date(),
		options: SessionOptions = {},
	) {
		this.#storage = storage;
		this.#secure = secure;
		this.#clock = clock;
		this.#options = options;
		this.#key = options.persistence
			? imported(
				new Uint8Array(hkdfSync("sha256", options.persistence.key, "", SESSION_CONTEXT, 32)),
			)
			: undefined;
		this.#sealer = options.persistence
			&& new CredentialSealer(
				options.persistence.key,
				SESSION_CONTEXT,
				options.persistence.vault,
				() => clock().getTime(),
			);
		this.cookieName = `${secure ? "__Host-chopin_session" : "chopin_session"}${
			options.cookieSuffix ?? ""
		}`;
		this.#hold = options.hold ?? new KeyVaultHold();
	}

	/**
	 * Whether `request`'s login wasn't restored because it was sealed before its times were taken on
	 * the refusals' clock, for a person GitHub has refused since (`#unseal`): they sign in again.
	 */
	signInAgain(request: Request): boolean {
		let parsed = this.#parse(request);
		return !!parsed && this.#sealedBefore.has(`${parsed.id}.${base64(hash(parsed.secret))}`);
	}

	/**
	 * Now on the clock GitHub's refusals are ordered by: the database's, which every process sharing
	 * it reads alike, whatever its own clock says or however it steps; this process's clock where
	 * storage is kept in it. A refusal, a pending refusal's ask, a sign-in's exchange, GitHub taking a
	 * token, and when a login was made, last taken or authorized are each stamped on it, so which came
	 * first never rests on two processes' clocks agreeing. Lifetimes stay on this process's clock.
	 */
	async stamp(): Promise<Date> {
		if (!this.#storage.now) return this.#clock();
		let asked = performance.now();
		let database = await this.#storage.now();
		this.#read = { database: database.getTime(), monotonic: asked };
		return database;
	}

	/**
	 * `at`, a time on the refusals' clock (`stamp`), as this process's clock reads it now: what was
	 * minted here, timed on this process's clock, by then. This process's clock is read after the
	 * database's, so the time errs late by the read, ending more rather than less.
	 */
	async onThisClock(at: Date): Promise<Date> {
		if (!this.#storage.now) return at;
		let database = (await this.#storage.now()).getTime();
		return new Date(at.getTime() + this.#clock().getTime() - database);
	}

	/**
	 * Gets a sign-in ready before GitHub is asked to redeem its code: its login's id, a seal prepared
	 * under the form new logins are sealed under, and its custody record, written now, which stands
	 * until its login is stored (`issue`), or GitHub answers that it gave nothing, or what it gave is
	 * revoked (`signInLost`). Nothing without stored logins. Throws where Key Vault can't prepare the
	 * seal: GitHub is then asked nothing, and the code is left unspent.
	 */
	async signingIn(): Promise<SignIn | undefined> {
		if (!this.#key) return undefined;
		let sealing = await this.#sealer!.prepare();
		let signIn = { id: crypto.randomUUID(), attempt: crypto.randomUUID(), sealing };
		await this.#storage.credentialForms.intend({
			attempt: signIn.attempt,
			kind: "login-sign-in",
			table: "web_sessions",
			row: signIn.id,
			form: sealing.form,
			...this.#leaseHeld(),
		});
		return signIn;
	}

	/**
	 * Settles `signIn`, whose login wasn't stored. Where GitHub answered its code with an error, it
	 * gave nothing. Where it gave `grant`, that is revoked in the background, as nothing holds it,
	 * and GitHub's confirmation settles it (`revocations` waits for it). Otherwise, as where GitHub's
	 * answer was lost, its custody record stands as one whose outcome nobody knows, until an
	 * operator acknowledges it.
	 */
	async signInLost(
		signIn: SignIn | undefined,
		outcome: { grant: GitHubTokenGrant } | { error: unknown } | { unsettled: true },
	): Promise<void> {
		if (!signIn) return;
		if ("error" in outcome) {
			if (outcome.error instanceof GitHubTokenError && outcome.error.refused) {
				this.#settleAttempt(signIn.attempt);
			} else this.#unknownAttempt(signIn.attempt);
			return;
		}
		// Storage didn't say whether it kept the login (`SignInUnsettled`): the grant may be that login's,
		// so it isn't revoked.
		if ("unsettled" in outcome) {
			this.#unknownAttempt(signIn.attempt);
			return;
		}
		// In the background, as other revocations are, so the sign-in's answer doesn't wait on GitHub.
		let { grant } = outcome;
		this.#tracked("a new sign-in", async () => {
			let revoked = this.#options.revokeToken
				? await this.#revoked(grant.accessToken).catch(() => false)
				: false;
			if (revoked) this.#settleAttempt(signIn.attempt);
			else this.#unknownAttempt(signIn.attempt);
		});
	}

	/**
	 * A new login of `userId` on `grant`, which GitHub gave by `authorizedAt`: when its code began
	 * to be exchanged (`stamp`), or now. A refusal of theirs Chopin recorded since then stands, and
	 * this login is never made, even where a newer sign-in cleared that refusal first: it is refused
	 * (`AuthorizationEnded`) before anything holds it, so they sign in again. With `signIn`, made
	 * ready before the code was redeemed (`signingIn`), the login takes its id and seal, and its
	 * custody record goes as it is stored; where it isn't, the caller settles it (`signInLost`).
	 */
	async issue(
		userId: string,
		grant: GitHubTokenGrant,
		authorizedAt?: Date,
		signIn?: SignIn,
	): Promise<IssuedSession> {
		let id = signIn?.id ?? crypto.randomUUID();
		let secret = random(SECRET_BYTES);
		let now = this.#clock();
		let expiresAt = new Date(now.getTime() + SESSION_TTL_MS);
		let user = await this.#storage.users.get(userId);
		if (!user) throw new Error("cannot create a session for a missing user");
		// Made, taken by GitHub, and authorized unless it was before, as of now on the refusals' clock.
		let stamped = await this.stamp();
		// Signing in is GitHub authorizing them anew.
		await this.#storage.githubRefusals.signedIn(userId, authorizedAt ?? stamped);
		let session = { id, userId, expiresAt, createdAt: stamped };
		let current = this.#fromGrant(session, user, hash(secret), grant, 1, now);
		current.validAt = new Date(stamped);
		current.authorizedAt = new Date(authorizedAt ?? stamped);
		// GitHub refused them at or after this sign-in's authorization was given, as a newer sign-in
		// may have lifted since: it is refused before anything holds it, and they sign in again. A tie
		// can't tell which came first, and is refused. The sign-in's custody record goes with its login.
		let create = async (sealing?: PreparedSeal) => {
			let credentials = this.#key ? await this.#encrypt(current, sealing) : undefined;
			let stored = { ...session, ...(credentials ? { credentials } : {}) };
			let write = async () => {
				if (!authorizedAt) {
					await this.#storage.sessions.create(stored, signIn?.attempt);
					return true;
				}
				return this.#storage.sessions.createAuthorized(stored, authorizedAt, signIn?.attempt);
			};
			try {
				return await write();
			} catch (err) {
				if (!signIn || err instanceof CredentialFormFenced) throw err;
				// Its answer lost, the write may have gone through, or may yet: written again, which the
				// login's own key orders after it. That one written already is the login.
				try {
					return await write();
				} catch (again) {
					if (again instanceof StorageError && again.failure === "conflict") return true;
					throw new SignInUnsettled("storage didn't say whether it kept the sign-in", {
						cause: again,
					});
				}
			}
		};
		// An end of their refusal under way, or begun, while its row is stored may delete that row before
		// this process holds the login, and so never end it here (`revokedAtGitHub`).
		let join = this.#beginJoin(userId);
		try {
			let created: boolean;
			try {
				created = await create(signIn?.sealing);
			} catch (err) {
				// The form its seal was prepared under was fenced since, as an operator retires it: sealed
				// again under the form new ones are sealed under. Where that fails, its caller revokes what
				// GitHub gave (`signInLost`).
				if (!(err instanceof CredentialFormFenced) || !signIn) throw err;
				created = await create();
			}
			if (!created) throw new AuthorizationEnded();
			this.#refusedAlone.delete(userId);
			this.#noteRefusalWhileJoining(userId, join);
			this.#sessions.set(id, current);
		} finally {
			this.#endJoin(userId);
		}
		return {
			id,
			cookie: serialized(
				this.cookieName,
				`${id}.${base64(secret)}`,
				expiresAt,
				this.#secure,
				"/",
				SESSION_TTL_MS / 1_000,
			),
			expiresAt,
		};
	}

	/**
	 * A login for `userId` that no browser holds: it has no cookie, keeps no credentials in
	 * storage, is never found by `forUser`, and reads its GitHub token from `source`. A paired
	 * machine's Planner owns documents through one. Returns its id.
	 */
	async delegate(userId: string, source: DelegatedSource): Promise<string> {
		let id = crypto.randomUUID();
		let createdAt = this.#clock();
		let expiresAt = new Date(createdAt.getTime() + SESSION_TTL_MS);
		let user = await this.#storage.users.get(userId);
		if (!user) throw new Error("cannot create a session for a missing user");
		let access = await source();
		let session = { id, userId, expiresAt, createdAt };
		let join = this.#beginJoin(userId);
		try {
			await this.#storage.sessions.create(session);
			this.#noteRefusalWhileJoining(userId, join);
			this.#sessions.set(id, {
				...this.#fromGrant(
					session,
					user,
					hash(random(SECRET_BYTES)),
					{
						accessToken: access.token,
						accessExpiresIn: 0,
						refreshToken: "",
						refreshExpiresIn: SESSION_TTL_MS / 1_000,
					},
					1,
					createdAt,
				),
				accessExpiresAt: new Date(access.expiresAt),
				source,
			});
		} finally {
			this.#endJoin(userId);
		}
		return id;
	}

	/**
	 * Whether GitHub still takes an authorization of `userId` that a browser sign-in of theirs holds,
	 * here or kept sealed in storage, whichever is newer (`stands`): true once one of the unexpired
	 * tokens of their newest sign-ins that were refreshed last checks valid. False where none does,
	 * or none is held, or tokens can't be checked. `kept`: the revision of each sign-in storage kept,
	 * as read, for the refusal to be recorded only while they are still so. Throws, as unavailable,
	 * where storage or GitHub can't say in time, a sign-in storage keeps can't be read, or one
	 * changed while GitHub was asked.
	 */
	async authorization(
		userId: string,
	): Promise<{ stands: boolean; kept: ReadonlyMap<string, number> }> {
		let check = this.#options.checkToken;
		let asked = await this.#credentialsOf(userId);
		if (!check) return { stands: false, kept: asked.kept };
		if (!asked.tokens.length) {
			if (asked.unreadable) throw unreadable();
			return { stands: false, kept: asked.kept };
		}
		let late = Promise.withResolvers<never>();
		let timer = setTimeout(
			() => late.reject(new GitHubError("GitHub didn't say in time whether it takes a token")),
			AUTHORIZATION_CHECK_MS,
		);
		try {
			let answers = await Promise.race([Promise.allSettled(asked.tokens.map(check)), late.promise]);
			if (answers.some(answer => answer.status === "fulfilled" && answer.value)) {
				return { stands: true, kept: asked.kept };
			}
			let failed = answers.find(answer => answer.status === "rejected");
			if (failed) throw failed.reason;
		} finally {
			clearTimeout(timer);
		}
		if (asked.unreadable) throw unreadable();
		// A no holds only for the credentials it was about.
		if ((await this.#credentialsOf(userId)).revisions !== asked.revisions) {
			throw new StorageError("unavailable", "a sign-in changed while GitHub was asked about it");
		}
		return { stands: false, kept: asked.kept };
	}

	/**
	 * The unexpired access tokens of `userId`'s newest browser sign-ins, refreshed last first, each
	 * from this process or storage, whichever holds its later revision; whether one storage keeps
	 * can't be read; and every revision looked at.
	 */
	async #credentialsOf(
		userId: string,
	): Promise<{
		tokens: string[];
		unreadable: boolean;
		revisions: string;
		kept: ReadonlyMap<string, number>;
	}> {
		let now = this.#clock();
		let logins = new Map<
			string,
			{ createdAt: Date; revision: number; token?: string; expiresAt?: Date }
		>();
		for (let current of this.#sessions.values()) {
			if (current.session.userId !== userId || current.source) continue;
			logins.set(current.session.id, {
				createdAt: current.session.createdAt,
				revision: current.revision,
				token: current.accessToken,
				expiresAt: current.accessExpiresAt,
			});
		}
		let unreadable = false;
		let kept = this.#key
			? await this.#storage.sessions.sealedOf(userId, now, REVOCATION_LOGINS)
			: [];
		for (let stored of kept) {
			let held = logins.get(stored.id);
			let revision = stored.credentials!.revision;
			if (held && held.revision >= revision) continue;
			let token = await this.#storedToken(stored);
			if (!token) unreadable = true;
			logins.set(stored.id, {
				createdAt: stored.createdAt,
				revision,
				...(token ? { token: token.token, expiresAt: token.expiresAt } : {}),
			});
		}
		let all = [...logins.entries()].toSorted(([a], [b]) => a.localeCompare(b));
		return {
			// The token that runs out last was refreshed last.
			tokens: all
				.filter(([, login]) => login.token && login.expiresAt && login.expiresAt > now)
				.toSorted(([, a], [, b]) => b.expiresAt!.getTime() - a.expiresAt!.getTime())
				.slice(0, AUTHORIZATION_CHECKS)
				.map(([, login]) => login.token!),
			unreadable,
			revisions: all.map(([id, login]) => `${id}:${login.revision}`).join(","),
			kept: new Map(kept.map(stored => [stored.id, stored.credentials!.revision])),
		};
	}

	/** Ends a login this process holds, as signing out does. */
	async end(id: string): Promise<void> {
		this.#leading();
		let current = this.#sessions.get(id);
		if (current && await this.#revokeExact(current) === "released") throw pastLease();
	}

	/**
	 * A sign-out only the writer can make last: past its lease a process refuses it as unavailable,
	 * which its caller answers 503, so a browser keeps its cookie and its retry reaches the next writer.
	 */
	#leading(): void {
		if (this.#options.writer?.() === false) throw pastLease();
	}

	/** The writer lease a login's delete is fenced by, where it has one; past it, unavailable. */
	#fence(): Lease | undefined {
		this.#leading();
		return this.#options.lease?.();
	}

	async authenticate(request: Request): Promise<AuthenticatedSession | undefined> {
		let parsed = this.#parse(request);
		if (!parsed) return undefined;
		let found = await this.#find(parsed);
		if (
			!found
			|| found.session.expiresAt <= this.#clock()
			|| !equal(hash(parsed.secret), found.secretHash)
			|| !this.#browsed(found.session.id)
		) return undefined;
		// Its browser may have signed out while it was checked: no browser request uses it then.
		return this.#resolveId(found.session.id, { kind: "browser" });
	}

	/**
	 * The login a request's cookie names, its secret checked, without asking GitHub anything: what
	 * a sign-out ends.
	 */
	async named(request: Request): Promise<string | undefined> {
		let parsed = this.#parse(request);
		if (!parsed) return undefined;
		let current = await this.#find(parsed);
		if (current) {
			return equal(hash(parsed.secret), current.secretHash) ? current.session.id : undefined;
		}
		// A login storage keeps under this cookie's secret that this process can't open, or that is
		// ending here already, is still the one a sign-out ends.
		if (!this.#key) return undefined;
		let stored = await this.#storage.sessions.get(parsed.id, this.#clock());
		return stored?.credentials && equal(hash(parsed.secret), stored.credentials.secretHash)
			? parsed.id
			: undefined;
	}

	/** Whether a browser still reaches the login: it hasn't signed out of it, nor begun to. */
	#browsed(id: string): boolean {
		return !this.#held.has(id) && !this.#signingOut.has(id);
	}

	/**
	 * Whether the login's browser signed out of it while work rested on it: it is kept, without its
	 * cookie, only for that work (`forWork`), and ends once none is left.
	 */
	held(id: string): boolean {
		return this.#held.has(id);
	}

	/**
	 * Whether login `id` is open here and its browser still reaches it: signed in, not expired, not
	 * ending, not signing out, and not kept only for work resting on it (`held`).
	 */
	browsing(id: string): boolean {
		return this.isLive(id) && this.#browsed(id);
	}

	#aad(
		session: WebSession,
		secretHash: Uint8Array,
		revision: number,
		origin = this.#options.persistence!.origin,
	): string {
		let scope = this.#options.persistence!;
		return JSON.stringify([
			SESSION_CONTEXT,
			origin,
			scope.clientId,
			session.id,
			session.userId,
			session.createdAt.toISOString(),
			session.expiresAt.toISOString(),
			base64(secretHash),
			revision,
		]);
	}

	/** `current`'s credentials sealed, with `sealing` where it was made ready beforehand. */
	async #encrypt(
		current:
			& Pick<
				MemorySession,
				| "session"
				| "secretHash"
				| "revision"
				| "accessToken"
				| "accessExpiresAt"
				| "refreshToken"
				| "refreshExpiresAt"
				| "authorizedAt"
			>
			& { stampedOn?: MemorySession["stampedOn"] },
		sealing?: PreparedSeal,
	): Promise<SessionCredentials> {
		return {
			secretHash: current.secretHash,
			revision: current.revision,
			ciphertext: await (sealing ?? this.#sealer!).seal(
				this.#aad(current.session, current.secretHash, current.revision),
				{
					accessToken: current.accessToken,
					accessExpiresAt: current.accessExpiresAt.getTime(),
					refreshToken: current.refreshToken,
					refreshExpiresAt: current.refreshExpiresAt.getTime(),
					authorizedAt: current.authorizedAt.getTime(),
					// Its times were taken on the refusals' clock (`stamp`), unless it was sealed before then.
					...(current.stampedOn === "database" ? { clock: "database" } : {}),
				},
			),
		};
	}

	async #find(parsed: { id: string; secret: Uint8Array }): Promise<MemorySession | undefined> {
		if (this.#pendingDeletes.has(parsed.id) || this.#revocations.has(parsed.id)) return undefined;
		let current = this.#sessions.get(parsed.id);
		if (current || !this.#key) return current;
		let proof = hash(parsed.secret);
		let key = `${parsed.id}.${base64(proof)}`;
		let restoring = this.#restores.get(key);
		if (restoring) return restoring;
		let task = this.#restore(parsed.id, proof);
		this.#restores.set(key, task);
		try {
			return await task;
		} finally {
			if (this.#restores.get(key) === task) this.#restores.delete(key);
		}
	}

	async #restore(id: string, proof: Uint8Array, retry = true): Promise<MemorySession | undefined> {
		let read = this.#everywhereCount;
		let stored = await this.#storage.sessions.get(id, this.#clock());
		if (!stored?.credentials || !equal(proof, stored.credentials.secretHash)) return undefined;
		// Its browser signed out of it: only the work resting on it uses it, never a cookie.
		if (stored.signedOutAt) return undefined;
		return this.#unseal(stored, proof, retry, undefined, true, undefined, read);
	}

	/**
	 * Whether `userId` is being signed out everywhere here, or was since `read`, `#everywhereCount`
	 * as a read of their logins began: what that read found is gone, though storage kept it then.
	 */
	#endedSince(userId: string, read: number): boolean {
		let everywhere = this.#everywhere.get(userId);
		return !!everywhere && (everywhere.underWay > 0 || everywhere.last > read);
	}

	/**
	 * Now on the refusals' clock (`stamp`), where storage keeps one, which the logins restored are
	 * taken as made no later than (`#unseal`). With `refusals`, every time GitHub's refusals keep that
	 * is later than it is moved back to it first (`GitHubRefusalStore.clampFuture`): a process whose
	 * clock ran ahead recorded it before each was taken on that clock, and moved back, it is no later
	 * than any recorded from now on. The log says how many were moved. Where storage can't say,
	 * nothing is moved, as before.
	 */
	async #clampAhead(refusals: boolean): Promise<Date | undefined> {
		if (!this.#storage.now) return undefined;
		try {
			let now = await this.stamp();
			if (refusals) {
				let moved = await this.#storage.githubRefusals.clampFuture(now);
				if (moved > 0) {
					console.info(
						`[sessions] moved the GitHub refusal times of ${moved} ${
							moved === 1 ? "person" : "people"
						}, recorded ahead of the database's clock, back to it`,
					);
				}
			}
			return now;
		} catch (error) {
			console.warn(
				"[sessions] could not move times recorded ahead of the database's clock back to it -",
				error instanceof Error ? error.message : String(error),
			);
			return undefined;
		}
	}

	/**
	 * Restore every login storage keeps sealed and unexpired, without its browser, as a process takes
	 * the writer lease: its people's Planners and background work keep running on their own sign-ins
	 * across a deploy, until each login is signed out of, expires or is refused, as a GitHub App's
	 * user-to-server tokens are held server-side for work done while its user is away. Each is told
	 * in the server's log. A browser request still needs its cookie's secret (`authenticate`).
	 * Returns how many it restored.
	 */
	async restoreSealed(only?: ReadonlySet<string>): Promise<number> {
		if (!this.#key) return 0;
		let began = this.#endings;
		this.#restoring.push(began);
		try {
			return await this.#restoreSealed(only, began);
		} finally {
			this.#restoring.splice(this.#restoring.indexOf(began), 1);
			// Endings no restore that runs began before are forgotten.
			let first = Math.min(...this.#restoring);
			for (let [id, ending] of this.#endedHere) if (ending <= first) this.#endedHere.delete(id);
		}
	}

	/**
	 * `restoreSealed`, begun when this process had ended `began` logins: one ended here since isn't
	 * held, as storage may have kept it when it was read.
	 */
	async #restoreSealed(only: ReadonlySet<string> | undefined, began: number): Promise<number> {
		let clampTo = await this.#clampAhead(!only);
		let read = this.#everywhereCount;
		// Oldest first, so `forUser` finds each person's newest login first, as a browser's would be.
		let sealed = (await this.#storage.sessions.sealed(this.#clock())).toReversed()
			.filter(stored =>
				stored.credentials && !this.#sessions.has(stored.id) && (!only || only.has(stored.id))
			);
		// Those asked for that are gone from storage are no longer waiting.
		let present = new Set(sealed.map(stored => stored.id));
		for (let [userId, ids] of this.#unopenedByUser) {
			for (let id of ids) if (only?.has(id) && !present.has(id)) this.#unopened(userId, id, false);
		}
		let unavailable = new Set<string>();
		// Each person is read once, and at most `RESTORE_AT_ONCE` logins are opened at a time.
		let users = new Map<string, Promise<UserRecord | undefined>>();
		let user = (id: string) => {
			let found = users.get(id) ?? this.#storage.users.get(id);
			users.set(id, found);
			return found;
		};
		// And when GitHub last refused each, once.
		let refusals = new Map<string, Promise<Date | undefined>>();
		let lastRefused = (id: string) => {
			let found = refusals.get(id) ?? this.#storage.githubRefusals.lastRefusedAt(id);
			refusals.set(id, found);
			return found;
		};
		let opened: (MemorySession | undefined)[] = [];
		let kept = new Map(sealed.map(stored => [stored.id, stored]));
		// Those whose keys this process keeps (`warm`) are opened first, before unwrapping others can
		// push their keys out; each is still held in storage's order.
		let order = sealed.map((stored, index) => ({ stored, index }));
		let warm = (stored: StoredWebSession) => this.#sealer!.kept(stored.credentials!.ciphertext);
		order.sort((left, right) => Number(warm(right.stored)) - Number(warm(left.stored)));
		// Each login is opened whole or not at all: one that can't be opened is left to its browser,
		// and every other is still restored, checked again and told.
		await atMost(RESTORE_AT_ONCE, order, async ({ stored, index }) => {
			try {
				opened[index] = await this.#unseal(
					stored,
					stored.credentials!.secretHash,
					true,
					await user(stored.userId),
					false,
					{ last: await lastRefused(stored.userId) },
					read,
					clampTo,
				);
			} catch (error) {
				// Key Vault couldn't open it now, or, as it is tried again, storage couldn't say what it
				// needed: kept to try again. One this deployment didn't seal never opens.
				if (
					error instanceof CredentialKeyUnavailable
					|| (only?.has(stored.id)
						&& !(error instanceof StorageError && error.failure === "corrupt"))
				) {
					unavailable.add(stored.id);
					this.#unopened(stored.userId, stored.id, true);
				}
				// Key Vault's failures are told once a minute by the sealer rather than once for each login.
				if (error instanceof CredentialKeyUnavailable) return;
				console.warn(
					`[sessions] could not restore sign-in ${stored.id.slice(0, 8)}… from storage -`,
					error instanceof Error ? error.message : String(error),
				);
			}
		});
		// When GitHub last refused each person whose logins were opened, read again in one read after
		// every open, right before any is held: a refusal recorded meanwhile, even one a newer sign-in
		// has lifted since, keeps out the logins it covers. Where it can't be read, none is held.
		let people = [...new Set(opened.flatMap(current => current ? [current.session.userId] : []))];
		let seen = this.#endsBegun;
		let ending = new Set(people.filter(userId => this.#refusing.has(userId)));
		for (let userId of people) this.#joining.set(userId, (this.#joining.get(userId) ?? 0) + 1);
		let cutoffs: Map<string, Date> | undefined;
		let restored: string[] = [];
		try {
			try {
				cutoffs = await this.#storage.githubRefusals.lastRefusedAmong(people);
			} catch (error) {
				console.warn(
					"[sessions] could not read when GitHub last refused the people whose sign-ins were being restored -",
					error instanceof Error ? error.message : String(error),
				);
			}
			for (let current of opened) {
				if (!current || !cutoffs) continue;
				let id = current.session.id;
				let cutoff = cutoffs.get(current.session.userId);
				if (cutoff && cutoff >= current.authorizedAt) continue;
				// A browser's own restore, or a sign-out, came first: that stands.
				let present = this.#sessions.get(id);
				if (present && present !== current) continue;
				if (this.#pendingDeletes.has(id) || this.#revocations.has(id)) continue;
				// It ended here since it was read, as its browser signed out: it is gone.
				if ((this.#endedHere.get(id) ?? -1) > began || this.#endedLost > began) continue;
				// Its person was signed out everywhere since it was read: it is gone.
				if (this.#endedSince(current.session.userId, read)) continue;
				this.#noteRefusalWhileJoining(current.session.userId, {
					seen,
					ending: ending.has(current.session.userId),
				});
				// In the order storage gave, oldest first, whatever order they were opened in.
				this.#sessions.delete(current.session.id);
				this.#sessions.set(current.session.id, current);
				this.#restoredCount++;
				let stored = kept.get(id);
				if (stored?.rests?.length) this.#rests.set(id, stored.rests.map(copyRest));
				if (stored?.signedOutAt) this.#held.set(id, new Date(stored.signedOutAt));
				restored.push(current.session.id);
				if (this.#options.authorize) this.#unvetted.add(current.session.id);
				console.info(
					this.#held.has(id)
						? `[sessions] restored @${current.user.login}'s signed-out sign-in ${
							id.slice(0, 8)
						}… from storage, for the work still resting on it`
						: `[sessions] restored @${current.user.login}'s sign-in ${
							id.slice(0, 8)
						}… from storage, without its browser, for their Planners and background work`,
				);
			}
		} finally {
			for (let userId of people) this.#endJoin(userId);
		}
		// One Key Vault couldn't open stays to be tried again, and so does one tried again now that
		// couldn't be held because that read failed.
		for (let stored of sealed) {
			this.#unopened(
				stored.userId,
				stored.id,
				unavailable.has(stored.id) || (!cutoffs && !!only?.has(stored.id)),
			);
		}
		// Those made ahead of the database's clock, moved back as they were opened (`#unseal`).
		let ahead =
			opened.filter(current =>
				current && current.session.createdAt < kept.get(current.session.id)!.createdAt
			).length;
		if (ahead > 0) {
			console.info(
				`[sessions] moved ${ahead} sign-in${
					ahead === 1 ? "" : "s"
				}, made ahead of the database's clock, back to it`,
			);
		}
		// Its person's admission is checked again, as their browser's next call would, before it
		// counts as signed in. One denied by a refusal end under way waits until that settles.
		let checks = [...this.#unvetted]
			.filter(id => !this.#refusedNow(id))
			.map(id => () => this.#vet(id));
		this.#vettingAll = atMost(RESTORE_AT_ONCE, checks, check => check());
		return restored.length;
	}

	/**
	 * Has Key Vault unwrap the data keys of the logins storage keeps sealed, newest first, without
	 * opening any (`warmAll`): a process waiting to take over runs it, so that its restore asks Key
	 * Vault less. Starts nothing more once `stop` says so. Answers the people whose logins it read.
	 */
	async warm(stop?: () => boolean): Promise<string[]> {
		if (!this.#key || !this.#sealer) return [];
		let sealed = await this.#storage.sessions.sealed(this.#clock());
		await warmAll(this.#sealer, sealed.map(stored => stored.credentials!.ciphertext), stop);
		return [...new Set(sealed.map(stored => stored.userId))];
	}

	/** Resolves once every login `restoreSealed` restored has had its admission checked once. */
	vetted(): Promise<void> {
		return this.#vettingAll;
	}

	/**
	 * Checks a restored login's person's admission again (`#resolve`), once at a time per login: one
	 * still admitted counts as signed in from then, and one no longer is ends.
	 */
	#vet(id: string): Promise<void> {
		let running = this.#vetting.get(id);
		if (running) return running;
		let current = this.#sessions.get(id);
		if (!current || !this.#unvetted.has(id) || this.#refusedNow(id)) return Promise.resolve();
		// One GitHub couldn't answer for is asked again only after its wait, which grows with each
		// failure, jittered, up to `VET_MAX_WAIT_MS`: an outage or a rate limit isn't asked into.
		let waited = this.#vetWaits.get(id);
		if (waited && waited.retryAt > this.#clock().getTime()) return Promise.resolve();
		let task = this.#resolve(current).then(
			() => {
				this.#vetWaits.delete(id);
			},
			error => {
				let failures = (this.#vetWaits.get(id)?.failures ?? 0) + 1;
				let wait = Math.min(VET_MAX_WAIT_MS, VET_FIRST_WAIT_MS * 2 ** (failures - 1));
				this.#vetWaits.set(id, {
					failures,
					retryAt: this.#clock().getTime() + wait * (0.5 + Math.random() / 2),
				});
				console.warn(
					"[sessions] could not check a restored sign-in's admission -",
					error instanceof Error ? error.message : String(error),
				);
			},
		).finally(() => {
			if (this.#vetting.get(id) === task) this.#vetting.delete(id);
		});
		this.#vetting.set(id, task);
		return task;
	}

	/** A stored login's access token and its expiry, read without keeping or moving it. */
	async #storedToken(
		stored: StoredWebSession,
	): Promise<{ token: string; expiresAt: Date } | undefined> {
		if (!stored.credentials) return undefined;
		let { credentials, ...session } = stored;
		let scope = this.#options.persistence!;
		for (let origin of [scope.origin, ...scope.previousOrigins ?? []]) {
			let payload: unknown;
			try {
				payload = await this.#sealer!.open(
					this.#aad(session, credentials.secretHash, credentials.revision, origin),
					credentials.ciphertext,
				);
			} catch (err) {
				// Sealed under Key Vault, which can't open it now, or not by this deployment: the login
				// may still be good, so it isn't read as gone.
				if (err instanceof StorageError) throw err;
				continue;
			}
			let value = payload as Record<string, unknown> | null;
			if (
				!value || typeof value.accessToken !== "string" || !value.accessToken
				|| typeof value.accessExpiresAt !== "number" || !Number.isSafeInteger(value.accessExpiresAt)
			) return undefined;
			return { token: value.accessToken, expiresAt: new Date(value.accessExpiresAt) };
		}
		return undefined;
	}

	/**
	 * A stored login's credentials opened with `proof`, its browser secret's hash, and kept here;
	 * `known`, its person as already read. With `keep`, a copy this process holds of the login at the
	 * same or a later revision stays, and is what this answers: another path opened it meanwhile, and
	 * may be renewing it, or have renewed it, from that very revision. Only a later revision replaces it.
	 */
	async #unseal(
		stored: StoredWebSession,
		proof: Uint8Array,
		retry: boolean,
		known: UserRecord | undefined,
		keep: boolean,
		/** When GitHub last refused its person, as already read. */
		refused: { last?: Date } | undefined,
		/** `#everywhereCount` as `stored` was read. */
		read: number,
		/** Now on the refusals' clock (`stamp`), as this process takes the writer lease. */
		clampTo?: Date,
	): Promise<MemorySession | undefined> {
		let id = stored.id;
		if (!stored.credentials) return undefined;
		let { credentials, ...session } = stored;
		let scope = this.#options.persistence!;
		let payload: unknown;
		let moved = false;
		for (let origin of [scope.origin, ...scope.previousOrigins ?? []]) {
			try {
				payload = await this.#sealer!.open(
					this.#aad(session, proof, credentials.revision, origin),
					credentials.ciphertext,
				);
				moved = origin !== scope.origin;
				break;
			} catch (err) {
				// Sealed under Key Vault, which can't open it now, or not by this deployment: the login
				// may still be good, so it isn't read as gone.
				if (err instanceof StorageError) throw err;
				// Stored under another origin, or not at all.
			}
		}
		if (!payload || typeof payload !== "object") return undefined;
		let value = payload as Record<string, unknown>;
		if (
			typeof value.accessToken !== "string" || !value.accessToken
			|| typeof value.refreshToken !== "string" || !value.refreshToken
			|| typeof value.accessExpiresAt !== "number" || !Number.isSafeInteger(value.accessExpiresAt)
			|| typeof value.refreshExpiresAt !== "number" || !Number.isSafeInteger(value.refreshExpiresAt)
			|| !Number.isFinite(new Date(value.accessExpiresAt).getTime())
			|| !Number.isFinite(new Date(value.refreshExpiresAt).getTime())
		) return undefined;
		let user = known ?? await this.#storage.users.get(session.userId);
		if (!user || this.#pendingDeletes.has(id) || this.#revocations.has(id)) return undefined;
		let current: MemorySession = {
			session,
			user,
			secretHash: proof,
			accessToken: value.accessToken,
			accessExpiresAt: new Date(value.accessExpiresAt),
			refreshToken: value.refreshToken,
			refreshExpiresAt: new Date(value.refreshExpiresAt),
			revision: credentials.revision,
			// Nothing kept says when GitHub last took it, so no later than its sign-in.
			validAt: new Date(session.createdAt),
			// Kept with its tokens; one stored before that was authorized no later than its sign-in.
			authorizedAt: new Date(
				typeof value.authorizedAt === "number" && Number.isSafeInteger(value.authorizedAt)
					? value.authorizedAt
					: session.createdAt.getTime(),
			),
			stampedOn: value.clock === "database" ? "database" : "process",
		};
		// Made or authorized later than the refusals' clock reads as this process takes the writer
		// lease: a process whose clock ran ahead made it, before its times were taken on that clock. It
		// is taken, and stored, as made and authorized now, so no time recorded from now on is earlier.
		let ahead = !!clampTo && (session.createdAt > clampTo || current.authorizedAt > clampTo);
		if (ahead) {
			let now = clampTo!.getTime();
			current.session = {
				...session,
				createdAt: new Date(Math.min(session.createdAt.getTime(), now)),
			};
			current.validAt = new Date(current.session.createdAt);
			current.authorizedAt = new Date(Math.min(current.authorizedAt.getTime(), now));
		}
		// GitHub refused an authorization of theirs given by then: whatever lifted that refusal since
		// is a newer authorization, which this login doesn't rest on, so no process takes it back.
		let join = keep ? this.#beginJoin(session.userId) : undefined;
		try {
			let lastRefused = refused
				? refused.last
				: await this.#storage.githubRefusals.lastRefusedAt(session.userId);
			// Sealed before its times were taken on the refusals' clock, for a person GitHub has refused:
			// which came first, the refusal or its authorization, can't be told, so it is never restored, and
			// they sign in again.
			if (lastRefused && current.stampedOn === "process") {
				this.#sealedBefore.add(`${id}.${base64(proof)}`);
				return undefined;
			}
			if (lastRefused && lastRefused >= current.authorizedAt) return undefined;
			if (this.#pendingDeletes.has(id) || this.#revocations.has(id)) return undefined;
			if (moved || ahead) {
				// Stored again under the current origin, and as made when it now is, as the next revision:
				// one concurrent write wins, and a loser reads whatever the winner stored. Moved alone, not
				// while a renewal has claimed this revision's refresh token: it stores the next revision itself,
				// which a write here would refuse, leaving the token GitHub spent unclaimed, so the login is
				// served as stored. Made ahead, it is stored all the same: the time it is moved back to is what
				// every process compares a refusal recorded since with, and the seal names it (`#aad`), so a
				// renewal sealed with the time it ran ahead to can't land after it. That renewal's grant is let
				// go of, and the login ends as its spent refresh token is refused. A login runs ahead where an
				// earlier release sealed it on a process clock that ran ahead, or where the database's clock was
				// set back after it was made, as on a failover to a primary whose clock is behind.
				let next = { ...current, revision: current.revision + 1 };
				let sealed = await this.#encrypt(next);
				let resealed = ahead
					? await this.#storage.sessions.rotate(
						id,
						current.revision,
						sealed,
						undefined,
						next.session.createdAt,
					)
					: await this.#storage.sessions.reseal(id, current.revision, sealed);
				if (!resealed) {
					// Another write landed first: what storage keeps now is opened instead, as this call
					// opens it, a login signed out of and kept for its work too, made no later than `clampTo`,
					// and with GitHub's last refusal read again. One signed out of since stays shut, as a
					// browser's restore would find it.
					if (!retry || this.#endedSince(session.userId, read)) return undefined;
					let again = await this.#storage.sessions.get(id, this.#clock());
					if (
						!again?.credentials || !equal(proof, again.credentials.secretHash)
						|| (again.signedOutAt && !stored.signedOutAt)
					) {
						return undefined;
					}
					return await this.#unseal(again, proof, false, known, keep, undefined, read, clampTo);
				}
				if (resealed === true && moved && !this.#migrated) {
					this.#migrated = true;
					console.info("[sessions] moved a browser session's stored credentials to APP_ORIGIN");
				}
				// The move waited on storage: GitHub's last refusal is read again, the last wait before the
				// login is held, so one recorded meanwhile, even one a newer sign-in lifted since, keeps it out.
				let since = await this.#storage.githubRefusals.lastRefusedAt(session.userId);
				if (since && since >= current.authorizedAt) return undefined;
				if (this.#pendingDeletes.has(id) || this.#revocations.has(id)) return undefined;
				if (resealed === true) current = next;
			}
			if (this.#endedSince(session.userId, read)) return undefined;
			if (keep) {
				// Another path opened it meanwhile: replacing what it holds would take the login from a renewal
				// under way, which would then let GitHub's grant go as nobody's, or put back a spent refresh
				// token. A later revision stored since is the login now.
				let held = this.#sessions.get(id);
				if (held && held.revision >= current.revision) return held;
				if (join) this.#noteRefusalWhileJoining(session.userId, join);
				this.#sessions.set(id, current);
			}
			return current;
		} finally {
			if (join) this.#endJoin(session.userId);
		}
	}

	/** Resolve an already-authorized internal owner from this process. */
	async resolve(id: string): Promise<AuthenticatedSession | undefined> {
		return this.#resolveId(id, { kind: "id" });
	}

	/** Login `id` made fresh, then handed over for `scope` (`#handOver`). */
	async #resolveId(id: string, scope: UseScope): Promise<AuthenticatedSession | undefined> {
		let held = this.#sessions.get(id);
		if (!held || held.session.expiresAt <= this.#clock() || this.#refusedNow(id)) return undefined;
		// Another process renews nothing for a login storage no longer keeps for this use.
		let current = this.#writing()
			? held
			: await this.#servable(held, false, scope.kind === "rest" ? scope.rest : undefined);
		if (!current) return undefined;
		let fresh = await this.#resolve(current);
		return fresh && this.#handOver(fresh.session.id, scope);
	}

	/**
	 * An MCP handoff may borrow an existing login to claim ownership, never the caller's bearer.
	 * Throws `CredentialKeyUnavailable` while a login of theirs that Key Vault couldn't open is
	 * still unopened (`restoreSealed`): they may well have one, so none is never said.
	 */
	async forUser(userId: string): Promise<AuthenticatedSession | undefined> {
		let reopened = false;
		for (;;) {
			// A login a retry (`restoreSealed`) holds while this looks no longer waits to be opened,
			// and isn't among those looked at: it is looked for again.
			let restored = this.#restoredCount;
			let found = await this.#liveFor(userId);
			if (found) return found;
			if (this.#restoredCount !== restored) continue;
			let waiting = this.#unopenedByUser.get(userId);
			if (!waiting?.size) return undefined;
			let now = this.#clock().getTime();
			let reopening = this.#reopening.get(userId);
			if (!reopening && now - (this.#reopenedAt.get(userId) ?? -Infinity) >= REOPEN_EVERY_MS) {
				this.#reopenedAt.set(userId, now);
				reopening = this.restoreSealed(new Set(waiting)).finally(() =>
					this.#reopening.delete(userId)
				);
				this.#reopening.set(userId, reopening);
			}
			if (reopening && !reopened) {
				reopened = true;
				await reopening;
				continue;
			}
			throw new CredentialKeyUnavailable(
				"A sign-in of this person is sealed under Key Vault, which couldn't open it yet; it is tried again.",
			);
		}
	}

	async #liveFor(userId: string): Promise<AuthenticatedSession | undefined> {
		for (let held of [...this.#sessions.values()].toReversed()) {
			if (held.session.userId !== userId || held.source || !this.#browsed(held.session.id)) {
				continue;
			}
			// Its browser may have signed out while it was checked: then it starts nothing new.
			let resolved = await this.#resolveId(held.session.id, { kind: "person" });
			if (resolved) return resolved;
		}
		return undefined;
	}

	/** Records whether stored login `id` of `userId` is one Key Vault couldn't open yet. */
	#unopened(userId: string, id: string, unopened: boolean) {
		let ids = this.#unopenedByUser.get(userId);
		if (unopened) {
			if (!ids) this.#unopenedByUser.set(userId, ids = new Set());
			ids.add(id);
		} else if (ids?.delete(id) && !ids.size) this.#unopenedByUser.delete(userId);
	}

	/**
	 * The login a document's Planner's work runs on for `userId`: a live one of theirs (`forUser`),
	 * else one whose browser signed out while a turn of that work rested on it, only while that very
	 * turn still runs (`SessionOptions.workRunning`). With `session`, only a turn of that agent
	 * session, the one an AI launch was handed to; without, only the Planner's own turns. With
	 * `launch`, only for the AI launch the turn started with, or the one its session holds now in its
	 * place (`SessionOptions.launchCurrent`): never an earlier one a renewal replaced.
	 */
	async forWork(
		userId: string,
		work: { document: string; session?: string; launch?: string },
	): Promise<AuthenticatedSession | undefined> {
		let live = await this.forUser(userId);
		if (live) return live;
		let launched = (rest: LoginRest) =>
			work.launch === undefined || rest.turn.launch === work.launch
			|| this.#options.launchCurrent?.(rest, work.launch) === true;
		let serves = (rest: LoginRest) =>
			workDocument(rest.work) === work.document
			&& (work.session === undefined
				? rest.work === plannerWork(work.document)
				: rest.turn.session === work.session)
			&& launched(rest)
			&& (this.#options.workRunning?.(rest) ?? true);
		for (let id of [...this.#held.keys(), ...this.#signingOut]) {
			let current = this.#sessions.get(id);
			let rest = current?.session.userId === userId ? this.#rests.get(id)?.find(serves) : undefined;
			if (!rest) continue;
			let resolved = await this.#resolveId(id, { kind: "rest", rest });
			// That very rest still serves once it is resolved: its turn may have ended, or let go of it,
			// meanwhile, and then it serves nothing.
			let still = this.#rests.get(id)?.find(other => other.restId === rest.restId);
			if (resolved && still && serves(still)) return resolved;
		}
		return undefined;
	}

	/**
	 * Records that `work` rests on login `id` for `turn`, as that turn of an agent session starts:
	 * only while a browser still reaches the login, checked in the same write. The agent session's
	 * earlier turns are over, so their rests go, on any login, with a signed-out login they leave with
	 * nothing. False where it can't rest there, as on a login signed out of; past the writer lease,
	 * unavailable.
	 */
	async rest(id: string, work: string, turn: RestTurn): Promise<boolean> {
		if (!this.#sessions.has(id) || !this.#browsed(id) || this.#pendingDeletes.has(id)) {
			return false;
		}
		// The session's earlier turns are over from here: its write may let go of their rests before
		// it comes back, and nothing renews or serves them meanwhile (`#movedOn`).
		let start = { turn: turn.turn, unanswered: false };
		this.#starts.set(turn.session, [...this.#starts.get(turn.session) ?? [], start]);
		// After the session's start before it, answer and all.
		let before = this.#startsInOrder.get(turn.session) ?? Promise.resolve();
		let done = Promise.withResolvers<void>();
		let inOrder = before.then(() => done.promise);
		this.#startsInOrder.set(turn.session, inOrder);
		// Whether storage took this turn (then this process's memory follows it), or answered that it
		// can't rest there (then storage changed nothing).
		let taken = false;
		let refused = false;
		try {
			await before;
			let rested = await this.#storage.sessions.rest(
				id,
				work,
				turn,
				this.#clock(),
				this.#fence(),
			);
			// Kept here as storage now keeps them, before anything else is awaited.
			if (rested.restId) {
				taken = true;
				for (let [other, rests] of this.#rests) {
					let left = rests.filter(rest =>
						rest.turn.session !== turn.session
						|| rest.turn.turn === turn.turn && !(other === id && rest.work === work)
					);
					if (left.length) this.#rests.set(other, left);
					else this.#rests.delete(other);
				}
				this.#rests.set(id, [
					...this.#rests.get(id) ?? [],
					{ work, restId: rested.restId, turn: { ...turn } },
				]);
			} else refused = true;
			for (let ended of rested.ended) await this.#endStored(ended);
			return !!rested.restId;
		} finally {
			// One storage took is known here: written after every earlier start of the session was done
			// (`#startsInOrder`), memory now keeps the session's rests as storage does, so an earlier
			// start that went unanswered denies nothing more. One it refused changed nothing,
			// and goes alone. One it didn't answer may have landed: it stays, and its turns stay denied.
			let starts = this.#starts.get(turn.session) ?? [];
			let left = taken
				? starts.filter(other => other !== start && !other.unanswered)
				: refused
				? starts.filter(other => other !== start)
				: starts;
			if (!taken && !refused) start.unanswered = true;
			if (left.length) this.#starts.set(turn.session, left);
			else this.#starts.delete(turn.session);
			done.resolve();
			if (this.#startsInOrder.get(turn.session) === inOrder) {
				this.#startsInOrder.delete(turn.session);
			}
		}
	}

	/**
	 * Whether `rest` is a turn its agent session has moved on from: another turn of that session is
	 * starting here, or its start's write may have landed unanswered (`#starts`), so storage may
	 * already have let go of it. It renews and serves nothing.
	 */
	#movedOn(rest: LoginRest): boolean {
		return (this.#starts.get(rest.turn.session) ?? []).some(start => start.turn !== rest.turn.turn);
	}

	/**
	 * Removes each rest whose turn `running` (by default `SessionOptions.workRunning`) has said isn't
	 * running at every look of this process's for `REST_QUIET_MS`, counted from its first such look
	 * here, never from storage: a login signed out of goes once nothing rests on it. Only the writer
	 * removes any; its caller looks only once this process holds every Planner and handed-over turn a
	 * restart brought back.
	 */
	async sweep(
		running: (rest: LoginRest) => boolean = this.#options.workRunning ?? (() => true),
	): Promise<void> {
		if (this.#options.writer?.() === false) return;
		// A sign-out everywhere a writer that stopped left pending is finished, apart from the rests.
		await this.finishSignOutsEverywhere().catch(error =>
			console.warn(
				"[sessions] could not read whose sign-out everywhere is pending -",
				error instanceof Error ? error.message : String(error),
			)
		);
		let now = this.#clock().getTime();
		// Logins Key Vault couldn't open as this writer started are tried again, one try at a time,
		// while this sweep goes on: until one opens, its rests aren't known here, and nothing ends it.
		if (
			this.#unopenedByUser.size && !this.#sweepOpening
			&& now - this.#sweptOpenAt >= REOPEN_EVERY_MS
		) {
			this.#sweptOpenAt = now;
			let ids = new Set([...this.#unopenedByUser.values()].flatMap(waiting => [...waiting]));
			let opening = this.restoreSealed(ids).then(() => {}, error => {
				console.warn(
					"[sessions] could not open again the sign-ins Key Vault couldn't open -",
					error instanceof Error ? error.message : String(error),
				);
			}).finally(() => {
				if (this.#sweepOpening === opening) this.#sweepOpening = undefined;
			});
			this.#sweepOpening = opening;
		}
		let seen = new Set<string>();
		for (let [id, rests] of this.#rests) {
			for (let rest of rests) {
				let key = `${id}\u0000${rest.restId}`;
				seen.add(key);
				if (running(rest)) {
					this.#quiet.delete(key);
					continue;
				}
				let since = this.#quiet.get(key);
				if (since === undefined) {
					this.#quiet.set(key, now);
					continue;
				}
				if (now - since < REST_QUIET_MS) continue;
				let deleted: boolean;
				try {
					deleted = await this.#storage.sessions.unrest(id, rest.restId, this.#fence());
				} catch (error) {
					if (this.#options.writer?.() === false) return;
					throw error;
				}
				this.#quiet.delete(key);
				let left = this.#rests.get(id)?.filter(other => other.restId !== rest.restId);
				if (left?.length) this.#rests.set(id, left);
				else this.#rests.delete(id);
				if (deleted) await this.#endStored(id);
			}
		}
		for (let key of this.#quiet.keys()) if (!seen.has(key)) this.#quiet.delete(key);
		// A start whose write was never answered goes once none of the turns it denies rests here.
		for (let [session, starts] of this.#starts) {
			let left = starts.filter(start =>
				!start.unanswered
				|| [...this.#rests.values()].some(rests =>
					rests.some(rest => rest.turn.session === session && rest.turn.turn !== start.turn)
				)
			);
			if (left.length === starts.length) continue;
			if (left.length) this.#starts.set(session, left);
			else this.#starts.delete(session);
		}
		// And what storage owes for ended logins, one pass at a time, beside the rests.
		if (!this.#owing) {
			let owing: Promise<void> = this.revokeOwed().then(() => {}, error => {
				console.warn(
					"[sessions] could not read what is owed for ended sign-ins -",
					error instanceof Error ? error.message : String(error),
				);
			}).finally(() => {
				this.#owing = undefined;
				this.#revoking.delete(owing);
			});
			this.#owing = owing;
			this.#revoking.add(owing);
		}
	}

	/**
	 * Signs `userId` out everywhere, in one write (`SessionStore.deleteForUser`): every login of
	 * theirs ends at once, held or not, their apps' grants end, and their sign-out is pending, every
	 * launch of theirs refused (`signedOutSince`). Every login of theirs is out of this process
	 * before anything is told: then what was minted on their word hears it once
	 * (`onSignedOutEverywhere`), whether or not they had a login, and what rests on each login hears
	 * it ended (`SessionEnd` `everywhere`), each on its own. Then it is finished as of now on the
	 * database's clock: every launch of theirs that started by then stays refused, a launch whose
	 * start was read before a check of their sign-in that still answered meanwhile included, and
	 * later ones run. Where that can't be written, the writer's sweep finishes it. Past the writer
	 * lease, unavailable. Returns how many logins ended.
	 */
	async signOutEverywhere(userId: string): Promise<number> {
		// From here, no read of their logins under way keeps what it found.
		let everywhere = this.#everywhere.get(userId) ?? { last: 0, underWay: 0, finishing: 0 };
		this.#everywhere.set(userId, everywhere);
		everywhere.underWay++;
		everywhere.finishing++;
		try {
			return await this.#signOutEverywhere(userId, everywhere);
		} finally {
			everywhere.finishing--;
		}
	}

	async #signOutEverywhere(
		userId: string,
		everywhere: { last: number; underWay: number },
	): Promise<number> {
		let stored;
		// This sign-out alone finishes what it keeps pending: another one after it keeps its own.
		let operation = crypto.randomUUID();
		try {
			// Its grants end as of now on the database's clock. Until it is finished below, storage
			// keeps it pending: every launch of theirs is refused, whatever stops this before then.
			let now = this.#storage.now ? await this.#storage.now() : this.#clock();
			stored = await this.#storage.sessions.deleteForUser(userId, now, this.#fence(), operation);
		} finally {
			everywhere.underWay--;
			everywhere.last = ++this.#everywhereCount;
		}
		let ids = new Set(stored);
		for (let current of this.#sessions.values()) {
			if (current.session.userId === userId) ids.add(current.session.id);
		}
		for (let id of ids) {
			let current = this.#sessions.get(id);
			this.#sessions.delete(id);
			this.#unvetted.delete(id);
			this.#vetWaits.delete(id);
			this.#forget(id);
			if (!current) continue;
			this.#revokeAtGitHub(current, "everywhere");
			this.#options.invalidate?.(current.accessToken);
		}
		let told = (what: string, telling: () => Promise<unknown> | undefined) =>
			Promise.resolve().then(telling).catch(error =>
				console.error(
					`[sessions] ${what} signed out everywhere could not be told -`,
					error instanceof Error ? error.message : String(error),
				)
			);
		await told("a person", () => this.#options.onSignedOutEverywhere?.(userId));
		// Storage keeps none of them now: each ends here too, whatever ending another one says.
		await Promise.all(
			[...ids].map(id =>
				told(
					`a sign-in ${id.slice(0, 8)}…`,
					() => this.#deleteRegistry(id, { userId, because: "everywhere" }, true),
				)
			),
		);
		// A check of their sign-in that read it before it was out of storage and of this process, and
		// a launch whose start was read before that check, both came before now: the sign-out is
		// finished as of now on the database's clock, which no such start is later than.
		await this.#finishEverywhere(userId, operation);
		return ids.size;
	}

	/**
	 * Finishes `userId`'s sign-out everywhere pending as `operation`, as of now on the database's
	 * clock: launches of theirs started from now on run. One pending as another operation, as a later
	 * sign-out of theirs keeps, stays as it is. Where that can't be written, it stays pending, every
	 * launch of theirs refused, until the writer's sweep finishes it (`finishSignOutsEverywhere`).
	 */
	async #finishEverywhere(userId: string, operation: string): Promise<void> {
		try {
			let at = this.#storage.now ? await this.#storage.now() : this.#clock();
			// A database clock that stepped back since a launch's start was read here isn't earlier than it.
			let latest = this.#storage.latestNow?.();
			if (latest && latest > at) at = latest;
			await this.#storage.sessions.finishSignOutEverywhere(userId, operation, at, this.#fence());
		} catch (error) {
			console.error(
				"[sessions] a sign-out everywhere could not be finished yet; every launch of its person "
					+ "is refused until the writer finishes it -",
				error instanceof Error ? error.message : String(error),
			);
		}
	}

	/**
	 * Finishes every sign-out everywhere storage keeps pending that this process isn't finishing
	 * itself, as a writer that stopped first leaves one: what was minted on the person's word hears it
	 * again (`onSignedOutEverywhere`), then it is finished on the database's clock, only as the very
	 * operation read here, so a sign-out of theirs begun meanwhile keeps its own. Their logins left
	 * storage with its write, and no other process serves one from memory, so no check of theirs can
	 * still pass. Only the writer.
	 */
	async finishSignOutsEverywhere(): Promise<void> {
		if (this.#options.writer?.() === false) return;
		for (let { userId, operation } of await this.#storage.sessions.pendingSignOutsEverywhere()) {
			if (this.#everywhere.get(userId)?.finishing) continue;
			await Promise.resolve().then(() => this.#options.onSignedOutEverywhere?.(userId)).catch(
				error =>
					console.error(
						"[sessions] a person signed out everywhere could not be told -",
						error instanceof Error ? error.message : String(error),
					),
			);
			await this.#finishEverywhere(userId, operation);
		}
	}

	/**
	 * A login storage no longer keeps ends here too, its GitHub token revoked at GitHub and what
	 * rests on it told (`onRevoked`).
	 */
	async #endStored(id: string, ended?: SessionEnd): Promise<void> {
		let current = this.#sessions.get(id);
		if (current) {
			await this.#revokeExact(current, ended?.because, true);
			return;
		}
		this.#forget(id);
		await this.#deleteRegistry(id, ended, true);
	}

	/**
	 * Forgets what this process kept of a login besides its credentials: its sign-out and its rests.
	 * Every login that ends here while this process holds it passes through it in the same step as it
	 * leaves memory.
	 */
	#forget(id: string): void {
		this.#ended(id);
		this.#held.delete(id);
		this.#signingOut.delete(id);
		this.#owedSignOuts.delete(id);
		this.#rests.delete(id);
	}

	/**
	 * Login `id` ended here (`#endings`): as it leaves memory (`#forget`), or as its delete from
	 * storage is done where this process didn't hold it, before its delete under way (`#pendingDeletes`)
	 * clears. A restore that began before keeps it from being held (`restoreSealed`).
	 */
	#ended(id: string): void {
		let ending = ++this.#endings;
		if (!this.#restoring.length) return;
		if (this.#endedHere.size >= ENDED_KEPT) this.#endedLost = ending;
		else this.#endedHere.set(id, ending);
	}

	/**
	 * Whether this process holds a live browser login of `userId` with a GitHub token it can still
	 * use, its access token or the refresh token that renews it, without yielding or asking GitHub:
	 * what a Planner on a machine runs on (`forUser`). A process holds every stored login once it has
	 * taken the writer lease (`restoreSealed`), and one restored so counts only once its person's
	 * admission was checked again (`#resolve`).
	 */
	signedIn(userId: string): boolean {
		let now = this.#clock();
		// A token with no expiry it can read is usable: only a known expiry runs out.
		let usable = (at: Date) => !Number.isFinite(at.getTime()) || at > now;
		for (let current of this.#sessions.values()) {
			if (
				current.session.userId !== userId || current.source || !this.isLive(current.session.id)
				|| !this.#browsed(current.session.id)
				|| !(usable(current.accessExpiresAt) || usable(current.refreshExpiresAt))
			) continue;
			if (!this.#unvetted.has(current.session.id)) return true;
			// Restored and not yet checked: it counts once its check, under way or started now, says so.
			void this.#vet(current.session.id);
		}
		return false;
	}

	/**
	 * Whether the login is still signed in, without yielding: false once it has begun to end, and while
	 * storage decides whether its person's refusal ends it (`revokedAtGitHub`).
	 */
	isLive(id: string): boolean {
		if (this.#pendingDeletes.has(id) || this.#revocations.has(id) || this.#refusedNow(id)) {
			return false;
		}
		let current = this.#sessions.get(id);
		return !!current && current.session.expiresAt > this.#clock();
	}

	/**
	 * Whether login `id` is still signed in, as far as can be told now: true while it is open here
	 * (`isLive`) and resolves; false once it has begun to end here, or storage has it deleted, expired
	 * or signed out by its browser; undefined while storage keeps it signed in but this process hasn't
	 * opened it, as a login Key Vault couldn't open yet (`restoreSealed`). Ask again later then, rather
	 * than take it for signed out.
	 */
	async standing(id: string): Promise<boolean | undefined> {
		let ending = () => this.#pendingDeletes.has(id) || this.#revocations.has(id);
		if (ending()) return false;
		// Its browser may have signed out while it was read.
		if (this.isLive(id) && await this.resolve(id) && this.isLive(id)) return true;
		if (ending()) return false;
		let stored = await this.#storage.sessions.get(id, this.#clock());
		return !stored || stored.signedOutAt ? false : undefined;
	}

	/** Read current credentials without triggering rotation from inside an active agent callback. */
	async inspect(id: string): Promise<AuthenticatedSession | undefined> {
		if (this.#refreshes.has(id) || this.#revocations.has(id)) return undefined;
		let held = this.#sessions.get(id);
		if (!held || held.accessExpiresAt <= this.#clock()) return undefined;
		let handed = await this.#handOver(id, { kind: "id" });
		return handed && handed.access.expiresAt > this.#clock() ? handed : undefined;
	}

	/**
	 * A login's access token at `revision`, for work bound to it (`ActiveOwnerBindings`), without
	 * yielding before that work's request starts, handed over as `#handOver` decides. Signed out of,
	 * it reaches only `document`'s work still resting on it.
	 */
	token(id: string, revision: number, document?: string): string | undefined {
		if (this.#refreshes.has(id) || this.#revocations.has(id)) return undefined;
		// Without yielding, storage can't be read again: only the writer, which alone ends a login,
		// hands a login's token out of its memory.
		if (!this.#writing()) return undefined;
		let current = this.#sessions.get(id);
		if (!current || current.revision !== revision || current.accessExpiresAt <= this.#clock()) {
			return undefined;
		}
		let scopes: UseScope[] = this.#browsed(id)
			? [{ kind: "id" }]
			: (this.#rests.get(id) ?? []).flatMap(rest =>
				document !== undefined && workDocument(rest.work) === document
					? [{ kind: "rest" as const, rest }]
					: []
			);
		for (let scope of scopes) {
			let handed = this.#handedOver(current, scope);
			if (handed) return handed.access.token;
		}
		return undefined;
	}

	/** Wait for any in-flight refresh on `id` to settle without starting one. */
	async awaitRefresh(id: string): Promise<void> {
		let active = this.#refreshes.get(id);
		if (!active) return;
		await active.then(() => {}, () => {});
	}

	/**
	 * Never ask GitHub to refresh a login again. A refresh token is single-use, so a refresh begun
	 * while a replacement process restores the same login could spend the token the replacement
	 * holds. A login keeps working on the access token it has until that expires.
	 */
	stopRefreshing(): void {
		this.#refreshing = false;
	}

	/**
	 * Waits until no refresh is under way, or until `withinMs` has passed, and names the logins whose
	 * refresh failed meanwhile or is still running: storage may keep, for each, a refresh token GitHub
	 * has spent. GitHub spends a refresh token as it answers, so a process that lets go of the writer
	 * lease before storing the answer leaves the next writer a token GitHub no longer takes.
	 */
	async settled(withinMs: number): Promise<string[]> {
		let deadline = Date.now() + withinMs;
		let failed = new Set<string>();
		while (this.#refreshes.size > 0 || this.#keeping.size > 0) {
			let running = [...this.#refreshes].map(([id, refresh]) =>
				refresh.catch(() => {
					failed.add(id);
				})
			);
			// A revocation's refresh GitHub has answered is kept before the lease goes, too.
			if (!await within(Promise.all([...running, ...this.#keeping]), deadline - Date.now())) break;
		}
		return [...new Set([...failed, ...this.#refreshes.keys()])];
	}

	/** Run one idempotent GitHub read, refreshing and retrying once after a 401. */
	async use<T>(
		authenticated: AuthenticatedSession,
		operation: (token: string) => Promise<T>,
	): Promise<{ value: T; authenticated: AuthenticatedSession }> {
		let current = this.#current(authenticated);
		if (!current) throw new GitHubError("GitHub authorization expired", 401);
		// Handed over again, for what it was handed over for, right before each use.
		let scope = this.#scopes.get(authenticated) ?? { kind: "id" };
		let handed = await this.#handOver(current.session.id, scope);
		if (!handed) throw new GitHubError("GitHub authorization expired", 401);
		try {
			return { value: await operation(handed.access.token), authenticated: handed };
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 401) throw err;
		}
		// GitHub refused the revision sent, which the handover may have taken from storage.
		let refreshed = await this.#rotate(current.session.id, handed.access.revision);
		if (!refreshed || this.#sessions.get(current.session.id) !== refreshed) {
			throw new GitHubError("GitHub authorization expired", 401);
		}
		let again = await this.#handOver(refreshed.session.id, scope);
		// Unchanged, it was renewed by nobody, as on a process that can't renew it: the refused token
		// isn't sent again. A delegated login's source was asked, and answered with it again.
		if (!again || again.access.revision === handed.access.revision && !refreshed.source) {
			throw new GitHubError("GitHub authorization expired", 401);
		}
		try {
			return { value: await operation(again.access.token), authenticated: again };
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 401) throw err;
			let rejected = await this.#reject(again.session.id, again.access.revision, "refused");
			if (rejected === "changed") {
				throw new GitHubError("GitHub credentials changed; retry the request", 503);
			}
			throw new GitHubError("GitHub authorization expired", 401);
		}
	}

	/**
	 * `current` made fresh (renewed where due, its person's admission checked where asked), as
	 * memory: what it hands over is `#handOver`'s to decide.
	 */
	async #resolve(current: MemorySession): Promise<MemorySession | undefined> {
		if (
			this.#sessions.get(current.session.id) !== current
			|| this.#refusedNow(current.session.id)
		) return undefined;
		let fresh = await this.#fresh(current);
		if (
			!fresh || this.#sessions.get(fresh.session.id) !== fresh
			|| this.#refusedNow(fresh.session.id)
		) return undefined;
		let authorize = this.#options.authorize;
		if (authorize) {
			let allowed: boolean;
			try {
				allowed = await authorize(fresh.user, fresh.accessToken);
			} catch (err) {
				if (!(err instanceof GitHubError) || err.status !== 401) throw err;
				let refreshed = await this.#rotate(fresh.session.id, fresh.revision);
				if (
					!refreshed || this.#sessions.get(fresh.session.id) !== refreshed
					|| this.#refusedNow(refreshed.session.id)
				) return undefined;
				fresh = refreshed;
				try {
					allowed = await authorize(fresh.user, fresh.accessToken);
				} catch (retryError) {
					if (!(retryError instanceof GitHubError) || retryError.status !== 401) {
						throw retryError;
					}
					let rejected = await this.#reject(fresh.session.id, fresh.revision, "refused");
					if (rejected === "changed") {
						let active = this.#sessions.get(fresh.session.id);
						return active ? this.#resolve(active) : undefined;
					}
					return undefined;
				}
			}
			let active = this.#sessions.get(fresh.session.id);
			if (active !== fresh) return active ? this.#resolve(active) : undefined;
			if (!allowed) {
				await this.#revokeExact(fresh, "not-admitted");
				return undefined;
			}
			await this.#admitted(fresh);
		}
		if (this.#sessions.get(fresh.session.id) !== fresh || this.#refusedNow(fresh.session.id)) {
			return undefined;
		}
		this.#unvetted.delete(fresh.session.id);
		return fresh;
	}

	/**
	 * GitHub took `current`'s token in an admission check it just passed: it was last taken as of
	 * now, on the refusals' clock (`stamp`). So a request doesn't wait on storage each time, the
	 * database's clock is read for admission checks at most once in `ADMITTED_STAMP_MS`, failing or
	 * not, and counted on from on this process's monotonic clock between, which errs late. Never read,
	 * it stays as it was.
	 */
	async #admitted(current: MemorySession): Promise<void> {
		if (!this.#storage.now) {
			current.validAt = this.#clock();
			return;
		}
		if (performance.now() - this.#admissionRead >= ADMITTED_STAMP_MS) {
			this.#admissionRead = performance.now();
			await this.stamp().catch(() => undefined);
		}
		let read = this.#read;
		if (!read) return;
		let now = new Date(read.database + performance.now() - read.monotonic);
		if (now > current.validAt) current.validAt = now;
	}

	async #fresh(current: MemorySession): Promise<MemorySession | undefined> {
		if (current.session.expiresAt <= this.#clock()) {
			await this.#revokeExact(current);
			return undefined;
		}
		if (this.#refreshes.has(current.session.id)) {
			return this.#rotate(current.session.id, undefined);
		}
		if (current.accessExpiresAt.getTime() > this.#clock().getTime() + REFRESH_EARLY_MS) {
			return current;
		}
		return this.#rotate(current.session.id, undefined);
	}

	async #rotate(
		id: string,
		rejectedRevision: number | undefined,
	): Promise<MemorySession | undefined> {
		let active = this.#refreshes.get(id);
		if (active) {
			let result = await active;
			if (
				rejectedRevision === undefined
				|| !result
				|| result.revision !== rejectedRevision
			) return result;
			if (this.#refreshes.get(id) === active) this.#refreshes.delete(id);
			return this.#rotate(id, rejectedRevision);
		}
		if (this.#refusedNow(id)) return undefined;
		let settled = Promise.withResolvers<MemorySession | undefined>();
		let refresh = settled.promise;
		this.#refreshes.set(id, refresh);
		this.#rotateOnce(id, rejectedRevision).then(
			value => {
				if (this.#refreshes.get(id) === refresh) this.#refreshes.delete(id);
				settled.resolve(value);
			},
			err => {
				if (this.#refreshes.get(id) === refresh) this.#refreshes.delete(id);
				settled.reject(err);
			},
		);
		return refresh;
	}

	async #rotateOnce(
		id: string,
		rejectedRevision: number | undefined,
	): Promise<MemorySession | undefined> {
		let now = this.#clock();
		let current = this.#sessions.get(id);
		if (!current) return undefined;
		if (current.session.expiresAt <= now) {
			await this.#revokeExact(current);
			return undefined;
		}
		if (rejectedRevision !== undefined && current.revision !== rejectedRevision) {
			return current;
		}
		if (
			rejectedRevision === undefined
			&& current.accessExpiresAt.getTime() > now.getTime() + REFRESH_EARLY_MS
		) return current;
		if (current.refreshExpiresAt <= now) {
			await this.#revokeExact(current);
			return this.#sessions.get(id);
		}
		if (current.source) return this.#rotateDelegated(current, rejectedRevision);
		let refresh = this.#refreshing ? this.#options.refresh : undefined;
		if (!refresh) {
			if (current.accessExpiresAt > now && rejectedRevision === undefined) return current;
			throw new GitHubTokenError("GitHub token refresh is not configured");
		}
		// A login kept after sign-out is renewed only for a turn resting on it that still runs.
		if (!this.#renewable(id)) {
			return current.accessExpiresAt > now && rejectedRevision === undefined ? current : undefined;
		}
		// Nothing this process might have to hold is asked for while it holds as many as it may, or once
		// Key Vault has gone unanswered longer than the token GitHub would give lives (`KeyVaultHold`):
		// the login keeps the token it has.
		let place = this.#key ? this.#hold.admit(ACCESS_LIFETIME_MS) : undefined;
		if (this.#key && !place) {
			if (current.accessExpiresAt > now && rejectedRevision === undefined) return current;
			throw new GitHubTokenError("GitHub token renewal waits for Key Vault to answer", 503);
		}
		// Settled once this renewal has kept GitHub's grant as the login's or revoked it.
		let renewal = Promise.withResolvers<void>();
		let answered: GitHubTokenGrant | undefined;
		// Whether storage took GitHub's answer as the login's next revision.
		let stored = false;
		// This attempt's claim that it presents the refresh token, while storage records it.
		let claim = this.#key ? claimFor(current.refreshToken) : undefined;
		let marked = false;
		let settledMark = Promise.withResolvers<void>();
		// Whether GitHub was asked, whether it refused the token outright, and whether it answered for
		// good that it issued nothing.
		let dispatched = false;
		let refused = false;
		let terminal = false;
		// This attempt's custody record, written with its claim, which stands until what GitHub gives
		// is stored or revoked, or GitHub answers that it gave nothing (`CredentialFormStore`).
		let attempt = this.#key ? crypto.randomUUID() : undefined;
		let sealing: PreparedSeal | undefined;
		// When GitHub was asked, by this process's clock: its tokens' lifetimes count from then, however
		// late its answer arrives.
		let askedAt: Date | undefined;
		try {
			// Ready to seal before GitHub is asked: once GitHub has rotated the refresh token, only
			// local work is left, so no Key Vault outage can lose the new one. Where Key Vault fails
			// here, GitHub was asked nothing, and the login stays as it is. So is the time GitHub is asked,
			// on the refusals' clock (`stamp`), which what it answers is evidence from. Every check below
			// is made after them, right before GitHub is asked.
			sealing = this.#key ? await this.#sealer!.prepare() : undefined;
			let stampedAt = await this.stamp();
			await this.#options.beforeRefresh?.(id, current.revision);
			if (this.#refusedNow(id)) return undefined;
			if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
			// GitHub isn't asked while this person's pending refusal is being recorded (`settlePending`).
			if (this.#agingOut.has(current.session.userId)) {
				throw new GitHubTokenError("GitHub's answer about this person is being recorded", 503);
			}
			askedAt = this.#clock();
			// Storage still keeps the revision this login is at, no other process rotated it, and no
			// renewal presented its refresh token yet. Recorded as presented there before GitHub is
			// asked: a token another process may have spent isn't presented again, by any process.
			// Written as the renewal's own write is, unfenced: what it records holds whoever then holds
			// the lease.
			let claimHere = async () => {
				if (!this.#key) return true;
				if (!this.#refreshing || this.#options.writer?.() === false) return false;
				let { sessions } = this.#storage;
				let intent: CustodyIntent = {
					attempt: attempt!,
					kind: "login-renewal",
					table: "web_sessions",
					row: id,
					form: sealing!.form,
					...this.#leaseHeld(),
				};
				try {
					marked = await sessions.present(
						id,
						current.revision,
						claim!,
						undefined,
						this.#clock(),
						intent,
					);
				} catch (err) {
					if (!(err instanceof CredentialFormFenced)) throw err;
					// Fenced since it was prepared, as an operator retires that form: nothing is claimed or
					// asked, and the next renewal prepares again under the form new ones are sealed under.
					throw new StorageError(
						"unavailable",
						"the form this renewal was prepared under is being retired; it is renewed again",
						{ cause: err },
					);
				}
				if (marked) this.#markedHere.set(id, settledMark.promise);
				return marked;
			};
			let grant = await whileStill("github-refresh", {
				stored: claimHere,
				writer: () => this.#refreshing && this.#options.writer?.() !== false,
				current: () =>
					this.#sessions.get(id) === current && !this.#agingOut.has(current.session.userId)
					&& !this.#refusedNow(id) && this.#renewable(id),
			}, () => {
				this.#renewals.set(id, renewal.promise);
				this.#presented.set(id, digest(current.refreshToken));
				dispatched = true;
				return refresh(current.refreshToken).then(value => answered = value, error => {
					refused = error instanceof GitHubTokenError && error.terminal && error.status === 401;
					terminal = error instanceof GitHubTokenError && error.terminal;
					throw error;
				});
			});
			if (grant === SUPERSEDED) {
				if (this.#refusedNow(id)) return undefined;
				if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
				// Another writer rotated it since: what it stored is the login now, and GitHub is asked
				// nothing with a refresh token that writer spent. One it ended is gone here too, and one
				// it signed out of is kept only for its resting work: the callers refuse browsers and new
				// work it no longer reaches (`#browsed`).
				let served = await this.#servable(current, true, "kept");
				if (served !== current) return served;
				// This process no longer renews it: its token serves until it expires, and then the
				// writer that renews it now does.
				return current.accessExpiresAt > this.#clock() ? current : undefined;
			}
			if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
			let refreshedAt = this.#clock();
			if (current.session.expiresAt <= refreshedAt) {
				await this.#revokeExact(current);
				return undefined;
			}
			// Its tokens' lifetimes count from when GitHub was asked, however late its answer was read.
			let replacement = this.#fromGrant(
				current.session,
				current.user,
				current.secretHash,
				grant,
				current.revision + 1,
				refreshedAt,
				askedAt,
			);
			replacement.authorizedAt = current.authorizedAt;
			replacement.stampedOn = current.stampedOn;
			// What GitHub answers is evidence from when it was asked, however late the answer arrives.
			replacement.validAt = new Date(stampedAt);
			if (this.#key) {
				let saved: boolean | "held" | "failed";
				try {
					saved = await this.#storage.sessions.rotate(
						id,
						current.revision,
						await this.#encrypt(replacement, sealing),
						undefined,
						undefined,
						attempt,
					);
				} catch (err) {
					// Its form was fenced after it was prepared, as an operator retires that form; or its
					// answer was lost, so the store may have gone through, or may yet: stored again, sealed
					// under the form new ones are sealed under, or held here until Key Vault answers.
					saved = await this.#rotateAgain(
						current,
						replacement,
						{
							session: current.session,
							secretHash: current.secretHash,
							revision: current.revision,
							claim: claim!,
							grant,
							askedAt,
							authorizedAt: current.authorizedAt,
							attempt: attempt!,
						},
						sealing!.form,
						place,
						err instanceof CredentialFormFenced,
					);
				}
				if (saved === "failed") {
					// Storage confirmed neither store, so the new revision may or may not be there: the login
					// ends, its revocation owed for whichever revision storage kept, and GitHub's new grant is
					// revoked as nobody's. Nothing GitHub gave stays live unrecorded.
					console.warn(
						`[sessions] storage didn't confirm the renewed sign-in ${
							id.slice(0, 8)
						}… (sealed under ${sealing!.form}) twice: it ends, and its new grant is revoked`,
					);
					await this.#revokeExact(current);
					throw new GitHubTokenError("Could not persist refreshed credentials", 503, true);
				}
				if (!saved) {
					if (this.#sessions.get(id) === current) this.#sessions.delete(id);
					this.#options.invalidate?.(current.accessToken);
					return undefined;
				}
				// Held, it serves from here as stored ones do, and is stored once Key Vault answers.
				stored = saved === true;
				if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
			}
			if (this.#options.persist) {
				try {
					await this.#options.persist(id, grant, replacement.revision);
				} catch {
					await this.#revokeExact(current);
					throw new GitHubTokenError("Could not persist refreshed credentials", 503, true);
				}
				if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
			}
			this.#sessions.set(id, replacement);
			this.#presented.delete(id);
			this.#options.invalidate?.(current.accessToken);
			// GitHub took their authorization: a refusal pending since before is none.
			await this.#settle(current.session.userId, stampedAt);
			return replacement;
		} catch (err) {
			if (err instanceof GitHubTokenError && err.terminal) {
				if (err.status !== 401) {
					await this.#revokeExact(current);
					return this.#sessions.get(id);
				}
				// Its refresh token may be spent by the writer before this one, whose refresh landed
				// after this process restored the login: what it stored since is the login now. Where
				// storage can't say, the login stays as it is, for a later call to ask again.
				return await this.#storedSince(current) ?? await this.#endRefused(current);
			}
			if (
				rejectedRevision === undefined
				&& this.#sessions.get(id) === current
				&& current.accessExpiresAt > this.#clock()
			) {
				return current;
			}
			throw err;
		} finally {
			if (this.#renewals.get(id) === renewal.promise) this.#renewals.delete(id);
			// Stored, let go of, or held, which took its place over: its place is free.
			place?.release();
			// GitHub asked nothing, or refusing the token outright: its claim goes, and the token may be
			// presented again. A token GitHub was asked about and whose answer didn't come may be
			// spent: its claim stays, so no process presents it again.
			if (marked && (!dispatched || refused)) {
				// The login's record first, then what its delete may have owed meanwhile: whichever
				// order the delete comes in, this attempt's claim goes, and no other's. GitHub was asked
				// nothing, or gave nothing: the attempt's custody record goes with its claim.
				try {
					await this.#storage.sessions.unpresent(id, claim!, attempt);
					await this.#storage.revocationsOwed.unpresent(id, claim!, attempt);
				} catch {
					// Storage didn't answer: the token stays claimed, which only spares it.
				}
			} else if (marked && terminal) {
				// GitHub answered for good that it gave nothing: nothing is held for the record to wait on.
				this.#settleAttempt(attempt);
			} else if (marked && !answered) {
				// GitHub may have given a grant whose answer was lost: what it gave, if anything, is
				// nobody's, and the record waits for an operator to acknowledge that.
				this.#unknownAttempt(attempt);
			}
			// GitHub's answer is the login's newest grant. It is the login's while this process holds
			// it, as this renewal kept it or as a read took it from storage, or while storage keeps it
			// for a login this process still holds. Otherwise the login ended meanwhile, or its write
			// lost, and nobody holds the grant: it is revoked at GitHub.
			let holding = this.#sessions.get(id);
			let unheld = answered && holding?.accessToken !== answered.accessToken && !(stored && holding)
				? answered
				: undefined;
			// Where its login ended as GitHub answered, storage owes its revocation under this renewal's
			// claim: the grant is kept there first, so a revocation that fails is tried again with it,
			// whether or not this process still holds the lease.
			let owed: OwedGrant | undefined = unheld && marked && sealing
				? {
					session: current.session,
					secretHash: current.secretHash,
					revision: current.revision,
					claim: claim!,
					grant: unheld!,
					askedAt: askedAt!,
					authorizedAt: current.authorizedAt,
					...(attempt ? { attempt } : {}),
				}
				: undefined;
			// Sealed afresh: the seal this renewal prepared may have gone to its own write already.
			let kept = owed && await this.#keepOwed(owed, undefined);
			let revokeHeld = owed && kept === "failed" ? this.#holdUnkept(owed) : undefined;
			if (marked && this.#markedHere.get(id) === settledMark.promise) this.#markedHere.delete(id);
			settledMark.resolve();
			if (revokeHeld) {
				this.#tracked(current.user.login, async () => {
					await revokeHeld();
				});
			} else if (owed && kept === "not owed") {
				// Its claim taken over, or nothing owed for its login any more: this process alone holds it.
				void this.#endOrphan(owed);
			} else if (unheld) this.#revokeToken(current.user.login, unheld.accessToken);
			renewal.resolve();
		}
	}

	/**
	 * Stores `replacement`, the renewal of `current` whose store failed, sealed again under the form
	 * new values are sealed under, its custody record settled in the same write: as a retirement's
	 * fence refused it (`fenced`), or as its answer was lost. A store again waits on the login's row
	 * for any earlier one still committing, so a revision no longer `current`'s, with the attempt's
	 * record gone, is that earlier store having gone through: only it removes that record. Where Key
	 * Vault doesn't answer, or the fence refuses again, it is held here (`KeyVaultHold`), serving as
	 * stored ones do, and stored once it can be; its custody record stands meanwhile, so a retirement
	 * waits for it. Where the login ended meanwhile, what GitHub gave is kept where its revocation is
	 * owed, or ended from here, as `owed` describes it. Where its process hands over first, what
	 * GitHub gave is revoked from here (`#letGoHeld`). Answers "held" then; "failed" where storage
	 * fails again, which ends the login as any failed store does; else whether it is stored.
	 */
	async #rotateAgain(
		current: MemorySession,
		replacement: MemorySession,
		owed: OwedGrant,
		form: string,
		place: HoldPlace | undefined,
		fenced: boolean,
	): Promise<boolean | "held" | "failed"> {
		let id = current.session.id;
		let store = async () =>
			await this.#storage.sessions.rotate(
				id,
				current.revision,
				await this.#encrypt(replacement, await this.#sealer!.prepare()),
				undefined,
				undefined,
				owed.attempt,
			) || !await this.#storage.credentialForms.standing(owed.attempt!);
		try {
			return await store();
		} catch (err) {
			// Storage fails still: the login ends, as where any renewal's store fails.
			if (
				!fenced && !(err instanceof CredentialKeyUnavailable)
				&& !(err instanceof CredentialFormFenced)
			) return "failed";
			// Key Vault doesn't answer, or the fence refuses again: held, and tried again.
		}
		void this.#hold.hold(
			{ table: "web_sessions", row: id, form },
			async () => {
				if (await store()) return "stored";
				// The login ended while held: what GitHub gave is kept where its revocation is owed, or,
				// where nothing is owed under this attempt's claim, ended from here.
				let kept = await this.#keepOwed(owed, undefined);
				if (kept === "failed") return "retry";
				if (kept === "not owed") void this.#endOrphan(owed);
				if (this.#sessions.get(id) === replacement) this.#sessions.delete(id);
				return "gone";
			},
			place,
			() => this.#letGoHeld(replacement, owed),
		);
		return "held";
	}

	/**
	 * Lets go of `replacement`, a renewal held while Key Vault doesn't answer, as its process hands
	 * over: no other process holds what GitHub gave for it, and none would store it, so it is revoked
	 * at GitHub as an ended login's grant nobody holds is (`#endGrant`), that grant alone, never its
	 * person's others. Storage decides first, marking its custody record unknown: that waits for a
	 * store of it still committing, and from then on no store of it lands. Where the record is gone, a
	 * store went through after all, and where storage doesn't answer, it can't say: either way nothing
	 * is revoked, and a record that stands stays as after a crash. GitHub's confirmation removes the
	 * record; where GitHub doesn't confirm in time, it stays for an operator to acknowledge. Storage
	 * keeps the login as a crash would leave it.
	 */
	async #letGoHeld(replacement: MemorySession, owed: OwedGrant): Promise<void> {
		let id = replacement.session.id;
		let attempt = owed.attempt!;
		let { credentialForms } = this.#storage;
		if (!await credentialForms.unknown(attempt).catch(() => false)) return;
		if (this.#sessions.get(id) === replacement) this.#sessions.delete(id);
		this.#options.invalidate?.(replacement.accessToken);
		let ended = await this.#endGrant({ owed: { ...owed } }).catch(() => false);
		if (ended && await credentialForms.settle(attempt).catch(() => false)) {
			console.info(
				`[sessions] handing over, revoked at GitHub the renewed sign-in ${
					id.slice(0, 8)
				}… that Key Vault didn't answer to store; its person signs in again once its token runs out`,
			);
			return;
		}
		console.warn(
			`[sessions] handing over, couldn't revoke at GitHub the renewed sign-in ${
				id.slice(0, 8)
			}… that Key Vault didn't answer to store; custody record ${attempt} stands, its outcome unknown, until an operator acknowledges it`,
		);
	}

	/** The writer lease this process holds now, as a custody record names it; none where it holds none. */
	#leaseHeld(): { lease?: { name: string; fencing: number } } {
		try {
			let held = this.#options.lease?.();
			return held ? { lease: { name: held.name, fencing: held.fencing } } : {};
		} catch {
			return {};
		}
	}

	/** Settles `attempt`'s custody record, where there is one: its outcome is known. */
	#settleAttempt(attempt: string | undefined): void {
		if (!attempt) return;
		void this.#storage.credentialForms.settle(attempt).catch((error: unknown) => {
			console.warn(
				`[sessions] could not settle the custody record of attempt ${attempt}; it stands until acknowledged -`,
				error instanceof Error ? error.message : String(error),
			);
		});
	}

	/** Marks `attempt`'s custody record as one whose outcome nobody knows: an operator acknowledges it. */
	#unknownAttempt(attempt: string | undefined): void {
		if (!attempt) return;
		console.warn(
			`[sessions] GitHub's answer to attempt ${attempt} was lost; whatever it gave is nobody's, and its custody record stands until an operator acknowledges it`,
		);
		void this.#storage.credentialForms.unknown(attempt).catch(() => {});
	}

	/**
	 * Whether GitHub may be asked to renew login `id`: one a browser still reaches, or one kept after
	 * sign-out while a turn resting on it runs, as this process sees it.
	 */
	#renewable(id: string): boolean {
		return this.#browsed(id)
			|| (this.#rests.get(id) ?? []).some(rest =>
				!this.#movedOn(rest) && (this.#options.workRunning?.(rest) ?? true)
			);
	}

	/**
	 * The login as storage keeps it, where it was rotated since `current` was read (a later revision),
	 * opened and kept here in its place; else undefined. Throws where storage can't be read, or keeps
	 * a later revision this process can't open.
	 */
	async #storedSince(current: MemorySession): Promise<MemorySession | undefined> {
		if (!this.#key || current.source) return undefined;
		let id = current.session.id;
		let read = this.#everywhereCount;
		let stored = await this.#storage.sessions.get(id, this.#clock());
		if (!stored?.credentials || stored.credentials.revision <= current.revision) return undefined;
		if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
		let newer = await this.#unseal(
			stored,
			current.secretHash,
			true,
			current.user,
			true,
			undefined,
			read,
		);
		if (!newer) {
			if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
			// Not knowing what it holds isn't knowing that nothing newer was stored.
			throw new StorageError(
				"unavailable",
				"storage keeps a later revision of a sign-in that this process can't open",
			);
		}
		console.info(
			`[sessions] took @${current.user.login}'s sign-in ${
				id.slice(0, 8)
			}… as the writer before this one stored it`,
		);
		return newer;
	}

	/**
	 * The one place a login's credentials leave this process for a use. Called after the last wait
	 * before that use, it decides from what holds at that moment: on the writer, its memory, which
	 * is the login (only the writer ends one); on any other process, storage, read here, with nothing
	 * else awaited before the decision. A login storage no longer keeps is forgotten here, one
	 * rotated since is taken as stored and decided again, and one storage keeps signed out reaches
	 * only the work resting on that very rest.
	 */
	async #handOver(id: string, scope: UseScope): Promise<AuthenticatedSession | undefined> {
		for (let attempt = 0; attempt < 3; attempt++) {
			let current = this.#sessions.get(id);
			if (!current) return undefined;
			if (!this.#key || current.source || this.#writing()) return this.#handedOver(current, scope);
			let stored = await this.#storage.sessions.get(id, this.#clock());
			if (this.#sessions.get(id) !== current) continue;
			if (stored?.credentials && stored.credentials.revision > current.revision) {
				if (!await this.#storedSince(current)) return undefined;
				continue;
			}
			return this.#handedOver(current, scope, stored ?? null);
		}
		return undefined;
	}

	/**
	 * `#handOver`'s decision, with nothing awaited: from `stored`, as storage keeps the login read
	 * right before (null: it keeps none), or from memory where it is undefined, as the writer.
	 */
	#handedOver(
		current: MemorySession,
		scope: UseScope,
		stored?: StoredWebSession | null,
	): AuthenticatedSession | undefined {
		let id = current.session.id;
		if (
			this.#sessions.get(id) !== current || current.session.expiresAt <= this.#clock()
			|| this.#pendingDeletes.has(id) || this.#revocations.has(id) || this.#refusedNow(id)
		) return undefined;
		let held = (rest: LoginRest) =>
			(this.#rests.get(id) ?? []).some(other =>
				other.restId === rest.restId && other.work === rest.work
			);
		if (stored !== undefined) {
			let kept = (rest: LoginRest) =>
				!!stored?.rests?.some(other => other.restId === rest.restId && other.work === rest.work)
				&& held(rest);
			if (
				!stored?.credentials
				|| (stored.signedOutAt && !(this.#rests.get(id) ?? []).some(kept))
			) {
				this.#sessions.delete(id);
				this.#options.invalidate?.(current.accessToken);
				return undefined;
			}
			if (stored.credentials.revision !== current.revision) return undefined;
			if (stored.signedOutAt) {
				if (!this.#held.has(id)) this.#held.set(id, new Date(stored.signedOutAt));
				if (scope.kind !== "rest" || !kept(scope.rest)) return undefined;
			}
		}
		if ((scope.kind === "browser" || scope.kind === "person") && !this.#browsed(id)) {
			return undefined;
		}
		// A login kept after sign-out only for the work resting on it is that work's alone, and only
		// while that very turn still runs.
		if (scope.kind === "id" && !this.#browsed(id)) return undefined;
		if (scope.kind === "rest") {
			let rest = (this.#rests.get(id) ?? []).find(other =>
				other.restId === scope.rest.restId && other.work === scope.rest.work
			);
			if (!rest || this.#movedOn(rest) || !(this.#options.workRunning?.(rest) ?? true)) {
				return undefined;
			}
		}
		let handed = this.#authenticated(current);
		this.#scopes.set(handed, scope);
		return handed;
	}

	/** Whether this process is the writer now: it holds the writer lease, and still renews logins. */
	#writing(): boolean {
		return this.#options.writer?.() !== false && this.#refreshing;
	}

	/**
	 * `current` as a request may be served it. The writer's memory is the login: only the writer
	 * ends a login. Another process, past or not yet holding the writer lease, or `checked`, serves it
	 * only as storage still keeps it: a login the writer deleted or signed out of is forgotten here
	 * and served to nobody, and one it rotated since is taken as stored (`#storedSince`).
	 */
	async #servable(
		current: MemorySession,
		checked = false,
		forRest?: LoginRest | "kept",
	): Promise<MemorySession | undefined> {
		if (!this.#key || current.source) return current;
		if (!checked && this.#writing()) return current;
		let id = current.session.id;
		let stored = await this.#storage.sessions.get(id, this.#clock());
		if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
		// A rest storage still keeps that this process holds too.
		let kept = (rest: LoginRest) =>
			!!stored?.rests?.some(other => other.restId === rest.restId && other.work === rest.work)
			&& (this.#rests.get(id) ?? []).some(other =>
				other.restId === rest.restId && other.work === rest.work
			);
		// Signed out of, it is kept only for the work still resting on it. Its browser is refused
		// elsewhere (`#browsed`).
		let resting = stored?.signedOutAt && (this.#rests.get(id) ?? []).some(kept);
		if (!stored?.credentials || (stored.signedOutAt && !resting)) {
			// On the writer, only this process ended it, and what ends it here revokes it at GitHub
			// with the grant it holds: it is served nothing meanwhile, and left for that.
			if (this.#writing()) return undefined;
			this.#sessions.delete(id);
			this.#options.invalidate?.(current.accessToken);
			return undefined;
		}
		if (stored.signedOutAt) {
			// Signed out, by this process or another: no browser and no new work reaches it here
			// either (`#browsed`), and only the very rest a request names, kept in storage, is served
			// it. "kept" asks only whether it stays here for its work.
			if (!this.#held.has(id)) this.#held.set(id, new Date(stored.signedOutAt));
			if (forRest === undefined || (forRest !== "kept" && !kept(forRest))) return undefined;
		}
		if (stored.credentials.revision > current.revision) return this.#storedSince(current);
		return current;
	}

	/**
	 * Whether `current` is still the login as storage keeps it, made so for good: as the writer, it
	 * moves the stored revision past the one read here, so a write from that revision, as the writer
	 * before this one's late answer from GitHub, no longer lands. Where a later revision landed first,
	 * that is kept here in its place, and it is false; also where the login changed here meanwhile.
	 * Past the writer lease nothing is written: as it starts, the login is only let go of by its end;
	 * by the time storage would write, storage refuses it as unavailable, so a process that took the
	 * lease keeps what it stores. Throws where storage can't say.
	 */
	async #reserve(current: MemorySession): Promise<boolean> {
		let id = current.session.id;
		if (this.#key && !current.source && this.#options.writer?.() !== false) {
			let moved = await this.#storage.sessions.rotate(
				id,
				current.revision,
				await this.#encrypt({ ...current, revision: current.revision + 1 }),
				this.#fence(),
			);
			// Rotated since it was read: what storage keeps now is the login.
			if (!moved && await this.#storedSince(current)) return false;
		}
		return this.#sessions.get(id) === current;
	}

	/**
	 * Each of `logins` still held here as it was takes the revision its reservation moved storage to
	 * (`#reserve`), so its next refresh stores what GitHub answers.
	 */
	#caughtUp(logins: readonly MemorySession[]): void {
		for (let kept of logins) {
			if (this.#sessions.get(kept.session.id) === kept) {
				this.#sessions.set(kept.session.id, { ...kept, revision: kept.revision + 1 });
			}
		}
	}

	/**
	 * Ends a login whose refresh token GitHub refused, as GitHub refusing its person where it is
	 * (`#askGitHub`), unless the writer before this one stored a newer revision of it meanwhile,
	 * which is the login now (`#reserve`). A person's are decided one at a time, each once the one before has left
	 * memory: two refused together would otherwise each find the other being refreshed, and both end
	 * alone with the refusal never recorded. Throws, changing nothing, where storage can't say.
	 */
	async #endRefused(current: MemorySession): Promise<MemorySession | undefined> {
		let id = current.session.id;
		let userId = current.session.userId;
		let pinned: MemorySession[] = [];
		try {
			await this.#decide(userId, async () => {
				let askedAt = await this.stamp();
				if (this.#sessions.get(id) !== current) return { verdict: undefined };
				let verdict = await this.#askGitHub(userId, askedAt, current);
				// Until GitHub says, nothing more is minted on their word: that is recorded before the login
				// ends, or nothing changes and a later call asks again.
				if ("unsure" in verdict) await this.#pend(userId, askedAt, verdict.unsure);
				if (!await this.#reserve(current)) return { verdict: undefined };
				// Reserved, and not yet ending: on the way out, they take the revision storage now keeps.
				let reserved = [current];
				try {
					// The refusal rests on GitHub refusing the others too: each is kept as it was asked
					// about, or a later revision landed meanwhile, as the writer before this one's late
					// refresh of it, and GitHub refusing it said nothing about the person.
					if ("refused" in verdict) {
						pinned = await this.#pin(verdict.evidence, reserved);
						if (pinned.length < verdict.evidence.length) {
							// Those kept so far stay signed in, as storage now keeps them.
							this.#caughtUp(pinned);
							pinned = [];
							verdict = { unsure: "changed" };
							await this.#pend(userId, askedAt, verdict.unsure);
						}
					}
					let refusedSince = "refused" in verdict ? verdict.refused : undefined;
					let alone = "stands" in verdict
						? "GitHub still takes another sign-in of theirs"
						: "unsure" in verdict
						? unsureText(verdict)
						: undefined;
					if (alone) {
						console.info(
							`[sessions] GitHub refused the refresh token of @${current.user.login}'s sign-in ${
								id.slice(0, 8)
							}…, which ends alone: ${alone}`,
						);
					}
					if ("stands" in verdict) await this.#settle(userId, verdict.stands);
					// GitHub ended its refresh token: nothing is left to refresh, or to revoke with.
					current.refreshExpiresAt = this.#clock();
					let earlier = this.#refusedAlone.get(userId);
					if (refusedSince) {
						this.#refusedAlone.delete(userId);
						// The refusal covers every login of theirs GitHub has refused: the ones it was just asked
						// about, and one that ended alone before.
						let since = earlier && earlier > refusedSince ? earlier : refusedSince;
						if (since > current.validAt) current.validAt = since;
					} else if (!earlier || current.validAt > earlier) {
						this.#refusedAlone.set(userId, current.validAt);
					}
					// Ending takes it out of memory before its first wait.
					let ending = this.#revokeExact(current, refusedSince ? "refused" : undefined);
					reserved = [];
					return { verdict: undefined, ending };
				} catch (error) {
					this.#caughtUp(reserved);
					throw error;
				}
			});
		} catch (error) {
			this.#caughtUp(pinned);
			throw error;
		}
		// Those GitHub refused, and the person-wide refusal didn't end, as they signed in since: their
		// tokens are spent all the same.
		for (let other of pinned) {
			if (this.#sessions.get(other.session.id) === other) await this.#revokeExact(other);
		}
		return this.#sessions.get(id);
	}

	/**
	 * Reserves each of `logins` (`#reserve`), in order, adding each it kept to `reserved` at once, and
	 * returns those it kept: all of them, or the ones before the first that changed since it was read
	 * here.
	 */
	async #pin(
		logins: readonly MemorySession[],
		reserved: MemorySession[],
	): Promise<MemorySession[]> {
		let pinned: MemorySession[] = [];
		for (let login of logins) {
			if (!await this.#reserve(login)) break;
			reserved.push(login);
			pinned.push(login);
		}
		return pinned;
	}

	/**
	 * What GitHub says of `userId`'s authorization, asked about their logins here other than `refused`,
	 * the one whose refresh token GitHub just refused. A writer before this one may have spent that
	 * token and never stored what GitHub gave for it, and spending a refresh token ends the access token
	 * that came with it too, so only their other logins can tell, newest first, each as storage last
	 * keeps it: GitHub still taking the access token of one means their authorization stands. GitHub
	 * taking none of them is their refusal, as is there being no other beside `refused`; it is as of the
	 * latest GitHub took any of those logins, which the refusal covers. Where GitHub or storage can't
	 * say within `REFUSAL_CHECK_MS`, a token is too near its end or being refreshed to ask about, more
	 * are left once GitHub was asked about `REFUSAL_CHECKS` of them, or there is no login to ask about,
	 * GitHub is unsure. Standing is as of `askedAt`, on the refusals' clock (`stamp`), read before
	 * GitHub is asked about any of them.
	 */
	async #askGitHub(userId: string, askedAt: Date, refused?: MemorySession): Promise<Verdict> {
		let others = Array.from(this.#sessions.values()).filter(other =>
			other !== refused && other.session.userId === userId && !other.source
			&& this.isLive(other.session.id)
		);
		if (others.length === 0) {
			return refused
				? { refused: refused.validAt, evidence: [] }
				: { unsure: "no-sign-in" };
		}
		let check = this.#options.checkToken;
		if (!check) return { unsure: "check-unavailable" };
		let refusedSince = refused?.validAt ?? new Date(0);
		let deadline = Date.now() + REFUSAL_CHECK_MS;
		// How many GitHub was asked about, counted as it is asked, and those it refused.
		let asked = 0;
		let evidence: MemorySession[] = [];
		// Why one couldn't be asked about: then GitHub refusing the rest says nothing for sure.
		let skipped: UnsureCause | undefined;
		for (let other of others.toReversed()) {
			// One left unasked may be a sign-in GitHub still takes.
			if (asked === REFUSAL_CHECKS) {
				skipped ??= "unasked";
				break;
			}
			let id = other.session.id;
			if (this.#refreshes.has(id)) {
				skipped ??= "refreshing";
				continue;
			}
			// The writer before this one may have refreshed it, and stored that, after this process
			// restored it: the tokens kept here are then spent.
			let read = await within(this.#storedSince(other), deadline - Date.now());
			if (!read) return { unsure: "storage-unanswered", detail: "too slow" };
			if ("error" in read) return { unsure: "storage-unanswered", detail: String(read.error) };
			let latest = this.#sessions.get(id);
			// One that ended meanwhile is no longer a sign-in of theirs.
			if (!latest || !this.isLive(id)) continue;
			if (
				this.#refreshes.has(id)
				|| latest.accessExpiresAt.getTime() <= this.#clock().getTime() + REFRESH_EARLY_MS
			) {
				skipped ??= "refreshing";
				continue;
			}
			asked++;
			let known = await within(check(latest.accessToken), deadline - Date.now());
			if (!known) return { unsure: "github-unanswered", detail: "too slow" };
			if ("error" in known) return { unsure: "github-unanswered", detail: String(known.error) };
			if (known.value) return { stands: askedAt };
			if (this.#sessions.get(id) !== latest) {
				skipped ??= "changed";
				continue;
			}
			if (latest.validAt > refusedSince) refusedSince = latest.validAt;
			evidence.push(latest);
		}
		if (skipped) return { unsure: skipped };
		return evidence.length === 0 && !refused
			? { unsure: "no-sign-in" }
			: { refused: refusedSince, evidence };
	}

	/**
	 * Asks GitHub again about each person whose refusal is pending (`GitHubRefusalStore.pend`), each no
	 * sooner than its wait, which grows each time GitHub can't say: their authorization standing ends
	 * it, GitHub taking none of their tokens records their refusal, and one pending
	 * `PENDING_REFUSAL_MS` is recorded as their refusal, failing closed. A login of theirs too near its
	 * end to ask about is refreshed, as its next use would be. Only the writer asks.
	 */
	async settlePending(): Promise<void> {
		if (this.#options.writer?.() === false) return;
		for (let { userId, since } of await this.#storage.githubRefusals.pendingPeople()) {
			// A process stopping asks GitHub about nobody more: the next writer's sweep does.
			if (!this.#refreshing) return;
			// One person's trouble holds up no other: the next sweep asks again.
			await this.#settlePendingOf(userId, since).catch(error =>
				console.warn(
					"[sessions] could not settle a pending GitHub refusal -",
					error instanceof Error ? error.message : String(error),
				)
			);
		}
	}

	/** `settlePending` for one person, whose refusal has been pending since `since`. */
	async #settlePendingOf(userId: string, since: Date): Promise<void> {
		// Its age is on the clock it began on, the refusals' (`stamp`); its waits on this process's.
		let unconfirmed = (await this.stamp()).getTime() - since.getTime() >= PENDING_REFUSAL_MS;
		let now = this.#clock().getTime();
		let waited = this.#pendingWaits.get(userId);
		if (!unconfirmed && waited && waited.retryAt > now) return;
		let pinned: MemorySession[] = [];
		let verdict: Verdict;
		try {
			verdict = await this.#decide<Verdict>(userId, async () => {
				// While it is recorded, nothing of theirs asks GitHub (`#rotateOnce`): a refresh already under
				// way answers first.
				if (unconfirmed) this.#agingOut.add(userId);
				let verdict: Verdict = !unconfirmed
					? await this.#askGitHub(userId, await this.stamp())
					: this.#refreshingAny(userId)
					? { unsure: "refresh-under-way" }
					: { refused: since, evidence: [] };
				if ("refused" in verdict) {
					let reserved: MemorySession[] = [];
					try {
						pinned = await this.#pin(verdict.evidence, reserved);
					} catch (error) {
						this.#caughtUp(reserved);
						throw error;
					}
					if (pinned.length < verdict.evidence.length) return { verdict: { unsure: "changed" } };
					// Recorded in place of the pending refusal listed, if it is still pending, as the writer;
					// then their logins from before end here, recording nothing again.
					let at = await this.stamp();
					let recorded = await this.#storage.githubRefusals.refusePending(
						userId,
						since,
						at,
						this.#fence(),
					);
					// What was minted here on their word by now ends: tokens are timed on this process's clock.
					let before = this.#clock();
					return {
						verdict,
						...(recorded ? { ending: this.revokedAtGitHub(userId, before) } : {}),
					};
				}
				if ("stands" in verdict) await this.#settle(userId, verdict.stands);
				return { verdict };
			});
		} finally {
			this.#agingOut.delete(userId);
			// Reserved and not ended, however it went: they take the revision storage now keeps.
			this.#caughtUp(pinned);
		}
		if (!("unsure" in verdict)) {
			this.#pendingWaits.delete(userId);
			return;
		}
		let failures = (waited?.failures ?? 0) + 1;
		let wait = Math.min(PENDING_MAX_WAIT_MS, PENDING_FIRST_WAIT_MS * 2 ** (failures - 1));
		this.#pendingWaits.set(userId, {
			failures,
			retryAt: this.#clock().getTime() + wait * (0.5 + Math.random() / 2),
		});
		// A login whose access token is near its end is asked by refreshing it, as its next use would.
		let soon = this.#clock().getTime() + REFRESH_EARLY_MS;
		for (let current of [...this.#sessions.values()].toReversed()) {
			if (
				current.session.userId !== userId || current.source || !this.isLive(current.session.id)
				|| current.accessExpiresAt.getTime() > soon || this.#refreshes.has(current.session.id)
			) continue;
			await this.resolve(current.session.id).catch(error =>
				console.warn(
					"[sessions] could not refresh a sign-in to ask GitHub about a pending refusal -",
					error instanceof Error ? error.message : String(error),
				)
			);
			break;
		}
	}

	/** Whether a refresh of a login of `userId`'s is under way here. */
	#refreshingAny(userId: string): boolean {
		return [...this.#refreshes.keys()].some(id =>
			this.#sessions.get(id)?.session.userId === userId
		);
	}

	/**
	 * Runs `decision` for `userId` once no other of theirs is running (`#endRefused`), and waits for
	 * what it began to end, outside: ending a login can wait on another refresh of theirs.
	 */
	async #decide<T>(
		userId: string,
		decision: () => Promise<{ verdict: T; ending?: Promise<unknown> }>,
	): Promise<T> {
		let before = this.#deciding.get(userId) ?? Promise.resolve();
		let decided = Promise.withResolvers<void>();
		let turn = before.then(() => decided.promise);
		this.#deciding.set(userId, turn);
		await before;
		let made: { verdict: T; ending?: Promise<unknown> };
		try {
			made = await decision();
		} finally {
			decided.resolve();
			if (this.#deciding.get(userId) === turn) this.#deciding.delete(userId);
		}
		await made.ending;
		return made.verdict;
	}

	/**
	 * `GitHubRefusalStore.pend`, as the writer. Throws where storage can't record it: what it holds back
	 * is recorded before anything rests on it.
	 */
	async #pend(userId: string, askedAt: Date, cause: string): Promise<void> {
		if (this.#options.writer?.() === false) return;
		await this.#storage.githubRefusals.pend(userId, askedAt, cause, this.#fence());
	}

	/**
	 * GitHub's App webhook said `userId` revoked the App, which GitHub couldn't confirm from what
	 * Chopin asked it at `askedAt`: recorded as their pending refusal, as the writer, so nothing new
	 * is minted on their word until the pending sweep (`settlePending`) has GitHub's answer. False,
	 * recording nothing, past the writer lease; throws where storage can't record it.
	 */
	async revokedUnconfirmed(userId: string, askedAt: Date): Promise<boolean> {
		if (this.#options.writer?.() === false) return false;
		await this.#pend(userId, askedAt, "webhook-unconfirmed");
		return true;
	}

	/**
	 * GitHub still took a token of `userId`'s when Chopin asked it at `askedAt`, about a revocation
	 * GitHub's App webhook reported: a pending refusal of theirs begun before then ends
	 * (`GitHubRefusalStore.settle`), as the writer. A refusal, or one pending since, stays. False,
	 * changing nothing, past the writer lease while one of theirs is pending; throws where storage
	 * can't settle it, so the delivery that found it can be taken again.
	 */
	async revocationStale(userId: string, askedAt: Date): Promise<boolean> {
		if (this.#options.writer?.() === false) {
			return !await this.#storage.githubRefusals.pending(userId);
		}
		await this.#storage.githubRefusals.settle(userId, askedAt, this.#fence());
		return true;
	}

	/** `GitHubRefusalStore.settle`, as the writer; said in the log where it can't be recorded. */
	async #settle(userId: string, authorizedAt: Date): Promise<void> {
		if (this.#options.writer?.() === false) return;
		await this.#storage.githubRefusals.settle(userId, authorizedAt, this.#fence()).catch(error =>
			console.warn(
				"[sessions] could not end a GitHub refusal Chopin couldn't confirm -",
				error instanceof Error ? error.message : String(error),
			)
		);
	}

	/** Takes a delegated login's newer token from its source; nothing is stored. */
	async #rotateDelegated(
		current: MemorySession,
		rejectedRevision: number | undefined,
	): Promise<MemorySession | undefined> {
		let id = current.session.id;
		let access;
		try {
			access = await current.source!(
				rejectedRevision === undefined ? undefined : current.accessToken,
			);
		} catch (err) {
			if (err instanceof GitHubTokenError && err.terminal) {
				await this.#revokeExact(current);
				return this.#sessions.get(id);
			}
			if (rejectedRevision === undefined && current.accessExpiresAt > this.#clock()) return current;
			throw err;
		}
		if (this.#refusedNow(id)) return undefined;
		if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
		if (access.token === current.accessToken) return current;
		await this.#options.beforeRefresh?.(id, current.revision);
		if (this.#refusedNow(id)) return undefined;
		if (this.#sessions.get(id) !== current) return this.#sessions.get(id);
		let replacement: MemorySession = {
			...current,
			accessToken: access.token,
			accessExpiresAt: new Date(access.expiresAt),
			revision: current.revision + 1,
		};
		this.#sessions.set(id, replacement);
		this.#options.invalidate?.(current.accessToken);
		return replacement;
	}

	#fromGrant(
		session: WebSession,
		user: UserRecord,
		secretHash: Uint8Array,
		grant: GitHubTokenGrant,
		revision: number,
		now: Date,
		issuedAt = now,
	): MemorySession {
		return {
			session: {
				...session,
				expiresAt: new Date(session.expiresAt),
				createdAt: new Date(session.createdAt),
			},
			user: {
				...user,
				createdAt: new Date(user.createdAt),
				updatedAt: new Date(user.updatedAt),
			},
			secretHash: new Uint8Array(secretHash),
			accessToken: grant.accessToken,
			accessExpiresAt: new Date(issuedAt.getTime() + grant.accessExpiresIn * 1_000),
			refreshToken: grant.refreshToken,
			refreshExpiresAt: new Date(issuedAt.getTime() + grant.refreshExpiresIn * 1_000),
			revision,
			validAt: new Date(now),
			authorizedAt: new Date(now),
			stampedOn: "database",
		};
	}

	#authenticated(current: MemorySession): AuthenticatedSession {
		return {
			session: {
				...current.session,
				expiresAt: new Date(current.session.expiresAt),
				createdAt: new Date(current.session.createdAt),
			},
			user: {
				...current.user,
				createdAt: new Date(current.user.createdAt),
				updatedAt: new Date(current.user.updatedAt),
			},
			access: {
				token: current.accessToken,
				expiresAt: new Date(current.accessExpiresAt),
				revision: current.revision,
			},
		};
	}

	#current(authenticated: AuthenticatedSession): MemorySession | undefined {
		let current = this.#sessions.get(authenticated.session.id);
		return current
				&& current.session.expiresAt > this.#clock()
			? current
			: undefined;
	}

	async #reject(
		id: string,
		revision: number,
		because?: SessionEnd["because"],
	): Promise<Rejection> {
		let refreshing = this.#refreshes.get(id);
		if (refreshing) await refreshing.catch(() => {});
		let current = this.#sessions.get(id);
		if (!current) return "missing";
		if (current.revision !== revision) return "changed";
		return this.#revokeExact(current, because);
	}

	/**
	 * Ends a login this process holds: in storage too, unless `stored`, where storage no longer keeps
	 * it already.
	 */
	async #revokeExact(
		current: MemorySession,
		because?: SessionEnd["because"],
		stored = false,
	): Promise<Rejection> {
		// When it was decided to end it, which its delete is made as, however long what follows takes.
		let decided = this.#clock();
		let id = current.session.id;
		let active = this.#sessions.get(id);
		if (active !== current) return active ? "changed" : "missing";
		this.#sessions.delete(id);
		this.#unvetted.delete(id);
		this.#vetWaits.delete(id);
		this.#forget(id);
		// Past its lease, a process only lets go of what it held: whether the login ended, and what
		// ending it means at GitHub and in storage, is the next writer's to say.
		if (!stored && this.#options.writer?.() === false) {
			this.#options.invalidate?.(current.accessToken);
			return "released";
		}
		this.#revokeAtGitHub(current, because);
		this.#options.invalidate?.(current.accessToken);
		let userId = current.session.userId;
		// A browser sign-in's refusal is GitHub refusing the person's authorization of the App, which
		// nothing of theirs is vouched for through until they sign in again; unless they signed in
		// after GitHub last took this one, as a tab left open elsewhere is refused after they did. A
		// delegated login's token is a machine's, refused for that machine alone.
		// Recorded as the writer, in the same transaction as the lease is checked: past it, or where
		// storage can't record it, nothing more happens here, and the next writer decides.
		if (because === "refused") {
			let refused = !current.source && await this.#storage.githubRefusals
				.refuse(userId, await this.stamp(), current.validAt, this.#fence());
			if (!refused) because = undefined;
		}
		await this.#deleteRegistry(
			id,
			{ userId, ...(because ? { because } : {}) },
			stored,
			decided,
		);
		// Their other sign-ins here hold the same authorization GitHub refused: they end too.
		if (because === "refused") {
			// A copy: a sign-in made meanwhile is a new authorization, and isn't ended.
			for (let other of Array.from(this.#sessions.values())) {
				if (other.session.userId === userId && !other.source) await this.#revokeExact(other);
			}
		}
		return "revoked";
	}

	/**
	 * An ended login's GitHub token is revoked at GitHub, in the background, tried again as GitHub
	 * fails, and never holding up what ended it. Where its access token has run out, its refresh token
	 * is what is left: it is refreshed once, and the token that gives is revoked, unless a renewal
	 * already presented it to GitHub, whose grant, if GitHub gave one, that renewal revokes. A login
	 * GitHub refused has no refresh token left to end. A delegated login's token is its machine's,
	 * which isn't Chopin's to revoke.
	 */
	#revokeAtGitHub(current: MemorySession, because?: SessionEnd["because"]): void {
		// A renewal GitHub was asked for spends the refresh token: GitHub's answer is the newest grant,
		// and the renewal revokes it as it finds the login ended (`#rotateOnce`). Whether one presented
		// this refresh token is decided as the login ends, and nothing of it is kept after.
		let id = current.session.id;
		let renewing = this.#renewals.get(id);
		let presented = this.#presented.get(id) === digest(current.refreshToken);
		this.#presented.delete(id);
		if (!this.#options.revokeToken || current.source) return;
		// Storage owes it too, from the write that ended it (`revocationsOwed`): once it is revoked
		// here, nothing is owed any more for what this process holds; until then, the writer's sweep
		// leaves it to this. What a renewal claimed, or kept there since, stays owed.
		let covered = { revision: current.revision };
		this.#revokingHere.add(id);
		this.#tracked(current.user.login, async () => {
			try {
				// While this process's clock says its access token serves, that is revoked first. Only
				// GitHub answering that it revoked it ends the grant: no clock decides that a grant ended.
				if (current.accessExpiresAt > this.#clock() && await this.#revoked(current.accessToken)) {
					await this.#owedDone(id, covered);
					return;
				}
				// Its access token has run out, or GitHub doesn't know it: its refresh token is what is
				// left, however near its end any clock puts it, unless a renewal presented it to GitHub,
				// here or anywhere storage recorded it. Then GitHub spent it, and the grant it gave is that
				// renewal's to revoke; or refused it; or its answer was lost: it isn't presented again.
				await renewing;
				if (presented) return;
				// GitHub refused their authorization: nothing is left that GitHub would take.
				if (because === "refused") {
					await this.#owedDone(id, covered);
					return;
				}
				// No longer renewing, as it drains: the next writer revokes what is owed.
				let refresh = this.#refreshing ? this.#options.refresh : undefined;
				if (!refresh) return;
				let lease = this.#key && this.#options.writer?.() !== false ? this.#fence() : undefined;
				if (lease) {
					// A renewal here that claimed its refresh token settles that first.
					await this.#markedHere.get(id);
					// Storage owes it: presented once, claimed there first, what GitHub gives kept there.
					// Claimed by another attempt, or kept there since, it is left to the writer's sweep.
					await this.#refreshToRevoke(
						current.session,
						current.secretHash,
						current.revision,
						current,
						lease,
					);
					return;
				}
				// The login has ended by design: only the writer that still refreshes spends its token.
				let grant = await whileStill("github-refresh-to-revoke", {
					writer: () => this.#refreshing && this.#options.writer?.() !== false,
					current: () => true,
				}, () => refresh(current.refreshToken));
				if (grant === SUPERSEDED) return;
				await this.#revoked(grant.accessToken);
			} finally {
				this.#revokingHere.delete(id);
			}
		});
	}

	/**
	 * Nothing is owed any more for login `id` as `covered` describes it: removed from storage, as the
	 * writer, where storage still owes exactly that.
	 */
	async #owedDone(id: string, covered: { revision: number; claim?: Uint8Array }): Promise<void> {
		if (!this.#key || this.#options.writer?.() === false) return;
		let lease = this.#options.lease?.();
		if (lease) await this.#storage.revocationsOwed.done(id, covered, lease);
	}

	/**
	 * Works through what storage owes for ended logins (`revocationsOwed`), as the writer: each
	 * ended login's newest grant revoked at GitHub, whatever process ended it, and however long Key
	 * Vault or GitHub took to answer. Each is opened from storage, then its access token revoked
	 * while it serves; else its refresh token, unless one was presented, is presented once, recorded
	 * first, and the token that gives is revoked. One that fails is tried again later, waiting longer
	 * each time. One revoked here already, or being revoked, is left to that.
	 */
	async revokeOwed(): Promise<number> {
		// Grants this process alone holds are tried again first, whatever holds the writer lease: one
		// being tried now is waited for, and tried again where that try failed.
		if (this.#options.revokeToken) {
			await Promise.all([...this.#orphans].map(async ([key, orphan]) => {
				if (orphan.ending) await orphan.ending;
				if (this.#orphans.get(key) === orphan) {
					await this.#endOrphan(orphan.owed, OWED_FIRST_WAIT_MS, key);
				}
			}));
		}
		if (!this.#key || !this.#options.revokeToken || this.#options.writer?.() === false) return 0;
		let lease = this.#options.lease?.();
		if (!lease) return 0;
		let due = await this.#storage.revocationsOwed.due(this.#clock(), OWED_AT_ONCE);
		let done = 0;
		for (let owed of due) {
			let id = owed.session.id;
			// One revoked here, or a renewal here still settling its refresh token, is left to that.
			if (this.#revokingHere.has(id) || this.#renewals.has(id) || this.#markedHere.has(id)) {
				continue;
			}
			if (this.#options.writer?.() === false) break;
			this.#revokingHere.add(id);
			try {
				if (await this.#revokeOwedOne(owed, lease)) done++;
			} catch (error) {
				let wait = Math.min(OWED_MAX_WAIT_MS, OWED_FIRST_WAIT_MS * 2 ** owed.attempts);
				await this.#storage.revocationsOwed.failed(
					id,
					new Date(this.#clock().getTime() + wait),
					lease,
				).catch(() => {});
				console.warn(
					`[sessions] could not revoke an ended sign-in ${
						id.slice(0, 8)
					}… at GitHub yet; trying again in ${Math.round(wait / 1_000)} s -`,
					error instanceof Error ? error.message : String(error),
				);
			} finally {
				this.#revokingHere.delete(id);
			}
		}
		return done;
	}

	/** Revokes one owed login's grant; true once nothing is owed for it. Throws to try again later. */
	async #revokeOwedOne(owed: OwedRevocation, lease: Lease): Promise<boolean> {
		let id = owed.session.id;
		// The grant this process got by the claim storage records, which storage couldn't keep then:
		// kept now, then revoked; until then, held here, and the claim isn't taken for done.
		let held = this.#unkept.get(id);
		if (
			held && owed.presented && equal(held.claim, owed.presented)
			&& held.revision === owed.credentials.revision
		) {
			// Being revoked now: left to that.
			if (held.revoking) return false;
			let kept = await this.#keepOwed(held, undefined);
			// Kept in the row, it is revoked from there as a pass reads it again.
			if (kept === "kept") {
				this.#unkept.delete(id);
				return false;
			}
			// No longer owed under its claim: ended from here, and nothing here completes the row.
			if (kept === "not owed") {
				this.#unkept.delete(id);
				void this.#endOrphan(held);
				return false;
			}
			// Storage can't keep it yet: revoked by its access token while that serves. Once that has
			// run out, only its refresh token is left, which isn't presented from here: it waits until
			// storage keeps it.
			let accessExpiresAt = held.askedAt.getTime() + held.grant.accessExpiresIn * 1_000;
			if (
				accessExpiresAt <= this.#clock().getTime() || !await this.#holdUnkept(held)()
			) {
				throw new StorageError("unavailable", "storage can't keep a grant to revoke yet");
			}
			return this.#storage.revocationsOwed.done(
				id,
				{ revision: held.revision, claim: held.claim },
				lease,
				held.attempt,
			);
		}
		// Only what was read is done with: a grant kept in its place since, or a claim made since,
		// stays owed for the next pass.
		let covered = {
			revision: owed.credentials.revision,
			...(owed.presented ? { claim: owed.presented } : {}),
		};
		let tokens = await this.#opened(owed.session, owed.credentials);
		let now = this.#clock();
		let refresh = this.#options.refresh;
		// A held grant the row holds now, as storage kept it though its answer was lost, is the row's.
		if (held && tokens?.accessToken === held.grant.accessToken) this.#unkept.delete(id);
		if (owed.presented) {
			// Its refresh token claimed by another attempt, which keeps here what GitHub gave it, or
			// clears its claim: left to it for CLAIM_SETTLE_MS by storage's clock (`reclaim` declines
			// before). Past that, nothing recorded its outcome, and it is never taken for done: the
			// claim is taken over and the token presented, which GitHub refuses where that attempt
			// spent it, and answers with a grant to revoke where it didn't.
			if (tokens && refresh) {
				return this.#refreshToRevoke(
					owed.session,
					owed.credentials.secretHash,
					owed.credentials.revision,
					tokens,
					lease,
					owed.presented,
				);
			}
		} else if (tokens) {
			// No clock decides that a grant ended, as each process's runs apart from the one that
			// stamped these tokens' lifetimes. While this one's says the access token serves, that is
			// revoked first, and GitHub answering that it revoked it ends the grant. Otherwise, as GitHub
			// doesn't know it or it has run out, the refresh token is presented in the same pass, however
			// near its end any clock puts it: GitHub refusing it, or the grant GitHub gives for it being
			// revoked, ends the grant.
			if (tokens.accessExpiresAt > now && await this.#revoked(tokens.accessToken)) {
				return this.#storage.revocationsOwed.done(id, covered, lease);
			}
			if (refresh) {
				return this.#refreshToRevoke(
					owed.session,
					owed.credentials.secretHash,
					owed.credentials.revision,
					tokens,
					lease,
				);
			}
		}
		// Nothing left here to present: sealed so this deployment can't open it, or no refresh here.
		return this.#storage.revocationsOwed.done(id, covered, lease);
	}

	/**
	 * Revokes an ended login's grant by its refresh token, as its access token has run out or GitHub
	 * doesn't know it: the token presented once, whatever any clock says of its age, claimed in what
	 * storage owes first, while storage still owes the `revision` of its credentials read; what
	 * GitHub gives kept there, sealed, before it is revoked, so a revocation that fails is tried
	 * again with it rather than lost. Then nothing is owed for it any more, unless storage owes
	 * something else since. True once revoked, or GitHub refused the token outright; false where it
	 * is left owed: storage owes another revision or a claim already, or GitHub was asked nothing.
	 * Throws where GitHub or storage failed, the claim kept.
	 */
	async #refreshToRevoke(
		session: WebSession,
		secretHash: Uint8Array,
		revision: number,
		tokens: {
			refreshToken: string;
			accessToken: string;
			accessExpiresAt: Date;
			authorizedAt?: Date;
		},
		lease: Lease,
		takeover?: Uint8Array,
	): Promise<boolean> {
		let id = session.id;
		let refresh = this.#options.refresh;
		if (!refresh) return false;
		// Ready to seal before GitHub is asked: what it gives is then kept with local work alone.
		let sealing = await this.#sealer!.prepare();
		let claim = claimFor(tokens.refreshToken);
		// This attempt's custody record, written with its claim: it stands until what GitHub gives is
		// kept or revoked, or GitHub answers that it gave nothing. Refused with the claim where the
		// form it prepared is fenced: nothing is asked, and the next pass prepares again.
		let attempt = crypto.randomUUID();
		let intent: CustodyIntent = {
			attempt,
			kind: "login-revocation",
			table: "web_sessions",
			row: id,
			form: sealing.form,
			...this.#leaseHeld(),
		};
		// A claim taken over only once storage's clock says it has had its time.
		let claimed = takeover
			? await this.#storage.revocationsOwed.reclaim(
				id,
				revision,
				takeover,
				claim,
				CLAIM_SETTLE_MS,
				lease,
				this.#clock(),
				intent,
			)
			: await this.#storage.revocationsOwed.present(
				id,
				revision,
				claim,
				lease,
				this.#clock(),
				intent,
			);
		if (!claimed) return false;
		// From here until what GitHub answers is kept, or held here, a drain waits for it (`settled`).
		let keeping = Promise.withResolvers<void>();
		this.#keeping.add(keeping.promise);
		let owed: OwedGrant;
		let kept: "kept" | "not owed" | "failed";
		try {
			let grant: GitHubTokenGrant | typeof SUPERSEDED;
			let askedAt = this.#clock();
			try {
				grant = await whileStill("github-refresh-to-revoke", {
					writer: () => this.#refreshing && this.#options.writer?.() !== false,
					current: () => true,
				}, () => refresh(tokens.refreshToken));
			} catch (err) {
				// Refused outright: GitHub keeps nothing of the refresh token to revoke, as where an
				// attempt before spent it. Its access token is revoked where it may still serve.
				if (err instanceof GitHubTokenError && err.terminal && err.status === 401) {
					if (takeover) {
						this.#tookOver(id, "GitHub refused its refresh token, as that attempt spent it");
						if (tokens.accessExpiresAt > this.#clock()) {
							await this.#revoked(tokens.accessToken).catch(() => false);
						}
					}
					await this.#storage.revocationsOwed.done(id, { revision, claim }, lease, attempt);
					return true;
				}
				// GitHub answered for good that it gave nothing; any other failure may have lost a grant.
				if (err instanceof GitHubTokenError && err.terminal) this.#settleAttempt(attempt);
				else this.#unknownAttempt(attempt);
				throw err;
			}
			if (grant === SUPERSEDED) {
				// Asked nothing: its claim is cleared, but one taken over stays, as it stands for the
				// attempt before, whose outcome nothing recorded. A writer takes it over once it has had
				// its time again, and presents the token. Either way this attempt's record goes.
				if (!takeover) await this.#storage.revocationsOwed.unpresent(id, claim, attempt);
				else this.#settleAttempt(attempt);
				return false;
			}
			if (takeover) this.#tookOver(id, "GitHub gave a grant, which is revoked");
			// Kept where it is owed before it is revoked. Where storage can't keep it now, it is held
			// here until it is.
			owed = {
				session,
				secretHash,
				revision,
				claim,
				grant,
				askedAt,
				authorizedAt: tokens.authorizedAt,
				attempt,
			};
			kept = await this.#keepOwed(owed, sealing);
		} finally {
			this.#keeping.delete(keeping.promise);
			keeping.resolve();
		}
		// Its claim taken over meanwhile, or nothing owed any more: this process alone holds the grant.
		if (kept === "not owed") {
			void this.#endOrphan(owed);
			return false;
		}
		let ended = kept === "failed"
			? await this.#holdUnkept(owed)()
			: await this.#revoked(owed.grant.accessToken);
		if (!ended) return false;
		await this.#storage.revocationsOwed.done(
			id,
			kept === "kept" ? { revision: revision + 1 } : { revision, claim },
			lease,
			attempt,
		);
		return true;
	}

	/** Tells, once per takeover, that a claim whose outcome nothing recorded was taken over. */
	#tookOver(id: string, outcome: string): void {
		console.info(
			`[sessions] took over the claim on an ended sign-in ${
				id.slice(0, 8)
			}…, whose attempt recorded no outcome within ${CLAIM_SETTLE_MS / 60_000} minutes: ${outcome}`,
		);
	}

	/**
	 * Ends `owed.grant` from here, which no other process holds: its claim was taken over, or nothing
	 * is owed for its login any more. Revoked by its access token; where GitHub doesn't answer that
	 * it revoked that, by its refresh token, which only this process holds, presented once. Where
	 * GitHub fails before that token goes, it stays held, and is tried again later, waiting longer
	 * each time, and at each pass of `revokeOwed`. Where GitHub's answer to that token was lost, it
	 * is let go of with its tokens, unresolved and told: nothing here holds it after, and nothing
	 * presents it again.
	 */
	#endOrphan(
		owed: OwedGrant,
		wait = OWED_FIRST_WAIT_MS,
		key = owed.grant.accessToken,
	): Promise<boolean> {
		let orphan: Orphan = this.#orphans.get(key) ?? { owed };
		this.#orphans.set(key, orphan);
		if (orphan.ending) return orphan.ending;
		let ending = this.#endGrant(orphan).catch((error: unknown) => {
			console.warn(
				`[sessions] could not revoke at GitHub a grant of an ended sign-in ${
					owed.session.id.slice(0, 8)
				}… yet; trying again in ${Math.round(wait / 1_000)} s -`,
				error instanceof Error ? error.message : String(error),
			);
			return false;
		}).then(ended => {
			orphan.ending = undefined;
			if (ended) this.#settleAttempt(orphan.owed.attempt);
			else if (orphan.presented === orphan.owed.grant) this.#unknownAttempt(orphan.owed.attempt);
			if (ended || orphan.presented === orphan.owed.grant) {
				this.#orphans.delete(key);
			} else {
				let next = Math.min(OWED_MAX_WAIT_MS, wait * 2);
				let retry = setTimeout(() => {
					if (this.#orphans.get(key) === orphan) void this.#endOrphan(orphan.owed, next, key);
				}, wait);
				retry.unref?.();
			}
			return ended;
		});
		orphan.ending = ending;
		return ending;
	}

	/**
	 * Ends `orphan.owed.grant` at GitHub: its access token revoked; where GitHub doesn't answer that
	 * it revoked that, its refresh token, which only this process holds, presented once, marked as it
	 * goes, and what that gives revoked in its place. True once ended, or GitHub refused that token;
	 * false where GitHub's answer to that refresh token was lost, which is told. Throws where GitHub
	 * failed before that token went.
	 */
	async #endGrant(orphan: Orphan): Promise<boolean> {
		let { owed } = orphan;
		if (await this.#revoked(owed.grant.accessToken)) return true;
		let refresh = this.#options.refresh;
		if (!refresh) return true;
		let askedAt = this.#clock();
		let grant: GitHubTokenGrant | typeof SUPERSEDED;
		orphan.presented = owed.grant;
		try {
			// Held by this process alone: no other presents it, whatever holds the writer lease.
			grant = await whileStill("github-refresh-to-revoke", {
				writer: () => true,
				current: () => true,
			}, () => refresh(owed.grant.refreshToken));
		} catch (err) {
			if (err instanceof GitHubTokenError && err.terminal && err.status === 401) return true;
			// Nothing tells that GitHub didn't spend it, and give a grant this process never got: it
			// isn't presented again, so that grant, if GitHub gave one, runs out unrevoked.
			console.warn(
				`[sessions] GitHub's answer to the refresh that ends a grant of an ended sign-in ${
					owed.session.id.slice(0, 8)
				}… was lost; its refresh token isn't presented again, and what GitHub gave for it, if anything, runs out unrevoked -`,
				err instanceof Error ? err.message : String(err),
			);
			return false;
		}
		if (grant === SUPERSEDED) {
			orphan.presented = undefined;
			return false;
		}
		// Held from here in its place, until it is revoked.
		owed.grant = grant;
		owed.askedAt = askedAt;
		return this.#revoked(grant.accessToken);
	}

	/**
	 * Keeps `grant`, which GitHub gave for ended login `session`'s refresh token at `revision` as the
	 * attempt that recorded `claim` presented it, sealed in place of what storage owes for the login,
	 * before it is revoked: a revocation that fails then is tried again with it. False where storage
	 * doesn't owe it under `claim`, or can't keep it now, which is warned of.
	 */
	async #keepOwed(
		owed: OwedGrant,
		sealing: PreparedSeal | undefined,
	): Promise<"kept" | "not owed" | "failed"> {
		let { session, secretHash, revision, claim, grant, askedAt } = owed;
		try {
			let credentials = await this.#encrypt({
				session,
				secretHash,
				accessToken: grant.accessToken,
				accessExpiresAt: new Date(askedAt.getTime() + grant.accessExpiresIn * 1_000),
				refreshToken: grant.refreshToken,
				refreshExpiresAt: new Date(askedAt.getTime() + grant.refreshExpiresIn * 1_000),
				revision: revision + 1,
				authorizedAt: owed.authorizedAt ?? new Date(session.createdAt),
			}, sealing);
			let kept = await this.#storage.revocationsOwed.restage(
				session.id,
				claim,
				credentials,
				owed.attempt,
			);
			return kept ? "kept" : "not owed";
		} catch (error) {
			console.warn(
				`[sessions] could not keep the grant that revokes an ended sign-in ${
					session.id.slice(0, 8)
				}…; revoking it now -`,
				error instanceof Error ? error.message : String(error),
			);
			return "failed";
		}
	}

	/**
	 * Holds `owed.grant`, which storage couldn't keep, here (`#unkept`), and answers what revokes it at
	 * GitHub: held from before anything else of its attempt lets go of the login, so no pass of
	 * `revokeOwed` takes its claim for done meanwhile, and until it is revoked. Where GitHub fails, it
	 * stays for the writer's next pass.
	 */
	#holdUnkept(owed: OwedGrant): () => Promise<boolean> {
		let held = { ...owed, revoking: true };
		let id = owed.session.id;
		this.#unkept.set(id, held);
		return async () => {
			try {
				let ended = await this.#revoked(owed.grant.accessToken);
				if (ended && this.#unkept.get(id) === held) this.#unkept.delete(id);
				// GitHub revoked what the attempt got: nothing is held for its record to wait on.
				if (ended) this.#settleAttempt(owed.attempt);
				return ended;
			} finally {
				held.revoking = false;
			}
		};
	}

	/**
	 * Moves `value`, a login's sealed credentials as storage keeps them, or as it owes their
	 * revocation, to the form new ones are sealed under now (`CredentialMoves`): opened for its
	 * record, as whichever origin this deployment answers at sealed them, sealed afresh for the same,
	 * and written in their place only while storage still holds exactly the bytes opened
	 * (`CredentialFormStore.move`), which leaves its revision and any claim as they are. A write that
	 * landed first stands (`lost`), and the next pass reads it again. Throws where Key Vault can't
	 * open or seal them now.
	 */
	async moveStored(
		value: SealedValue & {
			column:
				| "web_sessions.credential_ciphertext"
				| "web_sessions.held_ciphertext"
				| "revocations_owed.ciphertext";
		},
	): Promise<MoveOutcome> {
		let read = value.column === "revocations_owed.ciphertext"
			? await this.#storage.revocationsOwed.get(value.key)
			: await this.#storage.sessions.get(value.key, this.#clock());
		if (!read?.credentials) return "gone";
		if (!equal(read.credentials.ciphertext, value.bytes)) return "lost";
		let session = "session" in read ? read.session : read;
		let { secretHash, revision } = read.credentials;
		let scope = this.#options.persistence!;
		for (let origin of [scope.origin, ...scope.previousOrigins ?? []]) {
			let aad = this.#aad(session, secretHash, revision, origin);
			let payload: unknown;
			try {
				payload = await this.#sealer!.open(aad, value.bytes);
			} catch (err) {
				if (err instanceof StorageError && err.failure === "unavailable") throw err;
				continue;
			}
			let bytes = await this.#sealer!.seal(aad, payload);
			return await this.#storage.credentialForms.move(value, bytes, this.#fence())
				? "moved"
				: "lost";
		}
		return "unopenable";
	}

	/**
	 * The GitHub tokens `credentials` hold, sealed for `session`, as any origin this deployment
	 * answers at sealed them; undefined where they aren't there to open. Throws where Key Vault
	 * can't open them now.
	 */
	async #opened(
		session: WebSession,
		credentials: SessionCredentials,
	): Promise<
		| {
			accessToken: string;
			accessExpiresAt: Date;
			refreshToken: string;
			refreshExpiresAt: Date;
			authorizedAt?: Date;
		}
		| undefined
	> {
		let scope = this.#options.persistence!;
		for (let origin of [scope.origin, ...scope.previousOrigins ?? []]) {
			let payload: unknown;
			try {
				payload = await this.#sealer!.open(
					this.#aad(session, credentials.secretHash, credentials.revision, origin),
					credentials.ciphertext,
				);
			} catch (err) {
				if (err instanceof StorageError && err.failure === "unavailable") throw err;
				continue;
			}
			let value = payload as Record<string, unknown> | undefined;
			if (
				!value || typeof value.accessToken !== "string" || typeof value.refreshToken !== "string"
				|| typeof value.accessExpiresAt !== "number" || typeof value.refreshExpiresAt !== "number"
			) return undefined;
			return {
				accessToken: value.accessToken,
				accessExpiresAt: new Date(value.accessExpiresAt),
				refreshToken: value.refreshToken,
				refreshExpiresAt: new Date(value.refreshExpiresAt),
				...(typeof value.authorizedAt === "number"
					? { authorizedAt: new Date(value.authorizedAt) }
					: {}),
			};
		}
		return undefined;
	}

	/** Revokes `token`, a grant of @`login`'s that nobody keeps, at GitHub, in the background. */
	#revokeToken(login: string, token: string): void {
		if (!this.#options.revokeToken) return;
		this.#tracked(login, async () => {
			await this.#revoked(token);
		});
	}

	/** `work` revoking at GitHub, in the background, waited for by `revocations`, its failure told. */
	#tracked(login: string, work: () => Promise<void>): void {
		let task = work().catch(error =>
			console.warn(
				`[sessions] could not revoke @${login}'s ended sign-in at GitHub -`,
				error instanceof Error ? error.message : String(error),
			)
		).finally(() => this.#revoking.delete(task));
		this.#revoking.add(task);
	}

	/**
	 * Revokes access token `token` at GitHub, tried again as GitHub fails. True only where GitHub
	 * answers that it revoked it. GitHub no longer knowing it proves nothing of its grant: the token
	 * may have run out, or been revoked, while its refresh token still works. Whatever any process's
	 * clock says of when it runs out, the grant is then ended by its refresh token.
	 */
	async #revoked(token: string): Promise<boolean> {
		for (let attempt = 1;; attempt++) {
			try {
				return await this.#options.revokeToken!(token) !== "unknown";
			} catch (error) {
				if (attempt >= REVOKE_ATTEMPTS) throw error;
				await Bun.sleep(REVOKE_BACKOFF_MS * 4 ** (attempt - 1));
			}
		}
	}

	/**
	 * Ends the browser logins of `userId` held here that GitHub's refusal of them, recorded by another
	 * process and found standing at `before`, covers: as if this process had learned it, without
	 * recording it again, and with only what was minted here on their word by `before`, on this
	 * process's clock, ending with it. Storage decides, as it deletes them (`sessions.deleteRefusedOf`):
	 * a login they signed in with after the refusal was recorded, or after `notAfter` (on the
	 * refusals' clock, `stamp`) where it is given, or any once a sign-in ended the refusal, stays; one storage holds that a process keeps no more ends here too. As the
	 * writer.
	 */
	async revokedAtGitHub(userId: string, before: Date, notAfter?: Date): Promise<void> {
		if (this.#options.writer?.() === false) return;
		this.#refusedAlone.delete(userId);
		let held = [...this.#sessions.values()]
			.filter(current => current.session.userId === userId)
			.map(current => current.session.id);
		let fence = this.#fence();
		// None is served from before storage may delete it until it is out of memory, or storage answers
		// that it keeps it.
		let begun = ++this.#endsBegun;
		let prev = this.#lastEnd.get(userId);
		this.#lastEnd.set(userId, {
			begun,
			before: prev && prev.before > before ? prev.before : before,
			notAfter: prev
				? (prev.notAfter && notAfter
					? (prev.notAfter > notAfter ? prev.notAfter : notAfter)
					: undefined)
				: notAfter,
		});
		this.#refusing.set(userId, (this.#refusing.get(userId) ?? 0) + 1);
		let answered = false;
		let retired: MemorySession[];
		try {
			let { deleted, absent } = await this.#storage.sessions.deleteRefusedOf(userId, held, {
				...(fence ? { lease: fence } : {}),
				...(notAfter ? { notAfter } : {}),
			});
			answered = true;
			// Every one is out of memory before any end is told, one storage keeps no more, as another
			// writer ended it, too.
			retired = [...deleted, ...absent].flatMap(id => this.#retire(id) ?? []);
		} finally {
			let ends = this.#refusing.get(userId)! - 1;
			if (ends > 0) this.#refusing.set(userId, ends);
			else {
				this.#refusing.delete(userId);
				if (!this.#joining.has(userId)) this.#lastEnd.delete(userId);
			}
			// Storage answered for each held, as it stood once any write to it under way had finished:
			// deleted, kept no more, or kept. That settles an earlier end that got no answer, unless a
			// login of theirs joined this process meanwhile, which it wasn't asked about. Without an
			// answer, the delete may land all the same.
			let unanswered = this.#unanswered.get(userId);
			let joined = [...this.#sessions.values()].some(current =>
				current.session.userId === userId && !held.includes(current.session.id)
			);
			if (!answered) {
				this.#unanswered.set(userId, { before, notAfter, failedAt: this.#endsBegun });
			} else if (unanswered && unanswered.failedAt < begun && !joined) {
				this.#unanswered.delete(userId);
			}
		}
		await Promise.all(retired.map(async held => {
			let id = held.session.id;
			try {
				await this.#options.onRevoked?.(id, {
					userId: held.session.userId,
					because: "refused",
					before,
				});
			} catch (error) {
				console.warn(
					`[sessions] could not tell that refused sign-in ${id.slice(0, 8)}… ended -`,
					error instanceof Error ? error.message : String(error),
				);
			}
		}));
		// A restored login kept by storage that stayed unvetted while its person was denied is checked
		// once no end or unanswered denial of theirs remains.
		if (!this.#refusing.has(userId) && !this.#unanswered.has(userId)) {
			let pending = [...this.#unvetted]
				.filter(id => this.#sessions.get(id)?.session.userId === userId)
				.map(id => () => this.#vet(id));
			if (pending.length) {
				let prev = this.#vettingAll;
				this.#vettingAll = Promise.all([prev, atMost(RESTORE_AT_ONCE, pending, check => check())])
					.then(() => {});
			}
		}
	}

	/** Whether login `id` is being ended as its person's refusal, or may have been (`revokedAtGitHub`). */
	#refusedNow(id: string): boolean {
		let userId = this.#sessions.get(id)?.session.userId;
		return userId !== undefined && (this.#refusing.has(userId) || this.#unanswered.has(userId));
	}

	/**
	 * Notes where `userId`'s refusal ends stood before a login of theirs began joining `#sessions`,
	 * keeping `#lastEnd` until `#endJoin` runs.
	 */
	#beginJoin(userId: string): { seen: number; ending: boolean } {
		this.#joining.set(userId, (this.#joining.get(userId) ?? 0) + 1);
		return { seen: this.#endsBegun, ending: this.#refusing.has(userId) };
	}

	/**
	 * Leaves `userId` unserved (`#unanswered`) when an end of their refusal was under way or began
	 * while a login of theirs was joining `#sessions`, since that end may have removed its row in
	 * storage without seeing it held here.
	 */
	#noteRefusalWhileJoining(userId: string, join: { seen: number; ending: boolean }): void {
		let last = this.#lastEnd.get(userId);
		if (!join.ending && (last?.begun ?? 0) <= join.seen) return;
		let unanswered = this.#unanswered.get(userId);
		let before = last && (!unanswered || last.before > unanswered.before)
			? last.before
			: (unanswered?.before ?? this.#clock());
		let notAfter = unanswered
			? (unanswered.notAfter && last?.notAfter
				? (last.notAfter > unanswered.notAfter ? last.notAfter : unanswered.notAfter)
				: undefined)
			: last?.notAfter;
		this.#unanswered.set(userId, { before, notAfter, failedAt: this.#endsBegun });
	}

	/** Drops `userId`'s `#lastEnd` entry once no end or join of theirs is under way. */
	#endJoin(userId: string): void {
		let left = (this.#joining.get(userId) ?? 1) - 1;
		if (left > 0) {
			this.#joining.set(userId, left);
			return;
		}
		this.#joining.delete(userId);
		if (!this.#refusing.has(userId)) this.#lastEnd.delete(userId);
	}

	/**
	 * Takes the login `id` storage has deleted as GitHub refused its person, or keeps no more
	 * (`revokedAtGitHub`), out of this process at once: nothing here hands out its tokens any more, and
	 * its token is revoked at GitHub. Nothing is left in storage for the next writer, so it happens
	 * whatever the lease. The held login, if this process held it.
	 */
	#retire(id: string): MemorySession | undefined {
		let held = this.#sessions.get(id);
		if (!held) return undefined;
		this.#sessions.delete(id);
		this.#unvetted.delete(id);
		this.#vetWaits.delete(id);
		this.#forget(id);
		this.#revokeAtGitHub(held, "refused");
		this.#options.invalidate?.(held.accessToken);
		return held;
	}

	/**
	 * Reads which of the people this process holds browser logins of GitHub refused, as another
	 * process recorded it, and ends those logins here (`revokedAtGitHub`). Run every
	 * `REFUSAL_RECHECK_MS`, so, while storage answers, no login is used much longer than that after
	 * another process records its person's refusal. An end whose delete got no answer is made again
	 * (`#unanswered`), as this recheck's where they are refused now.
	 */
	recheckRefusals(): Promise<void> {
		let rechecking = this.#recheckRefusals().finally(() => {
			if (this.#rechecking === rechecking) this.#rechecking = undefined;
		});
		this.#rechecking = rechecking;
		return rechecking;
	}

	async #recheckRefusals(): Promise<void> {
		let people = new Set<string>();
		for (let current of this.#sessions.values()) {
			if (!current.source && this.isLive(current.session.id)) people.add(current.session.userId);
		}
		let unanswered = [...this.#unanswered].map(([userId, end]) => ({ userId, ...end }));
		for (let { userId } of unanswered) people.add(userId);
		if (people.size === 0) return;
		let foundAt = this.#clock();
		let refused = await this.#storage.githubRefusals.refusedAmong([...people]);
		for (
			let { userId, before, notAfter } of [
				...[...refused.keys()].map(userId => ({ userId, before: foundAt, notAfter: undefined })),
				...unanswered,
			]
		) {
			// Each person's end runs on its own, so one stalled holds up no other, nor the next recheck,
			// which leaves a person whose end is still under way to it. Where storage couldn't end theirs,
			// the next recheck asks again.
			if (this.#endingRefused.has(userId)) continue;
			let ending = this.revokedAtGitHub(userId, before, notAfter).catch(error =>
				console.warn(
					"[sessions] could not end the sign-ins of a person GitHub refused -",
					error instanceof Error ? error.message : String(error),
				)
			).finally(() => {
				if (this.#endingRefused.get(userId) === ending) this.#endingRefused.delete(userId);
			});
			this.#endingRefused.set(userId, ending);
		}
	}

	/**
	 * Resolves once no `recheckRefusals` is under way, and every end one began has finished, told or
	 * given up: what a stopping process waits for.
	 */
	async refusalEnds(): Promise<void> {
		while (this.#rechecking || this.#endingRefused.size) {
			await this.#rechecking?.catch(() => {});
			await Promise.all(this.#endingRefused.values());
		}
	}

	/** Resolves once every revocation at GitHub begun so far has ended, done or given up. */
	async revocations(): Promise<void> {
		while (this.#revoking.size) await Promise.all(this.#revoking);
	}

	/**
	 * Owes storage the delete of a login ended here, as decided at `at`, or at the earliest time an
	 * end of it was decided, whichever came first.
	 */
	#owe(id: string, at: Date): void {
		let earlier = this.#pendingDeletes.get(id);
		this.#pendingDeletes.set(id, earlier && earlier <= at ? earlier : at);
	}

	/**
	 * Tells what rests on a login that it ended, and deletes it from storage unless `stored` did, as
	 * ended at `at`, when it was decided to end it, or at an earlier decided end.
	 */
	#deleteRegistry(
		id: string,
		ended?: SessionEnd,
		stored = false,
		at = this.#clock(),
	): Promise<boolean> {
		let existing = this.#revocations.get(id);
		if (existing) return existing;
		this.#owe(id, at);
		let operation = (async () => {
			let callbackError: unknown;
			try {
				await this.#options.onRevoked?.(id, ended);
			} catch (err) {
				callbackError = err;
			}
			let deleted: boolean;
			try {
				deleted = stored
					|| await this.#storage.sessions.delete(
						id,
						this.#fence(),
						this.#pendingDeletes.get(id) ?? at,
					);
				this.#ended(id);
				this.#pendingDeletes.delete(id);
				this.#options.onDeleted?.(id, ended);
			} catch (err) {
				this.#owe(id, at);
				throw err;
			}
			if (callbackError) throw callbackError;
			return deleted;
		})();
		this.#revocations.set(id, operation);
		void operation.finally(() => {
			if (this.#revocations.get(id) === operation) this.#revocations.delete(id);
		}).catch(() => {});
		return operation;
	}

	/**
	 * Signs the browser out of its login for good, in one write: the login is deleted, or, while work
	 * rests on it, kept without its cookie for that work alone (`held`), which no new work joins.
	 * Resolves with its id only once storage keeps it so, so no later writer restores it for the
	 * browser, and with undefined only where storage keeps no login with this cookie's secret. Past
	 * the writer lease, as the sign-out starts or by the time its write would commit, it is refused as
	 * unavailable. A login that changed, was let go of, or began to be deleted here while it was read
	 * is read again, at most `SIGN_OUT_READS` times.
	 */
	async revoke(request: Request): Promise<string | undefined> {
		let parsed = this.#parse(request);
		if (!parsed) return undefined;
		for (let read = 0; read < SIGN_OUT_READS; read++) {
			this.#leading();
			if (this.#pendingDeletes.has(parsed.id)) {
				await this.#deleteRegistry(parsed.id);
				return parsed.id;
			}
			let current = await this.#find(parsed);
			if (!current) {
				// Its delete began while it was read, or storage keeps it with this cookie's secret
				// where this process can't open it: either way it is deleted, from the top.
				if (this.#pendingDeletes.has(parsed.id) || this.#sessions.has(parsed.id)) continue;
				// The sign-out is decided as it is asked; an end decided here earlier stands.
				let decided = this.#clock();
				let kept = await this.#kept(parsed);
				if (!kept) return undefined;
				// Signed out of already, by this process or another, its work still resting on it: as
				// on a process that holds it, a second sign-out changes nothing.
				if (kept === "held") return parsed.id;
				if (!this.#sessions.has(parsed.id)) this.#owe(parsed.id, decided);
				continue;
			}
			if (!equal(hash(parsed.secret), current.secretHash)) return undefined;
			// Signed out of already, its work still resting on it.
			if (this.#held.has(parsed.id)) return parsed.id;
			let ended = await this.#signOutExact(current);
			if (ended === "revoked" || ended === "held") return current.session.id;
			if (ended === "released") throw pastLease();
		}
		throw new StorageError("unavailable", "the login kept changing while it was signed out of");
	}

	/**
	 * A browser's sign-out of a login this process holds, in one write (`SessionStore.signOut`): kept
	 * without its cookie while work rests on it (`held`), what else rests on it ending now
	 * (`onSignedOut`); else ended as `#revokeExact` ends one.
	 */
	async #signOutExact(current: MemorySession): Promise<Rejection | "held"> {
		let id = current.session.id;
		if (this.#sessions.get(id) !== current) return this.#sessions.has(id) ? "changed" : "missing";
		let fence = this.#fence();
		// From here no browser uses it: the sign-out stands whether its write is made now or later.
		this.#signingOut.add(id);
		let signedOut;
		try {
			signedOut = await this.#storage.sessions.signOut(id, this.#clock(), fence);
		} catch (err) {
			// Still the writer: its clean-up makes it, as the browser's retry would. Past the lease, the
			// browser's retry at the next writer does.
			if (this.#options.writer?.() !== false) this.#owedSignOuts.add(id);
			throw err;
		}
		this.#owedSignOuts.delete(id);
		if (signedOut.outcome !== "held") {
			let active = this.#sessions.get(id);
			if (active) return this.#revokeExact(active, undefined, true);
			this.#forget(id);
			await this.#deleteRegistry(id, undefined, true);
			return "revoked";
		}
		this.#signingOut.delete(id);
		if (!this.#sessions.has(id)) return "missing";
		this.#held.set(id, signedOut.signedOutAt);
		this.#rests.set(id, signedOut.rests.map(copyRest));
		console.info(
			`[sessions] @${current.user.login} signed out of sign-in ${id.slice(0, 8)}…; it is kept for ${
				signedOut.rests.length === 1 ? "the work" : `${signedOut.rests.length} pieces of work`
			} still resting on it`,
		);
		await this.#options.onSignedOut?.(id, signedOut.rests.map(rest => rest.work));
		return "held";
	}

	/**
	 * Whether storage keeps a login under this cookie's id and secret: "held" where it keeps it
	 * signed out of, for the work resting on it.
	 */
	async #kept(parsed: { id: string; secret: Uint8Array }): Promise<boolean | "held"> {
		if (!this.#key) return false;
		let stored = await this.#storage.sessions.get(parsed.id, this.#clock());
		if (!stored?.credentials || !equal(hash(parsed.secret), stored.credentials.secretHash)) {
			return false;
		}
		return stored.signedOutAt ? "held" : true;
	}

	/**
	 * Deletes the logins this process ended but couldn't delete yet, and every expired one, and
	 * answers how many expired ones it deleted. Once this process finds it no longer holds the writer
	 * lease, as it starts or partway through, it stops without an error and deletes nothing more: a
	 * sign-out's retry at the next writer does, and that writer's own clean-up. A failure while it
	 * still holds the lease is thrown.
	 */
	async cleanupExpired(): Promise<number> {
		let now = this.#clock();
		let removed = 0;
		let past = () => this.#options.writer?.() === false;
		try {
			for (let id of this.#owedSignOuts) {
				if (past()) return removed;
				let current = this.#sessions.get(id);
				if (!current) {
					this.#owedSignOuts.delete(id);
					continue;
				}
				await this.#signOutExact(current);
			}
			for (let [id, at] of this.#pendingDeletes) {
				await this.#storage.sessions.delete(id, this.#fence(), at);
				this.#ended(id);
				this.#pendingDeletes.delete(id);
				this.#options.onDeleted?.(id);
			}
			for (let current of this.#sessions.values()) {
				if (current.session.expiresAt > now) continue;
				let ended = await this.#revokeExact(current);
				if (ended === "released") return removed;
				if (ended === "revoked") removed++;
			}
			if (past()) return removed;
			return removed + await this.#storage.sessions.deleteExpired(now);
		} catch (err) {
			if (past()) return removed;
			throw err;
		}
	}

	clearCookie(): string {
		return cleared(this.cookieName, this.#secure);
	}

	/** The one credential needed to revalidate an already-open hosted socket. */
	credential(request: Request): string | undefined {
		let cookies = values(request, this.cookieName);
		return cookies.length === 1 && this.#parse(request)
			? `${this.cookieName}=${cookies[0]}`
			: undefined;
	}

	#parse(request: Request): { id: string; secret: Uint8Array } | undefined {
		let cookies = values(request, this.cookieName);
		if (cookies.length !== 1) return undefined;
		let separator = cookies[0]!.indexOf(".");
		if (separator < 1) return undefined;
		let id = cookies[0]!.slice(0, separator);
		let secret = decoded(cookies[0]!.slice(separator + 1));
		if (
			!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(id)
			|| !secret
			|| secret.length !== SECRET_BYTES
		) return undefined;
		return { id, secret };
	}
}

/** Short-lived encrypted OAuth attempt data carried only by the browser. */
export class OAuthAttempts {
	readonly #key: Promise<CryptoKey>;
	readonly #secure: boolean;
	readonly #clock: Clock;
	readonly cookieName: string;

	constructor(key: Uint8Array, secure: boolean, clock: Clock = () => new Date()) {
		this.#key = imported(key);
		this.#secure = secure;
		this.#clock = clock;
		this.cookieName = secure ? "__Host-chopin_oauth_state" : "chopin_oauth_state";
	}

	async issue(returnPath?: string, expectedUser?: string): Promise<OAuthAttempt> {
		let state = base64(random(SECRET_BYTES));
		let verifier = base64(random(SECRET_BYTES));
		let digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(verifier)));
		let expiresAt = new Date(this.#clock().getTime() + ATTEMPT_TTL_MS);
		let stored: StoredAttempt = {
			v: 1,
			state,
			verifier,
			expiresAt: expiresAt.toISOString(),
		};
		if (returnPath !== undefined) stored.returnPath = returnPath;
		if (expectedUser !== undefined) stored.expectedUser = expectedUser;
		let envelope = await encrypted(
			await this.#key,
			"chopin:oauth-state:v1",
			stored,
		);
		return {
			state,
			verifier,
			challenge: base64(digest),
			cookie: serialized(
				this.cookieName,
				base64(envelope),
				expiresAt,
				this.#secure,
				"/",
				ATTEMPT_TTL_MS / 1_000,
			),
			expiresAt,
		};
	}

	async read(request: Request): Promise<StoredAttempt | undefined> {
		let cookies = values(request, this.cookieName);
		if (cookies.length !== 1) return undefined;
		let envelope = decoded(cookies[0]!);
		if (!envelope) return undefined;
		try {
			let stored = attempt(await decrypted(await this.#key, "chopin:oauth-state:v1", envelope));
			if (!stored) return undefined;
			let expiresAt = new Date(stored.expiresAt);
			if (Number.isNaN(expiresAt.getTime()) || expiresAt <= this.#clock()) return undefined;
			return stored;
		} catch {
			return undefined;
		}
	}

	clearCookie(): string {
		return cleared(this.cookieName, this.#secure);
	}
}
