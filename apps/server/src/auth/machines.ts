import { createHash, hkdfSync, randomBytes, timingSafeEqual } from "node:crypto";

import { MACHINE_TOKEN_ISSUE_MS, MACHINE_TOKEN_PENDING_MS } from "@chopin/protocol/connector";

import { GitHubError, GitHubTokenError } from "../github/client";
import { decrypted, encrypted, imported } from "./session";

import type { GitHubTokenGrant } from "../github/client";
import { machineUser } from "../storage/model";
import type { Lease, MachineCredentials, MachineRepository, StoredMachine } from "../storage/model";
import type { StorageAdapter } from "../storage/port";

const MACHINE_CONTEXT = "chopin:machine-credential:v1";
const REFRESH_EARLY_MS = 5 * 60 * 1_000;
/** Contact is recorded at most this often, so a polling connector does not write on every call. */
const SEEN_MS = 60_000;
const TOKEN_PREFIX = "chopin_m_";
const TOKEN = /^chopin_m_[A-Za-z0-9_-]{43}$/;

type Clock = () => Date;

/** Machine refusals the connector must stop on rather than retry. */
export class MachineError extends Error {
	constructor(readonly code: "machine-revoked" | "machine-reauthorize") {
		super(code);
		this.name = "MachineError";
	}
}

export class MachineCutoffError extends Error {
	constructor(readonly reason: string) {
		super(reason);
		this.name = "MachineCutoffError";
	}
}

type Grant = {
	accessToken: string;
	accessExpiresAt: number;
	refreshToken: string;
	refreshExpiresAt: number;
	revision: number;
	/** When GitHub last took it: issued, refreshed, or a call it made answered. Never stored. */
	validAt: number;
};

type Options = {
	/** The deployment's SESSION_ENCRYPTION_KEY; without it machines hold no GitHub credentials. */
	key?: Uint8Array;
	origin: string;
	/** Origins the deployment moved from; a grant stored under one is moved to `origin` on use. */
	previousOrigins?: readonly string[];
	clientId: string;
	refresh?: (refreshToken: string) => Promise<GitHubTokenGrant>;
	/** Whether the owner is still admitted, as a browser session is rechecked. */
	authorize?: (userId: string, accessToken: string) => Promise<boolean>;
	invalidate?: (accessToken: string) => void;
	/**
	 * The writer lease this process holds, which a revocation is written under: revoking ends the
	 * machine's launches' AI authority, which only the lease's holder counts. Without it, or once the
	 * process no longer holds it, a revocation is refused.
	 */
	lease?: () => Lease;
	revoked?: (machineId: string) => Promise<void>;
	/**
	 * GitHub refused a machine's authorization (its refresh token ended, or a refreshed token was
	 * answered with 401), which GitHub last took at `validAt`: its owner may have revoked the App.
	 */
	refused?: (userId: string, validAt: Date) => Promise<void>;
};

function noLease(): Lease {
	throw new Error("storage writer lease is unavailable");
}

export type PairMachine = {
	userId: string;
	label: string;
	repositories: MachineRepository[];
	autoRun: boolean;
	/** The machine's own GitHub authorization; GitHub refresh tokens are single-use, never shared. */
	grant?: GitHubTokenGrant;
};

function digest(token: string): Uint8Array {
	return new Uint8Array(createHash("sha256").update(token).digest());
}

