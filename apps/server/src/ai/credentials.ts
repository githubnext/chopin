import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

import {
	AI_KEY_VARIABLES,
	AI_PROXY_PATH,
	isSubscriptionProvider,
} from "@chopin/protocol/ai-credentials";

import { sameToken } from "../auth/machines";
import { McpTokens } from "../experiments/mcp-token";
import { signedOutSince, signOutGeneration } from "../auth/session";
import {
	CredentialKeyUnavailable,
	CredentialSealer,
	UNWRAPPED_KEPT,
	warmAll,
} from "../auth/sealing";
import { KeyVaultHold } from "../auth/key-vault-hold";
import type { HoldPlace } from "../auth/key-vault-hold";
import {
	accountHash,
	accountMac,
	accountOf,
	aiAccountKey,
	bindingVerifies,
	withNewAccount,
} from "./credential-binding";
import { SUPERSEDED, whileStill } from "../external-calls";
import { coveredBy, credentialForm } from "../storage/credential-forms";
import { CredentialFormFenced, StorageError } from "../storage/errors";
import { WriterLeaseLost } from "../storage/errors";
import {
	COPILOT_ANSWER_MS,
	COPILOT_RAW_TOKEN_HEADERS,
	copilotModels,
	CopilotTokenRefused,
	CopilotUnavailable,
} from "./copilot";
import { EndedLaunches } from "./ended-launches";
import { TwoClockMoment } from "../two-clocks";
import { catalogOnly, ownedRun } from "./launches";
import { AI_UPSTREAMS } from "./proxy";
import {
	beginSignIn,
	finishSignIn,
	pastedAnswer,
	RefreshRefused,
	refreshSignIn,
	SignInFailed,
	SUBSCRIPTION_NAMES,
} from "./subscriptions";

import type { CredentialVault, PreparedSeal } from "../auth/sealing";
import type {
	AiCredentialSummary,
	AiProvider,
	AiProviderGrant,
	ConnectAiCredential,
	CopilotAccess,
	SubscriptionProvider,
} from "@chopin/protocol/ai-credentials";
import type {
	AiCredentialRecord,
	AiPlaceholder,
	CopilotAnswerRecord,
	Lease,
	StoredMachine,
} from "../storage/model";
import type { CopilotModelList, CopilotToken, CopilotTokenCheck } from "./copilot";
import type { MachineMay } from "../experiments/machine-may";
import type { AiLaunchClaims } from "../experiments/mcp-token";
import type { PendingSignIn, SignInEndpoints, SubscriptionTokens } from "./subscriptions";
import type { CredentialForm, StorageAdapter } from "../storage/port";

const CREDENTIAL_CONTEXT = "chopin:ai-credential:v1";
const PLACEHOLDER_PREFIX = "chopin_ai_";
/**
 * What a Claude sign-in's stand-in starts with after the prefix: the mark of Claude's OAuth tokens,
 * so an agent that tells them from keys by it sends the stand-in the way a subscription token goes.
 */
const CLAUDE_TOKEN_MARK = "sk-ant-oat01-";
/** How long a sign-in begun waits for the person to paste the provider's answer, by both clocks. */
const SIGN_IN_MS = 15 * 60 * 1000;
const PLACEHOLDER = /^chopin_ai_[A-Za-z0-9_-]{43}$/;
const LAUNCH_PREFIX = "chopin_launch_";
/** A key as providers issue them: printable, without spaces, so it can only ever be a header value. */
const SECRET = /^[\x21-\x7e]{8,4096}$/;
/** How long before what Copilot takes for a token stops being relied on that Copilot is asked again. */
const RENEW_BEFORE_MS = 60 * 1000;
/** How long a question Copilot couldn't answer is held, where Copilot didn't say when to ask again. */
const FAILED_HOLD_MS = 60 * 1000;
/** How long Copilot refusing to authenticate a token is held before Copilot is asked again. */
const REFUSED_HOLD_MS = 5 * 60 * 1000;
/** The longest a question Copilot couldn't answer is held, whatever it said. */
const MAX_HOLD_MS = 60 * 60 * 1000;
/** How old an answer must be before a request Copilot refused has Copilot asked again. */
const RECHECK_AFTER_MS = 60 * 1000;
/** How long storage keeps an answer after it lapses, to stand while Copilot can't be asked. */
const KEPT_AFTER_MS = 24 * 60 * 60 * 1000;
/** How many of a key's last characters the list shows, to tell keys apart. */
const SUFFIX_LENGTH = 4;
/** The list says when a credential was last used to the minute, so one use a minute is saved. */
const USE_MINUTE_MS = 60 * 1000;
/** How many times a launch is prepared again when its person's credentials change meanwhile. */
const LAUNCH_ATTEMPTS = 3;
/** How many times the final handoff reads again when a cutoff completes while it reads. */
const HANDOFF_ATTEMPTS = 3;
/** How many times Copilot is asked about an account whose answers keep crossing others' answers. */
const ANSWER_ATTEMPTS = 3;
/**
 * How long a launch just handed out counts as owned while its owner takes it up (a session holds it
 * once its start is sent): no sweep ends it meanwhile for want of an owner.
 */
const HANDED_MS = 2 * 60_000;
/** How soon an end that storage refused is tried again, at first; it doubles to `END_RETRY_MAX_MS`. */
const END_RETRY_MS = 5_000;
const END_RETRY_MAX_MS = 5 * 60_000;

type Clock = () => Date;

/**
 * Why a connection was refused, said to the person who asked, with the status that says it, and for
 * a sign-in whether it must be started again (`restart`): the one begun ended or was spent.
 */
export class AiCredentialError extends Error {
	override name = "AiCredentialError";
	constructor(message: string, readonly status = 422, readonly restart = false) {
		super(message);
	}
}

/** How each provider whose key Chopin checks before saving it is named to the person. */
const CHECKED: Partial<Record<AiProvider, string>> = { openai: "OpenAI", anthropic: "Anthropic" };

/** Why the proxy refused a request, as it tells the agent that sent it. */
export type AiRefusal =
	| "no-placeholder"
	| "no-launch"
	| "unknown-placeholder"
	| "other-provider"
	| "other-launch"
	| "launch-ended"
	| "not-connected"
	| "credential-changed"
	| "sign-in-unavailable"
	| "no-copilot-access"
	| "copilot-unavailable"
	| "sign-in-ended"
	| "renew-unavailable"
	| "cancelled"
	| "restarting"
	| "busy"
	| "catalog-only"
	| "account-changed";

/**
 * The credential a placeholder stands for now: `secret` goes in the provider's credential header,
 * and `origin` (for Copilot, the account's own model host) replaces the provider's default origin.
 * `record` is the person's credential as it was read, which must still be theirs, unchanged, when
 * the request is sent. A Copilot token is good until `expiresAt` (milliseconds since the epoch) and
 * never after.
 */
export type AiAuthorized = {
	placeholder: AiPlaceholder;
	record: AiCredentialRecord;
	secret: string;
	origin?: string;
	expiresAt?: number;
	/**
	 * When the model relay token the request authenticated its launch with expires, where it carried one
	 * rather than the launch's own credential: the request is sent no later, whatever the launch's.
	 */
	proofExpiresAt?: number;
	/** Headers the provider is sent with `secret`, replacing any the agent sent by those names. */
	headers?: Record<string, string>;
};

/**
 * One provider as a launch is given it, and which of its person's connections of that provider it
 * stands for (`account`, see `accountId`), which only the agent connection hands on, and only to a
 * client that offered `account-ids`.
 */
export type AiLaunchGrant = AiProviderGrant & { account: string };

/** What a launch is handed: `launchToken` stays with its runner, `grants` go to its agent. */
/** A Planner session's live launch, as `sessionLaunch` reads it. */
export type SessionLaunch = {
	/** The launch, so a check can ask whether it ended since (`AiCredentials.endedLaunches`). */
	launchId: string;
	/** When the launch runs out at the latest, in milliseconds since the epoch. */
	expiresAt: number;
	userId: string;
	sessionId: string;
	machineId?: string;
	channelId?: string;
};

export type AiLaunchGrants = {
	launchId: string;
	/** The launch's own credential, sent by its runner in `AI_LAUNCH_HEADER`; never its agent's. */
	launchToken: string;
	grants: AiLaunchGrant[];
	withheld: AiWithheld[];
	/**
	 * The launch ended before it was handed out: its document was archived, its machine revoked or
	 * its grants taken back with the machine's, or its deadline passed. It is given nothing, and not
	 * for want of an account.
	 */
	ended?: true;
};

/**
 * The deadlines a send must come before, in milliseconds since the epoch: its launch's, and its
 * Copilot token's. The transport checks them on the clock reading it takes the send at.
 */
export type AiDeadlines = { launch: number; token?: number };

/**
 * What the transport did with a send: took it at `at` (milliseconds since the epoch, its clock's
 * reading as it took it), or found one of its deadlines come first.
 */
export type AiAdmitted<T> = { sent: T; at: number } | { late: "launch" | "token" };

/** What Copilot takes for a token had stopped being relied on by the time Chopin had it. */
class CopilotTokenExpired extends Error {
	override name = "CopilotTokenExpired";
}

/**
 * What Copilot answered about the access of `account` (see `copilotAccount`), to a question put
 * once `since` answers had completed; `unknown`, with no account, when it couldn't be asked. With
 * access, `expiresAt` is when what Copilot takes for the token stops being relied on (milliseconds
 * since the epoch), as `CopilotToken`'s is.
 */
type CopilotAnswer = {
	access: CopilotAccess;
	since: number;
	account?: string;
	expiresAt?: number;
	/** Copilot was asked for this answer, rather than one held for the same account and token. */
	asked?: boolean;
};

/**
 * Copilot's answer about one GitHub token for one account, held for the next questions about both
 * until `until`: the key it is held by, the account it is about, when it was answered (`answered`,
 * `aged`), how many answers had completed when it was asked, and, once it has, what it answered. `failed` marks
 * a question Copilot couldn't answer, held until it said to ask again, whatever stood in for it
 * meanwhile, and `said` one held until a time Copilot itself named, which binds every question.
 */
type HeldAnswer = {
	answer: Promise<CopilotToken | undefined>;
	/** Until when it is held, on the wall clock, as counted from `from`. */
	until: number;
	/**
	 * When the hold is counted from, on the wall clock, and the same moment on both clocks: it holds
	 * only while both say `until - from` hasn't passed since (`AiCredentials.#holds`).
	 */
	from: number;
	counted: TwoClockMoment;
	/**
	 * When this process took its answer, on both clocks, and how old the answer already was then:
	 * none for one it asked Copilot for, and for one restored, how long before by the wall clock the
	 * process that kept it was answered, never less than none. Its age counts on both clocks from
	 * there (`copilotRefused`).
	 */
	answered: TwoClockMoment;
	aged: number;
	key: string;
	account: string;
	since: number;
	/** The number of the question, numbered as each is put (see `AiCredentials.#asks`). */
	asked: number;
	access?: "access" | "none";
	failed?: true;
	said?: true;
};

/**
 * The access Copilot last confirmed for one GitHub token of one account (see
 * `AiCredentials.#standing`), with how many answers had completed when it was asked, and the number
 * of the question it answered (0 for one storage kept from before this process).
 */
type Standing = { token: CopilotToken; account: string; since: number; asked: number };

/**
 * Storage's own time, read for a question to Copilot before it was put to Copilot (`at`), and how long
 * the question had been out by then on this process's clocks (`elapsed`).
 */
type StorageTime = { at: number; elapsed: number };

/** The key storage keeps an answer by: a SHA-256 of the account and token it is held by, in hex. */
function storedKey(key: string): string {
	return createHash("sha256").update(key).digest("hex");
}

/**
 * What Copilot takes for `githubToken` by the answer storage kept about it: the GitHub token itself,
 * relied on until a minute after the answer lapses, as an answer held here is; none for an account
 * Copilot said can't use it.
 */
function restoredToken(
	kept: CopilotAnswerRecord,
	githubToken: string,
): CopilotToken | undefined {
	return kept.access === "access"
		? {
			token: githubToken,
			expiresAt: kept.expiresAt.getTime() + RENEW_BEFORE_MS,
			raw: true,
			...(kept.models ? { models: kept.models } : {}),
		}
		: undefined;
}

/** What Copilot's answers about one account came to (see `AiCredentials.#answers`). */
type AccountAnswers = Record<"access" | "none", number> & {
	settled?: "access" | "none" | "disputed";
	/**
	 * The keys of its tokens a question Copilot couldn't answer withheld it for, with no answer about
	 * them since.
	 */
	unanswered?: Set<string>;
};

/**
 * Which account an answer about Copilot access is about: a person's own GitHub sign-in, whichever
 * of its tokens asked (a browser login's or a paired machine's), or a GitHub token they connected
 * instead, which may be anyone's.
 */
function copilotAccount(
	record: Pick<AiCredentialRecord, "kind" | "userId">,
	githubToken: string,
): string {
	return record.kind === "github-sign-in"
		? `sign-in:${record.userId}`
		: `token:${Buffer.from(digest(githubToken)).toString("hex")}`;
}

/**
 * A provider its person connected that a launch was not given, and why: their GitHub sign-in
 * can't be read now, Copilot said the account can't use Copilot (`no-copilot-access`), Copilot
 * couldn't be asked, gave no answer about the account, or refused to authenticate the token
 * (`copilot-unavailable`, which a later launch may not meet), Chopin knows the key or sign-in won't
 * work (`key-unusable`: its provider refused it as invalid or refused to renew the sign-in, or this
 * deployment can't decrypt it), until it is connected again, or a sign-in's expired access token
 * couldn't be renewed now (`renew-unavailable`, which a later launch may not meet).
 */
export type AiWithheld = {
	provider: AiProvider;
	reason:
		| "sign-in-unavailable"
		| "not-connected"
		| "no-copilot-access"
		| "copilot-unavailable"
		| "key-unusable"
		| "renew-unavailable";
};

/** What a launch for a person would be given now: `providers` they can use, and what is `withheld`. */
export type AiAvailable = { providers: AiProvider[]; withheld: AiWithheld[] };

/**
 * How long each step of preparing one launch took, in milliseconds, summed over its attempts: what
 * a slow launch's log line says, never anything of a credential.
 */
export type LaunchSteps = {
	/** Reading the document's archive generation. */
	document: number;
	/** Reading the person's connected providers and keys, beside the two steps below. */
	accounts: number;
	/** Reading their GitHub token: a paired machine's own, renewed when due, or their sign-in's. */
	signIn: number;
	/** Copilot's answer about their Copilot access, whether asked (`copilotAsked`) or held. */
	copilot: number;
	copilotAsked: boolean;
	/** Storing the placeholders. */
	stored: number;
	/** The final reads before the grants are published. */
	checked: number;
	attempts: number;
};

export function launchSteps(): LaunchSteps {
	return {
		document: 0,
		accounts: 0,
		signIn: 0,
		copilot: 0,
		copilotAsked: false,
		stored: 0,
		checked: 0,
		attempts: 0,
	};
}

export type AiLaunch = {
	userId: string;
	/** The paired machine the launch runs on; revoking it ends the launch. */
	machineId?: string;
	/** The hash of the machine token it was asked for with; replacing that token ends the launch. */
	machineTokenHash?: Uint8Array;
	/** The document the launch works on; archiving or deleting it ends the launch. */
	channelId?: string;
	expiresAt: Date;
	/**
	 * What the launch is for, whose end ends it: `run:<id>` for a run on a paired machine,
	 * `session:<id>` for a Planner session, or `link:<id>` for the catalog launch of an attached
	 * link, which lists models and runs none (see `AiCredentialsOptions.ownerLive`, `catalogOnly`).
	 */
	owner?: string;
};

