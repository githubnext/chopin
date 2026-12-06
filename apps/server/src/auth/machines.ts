import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { MACHINE_TOKEN_ISSUE_MS, MACHINE_TOKEN_PENDING_MS } from "@chopin/protocol/connector";

import { machineUser } from "../storage/model";
import type { Lease, PoolImageChallengeUse, StoredMachine } from "../storage/model";
import type { PoolWorkRevoke } from "../storage/pool-work";
import type { MachineWithRefusal, StorageAdapter } from "../storage/port";

/** Contact is recorded at most this often, so a polling connector does not write on every call. */
const SEEN_MS = 60_000;
const TOKEN_PREFIX = "chopin_m_";
const TOKEN = /^chopin_m_[A-Za-z0-9_-]{43}$/;

type Clock = () => Date;

/** Machine refusals the connector must stop on rather than retry. */
export class MachineError extends Error {
	constructor(readonly code: "machine-revoked") {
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

type Options = {
	/**
	 * The deployment's SESSION_ENCRYPTION_KEY, which what machines are handed for their launches is
	 * kept under; without it, as under AUTH_MODE=local, they are handed none of it.
	 */
	key?: Uint8Array;
	/**
	 * The writer lease this process holds, which a revocation is written under: revoking ends the
	 * machine's launches' AI authority, which only the lease's holder counts. Without it, or once the
	 * process no longer holds it, a revocation is refused.
	 */
	lease?: () => Lease;
	revoked?: (machineId: string) => Promise<void>;
};

function noLease(): Lease {
	throw new Error("storage writer lease is unavailable");
}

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
 * or key. All it handed out ends when the machine ends (`ended`: revoked, or spent) and when the machine's token is replaced (`replaced`: all handed out under another token
 * than `machine.tokenHash`, which is the machine's now). Each issuer answers both, so a new one
 * can't miss either. Each runs in this process; another process's are checked as they are next
 * used (`sameToken`).
 */
export type MachineIssuer = {
	name: string;
	ended(machineId: string): unknown;
	replaced(machine: StoredMachine, previousTokenHash: Uint8Array): unknown;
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
 * Paired machines: each known by a bearer token stored only as a hash. No machine holds a GitHub
 * authorization of its own.
 */
export class Machines {
	readonly #storage: StorageAdapter;
	readonly #clock: Clock;
	readonly #options: Options;
	readonly #seen = new Map<string, number>();
	readonly #ended = new Set<(machineId: string) => void>();
	readonly #issuers = new Set<MachineIssuer>();

	constructor(storage: StorageAdapter, clock: Clock, options: Options) {
		this.#storage = storage;
		this.#clock = clock;
		this.#options = options;
	}

	/**
	 * Whether machines are handed anything for their launches here (Planner credentials, App tokens,
	 * AI launches, database logins), which this deployment's key keeps; none under AUTH_MODE=local.
	 */
	get durable(): boolean {
		return !!this.#options.key;
	}

	/**
	 * Pair a pool machine, which an operator's one-time key, or the Azure VM `resourceId`'s own
	 * attestation, let pair: the server owns it, so it has no owner, no repositories of its own, no
	 * automatic work and no GitHub authorization. Storage refuses a second live machine of one VM.
	 * It is stored with the `capabilities` it paired with, so no read of the pool finds it without
	 * the OS and size it said.
	 */
	async pairPool(
		label: string,
		resourceId?: string,
		verified?: { vmId: string; challenge: PoolImageChallengeUse },
		snapshotEnrollment = false,
		capabilities?: string[],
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
			...(verified ? { vmId: verified.vmId } : {}),
			...(capabilities ? { capabilities: [...capabilities] } : {}),
		};
		await this.#storage.machines.create(machine, verified?.challenge, snapshotEnrollment);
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
	 * Makes the pending token `hash` the machine's token. A pending token unused for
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
			let replaced: StoredMachine = {
				...machine,
				tokenHash: hash,
				tokenIssuedAt: pending.issuedAt,
			};
			delete replaced.pendingToken;
			if (
				await this.#storage.machines.replaceToken(machine.id, {
					tokenHash: machine.tokenHash,
					pendingHash: hash,
					issuedAfter: new Date(this.#clock().getTime() - MACHINE_TOKEN_PENDING_MS),
				})
			) {
				let previousTokenHash = machine.tokenHash;
				for (let issuer of this.#issuers) {
					tell(issuer, "replaced", () => issuer.replaced(replaced, previousTokenHash));
				}
				return replaced;
			}
			// Changed since it was read: its tokens, by another call.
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

	/** Reload a machine by id, refusing it once revoked. */
	async current(id: string): Promise<StoredMachine> {
		return this.#live(await this.#storage.machines.get(id));
	}

	/**
	 * `current`, with GitHub's refusal of `userId` read in the same step (`getWithRefusal`), as both
	 * were at one moment.
	 */
	async currentWithRefusal(
		id: string,
		userId: string,
	): Promise<Omit<MachineWithRefusal, "machine"> & { machine: StoredMachine }> {
		let { machine, ...refusal } = await this.#storage.machines.getWithRefusal(id, userId);
		return { machine: this.#live(machine), ...refusal };
	}

	#live(machine: StoredMachine | undefined): StoredMachine {
		if (!machine || machine.revokedAt) throw new MachineError("machine-revoked");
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

	/**
	 * Revoke live pool machine `id`, as `revokePool` does, only while the work storage records on it
	 * hashes to `expectWorkHash` (`PoolWork`): else nothing is revoked, and the work as it is now is
	 * answered. With `signer`, its snapshot signer goes with it. A revocation that happens ends the
	 * machine here and runs its cutoff, as `revokePool`'s does; where that fails, the answer carries
	 * it (`cutoff`) beside the work it ended.
	 */
	async revokePoolIfWork(
		id: string,
		expectWorkHash: string,
		signer: boolean,
	): Promise<PoolWorkRevoke & { cutoff?: MachineCutoffError }> {
		let lease = (this.#options.lease ?? noLease)();
		let answer = await this.#storage.machines.revokePoolIfWork(
			lease,
			id,
			this.#clock(),
			expectWorkHash,
			signer,
		);
		if (!answer.revoked) return answer;
		try {
			await this.#revoked(id, true, found => found.owner.kind === "pool");
		} catch (error) {
			if (error instanceof MachineCutoffError) return { ...answer, cutoff: error };
			throw error;
		}
		return answer;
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
		if (revoked) this.#end(id);
		else {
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

	/** Calls `listener` with a machine's id once it is revoked or spent. */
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
}