function same(a: Uint8Array, b: Uint8Array) {
	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Whether what was opened or handed out under the machine token `opened` (its hash) still holds for
 * `machine` as stored now: only while that is still its token. Without one, as for what was handed
 * out before machine tokens were replaced, only while the machine's token never was.
 */
export function sameToken(machine: StoredMachine, opened: Uint8Array | undefined) {
	return opened ? same(machine.tokenHash, opened) : !machine.tokenIssuedAt;
}

/**
 * What hands something out under a machine's token: a connection, a credential, a launch's login
 * or key. All it handed out ends when the machine ends (`ended`: revoked, or to be authorized
 * again) and when the machine's token is replaced (`replaced`: all handed out under another token
 * than `machine.tokenHash`, which is the machine's now). Each issuer answers both, so a new one
 * can't miss either. Each runs in this process; another process's are checked as they are next
 * used (`sameToken`).
 */
export type MachineIssuer = {
	name: string;
	ended(machineId: string): unknown;
	replaced(machine: StoredMachine): unknown;
};

/** Tells `issuer` of an end or a replacement, and says so where it fails, never failing its caller. */
function tell(issuer: MachineIssuer, what: string, told: () => unknown) {
	try {
		let answer = told();
		if (answer instanceof Promise) {
			answer.catch(error =>
				console.error(`[machines] ${issuer.name} failed to hear a machine ${what}:`, error)
			);
		}
	} catch (error) {
		console.error(`[machines] ${issuer.name} failed to hear a machine ${what}:`, error);
	}
}

/** What `issueToken` answers: the new token, or how long until one may be issued. */
export type IssuedToken = { token: string } | { retryAfterMs: number };

/**
 * Durable machine credentials: a bearer token stored only as a hash, and the owner's GitHub App
 * user token pair for that machine, encrypted like hosted browser sessions under a separate key.
 */
export class Machines {
	readonly #storage: StorageAdapter;
	readonly #clock: Clock;
	readonly #options: Options;
	readonly #key: Promise<CryptoKey> | undefined;
	readonly #grants = new Map<string, Grant>();
	readonly #refreshes = new Map<string, Promise<Grant>>();
	readonly #seen = new Map<string, number>();
	readonly #ended = new Set<(machineId: string) => void>();
	readonly #issuers = new Set<MachineIssuer>();
	#migrated = false;

	constructor(storage: StorageAdapter, clock: Clock, options: Options) {
		this.#storage = storage;
		this.#clock = clock;
		this.#options = options;
		this.#key = options.key
			? imported(new Uint8Array(hkdfSync("sha256", options.key, "", MACHINE_CONTEXT, 32)))
			: undefined;
	}

	/** Machines hold their own GitHub credentials; otherwise they borrow the owner's live login. */
	get durable(): boolean {
		return !!this.#key;
	}

	async pair(input: PairMachine): Promise<{ machine: StoredMachine; token: string }> {
		let token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
		let now = this.#clock();
		let machine: StoredMachine = {
			id: crypto.randomUUID(),
			owner: { kind: "user", userId: input.userId },
			label: input.label,
			repositories: input.repositories,
			autoRun: input.autoRun,
			tokenHash: digest(token),
			createdAt: now,
			lastSeenAt: now,
		};
		let grant: Grant | undefined;
		if (input.grant && this.#key) {
			grant = this.#fromGrant(input.grant, 1);
			machine.credentials = await this.#encrypt(machine, grant);
		}
		await this.#storage.machines.create(machine);
		if (grant) this.#grants.set(machine.id, grant);
		return { machine, token };
	}

	/**
	 * Pair a pool machine, which an operator's one-time key, or the Azure VM `resourceId`'s own
	 * attestation, let pair: the server owns it, so it has no owner, no repositories of its own, no
	 * automatic work and no GitHub authorization. Storage refuses a second live machine of one VM.
	 */
	async pairPool(
		label: string,
		resourceId?: string,
	): Promise<{ machine: StoredMachine; token: string }> {
		let token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
		let now = this.#clock();
		let machine: StoredMachine = {
			id: crypto.randomUUID(),
			owner: { kind: "pool" },
			label,
			repositories: [],
			autoRun: false,
			tokenHash: digest(token),
			createdAt: now,
			lastSeenAt: now,
			...(resourceId === undefined ? {} : { resourceId }),
		};
		await this.#storage.machines.create(machine);
		return { machine, token };
	}

	/**
	 * The live machine a bearer token names: its token, or a pending one (`issueToken`), whose first
	 * use makes it the machine's token, so the one it replaced stops working.
	 */
	async authenticate(token: string): Promise<StoredMachine> {
		if (!TOKEN.test(token)) return this.#live(undefined);
		let hash = digest(token);
		let machine = await this.#storage.machines.byToken(hash);
		if (machine && !same(machine.tokenHash, hash)) machine = await this.#promote(machine, hash);
		return this.#live(machine);
	}

	/**
	 * A new token for `machine`, which replaces its token at its first use (`authenticate`). Until
	 * then, and for good if it goes unused for MACHINE_TOKEN_PENDING_MS, the token it was to replace
	 * still works, so a machine that never stored it isn't locked out. One is issued at most every
	 * MACHINE_TOKEN_ISSUE_MS, replacing any still pending; of concurrent calls, one is issued. It is
	 * issued only while the token `machine` was authenticated with is still its token: one replaced
	 * since is refused, so whoever still holds it can't take the machine back.
	 */
	async issueToken(machine: StoredMachine): Promise<IssuedToken> {
		let now = this.#clock();
		let last = Math.max(
			machine.pendingToken?.issuedAt.getTime() ?? 0,
			(machine.tokenIssuedAt ?? machine.createdAt).getTime(),
		);
		if (now.getTime() < last + MACHINE_TOKEN_ISSUE_MS) {
			return { retryAfterMs: last + MACHINE_TOKEN_ISSUE_MS - now.getTime() };
		}
		let token = TOKEN_PREFIX + randomBytes(32).toString("base64url");
		let issued = await this.#storage.machines.issueToken(
			machine.id,
			{
				tokenHash: machine.tokenHash,
				...machine.pendingToken ? { pendingHash: machine.pendingToken.hash } : {},
			},
			{ hash: digest(token), issuedAt: now },
		);
		if (issued) return { token };
		let found = await this.#storage.machines.get(machine.id);
		if (!found || found.revokedAt || !same(found.tokenHash, machine.tokenHash)) {
			throw new MachineError("machine-revoked");
		}
		return { retryAfterMs: MACHINE_TOKEN_ISSUE_MS };
	}

	/**
	 * Makes the pending token `hash` the machine's token, its credentials, which are bound to its
	 * token, encrypted for the new one in the same write. A pending token unused for
	 * MACHINE_TOKEN_PENDING_MS, as the write itself checks, or replaced by a newer one, names no
	 * machine. Of concurrent calls one writes and the others find it written.
	 */
	async #promote(found: StoredMachine, hash: Uint8Array): Promise<StoredMachine | undefined> {
		let machine: StoredMachine | undefined = found;
		for (let attempt = 0; machine; attempt++) {
			if (same(machine.tokenHash, hash) || machine.revokedAt) return machine;
			let pending = machine.pendingToken;
			if (
				!pending || !same(pending.hash, hash)
				|| pending.issuedAt.getTime() + MACHINE_TOKEN_PENDING_MS <= this.#clock().getTime()
			) return undefined;
			if (attempt === 5) {
				throw new Error(`machine ${machine.id} kept changing while its token was replaced`);
			}
			if (machine.credentials && !this.#key) throw new MachineError("machine-reauthorize");
			let grant = machine.credentials ? await this.#grant(machine) : undefined;
			let promoted: StoredMachine = {
				...machine,
				tokenHash: hash,
				tokenIssuedAt: pending.issuedAt,
			};
			delete promoted.pendingToken;
			let next = grant && { ...grant, revision: grant.revision + 1 };
			let credentials = next && await this.#encrypt(promoted, next);
			if (
				await this.#storage.machines.replaceToken(
					machine.id,
					{
						tokenHash: machine.tokenHash,
						pendingHash: hash,
						issuedAfter: new Date(this.#clock().getTime() - MACHINE_TOKEN_PENDING_MS),
						...grant ? { revision: grant.revision } : {},
					},
					credentials,
				)
			) {
				if (next) this.#grants.set(machine.id, next);
				let replaced = { ...promoted, ...credentials ? { credentials } : {} };
				for (let issuer of this.#issuers) {
					tell(issuer, "replaced", () => issuer.replaced(replaced));
				}
				return replaced;
			}
			// Changed since it was read: its credentials by a refresh, or its tokens by another call.
			this.#grants.delete(machine.id);
			machine = await this.#storage.machines.get(machine.id);
		}
		return undefined;
	}

	/**
	 * The machine a bearer token may revoke, revoked already or not: the one whose token it is, or
	 * whose pending token it is while that could still become its token.
	 */
	async revoker(token: string): Promise<StoredMachine | undefined> {
		if (!TOKEN.test(token)) return undefined;
		let hash = digest(token);
		let machine = await this.#storage.machines.byToken(hash);
		if (!machine || same(machine.tokenHash, hash)) return machine;
		let pending = machine.pendingToken;
		return pending && same(pending.hash, hash)
				&& pending.issuedAt.getTime() + MACHINE_TOKEN_PENDING_MS > this.#clock().getTime()
			? machine
			: undefined;
	}

	/** Reload a machine by id, refusing it once revoked or awaiting re-authorization. */
	async current(id: string): Promise<StoredMachine> {
		return this.#live(await this.#storage.machines.get(id));
	}

	#live(machine: StoredMachine | undefined): StoredMachine {
		if (!machine || machine.revokedAt) throw new MachineError("machine-revoked");
		if (machine.reauthorizeAt) throw new MachineError("machine-reauthorize");
		return machine;
	}

	/** Record contact, at most once a minute per machine. */
	async seen(machine: StoredMachine): Promise<void> {
		let now = this.#clock().getTime();
		if (now - (this.#seen.get(machine.id) ?? 0) < SEEN_MS) return;
		this.#seen.set(machine.id, now);
		await this.#storage.machines.seen(machine.id, new Date(now), machine.tokenHash);
	}

	list(userId: string): Promise<StoredMachine[]> {
		return this.#storage.machines.list(userId);
	}

	/** Rename the owner's live machine; false for another person's or a revoked one. */
	rename(id: string, userId: string, label: string): Promise<boolean> {
		return this.#storage.machines.rename(id, userId, label);
	}

	/**
	 * Revoke the owner's machine. With `token`, as the machine revoking itself with it, only while it
	 * is the machine's token, or its pending one that could still become it, checked in the write.
	 */
	async revoke(id: string, userId: string, token?: string): Promise<boolean> {
		let lease = (this.#options.lease ?? noLease)();
		let now = this.#clock();
		return this.#revoked(
			id,
			await this.#storage.machines.revoke(lease, id, userId, now, this.#asking(token, now)),
			found => machineUser(found) === userId,
		);
	}

	/**
	 * An operator revokes a pool machine, as its owner revokes their own; with `token`, as the pool
	 * machine revoking itself with it, only while it is its token (see `revoke`).
	 */
	async revokePool(id: string, token?: string): Promise<boolean> {
		let lease = (this.#options.lease ?? noLease)();
		let now = this.#clock();
		return this.#revoked(
			id,
			await this.#storage.machines.revokePool(lease, id, now, this.#asking(token, now)),
			found => found.owner.kind === "pool",
		);
	}

	/** What a write `token` asks for checks the machine's tokens against, `now`. */
	#asking(token: string | undefined, now: Date) {
		return token === undefined ? undefined : {
			hash: digest(token),
			pendingAfter: new Date(now.getTime() - MACHINE_TOKEN_PENDING_MS),
		};
	}

	/**
	 * After a revocation: one that just happened ends the machine here; one that already had, of a
	 * machine `whose` it was, reads as done; either way its cutoff runs (again), and a failed
	 * cutoff says so.
	 */
	async #revoked(
		id: string,
		revoked: boolean,
		whose: (found: StoredMachine) => boolean,
	): Promise<boolean> {
		if (revoked) {
			this.#forget(id);
			this.#end(id);
		} else {
			let found = await this.#storage.machines.get(id);
			if (!found || !whose(found) || !found.revokedAt) return false;
		}
		try {
			await this.#options.revoked?.(id);
		} catch (error) {
			throw new MachineCutoffError(
				error instanceof Error && error.message ? error.message : "the cutoff failed",
			);
		}
		return true;
	}

	/** Calls `listener` with a machine's id once it is revoked or must be authorized again. */
	onEnded(listener: (machineId: string) => void): () => void {
		this.#ended.add(listener);
		return () => this.#ended.delete(listener);
	}

	/**
	 * Registers what hands out something under a machine's token (`MachineIssuer`): it hears both
	 * when the machine ends and when its token is replaced, so nothing it handed out outlives either.
	 */
	issuer(issuer: MachineIssuer): () => void {
		this.#issuers.add(issuer);
		return () => this.#issuers.delete(issuer);
	}

	/**
	 * A pool machine was spent: everything handed out under it ends now, as its revocation would end
	 * it, rather than at its next use. Every `onEnded` listener hears it, and every issuer ends what
	 * it handed out (`MachineIssuer.ended`); once each was asked, rejects if one couldn't, so the step
	 * that spends the machine is tried again. Its token still says who it is while it is retired.
	 */
	async spent(id: string): Promise<void> {
		this.#heardEnded(id);
		let ended = await Promise.allSettled([...this.#issuers].map(async issuer => issuer.ended(id)));
		let failed = ended.flatMap(result => result.status === "rejected" ? [result.reason] : []);
		if (failed.length === 1) throw failed[0];
		if (failed.length) {
			throw new AggregateError(failed, "some of what a spent machine was handed stays");
		}
	}

	/** The names of the issuers registered (`issuer`). */
	issuers(): string[] {
		return [...this.#issuers].map(issuer => issuer.name);
	}

	#end(id: string): void {
		this.#heardEnded(id);
		for (let issuer of this.#issuers) tell(issuer, "ended", () => issuer.ended(id));
	}

	#heardEnded(id: string): void {
		for (let listener of this.#ended) {
			try {
				listener(id);
			} catch (error) {
				console.error("[machines] reporting an ended machine failed:", error);
			}
		}
	}

	/**
	 * The machine's current GitHub access token, refreshed when it is about to expire or when
	 * `rejected` names it because GitHub refused it.
	 */
	async access(
		machine: StoredMachine,
		rejected?: string,
	): Promise<{ token: string; expiresAt: Date }> {
		let grant = await this.#grant(machine);
		if (
			grant.accessToken === rejected
			|| grant.accessExpiresAt <= this.#clock().getTime() + REFRESH_EARLY_MS
		) grant = await this.#rotate(machine, grant);
		await this.#admitted(machine, grant);
		return { token: grant.accessToken, expiresAt: new Date(grant.accessExpiresAt) };
	}

	/**
	 * Run one idempotent GitHub read with the machine's own token, refreshing it when it is about
	 * to expire and once after a 401. GitHub refusing the authorization marks the machine for
	 * re-authorization; an owner no longer admitted loses the machine.
	 */
	async use<T>(machine: StoredMachine, operation: (token: string) => Promise<T>): Promise<T> {
		let grant = await this.#grant(machine);
		if (grant.accessExpiresAt <= this.#clock().getTime() + REFRESH_EARLY_MS) {
			grant = await this.#rotate(machine, grant);
		}
		await this.#admitted(machine, grant);
		try {
			let answer = await operation(grant.accessToken);
			grant.validAt = this.#clock().getTime();
			return answer;
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 401) throw err;
		}
		let refreshed = await this.#rotate(machine, grant);
		try {
			let answer = await operation(refreshed.accessToken);
			refreshed.validAt = this.#clock().getTime();
			return answer;
		} catch (err) {
			if (!(err instanceof GitHubError) || err.status !== 401) throw err;
			await this.#refusedBy(machine, refreshed);
			return await this.#reauthorize(machine, refreshed);
		}
	}

	async #admitted(machine: StoredMachine, grant: Grant): Promise<void> {
		let userId = machineUser(machine);
		// A pool machine holds no GitHub authorization, so nothing reaches here for one.
		if (userId === undefined) throw new MachineError("machine-reauthorize");
		if (!this.#options.authorize) return;
		if (await this.#options.authorize(userId, grant.accessToken)) return;
		await this.revoke(machine.id, userId).catch((error: unknown) => {
			if (!(error instanceof MachineCutoffError)) throw error;
		});
		throw new MachineError("machine-revoked");
	}

	async #grant(machine: StoredMachine): Promise<Grant> {
		let cached = this.#grants.get(machine.id);
		if (cached) return cached;
		let stored = await this.current(machine.id);
		let read = await this.#decrypt(stored);
		if (!read) throw new MachineError("machine-reauthorize");
		if (read.moved) return this.#move(stored, read.grant);
		this.#grants.set(machine.id, read.grant);
		return read.grant;
	}

	/**
	 * The grant `stored` holds, and whether it was stored under one of the origins the deployment
	 * moved from; none where it holds none that can be read.
	 */
	async #decrypt(stored: StoredMachine): Promise<{ grant: Grant; moved: boolean } | undefined> {
		if (!stored.credentials || !this.#key) return undefined;
		let { revision } = stored.credentials;
		let value: unknown;
		let moved = false;
		for (let origin of [this.#options.origin, ...this.#options.previousOrigins ?? []]) {
			try {
				value = await decrypted(
					await this.#key,
					this.#aad(stored, revision, origin),
					stored.credentials.ciphertext,
				);
				moved = origin !== this.#options.origin;
				break;
			} catch {
				// Stored under another origin, or not at all.
			}
		}
		let grant = value as Partial<Grant> | undefined;
		if (
			typeof grant?.accessToken !== "string" || typeof grant.refreshToken !== "string"
			|| typeof grant.accessExpiresAt !== "number" || typeof grant.refreshExpiresAt !== "number"
		) return undefined;
		// Nothing kept says when GitHub last took it, so no later than the machine's pairing.
		return {
			grant: { ...grant, revision, validAt: stored.createdAt.getTime() } as Grant,
			moved,
		};
	}

	/**
	 * Store a grant read under a previous origin again under the current one, as the next revision
	 * so that only one concurrent move wins; a loser reads whatever the winner stored.
	 */
	async #move(machine: StoredMachine, grant: Grant): Promise<Grant> {
		let next = { ...grant, revision: grant.revision + 1 };
		if (
			await this.#storage.machines.rotate(
				machine.id,
				grant.revision,
				await this.#encrypt(machine, next),
			)
		) {
			if (!this.#migrated) {
				this.#migrated = true;
				console.info("[machines] moved a machine's stored GitHub authorization to APP_ORIGIN");
			}
			this.#grants.set(machine.id, next);
			return next;
		}
		let current = this.#grants.get(machine.id);
		if (current) return current;
		let stored = await this.current(machine.id);
		if (stored.credentials?.revision === grant.revision) {
			throw new MachineError("machine-reauthorize");
		}
		return this.#grant(stored);
	}

	#rotate(machine: StoredMachine, from: Grant): Promise<Grant> {
		let active = this.#refreshes.get(machine.id);
		if (active) return active;
		let refresh = this.#rotateOnce(machine, from);
		this.#refreshes.set(machine.id, refresh);
		void refresh.finally(() => {
			if (this.#refreshes.get(machine.id) === refresh) this.#refreshes.delete(machine.id);
		}).catch(() => {});
		return refresh;
	}

	async #rotateOnce(machine: StoredMachine, from: Grant): Promise<Grant> {
		let current = this.#grants.get(machine.id);
		// Another call already rotated past the token this one saw.
		if (current && current.revision > from.revision) return current;
		if (!this.#options.refresh || from.refreshExpiresAt <= this.#clock().getTime()) {
			return this.#reauthorize(machine, from);
		}
		let issued: GitHubTokenGrant;
		try {
			issued = await this.#options.refresh(from.refreshToken);
		} catch (err) {
			if (err instanceof GitHubTokenError && err.terminal) return this.#refused(machine, from);
			throw err;
		}
		let next = await this.#store(machine.id, from, this.#fromGrant(issued, from.revision + 1));
		this.#options.invalidate?.(from.accessToken);
		if (!next) {
			this.#forget(machine.id);
			await this.current(machine.id);
			throw new MachineError("machine-reauthorize");
		}
		this.#grants.set(machine.id, next);
		return next;
	}

	/**
	 * Stores `next`, the grant GitHub issued for `from`'s refresh token, encrypted for the machine's
	 * token as it is now, never as a caller read it before the token was replaced. Replacing the token
	 * stores `from` again for the new one at the next revision, so `next` goes after that; any other
	 * write since `from` was read stores nothing.
	 */
	async #store(id: string, from: Grant, next: Grant): Promise<Grant | undefined> {
		let revision = from.revision;
		for (let attempt = 0; attempt < 5; attempt++) {
			let stored = await this.#storage.machines.get(id);
			if (!stored?.credentials || stored.revokedAt) return undefined;
			if (stored.credentials.revision !== revision) {
				let held = await this.#decrypt(stored);
				if (held?.grant.refreshToken !== from.refreshToken) return undefined;
				revision = stored.credentials.revision;
			}
			let saved = { ...next, revision: revision + 1 };
			if (await this.#storage.machines.rotate(id, revision, await this.#encrypt(stored, saved))) {
				return saved;
			}
		}
		return undefined;
	}

	/**
	 * GitHub refused the refresh token. Another instance may have spent it and saved a newer
	 * revision, which this call then uses; otherwise the machine needs re-authorization, marked only
	 * while the refused revision is still the stored one.
	 */
	async #refused(machine: StoredMachine, from: Grant): Promise<Grant> {
		let newer = await this.#newer(machine, from);
		if (newer) return newer;
		if (!await this.#storage.machines.reauthorize(machine.id, from.revision, this.#clock())) {
			// Rotated between the read and the mark.
			newer = await this.#newer(machine, from);
			if (newer) return newer;
		}
		await this.#refusedBy(machine, from);
		this.#forget(machine.id);
		this.#end(machine.id);
		throw new MachineError("machine-reauthorize");
	}

	/** The stored credentials, when another instance has rotated past `from`. */
	async #newer(machine: StoredMachine, from: Grant): Promise<Grant | undefined> {
		this.#forget(machine.id);
		let stored = await this.#grant(machine);
		return stored.revision > from.revision ? stored : undefined;
	}

	/** Tells whoever listens that GitHub refused `grant`, never failing what heard the refusal. */
	async #refusedBy(machine: StoredMachine, grant: Grant): Promise<void> {
		// A pool machine holds no person's authorization.
		let userId = machineUser(machine);
		if (userId === undefined) return;
		await this.#options.refused?.(userId, new Date(grant.validAt)).catch(error =>
			console.error(`[machines] recording GitHub's refusal of machine ${machine.id} failed:`, error)
		);
	}

	async #reauthorize(machine: StoredMachine, grant: Grant): Promise<never> {
		await this.#storage.machines.reauthorize(machine.id, grant.revision, this.#clock());
		this.#forget(machine.id);
		this.#end(machine.id);
		throw new MachineError("machine-reauthorize");
	}

	#forget(id: string) {
		let grant = this.#grants.get(id);
		if (grant) this.#options.invalidate?.(grant.accessToken);
		this.#grants.delete(id);
	}

	#fromGrant(grant: GitHubTokenGrant, revision: number): Grant {
		let now = this.#clock().getTime();
		return {
			accessToken: grant.accessToken,
			accessExpiresAt: now + grant.accessExpiresIn * 1_000,
			refreshToken: grant.refreshToken,
			refreshExpiresAt: now + grant.refreshExpiresIn * 1_000,
			revision,
			validAt: now,
		};
	}

	#aad(machine: StoredMachine, revision: number, origin = this.#options.origin): string {
		return JSON.stringify([
			MACHINE_CONTEXT,
			origin,
			this.#options.clientId,
			machine.id,
			machineUser(machine) ?? null,
			Buffer.from(machine.tokenHash).toString("base64url"),
			revision,
		]);
	}

	async #encrypt(machine: StoredMachine, grant: Grant): Promise<MachineCredentials> {
		let { revision, validAt: _validAt, ...payload } = grant;
		return {
			revision,
			ciphertext: await encrypted(await this.#key!, this.#aad(machine, revision), payload),
		};
	}
}