export type AiCredentialsOptions = {
	storage: StorageAdapter;
	/**
	 * The one gate every credential a machine is handed, and every use of a live one, passes
	 * (`MachineMay`): a launch on a pool machine is given AI accounts, and its proxy calls answered,
	 * only while the machine is its document's runner.
	 */
	machineMay: MachineMay;
	/** The deployment's SESSION_ENCRYPTION_KEY, from which this store's own key is derived. */
	key: Uint8Array;
	/** The Key Vault key AI accounts' keys and tokens are sealed under (CREDENTIAL_KEY_VAULT_KEY). */
	vault?: CredentialVault;
	/**
	 * The renewals this process holds while Key Vault doesn't answer, as a retirement refused their
	 * store (`KeyVaultHold`): one for the process, shared with every other kind of credential.
	 */
	hold?: KeyVaultHold;
	/** Chopin's origin, where each provider's base URL points. */
	origin: string;
	clock?: Clock;
	/**
	 * This process's monotonic clock, in milliseconds, which with `clock` bounds how long a pending
	 * sign-in and a held Copilot answer last (`TwoClockMoment`); `performance.now()` unless a test
	 * gives another.
	 */
	monotonic?: () => number;
	/**
	 * The current GitHub token of the person a launch runs for, which Chopin renews; undefined when
	 * Chopin holds no live sign-in of theirs to read it from.
	 */
	githubToken: (
		launch:
			& Pick<AiPlaceholder, "userId" | "machineId" | "channelId" | "owner">
			& Partial<Pick<AiPlaceholder, "launchId">>,
	) => Promise<string | undefined>;
	/**
	 * Asks Copilot's model API what it takes for a GitHub token, and whether the account can use
	 * Copilot (see `copilotTokenCheck`).
	 */
	copilotToken: CopilotTokenCheck;
	/** Reads the account's Copilot model list with what Copilot's model API takes; see `copilotModels`. */
	copilotModels?: (token: CopilotToken) => Promise<CopilotModelList | undefined>;
	/** Each provider's origin a key is checked at before it is saved; tests point them at fakes. */
	upstreams?: Partial<Record<AiProvider, string>>;
	/** Where ChatGPT and Claude sign in and renew; their own unless tests point them at fakes. */
	signIns?: SignInEndpoints;
	fetch?: typeof fetch;
	/**
	 * Whether this process still holds the writer lease now: not released, not lost and not past
	 * its deadline. Cutoffs are counted in memory by the process that commits them, so one that no
	 * longer holds the lease may not hear of its successor's; it sends and serves nothing.
	 */
	writer?: () => boolean;
	/**
	 * The writer lease this process holds, which every cutoff it writes (a credential connected,
	 * replaced or removed, a launch or a machine's launches ended) is written under, checked in the
	 * same transaction; throws when it holds none.
	 */
	lease: () => Lease;
	/**
	 * Whether what a launch is for (its `owner`, with its document) is still live: the run still
	 * running, the session still held. Read with every final check, so a launch whose run or session
	 * ended stops working whichever process ended it and whether or not its end reached storage. A
	 * launch with no owner, as one from before owners were kept, is live until it ends or expires.
	 */
	ownerLive?: (launch: Pick<AiPlaceholder, "launchId" | "owner" | "channelId">) =>
		| boolean
		| Promise<boolean>;
};

function digest(value: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(value).digest());
}

/**
 * Whether a model relay token's claims name the launch `placeholder` belongs to where it was handed
 * out: its machine, under the same machine token, its document and its person. Its credential
 * itself has no claims to check.
 */
function bound(placeholder: AiPlaceholder, claims: AiLaunchClaims | undefined): boolean {
	if (!claims) return true;
	return placeholder.machineId === claims.machineId && placeholder.channelId === claims.documentId
		&& placeholder.userId === claims.userId && placeholder.machineTokenHash !== undefined
		&& Buffer.from(placeholder.machineTokenHash).toString("base64url") === claims.machineToken;
}

function aad(userId: string, provider: AiProvider) {
	return `${CREDENTIAL_CONTEXT}:${userId}:${provider}`;
}

/**
 * Whether `current` is still the credential `read` was: the same person, provider and kind,
 * connected at the same time, and for a key the same ciphertext, which every connect makes anew
 * with a fresh nonce, so a key replaced, or removed and added again, is never the same.
 */
function unchanged(
	key: Uint8Array,
	read: AiCredentialRecord,
	current: AiCredentialRecord | undefined,
): boolean {
	return current !== undefined
		&& current.userId === read.userId
		&& current.provider === read.provider
		&& current.kind === read.kind
		&& current.updatedAt.getTime() === read.updatedAt.getTime()
		// The same sealed secret, or the same connection re-sealed by a move since.
		&& (sameBytes(current.ciphertext, read.ciphertext)
			|| accountOf(key, current) === accountOf(key, read));
}

/**
 * Whether `current` keeps the values `read` was read with, a move since aside: its lineage, which
 * every other write of them changes; a record read without one compares its bytes.
 */
function sameValues(read: AiCredentialRecord, current: AiCredentialRecord): boolean {
	return read.lineage !== undefined && current.lineage !== undefined
		? read.lineage === current.lineage
		: sameBytes(read.ciphertext, current.ciphertext) && sameBytes(read.tokens, current.tokens);
}

/** Whether two stored ciphertexts are the same, or both absent. */
function sameBytes(left?: Uint8Array, right?: Uint8Array): boolean {
	return left && right ? Buffer.from(left).equals(right) : !left && !right;
}

/** Whether a Copilot token's deadline has come at `now`; a key has none. */
function expired(authorized: AiAuthorized, now: Date): boolean {
	return authorized.expiresAt !== undefined && now.getTime() >= authorized.expiresAt;
}

/**
 * Whether `current` is the very set of credentials `read` was, provider by provider, each refused
 * as invalid or not as it was read: a key refused since is no longer one a launch may be given.
 */
function sameSet(
	key: Uint8Array,
	read: AiCredentialRecord[],
	current: AiCredentialRecord[],
): boolean {
	return read.length === current.length
		&& read.every(record => {
			let now = current.find(value => value.provider === record.provider);
			return unchanged(key, record, now)
				&& now!.rejectedAt?.getTime() === record.rejectedAt?.getTime();
		});
}

function summary(
	record: AiCredentialRecord,
	copilotAccess?: CopilotAccess,
	unusable = false,
	unchecked = false,
): AiCredentialSummary {
	return {
		provider: record.provider,
		kind: record.kind,
		...(record.updatedAt.getTime() ? { updatedAt: record.updatedAt.toISOString() } : {}),
		...(record.suffix ? { suffix: record.suffix } : {}),
		...(record.lastUsedAt ? { lastUsedAt: record.lastUsedAt.toISOString() } : {}),
		...(record.rejectedAt ? { rejectedAt: record.rejectedAt.toISOString() } : {}),
		...(record.provider === "github-copilot" && copilotAccess ? { copilotAccess } : {}),
		...(unusable ? { unusable: true as const } : {}),
		...(unchecked ? { unchecked: true as const } : {}),
	};
}

/**
 * GitHub Copilot through the person's GitHub sign-in, which is theirs without connecting it while
 * no row for it is saved (no token they connected instead); it was never connected, so its time is
 * the epoch, which the list leaves out.
 */
function signIn(userId: string): AiCredentialRecord {
	return { userId, provider: "github-copilot", kind: "github-sign-in", updatedAt: new Date(0) };
}

/** Chopin's base URL for a provider's API, which its proxy route serves. */
export function aiBaseUrl(origin: string, provider: AiProvider): string {
	let versioned = provider === "openai" || provider === "chatgpt";
	return `${origin}${AI_PROXY_PATH}/${provider}${versioned ? "/v1" : ""}`;
}

/**
 * The id a launch's grants name its person by (`AiGrants.payer`): an HMAC of the person under `key`,
 * cut as an account id is (`accountOf`). The same for them across launches, renewals, links and processes of a
 * deployment that keeps its key, and nothing of who they are can be read from it.
 */
function personId(key: Uint8Array, userId: string): string {
	return accountHash(key, `person\n${userId}`);
}

/** A UUID of this deployment's own, derived from its key, which ChatGPT takes as the agent host. */
function deploymentUuid(key: Uint8Array): string {
	let bytes = new Uint8Array(hkdfSync("sha256", key, "", "chopin:ai-sign-in-host:v1", 16));
	bytes[6] = (bytes[6]! & 0x0f) | 0x40;
	bytes[8] = (bytes[8]! & 0x3f) | 0x80;
	let hex = Buffer.from(bytes).toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${
		hex.slice(20)
	}`;
}

/** What renewing a sign-in came to: its tokens, ended for good, or not possible now. */
type Renewed = SubscriptionTokens | "ended" | "unavailable" | undefined;

/**
 * A renewed pair, and as stored, that storage hasn't taken yet: with the custody record of the
 * renewal that got it, the form it was first sealed under, and whether it is held for Key Vault.
 */
type UnsavedTokens = {
	tokens: SubscriptionTokens;
	sealed: Uint8Array;
	attempt?: string;
	form?: string;
	holding?: boolean;
	/** Its tokens changed since `sealed` was sealed: sealed again before any save. */
	stale?: boolean;
	/** The renewal's place under the hold's bound, while that renewal is under way. */
	place?: HoldPlace;
};

/**
 * How long a renewed subscription's access token is taken to live, as one whose answer states none
 * is: no renewal is asked for once Key Vault has gone unanswered longer (`KeyVaultHold.admit`).
 */
const AI_ACCESS_LIFETIME_MS = 60 * 60_000;

/**
 * The AI credentials people connect in Chopin, and the placeholders launches hold instead. A key
 * is kept encrypted under a key derived from SESSION_ENCRYPTION_KEY and is read only to answer a
 * proxied request; nothing returns it. A ChatGPT or Claude sign-in's tokens are kept the same way,
 * and its access token is renewed before it expires, once for every caller at a time. A launch is handed a random placeholder per provider its
 * person can use, stored only as a digest, and each stands for that person's credential until
 * the launch ends, its machine is revoked or its document is archived. GitHub Copilot is reached
 * with the person's GitHub token itself, sent to Copilot's model API alone, as Copilot's own CLI and
 * Atomic send it; Copilot's answer about the token is held, and kept in storage, until it lapses or
 * Copilot refuses a request sent with it, never asked before each launch; the token never leaves
 * the server.
 */
export class AiCredentials {
	readonly #storage: StorageAdapter;
	/** What seals and opens AI accounts' keys and tokens. */
	readonly #sealer: CredentialSealer;
	/** What account ids are made with (see `accountId`). */
	readonly #accountKey: Uint8Array;
	readonly #origin: string;
	readonly #clock: Clock;
	readonly #monotonic: () => number;
	readonly #githubToken: AiCredentialsOptions["githubToken"];
	readonly #check: CopilotTokenCheck;
	readonly #copilotModels: (token: CopilotToken) => Promise<CopilotModelList | undefined>;
	readonly #upstreams: Partial<Record<AiProvider, string>>;
	readonly #signInEndpoints: SignInEndpoints | undefined;
	readonly #hostId: string;
	readonly #fetch: typeof fetch;
	readonly #writer: () => boolean;
	readonly #lease: () => Lease;
	readonly #copilotTokens = new Map<string, HeldAnswer>();
	/** How many of Copilot's answers about access have completed, numbering each as it does. */
	#completed = 0;
	/**
	 * For each Copilot account (`account`), the number of the latest completed answer of each kind,
	 * kept or not, so answers are ordered by when Copilot gave them, not by when they were asked; and
	 * what the account is `settled` on: the kind of the latest answer kept, or `disputed` once an
	 * answer of the other kind crossed it, until Copilot answers a question put since.
	 */
	readonly #answers = new Map<string, AccountAnswers>();
	/**
	 * The access Copilot last confirmed for each token of an account, by the key answers are held by,
	 * which stands while Copilot can't be asked: kept until Copilot says the account can't use
	 * Copilot, refuses to authenticate the token, or a day after it lapsed.
	 */
	readonly #standing = new Map<string, Standing>();
	/**
	 * The keys of the tokens Copilot refused to authenticate, with when, which no other token's access
	 * stands in for until Copilot takes them: kept a day.
	 */
	readonly #refused = new Map<string, { at: number; asked: number }>();
	/**
	 * How many questions about a token this process has put to Copilot, numbering each, so an answer
	 * to an older question never overrides Copilot refusing the token on a newer one, nor the other
	 * way round.
	 */
	#asks = 0;
	/** The last write to storage made for each key, which the next one for it waits for. */
	readonly #writing = new Map<string, Promise<void>>();
	readonly #changed = new Set<(userId: string) => void>();
	/** Who hears that a catalog launch was refused as `account-changed` (see `onStaleCatalog`). */
	readonly #stale = new Set<(launch: { launchId: string; userId: string }) => void>();
	/** Whose credentials each Copilot account answers for, to tell them when its answer changes. */
	readonly #accountUsers = new Map<string, Set<string>>();
	readonly #ownerLive: NonNullable<AiCredentialsOptions["ownerLive"]>;
	/** The one gate a launch's machine passes as it is given AI accounts and on each call. */
	readonly #machineMay: MachineMay;
	/** Reads the model relay tokens a launch's credential is exchanged for (`chopin_ai2_…`). */
	readonly #launchTokens: McpTokens;
	/**
	 * The launches this process ended, or is ending: none is admitted from the moment its end is
	 * asked, before storage has it, and one whose end storage refused stays here and is ended again.
	 */
	readonly #ending = new Set<string>();
	/** Each launch whose end this process asked, marked at once, for checks made before a write. */
	readonly endedLaunches = new EndedLaunches();
	/** The ends storage refused, tried again on a backoff and with each sweep. */
	readonly #unended = new Map<string, number>();
	#retrying: ReturnType<typeof setTimeout> | undefined;
	/** Launches handed out lately, by id, with when: their owner may not have taken them up yet. */
	readonly #handed = new Map<string, number>();
	/** Sign-ins begun and not yet finished, by person and provider, with when each lapses and its attempt. */
	/** Sign-ins begun, by person and provider, each with when it began on both clocks. */
	readonly #signIns = new Map<
		string,
		PendingSignIn & { begun: TwoClockMoment; attempt: number }
	>();
	/**
	 * The latest sign-in attempt of each person and provider, numbered as each begins: it lasts
	 * through its code's exchange, and only it may save what that returns. A newer sign-in, or a
	 * disconnect, ends the one before.
	 */
	readonly #attempts = new Map<string, number>();
	#attempt = 0;
	/**
	 * The last renewal queued for each sign-in's connection, which the next one waits for, and the last
	 * sign-in's save or disconnect queued for each person and provider, which the next one waits for.
	 */
	readonly #renewing = new Map<string, Promise<void>>();
	/** A sign-in's renewed pair storage couldn't take yet, by connection, sent and saved until it is. */
	readonly #unsaved = new Map<string, UnsavedTokens>();
	/** Renewals held while Key Vault doesn't answer, after a retirement refused their store. */
	readonly #held: KeyVaultHold;
	/**
	 * How many times this process changed a sign-in's pair, as it holds it or as storage has it (a
	 * refusal making it due, a renewal), counted as each change is made and again as storage settles
	 * it, so a send that read a pair while one was made reads it again.
	 */
	#pairs = 0;

	constructor(options: AiCredentialsOptions) {
		this.#storage = options.storage;
		this.#sealer = new CredentialSealer(
			options.key,
			CREDENTIAL_CONTEXT,
			options.vault,
			() => this.#clock().getTime(),
		);
		this.#accountKey = aiAccountKey(options.key);
		this.#origin = options.origin;
		this.#clock = options.clock ?? (() => new Date());
		this.#monotonic = options.monotonic ?? (() => performance.now());
		this.#githubToken = options.githubToken;
		this.#check = options.copilotToken;
		this.#copilotModels = options.copilotModels
			?? (token => copilotModels(token, { clock: () => this.#clock().getTime() }));
		this.#upstreams = options.upstreams ?? {};
		this.#signInEndpoints = options.signIns;
		this.#hostId = deploymentUuid(options.key);
		this.#fetch = options.fetch ?? fetch;
		this.#writer = options.writer ?? (() => true);
		this.#lease = options.lease;
		this.#ownerLive = options.ownerLive ?? (() => true);
		this.#machineMay = options.machineMay;
		this.#launchTokens = new McpTokens(options.key, options.origin);
		this.#held = options.hold ?? new KeyVaultHold();
	}

	/** The time by the clock deadlines are kept on, which the proxy's transport reads by default. */
	now(): number {
		return this.#clock().getTime();
	}

	/**
	 * A person's connected providers, never a secret, GitHub Copilot always among them. GitHub Copilot
	 * says whether it has Copilot access, asked with the token it was connected with, or for a GitHub
	 * sign-in `githubToken`, their own sign-in's current token. The answer may be up to half an hour
	 * old. A key or token Chopin can no longer read is `unusable`.
	 */
	async list(userId: string, githubToken?: string): Promise<AiCredentialSummary[]> {
		let records = await this.#connected(userId);
		return Promise.all(records.map(async record => {
			if (record.kind === "subscription") return this.#signInSummary(record);
			return summary(
				record,
				record.provider === "github-copilot"
					? (await this.#copilotAccess(record, await this.#connectedToken(record, githubToken)))
						.access
					: undefined,
				record.kind === "api-key" && !(await this.#secret(record)),
			);
		}));
	}

	/**
	 * A sign-in as the list says it: renewed first when its access token expired or its provider
	 * refused it, so it reads as connected only while the provider still renews it. One whose
	 * renewal the provider refused for good needs signing in again; one that couldn't be renewed now
	 * is `unchecked`.
	 */
	async #signInSummary(record: AiCredentialRecord): Promise<AiCredentialSummary> {
		if (record.rejectedAt) return summary(record);
		let renewed = await this.#signedIn(record, false);
		if (renewed === "ended") {
			return summary((await this.#record(record.userId, record.provider)) ?? record);
		}
		return summary(record, undefined, renewed === undefined, renewed === "unavailable");
	}

	/**
	 * Begins signing `userId` in to a subscription: the provider's page they open, whose answer
	 * `finishSignIn` takes. A sign-in begun again replaces the one before, which saves nothing even
	 * once its code was sent; nothing is stored, and what they connected before is untouched until the
	 * provider gives tokens.
	 */
	startSignIn(userId: string, provider: SubscriptionProvider): { url: string } {
		for (let [key, pending] of this.#signIns) {
			if (pending.begun.left(SIGN_IN_MS) > 0) continue;
			this.#signIns.delete(key);
			if (this.#attempts.get(key) === pending.attempt) this.#attempts.delete(key);
		}
		let pending = beginSignIn(provider, this.#hostId, this.#signInEndpoints);
		let key = `${userId}\n${provider}`;
		let attempt = ++this.#attempt;
		this.#attempts.set(key, attempt);
		this.#signIns.set(key, { ...pending, begun: this.#moment(), attempt });
		return { url: pending.url };
	}

	/**
	 * Finishes the sign-in `userId` began with what they pasted: checked against the sign-in before
	 * anything is sent, then exchanged for the subscription's tokens, which are stored encrypted in
	 * place of what they connected for it before. A paste that isn't the sign-in's answer keeps the
	 * sign-in to paste again; once the code is sent it is spent, and a refusal stores nothing. The
	 * tokens are saved only while this is still their latest sign-in for the provider, with no
	 * disconnect since it began, in turn with disconnects, and in storage only over the connection
	 * stored as its exchange began: one that a newer sign-in or a disconnect overtook saves nothing.
	 */
	async completeSignIn(
		userId: string,
		provider: SubscriptionProvider,
		input: string,
	): Promise<AiCredentialSummary> {
		let key = `${userId}\n${provider}`;
		let name = SUBSCRIPTION_NAMES[provider];
		let pending = this.#signIns.get(key);
		if (!pending || pending.begun.left(SIGN_IN_MS) <= 0) {
			this.#signIns.delete(key);
			throw new AiCredentialError(`This ${name} sign-in has ended. Start it again.`, 422, true);
		}
		let answer: ReturnType<typeof pastedAnswer>;
		try {
			answer = pastedAnswer(pending, input);
		} catch (err) {
			if (err instanceof SignInFailed) throw new AiCredentialError(err.message, err.status);
			throw err;
		}
		if (this.#signIns.get(key) === pending) this.#signIns.delete(key);
		let attempt = pending.attempt;
		try {
			let replaced = await this.#storage.aiCredentials.get(userId, provider);
			// Ready to keep what the provider gives before its code is spent: a seal, with every call to
			// Key Vault made now, and a custody record that stands until the sign-in is stored, or the
			// provider answers that it gave nothing.
			let sealing = await this.#sealer.prepare();
			let custody = crypto.randomUUID();
			await this.#storage.credentialForms.intend({
				attempt: custody,
				kind: "ai-sign-in",
				table: "ai_credentials",
				row: key,
				form: sealing.form,
				...this.#leaseHeld(),
			});
			let tokens: SubscriptionTokens;
			try {
				tokens = await finishSignIn(pending, answer, {
					fetch: this.#fetch,
					now: this.#clock().getTime(),
					endpoints: this.#signInEndpoints,
				});
			} catch (err) {
				// The provider answered that it took nothing; otherwise what it gave, if anything, is
				// nobody's, as its answer was lost or unusable.
				if (err instanceof SignInFailed && err.refused) this.#settleAttempt(custody);
				else this.#unknownAttempt(custody);
				if (err instanceof SignInFailed) {
					throw new AiCredentialError(err.message, err.status, true);
				}
				throw err;
			}
			// The connection it replaces, as it was read: a move since keeps its account, which the row
			// as it is when stored must verify as its own.
			let replacedIdentity = replaced && accountOf(this.#accountKey, replaced);
			let replacing = (current: AiCredentialRecord) =>
				sameBytes(current.ciphertext, replaced?.ciphertext)
				|| accountOf(this.#accountKey, current) === replacedIdentity;
			let save = async (sealed: Uint8Array) => {
				let record = withNewAccount(this.#accountKey, {
					userId,
					provider,
					kind: "subscription",
					ciphertext: sealed,
					updatedAt: this.#clock(),
				});
				let saved = await this.#serially(key, async () =>
					this.#attempts.get(key) === attempt
					&& await this.#storage.aiCredentials.signedIn(
						this.#lease(),
						record,
						replaced,
						custody,
						replacing,
					));
				return { record, saved };
			};
			let { record, saved } = await save(await sealing.seal(aad(userId, provider), { tokens }))
				.catch(async (err: unknown) => {
					// The form it was prepared under was fenced since, as an operator retires it: sealed
					// again under the form new ones are sealed under.
					if (!(err instanceof CredentialFormFenced)) throw err;
					return save(await this.#sealer.seal(aad(userId, provider), { tokens }));
				})
				.catch((err: unknown) => {
					this.#unknownAttempt(custody);
					throw err;
				});
			if (!saved) {
				// The provider's grant isn't kept, and Chopin can't revoke it: it is nobody's.
				this.#unknownAttempt(custody);
				throw new AiCredentialError(
					`This ${name} sign-in was replaced by a newer one, or ${name} was disconnected, before it finished. Start it again.`,
					409,
					true,
				);
			}
			this.#forgetReplaced(userId, provider, this.#identity(record));
			this.#told(userId);
			return summary(record);
		} finally {
			if (this.#attempts.get(key) === attempt) this.#attempts.delete(key);
		}
	}

	/**
	 * Asks Copilot again whether the person's GitHub Copilot has Copilot access, as the AI accounts
	 * page does when it opens.
	 */
	async check(userId: string, githubToken: string): Promise<AiCredentialSummary> {
		let record = await this.#storage.aiCredentials.get(userId, "github-copilot") ?? signIn(userId);
		return summary(
			record,
			(await this.#copilotAccess(record, await this.#connectedToken(record, githubToken), true))
				.access,
			record.kind === "api-key" && !(await this.#secret(record)),
		);
	}

	/**
	 * Connects `provider` for `userId`, replacing what they connected for it before. An OpenAI or
	 * Anthropic key is first checked with one request to that provider, and a GitHub Copilot token
	 * with Copilot (see `#checkCopilotToken`), and saved only when it is accepted, so a refused key
	 * never replaces one that works.
	 */
	async connect(
		userId: string,
		provider: AiProvider,
		input: ConnectAiCredential,
		githubToken?: string,
	): Promise<AiCredentialSummary> {
		let updatedAt = this.#clock();
		let record: AiCredentialRecord;
		if (isSubscriptionProvider(provider)) {
			throw new AiCredentialError(
				`Sign in to connect ${SUBSCRIPTION_NAMES[provider]}; it takes no key.`,
			);
		}
		if (input.kind === "github-sign-in") {
			if (provider !== "github-copilot") {
				throw new AiCredentialError("Only GitHub Copilot can use your GitHub sign-in.");
			}
			record = { userId, provider, kind: "github-sign-in", updatedAt };
		} else {
			let secret = input.secret.trim();
			if (!SECRET.test(secret)) {
				throw new AiCredentialError(
					"A key is 8 to 4096 printable characters, with no spaces.",
				);
			}
			await this.#checkKey(userId, provider, secret);
			record = {
				userId,
				provider,
				kind: "api-key",
				ciphertext: await this.#sealer.seal(aad(userId, provider), { secret }),
				suffix: secret.slice(-SUFFIX_LENGTH),
				updatedAt,
			};
			// Its account is its own, bound to what it is sealed in, never derived from those bytes.
			record = withNewAccount(this.#accountKey, record);
		}
		await this.#storage.aiCredentials.put(this.#lease(), record);
		this.#told(userId);
		// A token's answer is the one its check just got; a sign-in is asked afresh.
		let fresh = record.kind === "github-sign-in";
		return summary(
			record,
			provider === "github-copilot"
				? (await this.#copilotAccess(
					record,
					await this.#connectedToken(record, githubToken),
					fresh,
				))
					.access
				: undefined,
		);
	}

	async disconnect(userId: string, provider: AiProvider): Promise<boolean> {
		let key = `${userId}\n${provider}`;
		// A sign-in begun before this, its code sent or not, ends here and saves nothing; one that
		// is saving already finishes first, and what it saved is removed.
		this.#signIns.delete(key);
		this.#attempts.delete(key);
		let removed = await this.#serially(
			key,
			() => this.#storage.aiCredentials.delete(this.#lease(), userId, provider),
		);
		this.#forgetReplaced(userId, provider);
		if (removed) this.#told(userId);
		return removed;
	}

	/**
	 * Calls `listener` with the person's id once what a launch for them may be given changed: they
	 * connected, replaced or removed a provider, their provider refused a key of theirs as invalid, or
	 * Copilot's answer about their Copilot access changed. So a launch that lasts can be prepared
	 * again with what they have now. Returns how to stop.
	 */
	onChanged(listener: (userId: string) => void): () => void {
		this.#changed.add(listener);
		return () => this.#changed.delete(listener);
	}

	/**
	 * Calls `listener` with a link's catalog launch, and the person it is for, each time a request on
	 * it is refused because the person's connection of a provider is no longer the one its grant
	 * named (`account-changed`): a change the link may not have heard of. Returns how to stop.
	 */
	onStaleCatalog(listener: (launch: { launchId: string; userId: string }) => void): () => void {
		this.#stale.add(listener);
		return () => this.#stale.delete(listener);
	}

	#told(userId: string): void {
		for (let listener of this.#changed) {
			try {
				listener(userId);
			} catch (err) {
				console.error("chopin: a change of AI credentials could not be told -", err);
			}
		}
	}

	/**
	 * Asks the provider, once, to list its models with `secret`, and throws unless it answers: a
	 * refusal (401 or 403) says the key is wrong, anything else that the key couldn't be checked.
	 */
	async #checkKey(userId: string, provider: AiProvider, secret: string): Promise<void> {
		if (provider === "github-copilot") return this.#checkCopilotToken(userId, secret);
		let name = CHECKED[provider];
		if (!name) return;
		let headers: Record<string, string> = provider === "anthropic"
			? { "x-api-key": secret, "anthropic-version": "2023-06-01" }
			: { authorization: `Bearer ${secret}` };
		let status: number | undefined;
		try {
			let answer = await this.#fetch(
				`${this.#upstreams[provider] ?? AI_UPSTREAMS[provider]}/v1/models`,
				{ headers, redirect: "manual", signal: AbortSignal.timeout(10_000) },
			);
			status = answer.status;
			await answer.body?.cancel();
		} catch {
			status = undefined;
		}
		if (status !== undefined && status >= 200 && status < 300) return;
		if (status === 401 || status === 403) {
			throw new AiCredentialError(`${name} refused this key. Check it and try again.`);
		}
		throw new AiCredentialError(
			`Chopin couldn't check this key with ${name} now. Try again in a moment.`,
			502,
		);
	}

	/**
	 * Asks Copilot about a GitHub Copilot token before it is saved, as a launch would: a token Copilot's
	 * model API takes is accepted, and so is one whose account Copilot says can't use Copilot, which the
	 * AI accounts page then says. One Copilot refuses to authenticate is refused (422), and one that
	 * couldn't be asked (502) is not saved either, so neither replaces the sign-in or a token that
	 * works. The answer is recorded for the token's account, as any is.
	 */
	async #checkCopilotToken(userId: string, secret: string): Promise<void> {
		let account = copilotAccount({ kind: "api-key", userId }, secret);
		this.#answersFor(account, userId);
		try {
			await this.#copilotAnswer(account, secret, true);
		} catch (err) {
			if (err instanceof CopilotTokenRefused) {
				throw new AiCredentialError(
					"GitHub Copilot refused this token. Check it and try again.",
				);
			}
			throw new AiCredentialError(
				"Chopin couldn't check this token with GitHub Copilot now. Try again in a moment.",
				502,
			);
		}
	}

	/**
	 * Placeholders for one launch, one per provider its person can use now, stored before they are
	 * returned, each naming the connection it stands for (`account`, see `accountId`). GitHub Copilot
	 * is given only when Copilot's answer about the person's GitHub token, held until it lapses (see
	 * `#copilotAnswer`), says the account has access; otherwise it is
	 * `withheld`, with the reason. A launch asks Copilot again only once that answer lapsed, or when it
	 * is prepared again. A launch on a
	 * document is prepared in the archive generation the document is open in when it begins, and its
	 * placeholders are stored only while the document is still open in it. Once they are stored,
	 * the person's credentials are read a final time, and the grants are published (none included)
	 * in the same step as the last check, with nothing awaited between, only while all of it holds:
	 * that read found the very credentials the launch was prepared with, none was connected,
	 * replaced or removed since it began, Copilot has given no answer of the other kind about the
	 * same account since the launch asked (a check as the AI accounts page opens, another
	 * launch or a proxied request; answers are ordered by when they completed), its machine is not
	 * revoked, its document is open in the same generation, and, on one clock reading, neither the
	 * launch's deadline nor that of what Copilot takes for the token it is given Copilot for has come.
	 * The machine and the document are read again when a cutoff completed while the final
	 * reads were made, so an archive or a revocation after their read and before the credentials' is
	 * in the decision. A launch past its deadline, or whose machine was revoked or document archived
	 * meanwhile (restored or not), takes its placeholders back and is given nothing; any other
	 * change, Copilot's answer lapsing while the placeholders were stored among them, takes them
	 * back and prepares the launch afresh, keys and all, asking Copilot again, at most
	 * `LAUNCH_ATTEMPTS` times, and then throws a retryable `AiCredentialError` (503) rather than
	 * give nothing. So no grant is returned for a credential that changed before it was, nor
	 * without one that was added, nor Copilot on an answer that lapsed before it was. With no grants
	 * nothing is stored, and the caller starts no runner.
	 */
	async launch(input: AiLaunch, steps?: LaunchSteps): Promise<AiLaunchGrants> {
		// Handed out as of now on the database's clock, which signing the person out everywhere is
		// stamped on, read before anything of theirs is: one signed out from here on refuses it.
		let startedAt = this.#storage.now ? await this.#storage.now() : this.#clock();
		// And their sign-out generation, read before their sign-in or accounts are: once it has grown,
		// the launch is refused whatever any clock says.
		let signedOut = await signOutGeneration(this.#storage, input.userId);
		// Nothing new is launched on the word of a person GitHub refused, or whose refusal waits for
		// GitHub's answer (`GitHubRefusalStore.pend`); launches handed out before go on. Asked first,
		// so nothing is prepared, and again once the launch is stored, right before it is handed out.
		let refused = await this.#githubRefusal(input.userId);
		if (refused) throw refused;
		let mark = performance.now();
		/** Adds the time since the last mark to `step`, when the launch's steps are timed. */
		let took = (step: "document" | "stored" | "checked") => {
			let now = performance.now();
			if (steps) steps[step] += now - mark;
			mark = now;
		};
		let launchId = crypto.randomUUID();
		let launchToken = LAUNCH_PREFIX + randomBytes(32).toString("base64url");
		let launchDigest = digest(launchToken);
		let withheld: AiWithheld[] = [];
		let cancelled = () => ({ launchId, launchToken, grants: [], withheld, ended: true as const });
		let generation = input.channelId === undefined
			? undefined
			: await this.#storage.aiPlaceholders.generation(input.channelId);
		took("document");
		if (input.channelId !== undefined && generation === undefined) return cancelled();
		for (let attempt = 0; attempt < LAUNCH_ATTEMPTS; attempt++) {
			if (steps) steps.attempts++;
			let admitted = await this.#admitted(input, true, attempt > 0, steps);
			mark = performance.now();
			withheld = admitted.withheld;
			let grants: AiLaunchGrant[] = admitted.usable.map(record => ({
				provider: record.provider,
				baseUrl: aiBaseUrl(this.#origin, record.provider),
				placeholder: record.provider === "claude"
					? PLACEHOLDER_PREFIX + CLAUDE_TOKEN_MARK + randomBytes(22).toString("base64url")
					: PLACEHOLDER_PREFIX + randomBytes(32).toString("base64url"),
				keyVariable: AI_KEY_VARIABLES[record.provider],
				account: accountOf(this.#accountKey, record),
			}));
			let rows = this.#rows(
				launchId,
				launchDigest,
				input,
				generation,
				grants,
				startedAt,
				signedOut,
			);
			if (grants.length && !await this.#storage.aiPlaceholders.put(rows)) return cancelled();
			took("stored");
			let version = this.#storage.aiCredentials.version(input.userId);
			let cutoffs = this.#storage.aiPlaceholders.cutoffs();
			let [current, open] = await Promise.all([
				this.#connected(input.userId),
				this.#prepared(input, generation, rows),
			]);
			// An archive, a revocation or the end of the machine's launches that completed after the
			// document, machine and stored grants were read, while the accounts still were, moved the
			// count: they are read again, so the grants are never published on a read it outdated.
			for (
				let read = 1;
				open && read < HANDOFF_ATTEMPTS && this.#storage.aiPlaceholders.cutoffs() !== cutoffs;
				read++
			) {
				cutoffs = this.#storage.aiPlaceholders.cutoffs();
				open = await this.#prepared(input, generation, rows);
			}
			// Read after the launch is stored: a refusal recorded before then stops it here; one
			// recorded after this read finds a launch handed out before it.
			let refused = await this.#githubRefusal(input.userId);
			if (refused) {
				if (grants.length) {
					await this.#storage.aiPlaceholders.deleteLaunch(this.#lease(), launchId);
				}
				throw refused;
			}
			took("checked");
			let held = this.#storage.aiCredentials.version(input.userId) === version
				&& this.#storage.aiPlaceholders.cutoffs() === cutoffs
				&& sameSet(this.#accountKey, admitted.connected, current)
				&& !this.#contradicted(admitted.copilot);
			// The launch's deadline and that of what Copilot takes for its token, on one reading.
			let now = this.#clock();
			let due = now >= input.expiresAt;
			let lapsed = now.getTime() >= (admitted.copilot?.expiresAt ?? Infinity);
			if (held && open && !due && !lapsed) {
				if (grants.length) this.#handedOut(launchId);
				return { launchId, launchToken, grants, withheld };
			}
			if (grants.length) await this.#storage.aiPlaceholders.deleteLaunch(this.#lease(), launchId);
			if (due || !open) return cancelled();
		}
		// Never a launch given nothing for want of a stable read while a verified key is there.
		throw new AiCredentialError(
			"Your AI accounts kept changing while this launch was prepared. Start it again.",
			503,
		);
	}

	/**
	 * Why no launch is made on `userId`'s word now: GitHub refused them, or their refusal waits for
	 * GitHub's answer. Undefined while neither holds.
	 */
	async #githubRefusal(userId: string): Promise<AiCredentialError | undefined> {
		let refusal = await this.#storage.githubRefusals.status(userId);
		if (refusal.refusedAt) {
			return new AiCredentialError(
				"GitHub refused this person's authorization of Chopin. They sign in to Chopin again to go on.",
				403,
			);
		}
		if (refusal.pending) {
			return new AiCredentialError(
				"GitHub hasn't confirmed this person's sign-in yet, and Chopin asks it again within minutes. Try again then, or sign in to Chopin again.",
				503,
			);
		}
		return undefined;
	}

	/**
	 * What a launch for `userId` would be given now, without preparing one: nothing is stored. The
	 * providers they can use, and those they connected that a launch would not be given, with why.
	 * With `machineId`, as a launch on that paired machine would be: Copilot is asked about with the
	 * machine's own GitHub token where it is theirs, so its answer is held for that machine's launches.
	 * Copilot's answer about access may be up to half an hour old, as the list's is. A read during
	 * which their credentials change, or Copilot says otherwise about their account, is read
	 * again, at most `LAUNCH_ATTEMPTS` times, and then it throws the retryable `AiCredentialError`
	 * (503) `launch` throws, rather than say they have nothing.
	 */
	async available(userId: string, machineId?: string): Promise<AiAvailable> {
		for (let attempt = 0; attempt < LAUNCH_ATTEMPTS; attempt++) {
			let version = this.#storage.aiCredentials.version(userId);
			let admitted = await this.#admitted({ userId, ...(machineId ? { machineId } : {}) }, false);
			if (
				this.#storage.aiCredentials.version(userId) === version
				&& !this.#contradicted(admitted.copilot)
			) {
				return {
					providers: admitted.usable.map(record => record.provider),
					withheld: admitted.withheld,
				};
			}
		}
		throw new AiCredentialError(
			"Your AI accounts kept changing while Chopin read them. Try again.",
			503,
		);
	}

	/**
	 * What a person's model list is computed from, never a credential: the providers a launch for
	 * them would be given now, read as `available` reads them, and Copilot's own model list for their
	 * account: the list Copilot answered with when it was last asked about their sign-in or connected
	 * token (asked if no answer is held), as the proxy's requests take it. The list is left out where
	 * it can't be read now; a read during which their credentials kept changing throws as `available`
	 * does.
	 */
	async modelSources(userId: string): Promise<AiAvailable & { copilot?: CopilotModelList }> {
		let available = await this.available(userId);
		if (!available.providers.includes("github-copilot")) return available;
		let record = await this.#record(userId, "github-copilot");
		let token = record && await this.#launchToken(record, { userId });
		if (!record || !token) return available;
		let list = await this.#copilotToken(record, token)
			.then(copilot => copilot && this.#copilotModels(copilot))
			.catch((): undefined => undefined);
		return list ? { ...available, copilot: list } : available;
	}

	/**
	 * Whether a launch can still be given what it was prepared with: its machine still may hold it
	 * (`machineMay`: not revoked, and a pool machine still its document's runner) under the token it
	 * was asked with, its document is open in the archive generation the launch began in, so a
	 * document archived meanwhile, and restored or not, cancels it, and every grant it stored is
	 * still there, so one whose grants went with the machine's (one ended without being revoked, as
	 * a spent pool machine is) is never handed out without them.
	 */
	async #prepared(
		input: AiLaunch,
		generation: number | undefined,
		rows: readonly AiPlaceholder[],
	): Promise<boolean> {
		let now = this.#clock();
		let [machine, open, stored] = await Promise.all([
			input.machineId ? this.#storage.machines.get(input.machineId) : undefined,
			input.channelId ? this.#storage.aiPlaceholders.generation(input.channelId) : undefined,
			Promise.all(rows.map(row => this.#storage.aiPlaceholders.find(row.digest, now))),
		]);
		if (
			input.machineId
			&& (!machine || !sameToken(machine, input.machineTokenHash)
				|| !await this.#machineMay(machine, "ai-launch", input.channelId, input.userId))
		) return false;
		if (stored.some(row => !row)) return false;
		return open === generation;
	}

	/**
	 * The person's connected providers (`connected`), those a launch can be given now, and those it
	 * can't, with why. `copilot` is what Copilot answered about access, held until it lapses unless
	 * `copilotFresh`; a sign-in is renewed first when `fresh`.
	 * A key is given only when it decrypts and its provider hasn't refused it as invalid.
	 */
	async #admitted(
		input: Pick<AiLaunch, "userId" | "machineId">,
		fresh: boolean,
		copilotFresh = fresh,
		steps?: LaunchSteps,
	) {
		let started = performance.now();
		let signIn = 0;
		let asking = 0;
		let copilot: CopilotAnswer | undefined;
		let connected = await this.#connected(input.userId);
		let usable: AiCredentialRecord[] = [];
		let withheld: AiWithheld[] = [];
		for (let record of connected) {
			if (record.provider === "github-copilot") {
				let reading = performance.now();
				let token = await this.#launchToken(record, input);
				signIn += performance.now() - reading;
				if (!token) {
					withheld.push({
						provider: record.provider,
						reason: record.kind === "github-sign-in" ? "sign-in-unavailable" : "not-connected",
					});
					continue;
				}
				reading = performance.now();
				copilot = await this.#copilotAccess(record, token, copilotFresh);
				asking += performance.now() - reading;
				if (steps && copilot.asked) steps.copilotAsked = true;
				if (copilot.access !== "access") {
					withheld.push({
						provider: record.provider,
						reason: copilot.access === "none" ? "no-copilot-access" : "copilot-unavailable",
					});
					continue;
				}
			} else if (record.kind === "subscription") {
				let renewed = record.rejectedAt
					? "ended"
					: fresh
					? await this.#signedIn(record, false)
					: await this.#tokens(record);
				if (renewed === "unavailable") {
					withheld.push({ provider: record.provider, reason: "renew-unavailable" });
					continue;
				}
				if (!renewed || renewed === "ended") {
					withheld.push({ provider: record.provider, reason: "key-unusable" });
					continue;
				}
			} else if (record.rejectedAt || !await this.#secret(record)) {
				withheld.push({ provider: record.provider, reason: "key-unusable" });
				continue;
			}
			usable.push(record);
		}
		if (steps) {
			steps.signIn += signIn;
			steps.copilot += asking;
			steps.accounts += performance.now() - started - signIn - asking;
		}
		return { connected, usable, withheld, copilot };
	}

	/**
	 * Whether Copilot has said otherwise about the same account since `answer` was asked: an
	 * answer of the other kind completed after the question was put, whichever was asked first, and,
	 * for a question Copilot couldn't answer, any answer at all.
	 */
	#contradicted(answer: CopilotAnswer | undefined): boolean {
		let latest = answer?.account === undefined ? undefined : this.#answers.get(answer.account);
		if (!answer || !latest) return false;
		let other = answer.access === "access"
			? latest.none
			: answer.access === "none"
			? latest.access
			: Math.max(latest.access, latest.none);
		return other > answer.since;
	}

	#rows(
		launchId: string,
		launchDigest: Uint8Array,
		input: AiLaunch,
		generation: number | undefined,
		grants: AiLaunchGrant[],
		startedAt: Date,
		signOutGeneration: number,
	): AiPlaceholder[] {
		return grants.map(grant => ({
			digest: digest(grant.placeholder),
			launchId,
			launchDigest,
			userId: input.userId,
			provider: grant.provider,
			...(input.machineId ? { machineId: input.machineId } : {}),
			...(input.machineId && input.machineTokenHash
				? { machineTokenHash: input.machineTokenHash }
				: {}),
			...(input.channelId ? { channelId: input.channelId, generation } : {}),
			...(input.owner ? { owner: input.owner } : {}),
			account: grant.account,
			expiresAt: input.expiresAt,
			createdAt: startedAt,
			signOutGeneration,
		}));
	}

	/** Remembers a launch was just handed out, for its owner to take up; forgets old ones. */
	#handedOut(launchId: string): void {
		let now = this.#clock().getTime();
		for (let [id, at] of this.#handed) if (now - at >= HANDED_MS) this.#handed.delete(id);
		this.#handed.set(launchId, now);
	}

	/**
	 * Records that the provider answered a request sent with `record`, the key as it was read, and
	 * `secret`, what was sent for it, that the key is invalid: no launch is given that key again, and
	 * the list says it needs connecting again. A key replaced or removed since keeps nothing of it.
	 * Its person's launches that last are told, once, as when they remove it; a refusal of a key
	 * already marked, or replaced, tells no one. A sign-in's access token the provider refused is
	 * renewed before that token would be sent again, and the sign-in needs signing in again only once
	 * the provider refuses to renew it.
	 */
	async rejected(record: AiCredentialRecord, secret: string): Promise<void> {
		if (record.kind === "subscription") {
			let identity = this.#identity(record);
			await this.#serially(identity, () => this.#due(record, identity, secret));
			return;
		}
		if (record.kind !== "api-key") return;
		if (await this.#storage.aiCredentials.rejected(record, this.#clock())) {
			this.#told(record.userId);
		}
	}

	/**
	 * Ends a launch: from the moment it is asked, this process admits nothing more for it, before
	 * storage has the end, and its placeholders stop working everywhere once storage has it. An end
	 * storage refuses is tried again, on a backoff and with each sweep, and nothing is admitted for
	 * the launch meanwhile.
	 */
	async end(launchId: string): Promise<void> {
		this.#ending.add(launchId);
		this.endedLaunches.ended(launchId);
		try {
			await this.#storage.aiPlaceholders.deleteLaunch(this.#lease(), launchId);
		} catch (err) {
			this.#endLater(launchId, err);
			throw err;
		}
		this.#ended(launchId);
	}

	/**
	 * Ends the launch `launchToken` is the credential of, for the machine it was handed out on;
	 * false when no live launch of that machine has it. Read from storage, so any process ends it,
	 * and from the moment it is found this process admits nothing more for it.
	 */
	async endHeld(launchToken: string, machineId: string): Promise<boolean> {
		let found = await this.#storage.aiPlaceholders.findLaunch(digest(launchToken), this.#clock());
		if (!found || found.machineId !== machineId) return false;
		this.#ending.add(found.launchId);
		this.endedLaunches.ended(found.launchId);
		let removed: number;
		try {
			removed = await this.#storage.aiPlaceholders.deleteHeldLaunch(
				this.#lease(),
				digest(launchToken),
				machineId,
			);
		} catch (err) {
			this.#endLater(found.launchId, err);
			throw err;
		}
		this.#ended(found.launchId);
		return removed > 0;
	}

	/** Storage has a launch's end: what it says from now on is enough. */
	#ended(launchId: string): void {
		this.#ending.delete(launchId);
		this.#unended.delete(launchId);
	}

	/** Storage refused a launch's end: it stays ended here, and is ended again soon. */
	#endLater(launchId: string, error: unknown): void {
		if (error instanceof WriterLeaseLost) {
			this.#unended.delete(launchId);
			return;
		}
		let delay = Math.min((this.#unended.get(launchId) ?? END_RETRY_MS / 2) * 2, END_RETRY_MAX_MS);
		this.#unended.set(launchId, delay);
		if (this.#retrying) return;
		this.#retrying = setTimeout(() => {
			this.#retrying = undefined;
			void this.#endAgain();
		}, Math.min(...this.#unended.values()));
		this.#retrying.unref?.();
	}

	/** Ends again each launch whose end storage refused. */
	async #endAgain(): Promise<void> {
		await Promise.all(
			[...this.#unended.keys()].map(launchId =>
				this.end(launchId).catch(err => {
					if (!(err instanceof WriterLeaseLost)) {
						console.error("chopin: could not end an AI launch, and will try again -", err);
					}
				})
			),
		);
	}

	/**
	 * Whether `launchToken` is the credential of a live launch: `live` while it is, `ended` once it
	 * ended, however that was (an end, an archive, a revocation, its deadline, its run or session
	 * ending), which a launch's runner reads, with its own credential, when the proxy refuses its
	 * agent, to tell an ended launch from a stand-in its agent got wrong. A credential no launch has
	 * reads as ended: only a launch's runner holds one. A model relay token minted for the launch
	 * (`#launchNamed`) reads as its credential does. `restarting` from a process that no longer holds
	 * the writer lease, which can't tell.
	 */
	async launchStatus(launchToken: string): Promise<"live" | "ended" | "restarting"> {
		let named = this.#launchNamed(launchToken);
		if (!named) return "ended";
		let found = await this.#storage.aiPlaceholders.findLaunch(named.digest, this.#clock());
		if (!found || !bound(found, named.claims) || this.#ending.has(found.launchId)) return "ended";
		let live = await this.#launchLive(found);
		if (!this.#writer()) return "restarting";
		return live && !this.#ending.has(found.launchId) ? "live" : "ended";
	}

	/**
	 * The launch whose own credential is `launchToken`, while it is live on `machine`, under the
	 * machine token that machine holds now and for a document: what a model relay token minted for
	 * it names, its expiry the launch's own. Undefined otherwise, and from a process that no longer
	 * holds the writer lease, which can't tell.
	 */
	async heldLaunch(
		launchToken: string,
		machine: StoredMachine,
	): Promise<Omit<AiLaunchClaims, "machineToken"> | undefined> {
		if (!launchToken.startsWith(LAUNCH_PREFIX)) return undefined;
		let found = await this.#storage.aiPlaceholders.findLaunch(digest(launchToken), this.#clock());
		if (
			!found || found.machineId !== machine.id || !found.channelId || !found.machineTokenHash
			|| !sameToken(machine, found.machineTokenHash) || this.#ending.has(found.launchId)
		) return undefined;
		let live = await this.#launchLive(found);
		if (!live || !this.#writer() || this.#ending.has(found.launchId)) return undefined;
		return {
			machineId: machine.id,
			documentId: found.channelId,
			launch: Buffer.from(found.launchDigest).toString("base64url"),
			userId: found.userId,
			expiresAt: found.expiresAt.getTime(),
		};
	}

	/** The id a launch's grants name `userId` by, to a client that tells people apart (`personId`). */
	personId(userId: string): string {
		return personId(this.#accountKey, userId);
	}

	/**
	 * The person and Planner session whose live launch `launchToken` is the credential of: whose
	 * call a request carrying it is, made in that session's work (the `/mcp` calls of a Planner's
	 * tools, `x-chopin-launch`). Undefined once the launch ended, however that was, for a credential
	 * of no session's launch (a run's, or a link's catalog launch), and from a process that no longer
	 * holds the writer lease, which can't tell.
	 */
	async sessionLaunch(launchToken: string): Promise<SessionLaunch | undefined> {
		if (!launchToken.startsWith(LAUNCH_PREFIX)) return undefined;
		let found = await this.#storage.aiPlaceholders.findLaunch(digest(launchToken), this.#clock());
		let sessionId = found?.owner?.startsWith("session:") ? found.owner.slice(8) : undefined;
		if (!found || !sessionId || this.#ending.has(found.launchId)) return undefined;
		let live = await this.#launchLive(found);
		if (!live || !this.#writer() || this.#ending.has(found.launchId)) return undefined;
		return {
			launchId: found.launchId,
			expiresAt: found.expiresAt.getTime(),
			userId: found.userId,
			sessionId,
			...(found.machineId ? { machineId: found.machineId } : {}),
			...(found.channelId ? { channelId: found.channelId } : {}),
		};
	}

	/**
	 * Ends each launch nothing owns now (its run ended, its session gone), whichever process handed
	 * it out and whether or not an end was asked for it: what the writer lease's holder does as it
	 * starts and with each sweep. A launch handed out moments ago is left to its owner to take up.
	 * Returns how many it ended.
	 */
	async retire(): Promise<number> {
		await this.#endAgain();
		let now = this.#clock();
		let owned = await this.#storage.aiPlaceholders.owned(now);
		let ended = 0;
		for (let launch of owned) {
			let handed = this.#handed.get(launch.launchId);
			if (handed !== undefined && now.getTime() - handed < HANDED_MS) continue;
			if (this.#ending.has(launch.launchId) || await this.#ownerLive(launch)) continue;
			try {
				await this.end(launch.launchId);
				ended++;
			} catch (err) {
				console.error("chopin: could not end an AI launch nothing owns -", err);
			}
		}
		return ended;
	}

	/**
	 * Ends every launch `owner` holds (`run:<id>`, of any attempt of the run: `runOwner`) that was
	 * handed out on `machineId`, as a run taken from that machine does before it may start anywhere
	 * again: the same run's launch on the machine it went to since is left alone. Rejects when
	 * storage can't end one now, which this process admits nothing more for meanwhile. Returns how
	 * many it ended.
	 */
	async endOwnedBy(owner: string, machineId: string): Promise<number> {
		let run = ownedRun(owner)?.runId;
		let owns = (other: string | undefined) =>
			run === undefined ? other === owner : ownedRun(other)?.runId === run;
		let owned = await this.#storage.aiPlaceholders.owned(this.#clock());
		let ending = owned.filter(launch => owns(launch.owner) && launch.machineId === machineId);
		let ended = await Promise.allSettled(ending.map(launch => this.end(launch.launchId)));
		let refused = ended.find(result => result.status === "rejected");
		if (refused) throw refused.reason;
		return ending.length;
	}

	/** Ends every launch on a machine, as revoking it does. */
	async machineEnded(machineId: string): Promise<void> {
		await this.#storage.aiPlaceholders.deleteForMachine(this.#lease(), machineId);
	}

	/** Ends every launch on a machine asked for with a token other than `tokenHash`, its own now. */
	async machineTokenReplaced(machineId: string, tokenHash: Uint8Array): Promise<void> {
		await this.#storage.aiPlaceholders.deleteReplaced(this.#lease(), machineId, tokenHash);
	}

	/**
	 * Has Key Vault unwrap the data keys of `people`'s stored AI keys and sign-ins, without opening
	 * any (`warmAll`), as `Sessions.warm` does for their logins: a process about to take over then
	 * asks Key Vault less. Reads people only until it has as many as are kept, and starts nothing
	 * more once `stop` says so.
	 */
	async warm(people: Iterable<string>, stop?: () => boolean): Promise<void> {
		let sealed: Uint8Array[] = [];
		for (let userId of people) {
			if (sealed.length >= UNWRAPPED_KEPT || stop?.()) break;
			for (let record of await this.#storage.aiCredentials.list(userId).catch(() => [])) {
				for (let value of [record.ciphertext, record.tokens]) if (value) sealed.push(value);
			}
		}
		await warmAll(this.#sealer, sealed, stop);
	}

	/**
	 * Removes the placeholders that expired, and the answers about Copilot access storage kept that
	 * lapsed a day ago, which no longer stand while Copilot can't be asked. Returns how many
	 * placeholders went.
	 */
	async sweep(): Promise<number> {
		let now = this.#clock();
		await this.#storage.copilotAnswers.deleteExpired(new Date(now.getTime() - KEPT_AFTER_MS))
			.catch(err => console.warn("[ai] couldn't remove Copilot's old answers", err));
		return this.#storage.aiPlaceholders.deleteExpired(now);
	}

	/**
	 * Copilot refused a request the proxy sent with `secret`, a GitHub token itself, with `status` (see
	 * `copilotRefusal`): the token may be revoked, or its account's seat gone. What Copilot answered
	 * about that token is dropped once it is a minute old, so the next launch or request that needs it
	 * asks Copilot again, and an answer that changed tells its people's launches; Copilot is never
	 * asked before each request. A 401, Copilot refusing to authenticate the token, also leaves no
	 * access standing for it, here or in storage, should Copilot then fail to answer; a 403 leaves
	 * that to Copilot's answer about the account.
	 */
	copilotRefused(secret: string, status: number): void {
		let token = ` ${Buffer.from(digest(secret)).toString("hex")}`;
		let now = this.#clock().getTime();
		for (let [key, entry] of this.#copilotTokens) {
			if (!key.endsWith(token) || entry.answered.left(RECHECK_AFTER_MS - entry.aged) > 0) continue;
			this.#withdraw(key, entry);
			if (status === 401) this.#unauthenticated(key, now, ++this.#asks);
		}
	}

	/**
	 * Copilot refused to authenticate the token `key` is for, on question `asked`: no access stands
	 * for it, held, standing or in storage, nor any of its account's other tokens' (see `#failed`),
	 * until Copilot takes it on a later question. A refusal on a question older than the one whose
	 * access stands is outdated, and changes nothing: returns false then.
	 */
	#unauthenticated(key: string, now: number, asked: number): boolean {
		if ((this.#standing.get(key)?.asked ?? -1) > asked) return false;
		this.#standing.delete(key);
		this.#refused.set(key, { at: now, asked });
		this.#unkeep(key);
		// Nor does access held for it, from an older question or standing in for a failed one.
		let held = this.#copilotTokens.get(key);
		if (held?.access === "access" && (held.failed || held.asked < asked)) this.#withdraw(key, held);
		return true;
	}

	/**
	 * Stops using what `entry` holds for `key`: the next question asks Copilot again, unless Copilot
	 * named a time to ask again, which still binds: until then the entry is a question it couldn't
	 * answer, with nothing standing in.
	 */
	#withdraw(key: string, entry: HeldAnswer): void {
		if (!entry.said) {
			this.#copilotTokens.delete(key);
			return;
		}
		let failure = Promise.reject(new CopilotUnavailable("Copilot asked to be asked again later"));
		failure.catch(() => {});
		entry.answer = failure;
		entry.access = undefined;
	}

	/**
	 * Calls `serve` for what a launch's runner reads for itself and is sent no credential for (the
	 * model catalog). The request must carry one of that launch's placeholders, of any provider, and
	 * the launch's own credential, and the launch must be live: unexpired, on a machine not revoked
	 * and a document not archived. The last check is made in the same step as `serve` is called,
	 * with nothing awaited between, and is read again when a cutoff completed while it was read, so
	 * a launch that ended before `serve` is never served. Nothing is served once this process no
	 * longer holds the writer lease (`restarting`), as nothing is sent: its successor's cutoffs are
	 * not counted here.
	 */
	async forLaunch<T>(
		placeholder: string | undefined,
		launchToken: string | undefined,
		serve: () => T,
	): Promise<T | { refused: AiRefusal }> {
		if (!placeholder) return { refused: "no-placeholder" };
		if (!launchToken) return { refused: "no-launch" };
		if (!PLACEHOLDER.test(placeholder)) return { refused: "unknown-placeholder" };
		for (let attempt = 0; attempt < HANDOFF_ATTEMPTS; attempt++) {
			let cutoffs = this.#storage.aiPlaceholders.cutoffs();
			let found = await this.#storage.aiPlaceholders.find(digest(placeholder), this.#clock());
			if (!found) return { refused: "unknown-placeholder" };
			let proof = this.#proof(launchToken, found);
			if (!proof) return { refused: "other-launch" };
			if (!await this.#launchLive(found)) return { refused: "launch-ended" };
			if (this.#storage.aiPlaceholders.cutoffs() !== cutoffs) continue;
			if (!this.#writer()) return { refused: "restarting" };
			if (this.#ending.has(found.launchId) || this.#clock().getTime() >= proof.until) {
				return { refused: "launch-ended" };
			}
			return serve();
		}
		return { refused: "busy" };
	}

	/**
	 * The real credential `placeholder` stands for on `provider`'s route, or why there is none. The
	 * request must come from the launch the placeholder was given to, proved by `launchToken`, the
	 * launch's own credential that its runner holds and its agent never sees, so a placeholder copied
	 * into another launch, the same person's or anyone else's, reaches nothing; this is checked
	 * before any credential is read. The launch must be live, for that provider, on a machine not
	 * revoked and a document not archived, and its person must still have the provider connected.
	 * For GitHub Copilot it is what Copilot's model API takes for the person's GitHub token, the token
	 * itself, while Copilot's answer about it is held. A catalog-only launch (`catalogOnly`) is refused
	 * every request but a model list (`listing`), before any credential is read, and a model list of a
	 * connection other than the one its grant named (`account-changed`).
	 */
	async authorize(
		placeholder: string | undefined,
		provider: AiProvider,
		launchToken: string | undefined,
		listing = false,
	): Promise<AiAuthorized | { refused: AiRefusal }> {
		if (!placeholder) return { refused: "no-placeholder" };
		if (!launchToken) return { refused: "no-launch" };
		if (!PLACEHOLDER.test(placeholder)) return { refused: "unknown-placeholder" };
		let found = await this.#storage.aiPlaceholders.find(digest(placeholder), this.#clock());
		if (!found) return { refused: "unknown-placeholder" };
		if (found.provider !== provider) return { refused: "other-provider" };
		let proof = this.#proof(launchToken, found);
		if (!proof) return { refused: "other-launch" };
		if (this.#ending.has(found.launchId) || !await this.#launchLive(found)) {
			return { refused: "launch-ended" };
		}
		if (catalogOnly(found.owner) && !listing) return { refused: "catalog-only" };
		let authorized = await this.#credential(found);
		if ("refused" in authorized || proof.until === found.expiresAt.getTime()) return authorized;
		return { ...authorized, proofExpiresAt: proof.until };
	}

	/**
	 * Sends a request with what the proxy may send now, decided at the final handoff once the
	 * request's body is read. A Copilot token that expired meanwhile is renewed first. Then the
	 * launch, its machine, its document and the person's credential are read again together, and
	 * `prepare` builds the whole request for that credential and returns its admission to the
	 * transport. Last, with nothing awaited between this check and that admission: when a cutoff (a
	 * launch ended, a machine revoked, a document archived, a credential connected or removed)
	 * completed while they were read, they are read again; the launch must not have reached its
	 * deadline; and a Copilot token whose deadline came meanwhile is renewed and the request
	 * prepared again. The admission hands both deadlines to the transport, which checks them on the
	 * clock reading it takes the send at: a launch past its deadline then is refused, and a token
	 * past its own is renewed and the whole check made again. The credential's last use is recorded
	 * at that reading, for the very credential sent. Nothing is sent once `signal` is aborted, as a
	 * drain abandoning the request does (`cancelled`), nor once this process no longer holds the
	 * writer lease (`restarting`), since a cutoff its successor commits is not counted here. So a
	 * request is refused when its launch ended or expired, its machine was revoked or its document
	 * archived (`launch-ended`), when its person disconnected the provider (`not-connected`), or
	 * when the credential it was admitted with, or the one a renewed Copilot token came from, was
	 * replaced, or removed and connected again (`credential-changed`), whenever that completed
	 * before the send, and never carries an expired Copilot token or another account's. A link's
	 * catalog launch is refused once the person's connection of the provider is no longer the one its
	 * grant named (`account-changed`). A sign-in's request is sent only with the pair the sign-in has
	 * at that last check, which is read with the
	 * rest and must be the very pair the request was prepared with, its expiry checked on the same
	 * clock reading as the launch's deadline: one the provider refused since, or that was renewed
	 * since, is read again and renewed first, and one whose renewal the provider refused for good
	 * refuses the request (`sign-in-ended`). Cutoffs
	 * that keep completing while it reads refuse it as `busy`.
	 */
	async handoff<T>(
		authorized: AiAuthorized,
		prepare: (authorized: AiAuthorized) => (deadlines: AiDeadlines) => AiAdmitted<T>,
		signal?: AbortSignal,
	): Promise<T | { refused: AiRefusal }> {
		let current = authorized;
		let renew = false;
		/** A sign-in's pair is not the one `current` was prepared with: it is taken again. */
		let reread = false;
		for (let attempt = 0; attempt < HANDOFF_ATTEMPTS; attempt++) {
			if (renew || reread || expired(current, this.#clock())) {
				let renewed = await this.#credential(current.placeholder, renew);
				if ("refused" in renewed) return renewed;
				current = renewed;
				renew = reread = false;
			}
			let placeholder = current.placeholder;
			let cutoffs = this.#storage.aiPlaceholders.cutoffs();
			let pairs = this.#pairs;
			let [found, live, record] = await Promise.all([
				this.#storage.aiPlaceholders.find(placeholder.digest, this.#clock()),
				this.#launchLive(placeholder),
				this.#record(placeholder.userId, placeholder.provider),
			]);
			if (!found || found.launchId !== placeholder.launchId || !live) {
				return { refused: "launch-ended" };
			}
			if (!record) return { refused: "not-connected" };
			if (this.#otherAccount(found, record)) return this.#accountChanged(found);
			// The credential that gave a renewed Copilot token must be the one admitted and the one
			// connected now: a credential connected only while it was renewed is another account's.
			if (
				!unchanged(this.#accountKey, authorized.record, record)
				|| !unchanged(this.#accountKey, current.record, record)
			) {
				return { refused: "credential-changed" };
			}
			let signedIn = record.kind === "subscription";
			if (signedIn) {
				if (record.rejectedAt) return { refused: "sign-in-ended" };
				// The pair as the sign-in has it now, held unsaved or stored, which a refusal of its
				// access token makes due and a renewal replaces.
				let pair = this.#unsaved.get(this.#identity(record))?.tokens ?? await this.#tokens(record);
				if (!pair) return { refused: "not-connected" };
				if (pair.access !== current.secret || pair.expires !== current.expiresAt) {
					reread = true;
					continue;
				}
			}
			let enter = prepare(current);
			if (this.#storage.aiPlaceholders.cutoffs() !== cutoffs) continue;
			// A sign-in's pair that changed while it was read is taken again, renewed when it is due.
			if (signedIn && this.#pairs !== pairs) {
				reread = true;
				continue;
			}
			if (signal?.aborted) return { refused: "cancelled" };
			if (!this.#writer()) return { refused: "restarting" };
			let now = this.#clock();
			// The launch's deadline, or that of the model relay token that authenticated it, if that is earlier.
			let deadline = Math.min(
				found.expiresAt.getTime(),
				authorized.proofExpiresAt ?? found.expiresAt.getTime(),
			);
			// A launch whose end was asked meanwhile, its run's or session's or its replacement's, is
			// over from that moment, before storage has the end.
			if (this.#ending.has(found.launchId) || now.getTime() >= deadline) {
				return { refused: "launch-ended" };
			}
			// A sign-in's pair is the one just read, so this is its expiry on the launch's clock reading.
			if (expired(current, now)) continue;
			let admitted = enter({
				launch: deadline,
				...(current.expiresAt === undefined ? {} : { token: current.expiresAt }),
			});
			if ("late" in admitted) {
				if (admitted.late === "launch") return { refused: "launch-ended" };
				renew = true;
				continue;
			}
			this.#used(record, new Date(admitted.at));
			return admitted.sent;
		}
		return { refused: "busy" };
	}

	/**
	 * Saves that `record` was sent at `now`, unless the use it was read with is in the same minute,
	 * which the list already shows, or later, which it must keep showing.
	 */
	#used(record: AiCredentialRecord, now: Date): void {
		let last = record.lastUsedAt?.getTime();
		if (
			last !== undefined
			&& (last >= now.getTime()
				|| Math.floor(last / USE_MINUTE_MS) === Math.floor(now.getTime() / USE_MINUTE_MS))
		) return;
		this.#storage.aiCredentials.used(record, now).catch(err =>
			console.warn("[ai] couldn't record when a credential was last used", err)
		);
	}

	async #credential(
		found: AiPlaceholder,
		fresh = false,
	): Promise<AiAuthorized | { refused: AiRefusal }> {
		let record = await this.#record(found.userId, found.provider);
		if (!record) return { refused: "not-connected" };
		if (this.#otherAccount(found, record)) return this.#accountChanged(found);
		if (record.kind === "subscription") {
			let renewed = record.rejectedAt ? "ended" : await this.#signedIn(record, fresh);
			if (renewed === "ended") return { refused: "sign-in-ended" };
			if (renewed === "unavailable") return { refused: "renew-unavailable" };
			if (!renewed) return { refused: "not-connected" };
			return { placeholder: found, record, secret: renewed.access, expiresAt: renewed.expires };
		}
		if (found.provider !== "github-copilot") {
			let secret = await this.#secret(record);
			return secret ? { placeholder: found, record, secret } : { refused: "not-connected" };
		}
		let token = await this.#launchToken(record, found);
		if (!token) {
			return {
				refused: record.kind === "github-sign-in" ? "sign-in-unavailable" : "not-connected",
			};
		}
		let copilot: CopilotToken | undefined;
		try {
			copilot = await this.#copilotToken(record, token, fresh);
		} catch {
			return { refused: "copilot-unavailable" };
		}
		if (!copilot) return { refused: "no-copilot-access" };
		return {
			placeholder: found,
			record,
			secret: copilot.token,
			expiresAt: copilot.expiresAt,
			...(copilot.api ? { origin: copilot.api } : {}),
			// A GitHub token Copilot's model API takes itself goes with the integration Copilot's CLI is.
			...(copilot.raw ? { headers: COPILOT_RAW_TOKEN_HEADERS } : {}),
		};
	}

	/** A person's saved provider rows, with GitHub Copilot through their sign-in when none is saved. */
	async #connected(userId: string): Promise<AiCredentialRecord[]> {
		let records = await this.#storage.aiCredentials.list(userId);
		return records.some(record => record.provider === "github-copilot")
			? records
			: [signIn(userId), ...records];
	}

	/** A person's credential for `provider`: the saved row, else for GitHub Copilot their sign-in. */
	async #record(userId: string, provider: AiProvider): Promise<AiCredentialRecord | undefined> {
		let record = await this.#storage.aiCredentials.get(userId, provider);
		return record ?? (provider === "github-copilot" ? signIn(userId) : undefined);
	}

	/**
	 * Whether `found` is a link's catalog launch whose grant named another of the person's
	 * connections of its provider than `record`, the one they have now. A catalog launch lists the
	 * models of the connections its grant names alone, so one the person replaced or removed since
	 * (a key, a sign-in, a token connected over their GitHub sign-in) is refused, and the link's next
	 * catalog launch, handed as their accounts change, lists the one they have. A placeholder stored
	 * before grants named their accounts (migration 056) names none, and is served as it was then.
	 * A launch that runs models reaches the person's accounts as they are when each request is sent.
	 */
	#otherAccount(found: AiPlaceholder, record: AiCredentialRecord): boolean {
		return catalogOnly(found.owner) && found.account !== undefined
			&& found.account !== accountOf(this.#accountKey, record);
	}

	/**
	 * Refuses a request on `found`'s catalog launch as `account-changed`, and tells each listener
	 * (`onStaleCatalog`) which launch it was, so the link that holds it is handed one for the
	 * person's accounts as they are, whether or not it heard them change.
	 */
	#accountChanged(found: AiPlaceholder): { refused: "account-changed" } {
		for (let listener of this.#stale) {
			try {
				listener({ launchId: found.launchId, userId: found.userId });
			} catch (err) {
				console.error("chopin: a stale catalog launch could not be told -", err);
			}
		}
		return { refused: "account-changed" };
	}

	/**
	 * The digest of the launch credential `launchToken` stands for: the credential itself
	 * (`chopin_launch_…`), or a model relay token this deployment minted for it (`chopin_ai2_…`),
	 * with that token's claims. Undefined for anything else.
	 */
	#launchNamed(launchToken: string): { digest: Uint8Array; claims?: AiLaunchClaims } | undefined {
		if (launchToken.startsWith(LAUNCH_PREFIX)) return { digest: digest(launchToken) };
		let claims = this.#launchTokens.readAiLaunch(launchToken, this.#clock().getTime());
		return claims && { digest: new Uint8Array(Buffer.from(claims.launch, "base64url")), claims };
	}

	/**
	 * Whether `launchToken` proves the launch `placeholder` was handed to (`#launchNamed`), and until
	 * when: the launch's own deadline, or the earlier one of the model relay token it carries.
	 * Undefined when it proves nothing.
	 */
	#proof(launchToken: string, placeholder: AiPlaceholder): { until: number } | undefined {
		let named = this.#launchNamed(launchToken);
		if (
			!named || named.digest.length !== placeholder.launchDigest.length
			|| !timingSafeEqual(placeholder.launchDigest, named.digest)
			|| !bound(placeholder, named.claims)
		) return undefined;
		let launch = placeholder.expiresAt.getTime();
		return { until: Math.min(launch, named.claims?.expiresAt ?? launch) };
	}

	/**
	 * Whether a launch is live: its machine still may hold it (`machineMay`: not revoked, and a pool
	 * machine still its document's runner) under the token it was asked with, its document not
	 * archived, what it is for (its run or session) not ended, and its person not signed out
	 * everywhere at or after it was handed out (`signedOutSince`).
	 */
	async #launchLive(placeholder: AiPlaceholder): Promise<boolean> {
		let [machine, channel, owned, cut] = await Promise.all([
			placeholder.machineId ? this.#storage.machines.get(placeholder.machineId) : undefined,
			placeholder.channelId ? this.#storage.channels.get(placeholder.channelId) : undefined,
			placeholder.owner ? this.#ownerLive(placeholder) : true,
			signedOutSince(
				this.#storage,
				placeholder.userId,
				placeholder.createdAt,
				placeholder.signOutGeneration,
			),
		]);
		if (cut) return false;
		if (
			placeholder.machineId
			&& (!machine || !sameToken(machine, placeholder.machineTokenHash)
				|| !await this.#machineMay(machine, "ai-launch", placeholder.channelId, placeholder.userId))
		) return false;
		if (placeholder.channelId && (!channel || channel.archivedAt)) return false;
		return owned;
	}

	async #secret(record: AiCredentialRecord): Promise<string | undefined> {
		if (!record.ciphertext) return undefined;
		try {
			let opened = await this.#sealer.open(
				aad(record.userId, record.provider),
				record.ciphertext,
			);
			let secret = (opened as { secret?: unknown }).secret;
			return typeof secret === "string" && secret ? secret : undefined;
		} catch (err) {
			// Sealed under Key Vault, which can't open it now, or not by this deployment: the key may
			// still be good, so it isn't read as unusable.
			if (err instanceof StorageError) throw err;
			return undefined;
		}
	}

	/** A sign-in's tokens as last renewed, or as it was connected; undefined when they don't decrypt. */
	async #tokens(record: AiCredentialRecord): Promise<SubscriptionTokens | undefined> {
		let sealed = record.tokens ?? record.ciphertext;
		if (!sealed) return undefined;
		try {
			let opened = await this.#sealer.open(aad(record.userId, record.provider), sealed);
			let tokens = (opened as { tokens?: Partial<SubscriptionTokens> }).tokens;
			return tokens && typeof tokens.access === "string" && typeof tokens.refresh === "string"
					&& typeof tokens.expires === "number"
				? tokens as SubscriptionTokens
				: undefined;
		} catch (err) {
			// Sealed under Key Vault, which can't open it now, or not by this deployment: the sign-in
			// may still be good, so it isn't read as unusable.
			if (err instanceof StorageError) throw err;
			return undefined;
		}
	}

	/**
	 * A sign-in's tokens to send now: as they are while the access token has not reached its renewal
	 * time and the provider has not refused it, else renewed first (always when `renew`, unless they
	 * were renewed since `record` was read). Renewals of one connection run one after another, each
	 * from the pair stored when it starts, so a rotated refresh token is never presented twice. `ended`
	 * once the provider refused to renew the latest pair for good, which marks the sign-in as needing
	 * signing in again and tells its person's lasting launches; `unavailable` when it couldn't be
	 * renewed now, or this process no longer holds the writer lease; undefined when the tokens don't
	 * decrypt or the connection changed meanwhile. An expired access token is never returned.
	 */
	async #signedIn(record: AiCredentialRecord, renew: boolean): Promise<Renewed> {
		let identity = this.#identity(record);
		let tokens = this.#unsaved.get(identity)?.tokens ?? await this.#tokens(record);
		if (!tokens) return undefined;
		if (!renew && !this.#unsaved.has(identity) && this.#current(tokens)) return tokens;
		let seen = renew ? tokens.access : undefined;
		return this.#serially(identity, () => this.#renew(record, identity, seen));
	}

	/** Whether `tokens` may be sent as they are: not past their renewal time, which a refusal ends. */
	#current(tokens: SubscriptionTokens): boolean {
		return this.#clock().getTime() < tokens.expires;
	}

	/**
	 * Makes the pair whose access token is `refused` due for renewal, stored with that very pair so no
	 * process, this one after a restart included, sends the token again. A refusal of a token renewed
	 * past since, however late it arrives, marks nothing: the pair the connection has now is not the
	 * one refused. A mark storage couldn't take is kept for the connection, as a renewed pair is.
	 */
	async #due(record: AiCredentialRecord, identity: string, refused: string): Promise<void> {
		let current = await this.#record(record.userId, record.provider);
		if (!current || this.#identity(current) !== identity || current.rejectedAt) return;
		let unsaved = this.#unsaved.get(identity);
		let tokens = unsaved?.tokens ?? await this.#tokens(current);
		if (!tokens || tokens.access !== refused || !this.#current(tokens)) return;
		let due = { ...tokens, expires: 0 };
		// Held for Key Vault: made due in place, so its hold stores that very pair, due, once Key Vault
		// seals it again, and no use sends the refused token meanwhile.
		if (unsaved?.holding) {
			unsaved.tokens = due;
			unsaved.stale = true;
			this.#pairs++;
			return;
		}
		// The same pair, only made due: a renewal's pair storage hasn't taken yet keeps its custody
		// record and its place under the hold's bound.
		let pending: UnsavedTokens = {
			tokens: due,
			sealed: await this.#sealer.seal(aad(record.userId, record.provider), {
				tokens: due,
			}),
			...(unsaved?.tokens === tokens
				? {
					...(unsaved.attempt ? { attempt: unsaved.attempt } : {}),
					...(unsaved.form ? { form: unsaved.form } : {}),
					...(unsaved.place ? { place: unsaved.place } : {}),
				}
				: {}),
		};
		this.#hold(identity, pending);
		await this.#save(current, identity, pending);
	}

	/**
	 * Runs `work` once all work queued before it under `key` has settled: a connection's renewals,
	 * by connection, and a person's sign-in saves and disconnects, by person and provider.
	 */
	#serially<T>(key: string, work: () => Promise<T>): Promise<T> {
		let before = this.#renewing.get(key) ?? Promise.resolve();
		let result = before.then(work);
		let settled = result.then(() => undefined, () => undefined);
		this.#renewing.set(key, settled);
		void settled.then(() => {
			if (this.#renewing.get(key) === settled) this.#renewing.delete(key);
		});
		return result;
	}

	/**
	 * Renews a sign-in from the pair it has now, read again here: a pair renewed since its caller read
	 * it is returned as it is while it may be sent, and one refused for good marks the very stored pair
	 * it was, never a newer one. A renewed pair storage couldn't take is kept for the connection and
	 * saved by its next use, so the spent refresh token is never sent again.
	 */
	async #renew(record: AiCredentialRecord, identity: string, seen?: string): Promise<Renewed> {
		let current = await this.#record(record.userId, record.provider);
		if (!current || this.#identity(current) !== identity) {
			this.#forget(identity);
			return undefined;
		}
		if (current.rejectedAt) return "ended";
		let unsaved = this.#unsaved.get(identity);
		// A pair storage still couldn't take, which is the sign-in's until it does.
		let held: SubscriptionTokens | undefined;
		if (unsaved) {
			let saved = await this.#save(current, identity, unsaved);
			if (saved === "lost") return undefined;
			if (saved === "kept") held = unsaved.tokens;
			// Read again as stored, with the pair, lineage and binding storage keeps now.
			if (saved === "saved") {
				let stored = await this.#record(record.userId, record.provider);
				if (!stored || this.#identity(stored) !== identity) {
					this.#forget(identity);
					return undefined;
				}
				if (stored.rejectedAt) return "ended";
				current = stored;
			}
		}
		let tokens = held ?? await this.#tokens(current);
		if (!tokens) return undefined;
		if (seen !== tokens.access && this.#current(tokens)) return tokens;
		if (!this.#writer()) return "unavailable";
		// Nothing this process might have to hold is asked for while it holds as many as it may, each
		// renewal under way counted, or once Key Vault has gone unanswered longer than a renewed token
		// would live (`KeyVaultHold`): the sign-in keeps the pair it has.
		let place = this.#held.admit(AI_ACCESS_LIFETIME_MS);
		if (!place) return "unavailable";
		try {
			return await this.#renewIn(place, record, identity, current, tokens);
		} finally {
			// Stored, let go of, or held, which took its place over, its place is free; a pair storage
			// couldn't take yet keeps it, as it may yet have to be held, until it is saved or dropped.
			if (this.#unsaved.get(identity)?.place !== place) place.release();
		}
	}

	/** `#renew`'s ask and save, from `current`'s `tokens`, with its `place` under the hold's bound. */
	async #renewIn(
		place: HoldPlace,
		record: AiCredentialRecord,
		identity: string,
		current: AiCredentialRecord,
		tokens: SubscriptionTokens,
	): Promise<Renewed> {
		// Ready to seal before the provider is asked: once it has rotated the refresh token, only
		// local work is left, so no Key Vault outage can lose the renewed pair. Where Key Vault fails
		// here, the provider was asked nothing.
		let sealing: PreparedSeal;
		try {
			sealing = await this.#sealer.prepare();
		} catch {
			return "unavailable";
		}
		// This renewal's custody record, written right before the provider is asked, under the form it
		// prepared: it stands until the renewed pair is stored, or the provider answers that it gave
		// nothing. Refused where that form is fenced: nothing is asked, and the next renewal prepares
		// again.
		let attempt = crypto.randomUUID();
		let intended = false;
		let dispatched = false;
		let renewed: SubscriptionTokens;
		// The same connection with the same pair, neither refused nor renewed since.
		let unchangedSince = async () => {
			let again = await this.#record(record.userId, record.provider);
			if (!again || this.#identity(again) !== identity || again.rejectedAt) return false;
			return this.#unsaved.has(identity)
				|| (unchanged(this.#accountKey, current, again) && sameValues(current, again));
		};
		let intend = async () => {
			await this.#storage.credentialForms.intend({
				attempt,
				kind: "ai-renewal",
				table: "ai_credentials",
				row: `${record.userId}\n${record.provider}`,
				form: sealing.form,
				...this.#leaseHeld(),
			});
			return intended = true;
		};
		try {
			// What was checked before Key Vault was asked, checked again right before the provider is,
			// and this renewal's custody record written: the writer, and the same connection and pair.
			let answer = await whileStill("ai-renewal", {
				stored: async () => await unchangedSince() && await intend(),
				writer: () => this.#writer(),
				// No renewal here held another pair meanwhile: the pair sent is the one this holds.
				current: () => (this.#unsaved.get(identity)?.tokens ?? tokens) === tokens,
			}, () => {
				dispatched = true;
				return refreshSignIn(record.provider as SubscriptionProvider, tokens, {
					fetch: this.#fetch,
					now: () => this.#clock().getTime(),
					endpoints: this.#signInEndpoints,
				});
			});
			if (answer === SUPERSEDED) {
				if (intended) this.#settleAttempt(attempt);
				return this.#writer() ? undefined : "unavailable";
			}
			renewed = answer;
		} catch (err) {
			if (!(err instanceof RefreshRefused)) {
				// Asked, its answer lost: what the provider gave, if anything, is nobody's.
				if (intended && dispatched) this.#unknownAttempt(attempt);
				else if (intended) this.#settleAttempt(attempt);
				return "unavailable";
			}
			// The provider answered for good that it gave nothing.
			this.#settleAttempt(attempt);
			this.#forget(identity, true);
			if (await this.#storage.aiCredentials.rejected(current, this.#clock())) {
				this.#told(record.userId);
			}
			return "ended";
		}
		let pending: UnsavedTokens = {
			tokens: renewed,
			sealed: await sealing.seal(aad(record.userId, record.provider), { tokens: renewed }),
			attempt,
			form: sealing.form,
			place,
		};
		this.#hold(identity, pending);
		if (await this.#save(current, identity, pending) !== "lost") return renewed;
		// The connection changed before the renewed pair was stored: it is nobody's now.
		this.#unknownAttempt(attempt);
		return undefined;
	}

	/** The writer lease this process holds now, as a custody record names it; none where it holds none. */
	#leaseHeld(): { lease?: { name: string; fencing: number } } {
		try {
			let { name, fencing } = this.#lease();
			return { lease: { name, fencing } };
		} catch {
			return {};
		}
	}

	/** Settles `attempt`'s custody record: its outcome is known, and nothing of it waits to be stored. */
	#settleAttempt(attempt: string | undefined): void {
		if (!attempt) return;
		void this.#storage.credentialForms.settle(attempt).catch((error: unknown) => {
			console.warn(
				`[ai] could not settle the custody record of attempt ${attempt}; it stands until acknowledged -`,
				error instanceof Error ? error.message : String(error),
			);
		});
	}

	/** Marks `attempt`'s custody record as one whose outcome nobody knows: an operator acknowledges it. */
	#unknownAttempt(attempt: string | undefined): void {
		if (!attempt) return;
		console.warn(
			`[ai] what attempt ${attempt} got from its provider was lost; its custody record stands until an operator acknowledges it`,
		);
		void this.#storage.credentialForms.unknown(attempt).catch(() => {});
	}

	/**
	 * Saves a renewed pair over the stored pair `current` holds: `lost` when the connection changed
	 * meanwhile, so the pair is no longer its, and `kept` for the next try when storage couldn't take it.
	 */
	async #save(
		current: AiCredentialRecord,
		identity: string,
		pending: UnsavedTokens,
		resealed = false,
	): Promise<"saved" | "kept" | "lost"> {
		if (pending.stale) {
			// Made due in its hold: what is stored is the due pair, whatever form now takes it.
			try {
				pending.sealed = await (await this.#sealer.prepare()).seal(
					aad(current.userId, current.provider),
					{ tokens: pending.tokens },
				);
				pending.stale = false;
			} catch (err) {
				if (!(err instanceof CredentialKeyUnavailable)) throw err;
				return "kept";
			}
		}
		let saved: boolean;
		try {
			saved = await this.#storage.aiCredentials.refreshed(
				this.#lease(),
				current,
				pending.sealed,
				pending.attempt,
				now => this.#rebound(current, now, pending.sealed),
			);
		} catch (err) {
			if (err instanceof CredentialFormFenced && !resealed) {
				return this.#resealed(current, identity, pending);
			}
			console.warn("[ai] couldn't save a sign-in's renewed tokens; kept to save again", err);
			return "kept";
		} finally {
			this.#pairs++;
		}
		if (this.#unsaved.get(identity) === pending) this.#unsaved.delete(identity);
		pending.place?.release();
		return saved ? "saved" : "lost";
	}

	/**
	 * Saves `pending`, whose store a retirement's fence refused, sealed again under the form new
	 * values are sealed under. Where Key Vault doesn't answer, it is held (`KeyVaultHold`): kept for
	 * the connection, serving as it does, and tried again until Key Vault answers; its custody record
	 * stands meanwhile, so the retirement waits for it.
	 */
	async #resealed(
		current: AiCredentialRecord,
		identity: string,
		pending: UnsavedTokens,
	): Promise<"saved" | "kept" | "lost"> {
		try {
			pending.sealed = await (await this.#sealer.prepare()).seal(
				aad(current.userId, current.provider),
				{ tokens: pending.tokens },
			);
		} catch (err) {
			if (!(err instanceof CredentialKeyUnavailable)) throw err;
			// Only what a provider gave is held: a stored pair only made due is still stored as it was,
			// and kept to save again with the connection's next use.
			if (!pending.attempt) return "kept";
			if (!pending.holding) {
				pending.holding = true;
				void this.#held.hold({
					table: "ai_credentials",
					row: `${current.userId} ${current.provider}`,
					form: pending.form ?? "unknown",
				}, async () => {
					// Saved, or let go of, by a use since.
					if (this.#unsaved.get(identity) !== pending) return "gone";
					let saved = await this.#serially(identity, () => this.#save(current, identity, pending));
					if (saved === "saved") return "stored";
					if (saved === "kept") return "retry";
					this.#unknownAttempt(pending.attempt);
					return "gone";
				}, pending.place);
			}
			return "kept";
		}
		return this.#save(current, identity, pending, true);
	}

	/** Holds `pending` as the pair a sign-in's connection has now, until storage takes it. */
	#hold(identity: string, pending: UnsavedTokens): void {
		// A pair held before was renewed from: nothing of it waits to be stored any more. One only made
		// due is the same pair, and keeps its record and place.
		let before = this.#unsaved.get(identity);
		if (before && before !== pending && before.attempt !== pending.attempt) {
			this.#settleAttempt(before.attempt);
		}
		if (before && before !== pending && before.place !== pending.place) before.place?.release();
		this.#unsaved.set(identity, pending);
		this.#pairs++;
	}

	/**
	 * Drops the pair this process holds for a sign-in's connection that storage hasn't taken yet.
	 * Where its provider refused it, nothing of it is left to keep; otherwise, as its connection was
	 * replaced or removed, it is nobody's, and its custody record waits for an operator.
	 */
	#forget(identity: string, refused = false): void {
		let dropped = this.#unsaved.get(identity);
		if (!dropped) return;
		this.#unsaved.delete(identity);
		dropped.place?.release();
		if (refused) this.#settleAttempt(dropped.attempt);
		else this.#unknownAttempt(dropped.attempt);
		this.#pairs++;
	}

	/**
	 * What this process keeps of a connection under: its person, provider and account id, which a
	 * move of its sealed values keeps (`accountOf`).
	 */
	#identity(record: AiCredentialRecord): string {
		return `${record.userId}\n${record.provider}\n${accountOf(this.#accountKey, record)}`;
	}

	/**
	 * The binding a renewal stores with `tokens`, its successor of `read`'s pair, over `now`, the row
	 * as it is as it stores them: only where `now`'s binding verifies, for the very account `read` was
	 * (its own, or the one its bytes gave it, which a move since bound), with `tokensBound` as `now`
	 * has it; otherwise none, and the row keeps the one it has, so one not bound stays so.
	 */
	#rebound(
		read: AiCredentialRecord,
		now: AiCredentialRecord,
		tokens: Uint8Array,
	): Uint8Array | undefined {
		let key = this.#accountKey;
		if (!bindingVerifies(key, now) || now.account !== accountOf(key, read)) return undefined;
		return accountMac(key, { ...now, tokens, account: now.account! });
	}

	/**
	 * Moves `userId`'s credential for `provider` to the form new values are sealed under, as the job
	 * that retires a form does: each sealed value under a `retiring` form (every one, where none are
	 * named) is opened under the row's own AAD, which verifies it, and sealed afresh under the same
	 * AAD; the other is kept as it is. The row is bound to the account it was read as, over the
	 * values it then holds, with `tokensBound` as found where its binding verified and false
	 * otherwise, so one written before connections were bound keeps its account and is bound to it,
	 * never as a pair. Stored only while the row is exactly as read, keeping its lineage, so a
	 * renewal of it under way still stores. `lost` where it changed since: since it was read, or,
	 * with `listed`, since the job listed that value, or where nothing of it is under a retiring
	 * form any more; `gone` where there is none to move; `unopenable` where a value to move doesn't
	 * open under the row's AAD, which is never moved. Throws where Key Vault can't seal or open now.
	 */
	async moveStored(
		userId: string,
		provider: AiProvider,
		listed?: { column: "ciphertext" | "tokens"; bytes: Uint8Array },
		retiring?: readonly CredentialForm[],
	): Promise<"moved" | "lost" | "gone" | "unopenable"> {
		let read = await this.#storage.aiCredentials.get(userId, provider);
		if (!read || (!read.ciphertext && !read.tokens)) return "gone";
		if (listed && !sameBytes(read[listed.column], listed.bytes)) return "lost";
		let moving = (value: Uint8Array) =>
			!retiring || retiring.some(form => coveredBy(credentialForm(value), form));
		let again = async (value: Uint8Array | undefined) => {
			if (!value || !moving(value)) return value;
			let opened: unknown;
			try {
				opened = await this.#sealer.open(aad(userId, provider), value);
			} catch (err) {
				if (err instanceof StorageError && err.failure === "unavailable") throw err;
				return null;
			}
			return this.#sealer.seal(aad(userId, provider), opened);
		};
		let ciphertext = await again(read.ciphertext);
		let tokens = await again(read.tokens);
		if (ciphertext === null || tokens === null) return "unopenable";
		if (ciphertext === read.ciphertext && tokens === read.tokens) return "lost";
		let key = this.#accountKey;
		let account = accountOf(key, read);
		let tokensBound = bindingVerifies(key, read) && (read.tokensBound ?? false);
		let moved = await this.#storage.aiCredentials.moved(this.#lease(), read, {
			...(ciphertext ? { ciphertext } : {}),
			...(tokens ? { tokens } : {}),
			account,
			accountMac: accountMac(key, {
				userId,
				provider,
				account,
				...(ciphertext ? { ciphertext } : {}),
				...(tokens ? { tokens } : {}),
				tokensBound,
			}),
			tokensBound,
		});
		return moved ? "moved" : "lost";
	}

	/** Drops what this process holds for every connection of a person's provider but `kept`. */
	#forgetReplaced(userId: string, provider: AiProvider, kept?: string): void {
		let prefix = `${userId}\n${provider}\n`;
		for (let identity of this.#unsaved.keys()) {
			if (identity.startsWith(prefix) && identity !== kept) this.#forget(identity);
		}
	}

	/** The GitHub token a connected GitHub Copilot is used with: the one connected, or a sign-in's. */
	async #connectedToken(record: AiCredentialRecord, signIn: string | undefined) {
		return record.kind === "github-sign-in" ? signIn : this.#secret(record);
	}

	async #launchToken(
		record: AiCredentialRecord,
		launch:
			& Pick<AiPlaceholder, "userId" | "machineId" | "channelId" | "owner">
			& Partial<Pick<AiPlaceholder, "launchId">>,
	): Promise<string | undefined> {
		if (record.kind !== "github-sign-in") return this.#secret(record);
		return this.#githubToken(launch).catch(() => undefined);
	}

	/**
	 * Whether a GitHub token's account has Copilot access, from Copilot's answer about the token,
	 * which is held until it lapses unless `fresh`, with how many answers had completed when it was
	 * asked (`since`). Copilot saying the account can't use Copilot is `none`, not an error; a token
	 * Chopin can't read, a question Copilot couldn't answer, or a token it refused to authenticate
	 * (see `copilotTokenCheck`) is `unknown`.
	 */
	async #copilotAccess(
		record: AiCredentialRecord,
		githubToken: string | undefined,
		fresh = false,
	): Promise<CopilotAnswer> {
		let since = this.#completed;
		if (!githubToken) return { access: "unknown", since };
		let account = copilotAccount(record, githubToken);
		this.#answersFor(account, record.userId);
		try {
			let answer = await this.#copilotAnswer(account, githubToken, fresh);
			return answer.token
				? {
					account,
					access: "access",
					since: answer.since,
					expiresAt: answer.token.expiresAt,
					asked: answer.asked,
				}
				: { account, access: "none", since: answer.since, asked: answer.asked };
		} catch {
			return { account, access: "unknown", since };
		}
	}

	async #copilotToken(
		record: AiCredentialRecord,
		githubToken: string,
		fresh = false,
	): Promise<CopilotToken | undefined> {
		let account = copilotAccount(record, githubToken);
		this.#answersFor(account, record.userId);
		return (await this.#copilotAnswer(account, githubToken, fresh)).token;
	}

	/** Remembers that `account`'s answers about Copilot access are `userId`'s, to tell them of one. */
	#answersFor(account: string, userId: string): void {
		let users = this.#accountUsers.get(account);
		if (users) users.add(userId);
		else this.#accountUsers.set(account, new Set([userId]));
	}

	/**
	 * What Copilot's model API takes for `githubToken`, asked once for every caller at a time and held
	 * until a minute before Copilot's answer lapses (`COPILOT_ANSWER_MS`), as Atomic holds what it reads
	 * of an account, so Copilot is asked again only once it lapses, when `fresh`, or once Copilot
	 * refused a request sent with the token (see `copilotRefused`): never before each launch, and never
	 * GitHub's API. A question Copilot couldn't answer is held (see `#failed`); one held until a time
	 * Copilot named binds fresh questions too, so nothing asks it before then, while a fresh question
	 * asks again at once after any other failure. With how many answers had
	 * completed when it was asked. A question is shared, and an answer used again, only for the same
	 * token and the same account (see `copilotAccount`): a sign-in never takes what was answered for
	 * the same token connected instead, which isn't ordered with its own answers. Copilot saying the
	 * account can't use Copilot is held as long as access. An answer that has lapsed by the time a
	 * caller has it is a failure: it is never returned.
	 */
	async #copilotAnswer(
		account: string,
		githubToken: string,
		fresh = false,
	): Promise<{ token: CopilotToken | undefined; since: number; asked: boolean }> {
		let key = `${account} ${Buffer.from(digest(githubToken)).toString("hex")}`;
		let now = this.#clock().getTime();
		let held = this.#copilotTokens.get(key);
		let entry = held && this.#holds(held) && (!fresh || held.said)
			? held
			: this.#ask(key, account, githubToken, now, fresh);
		let token = await entry.answer;
		if (token && token.expiresAt <= this.#clock().getTime()) {
			if (this.#copilotTokens.get(key) === entry) this.#copilotTokens.delete(key);
			throw new CopilotTokenExpired();
		}
		return { token, since: entry.since, asked: entry !== held };
	}

	/** Now, on the wall clock and this process's monotonic clock at once. */
	#moment(): TwoClockMoment {
		return new TwoClockMoment(() => this.#clock().getTime(), this.#monotonic);
	}

	/**
	 * Whether `entry` is still held: by both clocks, so neither a wall clock set back nor a suspend
	 * keeps an answer past its time.
	 */
	#holds(entry: HeldAnswer): boolean {
		return entry.counted.left(entry.until - entry.from) > 0;
	}

	#ask(key: string, account: string, githubToken: string, now: number, fresh: boolean) {
		for (let [other, entry] of this.#copilotTokens) {
			if (!this.#holds(entry)) this.#copilotTokens.delete(other);
		}
		for (let [other, standing] of this.#standing) {
			if (standing.token.expiresAt + KEPT_AFTER_MS <= now) this.#standing.delete(other);
		}
		for (let [other, refusal] of this.#refused) {
			if (refusal.at + KEPT_AFTER_MS <= now) this.#refused.delete(other);
		}
		// One reading of the wall clock for both, so a step between two can't stretch the hold.
		let counted = this.#moment();
		let entry: HeldAnswer = {
			answer: Promise.resolve(undefined),
			until: counted.wall + COPILOT_ANSWER_MS,
			from: counted.wall,
			counted,
			answered: counted,
			aged: 0,
			key,
			account,
			since: this.#completed,
			asked: ++this.#asks,
		};
		entry.answer = this.#asked(key, entry, githubToken, fresh);
		this.#copilotTokens.set(key, entry);
		return entry;
	}

	/**
	 * Copilot's answer for `entry`, recorded before any caller resumes with it: after a restart, the
	 * one storage kept for the same account and token while it lasts, unless `fresh` or this process
	 * has heard about the account since; otherwise Copilot's model API's, which storage keeps. An
	 * access answer stands for the token while Copilot can't be asked (see `#standing`), the one
	 * storage kept included. Copilot decides an answer before Chopin has it, so one that crossed an
	 * answer of the other kind about the same account (the other completed after this one was asked)
	 * may have been decided first: neither is settled from then on, and Copilot is asked again, at
	 * most `ANSWER_ATTEMPTS` times, after which it is a failure. A question Copilot couldn't answer is
	 * held (see `#failed`), and an answer that comes meanwhile, to a question asked before, takes its
	 * place.
	 */
	async #asked(
		key: string,
		entry: HeldAnswer,
		githubToken: string,
		fresh: boolean,
	): Promise<CopilotToken | undefined> {
		let failed = false;
		/** Storage's own time, read before Copilot was asked (`#storageTime`). */
		let sampled: StorageTime | undefined;
		try {
			let found = this.#heard(entry.account) ? undefined : await this.#kept(key);
			// One still relied on expires as long after its question was put as storage says it has
			// left: counted from before the read, so neither a slow clock nor a slow answer stretches it.
			let stored = found?.left === undefined
				? found?.stored
				: { ...found.stored, expiresAt: new Date(entry.from + found.left) };
			let kept = stored && restoredToken(stored, githubToken);
			if (kept && !this.#standing.has(key) && !this.#refused.has(key)) {
				this.#standing.set(key, {
					token: kept,
					account: entry.account,
					since: entry.since,
					asked: 0,
				});
			}
			for (let attempt = 0; attempt < ANSWER_ATTEMPTS; attempt++) {
				if (attempt) {
					entry.since = this.#completed;
					entry.asked = ++this.#asks;
				}
				// Chosen only while what storage said it had left hasn't passed since the question, by
				// both clocks: a read that came back after that is no answer.
				let restored = attempt === 0 && !fresh && found?.left !== undefined
						&& entry.counted.left(found.left) > 0
					? stored
					: undefined;
				let token: CopilotToken | undefined;
				if (restored) {
					token = restoredToken(restored, githubToken);
					// As old as the process that kept it says, by its own clock: never younger than now, so one
					// whose clock ran ahead doesn't keep an answer Copilot refused standing longer.
					entry.answered = this.#moment();
					entry.aged = Math.max(0, entry.answered.wall - restored.answeredAt.getTime());
				} else {
					// Storage's own time, read before Copilot is asked, which what is kept of the answer
					// is dated from (`#keep`).
					sampled = await this.#storageTime(entry);
					try {
						token = await this.#check(githubToken);
					} catch (err) {
						failed = true;
						return await this.#failed(key, entry, err, githubToken);
					}
					entry.answered = this.#moment();
					entry.aged = 0;
				}
				let access = token ? "access" as const : "none" as const;
				// An answer already lapsed is no answer, as every caller takes it.
				let answer = !token || token.expiresAt > this.#clock().getTime();
				if (this.#crossed(entry, access)) {
					if (answer) this.#answered(entry, access, false);
					continue;
				}
				// Copilot refused the token on a question put after this one: it is asked again.
				if (token && (this.#refused.get(key)?.asked ?? 0) > entry.asked) continue;
				if (token) entry.until = Math.min(entry.until, token.expiresAt - RENEW_BEFORE_MS);
				else if (restored) entry.until = Math.min(entry.until, restored.expiresAt.getTime());
				if (answer) {
					this.#answered(entry, access);
					if (token) {
						this.#standing.set(key, {
							token,
							account: entry.account,
							since: entry.since,
							asked: entry.asked,
						});
						this.#refused.delete(key);
					}
					if (!restored) this.#keep(key, token, entry, sampled);
					// A question that failed meanwhile, asked after this one, gives way to this answer,
					// though a time Copilot named to ask again still binds: it serves this access till then.
					let current = this.#copilotTokens.get(key);
					if (current?.failed && current !== entry) {
						if (!current.said) this.#copilotTokens.set(key, entry);
						else if (token) {
							current.answer = Promise.resolve({
								...token,
								expiresAt: Math.max(token.expiresAt, current.until + RENEW_BEFORE_MS),
							});
							current.access = "access";
							current.since = entry.since;
						}
					}
				}
				return token;
			}
			throw new Error("Copilot's answers about this account kept crossing others");
		} catch (err) {
			if (!failed && this.#copilotTokens.get(key) === entry) this.#copilotTokens.delete(key);
			throw err;
		}
	}

	/**
	 * A question Copilot couldn't answer about a token, held until Copilot said to ask again, an hour
	 * at most, or for `FAILED_HOLD_MS` where it didn't or named a time already past (`REFUSED_HOLD_MS`
	 * once it refused to authenticate the token), so nothing but a fresh question asks it meanwhile,
	 * and, once Copilot named the time, nothing at all. While Copilot can't be asked, the access it
	 * last confirmed for the same account stands, as Atomic goes on with what it read of an account: for the same token (see `#standing`), else, for a token the account has
	 * just been given (a sign-in's renewed token, a paired machine's), the latest confirmed for
	 * another of its tokens; never once Copilot has since said the account can't use Copilot, and
	 * never for a token Copilot refused to authenticate, which leaves nothing of it, here or in
	 * storage. With nothing standing, the token is marked unanswered, so the answer that comes later
	 * tells its people's launches.
	 */
	async #failed(
		key: string,
		entry: HeldAnswer,
		err: unknown,
		githubToken: string,
	): Promise<CopilotToken> {
		// Held from now, as what follows reckons it: one reading of the wall clock for both.
		entry.counted = this.#moment();
		let now = entry.counted.wall;
		entry.from = now;
		let refused = err instanceof CopilotTokenRefused;
		let said = err instanceof CopilotUnavailable ? err.retryAt : undefined;
		entry.failed = true;
		if (said === undefined || said <= now) {
			entry.until = now + (refused ? REFUSED_HOLD_MS : FAILED_HOLD_MS);
		} else {
			entry.said = true;
			entry.until = Math.min(Math.max(said, now + 1_000), now + MAX_HOLD_MS);
		}
		// A refusal outdated by access Copilot confirmed on a later question is only a failure.
		let unauthenticated = refused && this.#unauthenticated(key, now, entry.asked);
		let standing = unauthenticated ? undefined : this.#standingFor(key, entry.account);
		if (!standing || (this.#answers.get(entry.account)?.none ?? 0) > standing.since) {
			this.#unanswered(entry);
			throw err;
		}
		entry.access = "access";
		entry.since = standing.since;
		return {
			...standing.token,
			token: standing.token.raw ? githubToken : standing.token.token,
			expiresAt: Math.max(standing.token.expiresAt, entry.until + RENEW_BEFORE_MS),
		};
	}

	/**
	 * The access standing for the token `key` is for: its own, else, unless Copilot refused to
	 * authenticate it, the latest of its account's other tokens', as the GitHub token itself, for a
	 * token Copilot's model API takes as it is.
	 */
	#standingFor(key: string, account: string): Standing | undefined {
		let own = this.#standing.get(key);
		if (own || this.#refused.has(key)) return own;
		let latest: Standing | undefined;
		for (let standing of this.#standing.values()) {
			if (standing.account !== account || !standing.token.raw) continue;
			if (!latest || standing.since > latest.since) latest = standing;
		}
		return latest;
	}

	/** Whether this process has had an answer from Copilot about `account`. */
	#heard(account: string): boolean {
		let latest = this.#answers.get(account);
		return latest !== undefined && (latest.access > 0 || latest.none > 0);
	}

	/** Marks `entry`'s token as withheld for a question Copilot couldn't answer (see `#answered`). */
	#unanswered(entry: HeldAnswer): void {
		let latest = this.#answers.get(entry.account) ?? { access: 0, none: 0 };
		(latest.unanswered ??= new Set()).add(entry.key);
		this.#answers.set(entry.account, latest);
	}

	/**
	 * The answer storage kept for `key`, lapsed or not, and, while it is still relied on, how long it
	 * has `left`: judged in the read, on storage's own clock where it has one, so no process's wall
	 * clock, set back, revives an answer that has lapsed. None when storage can't be read.
	 */
	async #kept(key: string): Promise<{ stored: CopilotAnswerRecord; left?: number } | undefined> {
		let id = storedKey(key);
		try {
			let lasting = await this.#storage.copilotAnswers.lasting(
				id,
				this.#storage.now ? undefined : this.#clock(),
			);
			if (lasting) return { stored: lasting.answer, left: lasting.left };
			let stored = await this.#storage.copilotAnswers.get(id);
			return stored && { stored };
		} catch {
			return undefined;
		}
	}

	/**
	 * Storage's own time, where it keeps one, read for `entry`'s question before Copilot is asked,
	 * with how long the question had been out by then, by whichever of this process's clocks says
	 * longer. Undefined where storage keeps no time of its own, or couldn't be read.
	 */
	async #storageTime(entry: HeldAnswer): Promise<StorageTime | undefined> {
		if (!this.#storage.now) return undefined;
		let at = await this.#storage.now().catch((): undefined => undefined);
		return at && { at: at.getTime(), elapsed: -entry.counted.left(0) };
	}

	/**
	 * Keeps Copilot's answer about a token in storage, relied on as long as `entry` holds it, so a
	 * process that starts later need not ask Copilot again meanwhile. Only what Copilot answered about
	 * a GitHub token itself is kept, never the token. A process without the writer lease keeps
	 * nothing, and a write that fails is said in the log. Where storage keeps its own time, the expiry
	 * is in storage's time, from `sampled`, read before Copilot was asked: no process's clock, nor a
	 * write that waits, dates it later; with no such reading, nothing is kept.
	 */
	#keep(
		key: string,
		token: CopilotToken | undefined,
		entry: HeldAnswer,
		sampled: StorageTime | undefined,
	): void {
		if (token && !token.raw) return;
		let lease = this.#heldLease();
		if (!lease) return;
		if (this.#storage.now && !sampled) return;
		let lasts = entry.until - entry.from;
		let answer: CopilotAnswerRecord = {
			key: storedKey(key),
			access: token ? "access" : "none",
			...(token?.models ? { models: token.models } : {}),
			answeredAt: this.#clock(),
			expiresAt: new Date(sampled ? sampled.at + lasts - sampled.elapsed : entry.until),
		};
		this.#write(
			key,
			() => this.#storage.copilotAnswers.put(lease, answer),
			"keep Copilot's answer about a token",
		);
	}

	/** Forgets the answer storage kept for `key`, as `#keep` keeps one. */
	#unkeep(key: string): void {
		let lease = this.#heldLease();
		if (!lease) return;
		this.#write(
			key,
			() => this.#storage.copilotAnswers.delete(lease, storedKey(key)),
			"forget Copilot's answer about a token",
		);
	}

	/** Settles once every write to storage made so far has, as a process stopping waits for. */
	async flush(): Promise<void> {
		await Promise.all(this.#writing.values());
	}

	/**
	 * Writes what storage keeps for `key` after every earlier write for it has settled, so they land
	 * in the order they were made, a forgotten answer never brought back by a write made before it. A
	 * write that fails is said in the log.
	 */
	#write(key: string, write: () => Promise<void>, what: string): void {
		let written = (this.#writing.get(key) ?? Promise.resolve())
			.then(write)
			.catch(err => console.warn(`[ai] couldn't ${what}`, err));
		this.#writing.set(key, written);
		void written.then(() => {
			if (this.#writing.get(key) === written) this.#writing.delete(key);
		});
	}

	/** The writer lease while this process holds it; undefined otherwise. */
	#heldLease(): Lease | undefined {
		if (!this.#writer()) return undefined;
		try {
			return this.#lease();
		} catch {
			return undefined;
		}
	}

	/** Whether an answer of the other kind about `entry`'s account completed after it was asked. */
	#crossed(entry: HeldAnswer, access: "access" | "none"): boolean {
		let latest = this.#answers.get(entry.account);
		return !!latest && latest[access === "access" ? "none" : "access"] > entry.since;
	}

	/**
	 * Records Copilot's answer about an account as the latest of its kind, numbered as it completes,
	 * and stops using any answer held about the same account that says otherwise, whichever of its
	 * tokens asked: the next question about it asks Copilot again. Another account, a token connected
	 * instead of the sign-in, keeps its own. An answer `kept` settles the account on it; one that
	 * crossed an answer of the other kind settles nothing and disputes what the account was settled
	 * on, if it says otherwise, so neither is used until Copilot answers a question put after it.
	 */
	#answered(entry: HeldAnswer, access: "access" | "none", kept = true): void {
		let latest = this.#answers.get(entry.account) ?? { access: 0, none: 0 };
		let before = latest.settled;
		latest[access] = ++this.#completed;
		this.#answers.set(entry.account, latest);
		for (let [key, other] of this.#copilotTokens) {
			if (other.account === entry.account && other.access && other.access !== access) {
				this.#withdraw(key, other);
			}
		}
		if (!kept) {
			if (before && before !== access) {
				latest.settled = "disputed";
				// Storage keeps neither answer of a dispute, so a restart asks again.
				for (let [key, standing] of this.#standing) {
					if (standing.account === entry.account) this.#unkeep(key);
				}
			}
			return;
		}
		entry.access = access;
		latest.settled = access;
		let unanswered = latest.unanswered?.delete(entry.key) === true;
		// The answer settles every other token of the account Copilot couldn't be asked about, which
		// can stand on it now, but one Copilot refused to authenticate, which nothing stands in for.
		for (let key of latest.unanswered ?? []) {
			if (access === "access" && this.#refused.has(key)) continue;
			latest.unanswered!.delete(key);
			unanswered = true;
		}
		if (!latest.unanswered?.size) latest.unanswered = undefined;
		// Copilot saying the account can't use Copilot leaves no access of it standing, here or in
		// storage, where the answer about this token is about to replace its own.
		if (access === "none") {
			for (let [key, standing] of this.#standing) {
				if (standing.account !== entry.account) continue;
				this.#standing.delete(key);
				if (key !== entry.key) this.#unkeep(key);
			}
		}
		// A seat Copilot confirms lost or regained, or confirms either way once it was disputed or a
		// question it couldn't answer withheld it from a token of the account, changes what its
		// people's launches may be given: their launches that last are told, as for a provider they
		// connect or remove. The same answer again, and a question Copilot couldn't answer (a rate
		// limit among them), tell no one.
		if ((before && before !== access) || unanswered) {
			for (let userId of this.#accountUsers.get(entry.account) ?? []) this.#told(userId);
		}
	}
}
