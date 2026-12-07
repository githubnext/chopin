import type { SQL, TransactionSQL } from "bun";
import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import type { UnsavedThing } from "@chopin/protocol/reasons";
import { conflict, PoolImageProofRequired, PoolVmMappingMissing, WriteGivenUp } from "../errors";
import {
	machineUser,
	POOL_IMAGE_CHALLENGE_CAP,
	POOL_IMAGE_MACHINE_CHALLENGE_CAP,
	POOL_IMAGE_NONCE_QUARANTINE_MS,
} from "../model";
import type {
	BaseAsk,
	BasePush,
	BaseRecorded,
	BasesCollection,
	BuilderLeaseRecord,
	CollectionItem,
	CreateMachine,
	DocumentCollection,
	EarlierRunner,
	ForkCopy,
	ForkStarted,
	KeptGeneration,
	Lease,
	MachineRepository,
	MachineTokens,
	MachineVmProblem,
	MemoryImage,
	PendingMachineToken,
	PlannerRecord,
	PoolImageChallenge,
	PoolImageChallengeUse,
	PoolImageReservation,
	PoolKeyChallenge,
	PoolOs,
	SnapshotAccess,
	SnapshotAttachState,
	SnapshotBase,
	SnapshotChange,
	SnapshotDeployment,
	SnapshotGeneration,
	SnapshotKeyPurpose,
	SnapshotMemory,
	SnapshotState,
	SnapshotUsage,
	SnapshotView,
	StoredMachine,
	StoredSnapshotBaseKey,
	StoredSnapshotKey,
	UnfinishedCollection,
} from "../model";
import type { MachineStore } from "../port";
import { poolWorkOf, type PoolWorkRevoke, type PoolWorkRow } from "../pool-work";

type MachineRow = {
	id: string;
	kind: "user" | "pool";
	userId: string | null;
	label: string;
	repositories: MachineRepository[] | string;
	autoRun: boolean;
	tokenHash: Uint8Array;
	tokenIssuedAt: Date | string | null;
	pendingTokenHash: Uint8Array | null;
	pendingTokenIssuedAt: Date | string | null;
	ciphertext: Uint8Array | null;
	revision: string | number | null;
	createdAt: Date | string;
	lastSeenAt: Date | string;
	reauthorizeAt: Date | string | null;
	revokedAt: Date | string | null;
	vmProblem: MachineVmProblem | string | null;
	resourceLimits: ResourceLimits | string | null;
	resourceReport: ResourcesReport | string | null;
	capabilities: string[] | string | null;
	drainingAt: Date | string | null;
	resourceId: string | null;
	vmId: string | null;
	helperPublicKey: string | null;
	snapshotSignerRevokedAt: Date | string | null;
	snapshotModeChain: string | null;
	snapshotMode: "image" | "legacy" | null;
	runnerKey: string | null;
	leasedDocument: string | null;
	leasedTo: string | null;
	leasedAt: Date | string | null;
	spentAt: Date | string | null;
	deletedAt: Date | string | null;
	plannerSaved: boolean | null;
	plannerTurn: number | null;
	plannerTurnId: string | null;
	plannerJobs: Record<string, string> | string | null;
	plannerUnsaved: UnsavedThing[] | string | null;
};

const COLUMNS = `id, kind, user_id AS "userId", label, repositories, auto_run AS "autoRun",
	token_hash AS "tokenHash", token_issued_at AS "tokenIssuedAt",
	pending_token_hash AS "pendingTokenHash", pending_token_issued_at AS "pendingTokenIssuedAt",
	credential_ciphertext AS ciphertext, credential_revision AS revision,
	created_at AS "createdAt", last_seen_at AS "lastSeenAt", reauthorize_at AS "reauthorizeAt",
	revoked_at AS "revokedAt", vm_problem AS "vmProblem", resource_limits AS "resourceLimits",
	resource_report AS "resourceReport", capabilities, draining_at AS "drainingAt",
	resource_id AS "resourceId", vm_id AS "vmId", helper_public_key AS "helperPublicKey",
	snapshot_signer_revoked_at AS "snapshotSignerRevokedAt",
	snapshot_mode_chain AS "snapshotModeChain", snapshot_mode AS "snapshotMode",
	runner_key AS "runnerKey", leased_document AS "leasedDocument",
	leased_to AS "leasedTo", leased_at AS "leasedAt", spent_at AS "spentAt", deleted_at AS "deletedAt",
	planner_saved AS "plannerSaved", planner_turn AS "plannerTurn",
	planner_turn_id AS "plannerTurnId", planner_jobs AS "plannerJobs",
	planner_unsaved AS "plannerUnsaved"`;

/** A jsonb column, which the driver may hand back as text. */
function parsed<T>(value: T | string): T {
	return typeof value === "string" ? JSON.parse(value) : value;
}

function machine(row: MachineRow): StoredMachine {
	return {
		id: row.id,
		owner: row.kind === "pool" || row.userId === null
			? { kind: "pool" }
			: { kind: "user", userId: row.userId },
		label: row.label,
		repositories: typeof row.repositories === "string"
			? JSON.parse(row.repositories)
			: row.repositories,
		autoRun: row.autoRun,
		tokenHash: new Uint8Array(row.tokenHash),
		...(row.tokenIssuedAt ? { tokenIssuedAt: new Date(row.tokenIssuedAt) } : {}),
		...(row.pendingTokenHash && row.pendingTokenIssuedAt
			? {
				pendingToken: {
					hash: new Uint8Array(row.pendingTokenHash),
					issuedAt: new Date(row.pendingTokenIssuedAt),
				},
			}
			: {}),
		...(row.ciphertext && row.revision !== null
			? {
				credentials: { ciphertext: new Uint8Array(row.ciphertext), revision: Number(row.revision) },
			}
			: {}),
		createdAt: new Date(row.createdAt),
		lastSeenAt: new Date(row.lastSeenAt),
		...(row.reauthorizeAt ? { reauthorizeAt: new Date(row.reauthorizeAt) } : {}),
		...(row.revokedAt ? { revokedAt: new Date(row.revokedAt) } : {}),
		...(row.vmProblem
			? { vmProblem: typeof row.vmProblem === "string" ? JSON.parse(row.vmProblem) : row.vmProblem }
			: {}),
		...(row.resourceLimits ? { resourceLimits: parsed(row.resourceLimits) } : {}),
		...(row.resourceReport ? { resourceReport: parsed(row.resourceReport) } : {}),
		...(row.capabilities ? { capabilities: parsed(row.capabilities) } : {}),
		...(row.drainingAt ? { drainingAt: new Date(row.drainingAt) } : {}),
		...(row.resourceId ? { resourceId: row.resourceId } : {}),
		...(row.vmId ? { vmId: row.vmId } : {}),
		...(row.helperPublicKey ? { helperPublicKey: row.helperPublicKey } : {}),
		...(row.snapshotSignerRevokedAt
			? { snapshotSignerRevokedAt: new Date(row.snapshotSignerRevokedAt) }
			: {}),
		...(row.snapshotMode && row.snapshotModeChain
			? { snapshotMode: { chain: row.snapshotModeChain, kind: row.snapshotMode } }
			: {}),
		...(row.runnerKey && row.leasedDocument && row.leasedTo && row.leasedAt
			? {
				lease: {
					key: row.runnerKey,
					document: row.leasedDocument,
					userId: row.leasedTo,
					at: new Date(row.leasedAt),
				},
			}
			: {}),
		...(row.runnerKey?.startsWith(BUILDER_KEY) && row.leasedAt
			? { builder: { id: row.runnerKey.slice(BUILDER_KEY.length), at: new Date(row.leasedAt) } }
			: {}),
		...(row.spentAt ? { spentAt: new Date(row.spentAt) } : {}),
		...(row.deletedAt ? { deletedAt: new Date(row.deletedAt) } : {}),
		...(row.plannerSaved === null ? {} : { plannerSaved: row.plannerSaved }),
		...(row.plannerTurn === null ? {} : { plannerTurn: row.plannerTurn }),
		...(row.plannerTurnId === null ? {} : { plannerTurnId: row.plannerTurnId }),
		...(row.plannerJobs === null || !Object.keys(parsed(row.plannerJobs)).length
			? {}
			: { plannerJobs: parsed(row.plannerJobs) }),
		...(row.plannerUnsaved === null || !parsed(row.plannerUnsaved).length
			? {}
			: { plannerUnsaved: parsed(row.plannerUnsaved) }),
	};
}

/** What a builder's `runner_key` starts with, before its builder lease's id. */
const BUILDER_KEY = "builder:";
type KeyRow = Omit<StoredSnapshotKey, "wrapped"> & { wrapped: Uint8Array | Buffer };
/** A memory key version kept already, which rolls back its issue. */
class IssueConflict extends Error {}
const KEY_COLUMNS = `document, purpose, version, wrapper_id AS "wrapperId", wrapped`;
/** `KEY_COLUMNS` of `snapshot_keys k`. */
const K_KEY_COLUMNS = `k.document, k.purpose, k.version, k.wrapper_id AS "wrapperId", k.wrapped`;
/**
 * Whether the machine that signed a saved point is gone, or its signing revoked, as a wake reads it:
 * its row held `FOR SHARE` until the transaction ends, so it isn't revoked before then.
 */
async function signerRevoked(transaction: TransactionSQL, signerMachineId: string) {
	let [signer] = await transaction<{ revoked: boolean }[]>`
		SELECT snapshot_signer_revoked_at IS NOT NULL AS revoked FROM machines
		WHERE id = ${signerMachineId} FOR SHARE
	`;
	return !signer || signer.revoked;
}
type CopyRow = {
	id: string;
	destination: string;
	machineId: string;
	leasedAt: Date | string;
	expiresAt: Date | string;
	outcome: ForkCopy["outcome"] | null;
};
const COPY_COLUMNS = `fork_copies.id::text AS id, fork_copies.destination,
	fork_copies.machine_id AS "machineId", fork_copies.leased_at AS "leasedAt",
	fork_copies.expires_at AS "expiresAt", fork_copies.outcome`;
function forkCopy(row: CopyRow): ForkCopy {
	return {
		id: row.id,
		destination: row.destination,
		machineId: row.machineId,
		leasedAt: new Date(row.leasedAt),
		expiresAt: new Date(row.expiresAt),
		...(row.outcome ? { outcome: row.outcome } : {}),
	};
}
type BaseKeyRow = Omit<StoredSnapshotBaseKey, "wrapped"> & { wrapped: Uint8Array | Buffer };
const BASE_KEY_COLUMNS =
	`repository_id AS "repositoryId", version, wrapper_id AS "wrapperId", wrapped`;
function snapshotBaseKey(row: BaseKeyRow): StoredSnapshotBaseKey {
	return { ...row, wrapped: new Uint8Array(row.wrapped) };
}
function snapshotKey(row: KeyRow): StoredSnapshotKey {
	return { ...row, wrapped: new Uint8Array(row.wrapped) };
}
type GenerationRow = Omit<SnapshotGeneration, "generation" | "recordedAt" | "aliasedFrom"> & {
	generation: string;
	recordedAt: Date | string;
	aliasedFrom: string | null;
};
const GENERATION_COLUMNS = `generation::text AS generation, base_id AS "baseId", digest,
	turn_id AS turn, signer_key_id AS "signerKeyId", signer_machine_id AS "signerMachineId",
	recorded_at AS "recordedAt", attestation_fingerprint AS "attestationFingerprint",
	snapshot_id AS "snapshotId", manifest_sha256 AS "manifestSha256", aliased_from::text AS "aliasedFrom"`;
function generationRecord(
	{ generation, recordedAt, aliasedFrom, ...row }: GenerationRow,
): SnapshotGeneration {
	return {
		...row,
		generation: Number(generation),
		recordedAt: new Date(recordedAt).getTime(),
		...(aliasedFrom === null ? {} : { aliasedFrom: Number(aliasedFrom) }),
	};
}
/** What a bases collection of a repository takes alone, and a base pin or a builder shares. */
const BASES_LOCK = "chopin:snapshot-bases:";
/** The scope of a collection of a repository's bases in `snapshot_collections`. */
function basesScope(repositoryId: string) {
	return `bases:${repositoryId}`;
}

type BuilderLeaseRow = {
	id: string;
	machineId: string;
	baseId: string;
	repositoryId: string;
	repositoryOwner: string;
	repositoryName: string;
	commit: string;
	os: PoolOs;
	image: string;
	keyId: string;
	leasedAt: Date | string;
	expiresAt: Date | string;
	wantedRevision?: number | string | null;
};

const BUILDER_COLUMNS = `id, machine_id AS "machineId", base_id AS "baseId",
	repository_id AS "repositoryId", repository_owner AS "repositoryOwner",
	repository_name AS "repositoryName", commit_sha AS "commit", os, image, key_id AS "keyId",
	leased_at AS "leasedAt", expires_at AS "expiresAt", wanted_revision AS "wantedRevision"`;

function builderLease(row: BuilderLeaseRow): BuilderLeaseRecord {
	let { wantedRevision, ...rest } = row;
	return {
		...rest,
		leasedAt: new Date(row.leasedAt),
		expiresAt: new Date(row.expiresAt),
		...wantedRevision === null || wantedRevision === undefined
			? {}
			: { wantedRevision: Number(wantedRevision) },
	};
}

type BaseRow = Omit<SnapshotBase, "recordedAt" | "guestBase"> & {
	guestBase: string | null;
	recordedAt: Date | string;
};

const BASE_COLUMNS = `id, builder_lease_id AS "builderLease", repository_id AS "repositoryId", os,
	image, kind, digest, guest_base AS "guestBase", content_id AS "contentId",
	raw_sha256 AS "rawSha256", compact_sha256 AS "compactSha256", machine_id AS "machineId",
	key_id AS "keyId", recorded_at AS "recordedAt"`;

function base({ guestBase, ...row }: BaseRow): SnapshotBase {
	return {
		...row,
		...(guestBase === null ? {} : { guestBase }),
		recordedAt: new Date(row.recordedAt),
	};
}

/** Whether `error` is PostgreSQL's unique violation. */
function unique(error: unknown): boolean {
	return (error as { errno?: unknown; code?: unknown } | undefined)?.errno === "23505"
		|| (error as { code?: unknown } | undefined)?.code === "23505";
}

/** A transaction whose write was given up before it began: it rolls back as it starts. */
class GivenUp extends Error {}

/**
 * Run a write its caller waits for `within` milliseconds at most. Its transaction calls `begin`
 * first: before the bound that returns the milliseconds left, for its statement and lock timeouts;
 * once the bound has passed, or the caller stopped waiting, it throws and the transaction rolls
 * back. At the bound the caller hears `WriteGivenUp`: with nothing written where the transaction
 * hadn't begun, else with `ended`, as it may still land until it ends.
 */
function landsWithin<T>(
	action: string,
	within: number,
	write: (begin: () => number) => Promise<T>,
): Promise<T> {
	let deadline = performance.now() + within;
	let state: "waiting" | "begun" | "given-up" = "waiting";
	let message = `cannot ${action} within ${within} ms`;
	return new Promise<T>((resolve, reject) => {
		let begin = () => {
			let left = Math.ceil(deadline - performance.now());
			if (state === "waiting" && left <= 0) {
				// Past the bound before the timer has run: given up now, before anything is written.
				state = "given-up";
				reject(new WriteGivenUp(`${message}, so nothing was written`));
			}
			if (state === "given-up") throw new GivenUp();
			state = "begun";
			return left;
		};
		let written = write(begin);
		let timer = setTimeout(() => {
			if (state === "waiting") {
				state = "given-up";
				reject(new WriteGivenUp(`${message}, so nothing was written`));
			} else if (state === "begun") {
				state = "given-up";
				reject(
					new WriteGivenUp(
						`${message}; it may still be written until its transaction ends`,
						written.then(() => {}, () => {}),
					),
				);
			}
		}, within);
		written.then(
			value => {
				clearTimeout(timer);
				resolve(value);
			},
			error => {
				clearTimeout(timer);
				reject(error);
			},
		);
	});
}

export class PostgresMachineStore implements MachineStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		/**
		 * Throws unless `lease` is held, in the transaction a revocation is written in. `shared` runs
		 * beside other shared fenced writes, for a single-row write whose WHERE decides it.
		 */
		private fence: (
			transaction: TransactionSQL,
			lease: Lease,
			mode?: "exclusive" | "shared",
		) => Promise<void>,
		/** Told once a revocation settles, committed or not, before its caller hears so. */
		private revoked: () => void,
	) {}
	create(input: CreateMachine, challenge?: PoolImageChallengeUse, snapshotEnrollment = false) {
		return this.run("pair machine", () =>
			this.sql.begin(async transaction => {
				if (!challenge && input.resourceId) {
					await this.#lockPoolResource(transaction, input.resourceId);
					if (snapshotEnrollment) {
						let mapped =
							await transaction`SELECT 1 FROM pool_vm_mappings WHERE resource_id = ${input.resourceId}`;
						if (mapped.length) throw new PoolImageProofRequired();
					}
				}
				if (challenge) {
					if (!input.vmId || !input.resourceId) {
						throw new PoolVmMappingMissing();
					}
					await this.#lockPoolVm(transaction, input.vmId, input.resourceId);
					let blocked = await transaction`
						SELECT 1 FROM pool_attestations a LEFT JOIN machines m ON m.id = a.machine_id
						WHERE a.resource_id = ${input.resourceId} AND (
							a.windows_fenced OR (a.machine_id IS NOT NULL AND m.revoked_at IS NULL)
							OR (m.vm_id IS NULL AND a.superseded_vm_id IS DISTINCT FROM ${input.vmId}::uuid)
						)
					`;
					if (blocked.length) throw conflict("The Azure resource already paired or was fenced");
					if (!await this.#consumePairNonce(transaction, challenge, input.createdAt)) {
						throw conflict("pool image challenge no longer usable");
					}
					let tombstone = await transaction`
						INSERT INTO pool_vm_tombstones (vm_id) VALUES (${input.vmId}::uuid)
						ON CONFLICT (vm_id) DO NOTHING RETURNING vm_id
					`;
					if (!tombstone.length) throw new PoolVmMappingMissing();
					let mapped = await transaction`
						UPDATE pool_vm_mappings SET consumed = true
						WHERE resource_id = ${input.resourceId ?? null} AND vm_id = ${input.vmId ?? null}::uuid
							AND NOT consumed
						RETURNING resource_id
					`;
					if (!mapped.length) throw new PoolVmMappingMissing();
					// A revoked machine that had this VM's resource ID gives it up to the VM now
					// there, keeping it beside, so each resource ID stays on one machine row.
					await transaction`
						UPDATE machines SET superseded_resource_id = resource_id, resource_id = NULL
						WHERE resource_id = ${input.resourceId} AND revoked_at IS NOT NULL
					`;
				}
				await transaction`
				INSERT INTO machines (
					id, kind, user_id, label, repositories, auto_run, token_hash,
					credential_ciphertext, credential_revision, created_at, last_seen_at, resource_id, vm_id,
					capabilities
				) VALUES (
					${input.id}, ${input.owner.kind}, ${machineUser(input) ?? null}, ${input.label}, ${
					JSON.stringify(input.repositories)
				}::text::jsonb,
					${input.autoRun}, ${input.tokenHash}, ${input.credentials?.ciphertext ?? null},
					${input.credentials?.revision ?? null}, ${input.createdAt}, ${input.lastSeenAt},
					${input.resourceId ?? null}, ${input.vmId ?? null}::uuid,
					${input.capabilities ? JSON.stringify(input.capabilities) : null}::text::jsonb
				)
			`;
				if (input.resourceId !== undefined && challenge) {
					let recorded = await transaction`
						INSERT INTO pool_attestations (resource_id, machine_id, paired_at)
						VALUES (${input.resourceId}, ${input.id}, ${input.createdAt})
						ON CONFLICT (resource_id) DO UPDATE SET machine_id = EXCLUDED.machine_id, paired_at = EXCLUDED.paired_at
						WHERE (pool_attestations.machine_id IS NULL AND pool_attestations.superseded_vm_id = ${input
						.vmId!}::uuid)
							OR EXISTS (SELECT 1 FROM machines WHERE id = pool_attestations.machine_id AND revoked_at IS NOT NULL
								AND (vm_id IS NOT NULL OR pool_attestations.superseded_vm_id = ${input
						.vmId!}::uuid))
						RETURNING resource_id
					`;
					if (!recorded.length) throw conflict("The Azure resource already paired or was fenced");
				} else if (input.resourceId !== undefined) {
					await transaction`
						INSERT INTO pool_attestations (resource_id, machine_id, paired_at)
						VALUES (${input.resourceId}, ${input.id}, ${input.createdAt})
					`;
				}
			}));
	}
	async #consumePairNonce(
		transaction: TransactionSQL,
		challenge: PoolImageChallengeUse,
		now: Date,
	) {
		await transaction`
			DELETE FROM pool_pair_nonces WHERE nonce IN (
				SELECT nonce FROM pool_pair_nonces
				WHERE expires_at <= least(${now}::timestamptz, clock_timestamp()) - (${POOL_IMAGE_NONCE_QUARANTINE_MS} * interval '1 millisecond')
				ORDER BY expires_at LIMIT 64
			)
		`;
		let used = await transaction`
			INSERT INTO pool_pair_nonces (nonce, expires_at)
			SELECT ${challenge.nonce}, ${challenge.expiresAt}::timestamptz
			WHERE ${challenge.expiresAt}::timestamptz > greatest(${now}::timestamptz, clock_timestamp())
				AND ${challenge.documentExpiresAt}::timestamptz > greatest(${now}::timestamptz, clock_timestamp())
			ON CONFLICT (nonce) DO NOTHING
			RETURNING nonce
		`;
		return used.length > 0;
	}
	poolVmCanPair(resourceId: string) {
		// Asked for anyone who can reach the server: its connection is given back within 2 seconds.
		return this.run("find an Azure VM ready to pair", () =>
			this.sql.begin(async transaction => {
				await transaction`SET LOCAL statement_timeout = 2000`;
				let ready = await transaction`
					SELECT 1 FROM pool_vm_mappings WHERE resource_id = ${resourceId} AND NOT consumed
					AND NOT EXISTS (SELECT 1 FROM machines WHERE resource_id = ${resourceId} AND revoked_at IS NULL)
				`;
				return ready.length > 0;
			}));
	}
	async #consumePoolImageChallenge(
		transaction: TransactionSQL,
		challenge: PoolImageChallengeUse,
		now: Date,
	) {
		let rows = await transaction`
			UPDATE pool_image_challenges SET consumed_at = clock_timestamp()
			WHERE nonce = ${challenge.nonce} AND purpose = ${challenge.purpose} AND payload = ${challenge.payload}
				AND consumed_at IS NULL AND expires_at > greatest(${now}::timestamptz, clock_timestamp())
				AND ${challenge.documentExpiresAt}::timestamptz > greatest(${now}::timestamptz, clock_timestamp())
			RETURNING nonce
		`;
		return rows.length > 0;
	}
	poolImageChallenge(nonce: string, now: Date) {
		return this.run("read pool image challenge", async () => {
			let [row] = await this.sql<PoolImageChallenge[]>`
				SELECT nonce, purpose, payload, issued_at AS "issuedAt", expires_at AS "expiresAt"
				FROM pool_image_challenges
				WHERE nonce = ${nonce} AND consumed_at IS NULL AND expires_at > ${now}
			`;
			return row
				&& { ...row, issuedAt: new Date(row.issuedAt), expiresAt: new Date(row.expiresAt) };
		});
	}
	reservePoolImageChallenge(
		challenge: PoolKeyChallenge,
		now: Date,
	): Promise<PoolImageReservation> {
		return this.run("reserve pool image challenge", () =>
			this.sql.begin(async transaction => {
				await transaction`SELECT pg_advisory_xact_lock(2043237435)`;
				await transaction`
					DELETE FROM pool_image_challenges WHERE nonce IN (
						SELECT nonce FROM pool_image_challenges
						WHERE expires_at <= least(${now}::timestamptz, clock_timestamp()) - (${POOL_IMAGE_NONCE_QUARANTINE_MS} * interval '1 millisecond')
						ORDER BY expires_at LIMIT 64
					)
				`;
				let [capacity] = await transaction<
					{
						available: boolean;
						machineFull: boolean;
						globalRetry: number;
						machineRetry: number | null;
					}[]
				>`
					SELECT count(*) < ${POOL_IMAGE_CHALLENGE_CAP} AS available,
						count(*) FILTER (WHERE machine_id = ${challenge.machineId} AND consumed_at IS NULL) >= ${POOL_IMAGE_MACHINE_CHALLENGE_CAP} AS "machineFull",
						ceil(EXTRACT(EPOCH FROM (min(expires_at) - statement_timestamp())))::int AS "globalRetry",
						ceil(EXTRACT(EPOCH FROM ((min(expires_at) FILTER (WHERE machine_id = ${challenge.machineId} AND consumed_at IS NULL)) - statement_timestamp())))::int AS "machineRetry"
					FROM pool_image_challenges
					WHERE expires_at > statement_timestamp()
				`;
				if (capacity && (!capacity.available || capacity.machineFull)) {
					return {
						retryAfter: Math.max(
							capacity.available ? 0 : capacity.globalRetry,
							capacity.machineFull ? capacity.machineRetry ?? 1 : 0,
						),
					};
				}
				let rows = await transaction`
					INSERT INTO pool_image_challenges (nonce, purpose, machine_id, payload, issued_at, expires_at)
					VALUES (${challenge.nonce}, ${challenge.purpose}, ${challenge.machineId}, ${challenge.payload},
						${challenge.issuedAt}, ${challenge.expiresAt})
					ON CONFLICT (nonce) DO NOTHING
					RETURNING nonce
				`;
				return rows.length ? "reserved" : "collision";
			}));
	}
	#lockPoolResource(transaction: TransactionSQL, resourceId: string) {
		return transaction`SELECT pg_advisory_xact_lock(2043237437, hashtext(${resourceId}))`;
	}
	async #lockPoolVm(transaction: TransactionSQL, vmId: string, resourceId: string) {
		await transaction`SELECT pg_advisory_xact_lock(2043237436, hashtext(${vmId}))`;
		await this.#lockPoolResource(transaction, resourceId);
	}
	/**
	 * Whether the scaler token with this digest is live, holding its row against a revocation until
	 * the transaction ends: a revocation stored first is seen here, and one that comes later waits.
	 */
	async #scalerLive(transaction: TransactionSQL, scaler: Uint8Array) {
		let rows = await transaction`
			SELECT 1 FROM pool_scaler_tokens WHERE digest = ${scaler} AND revoked_at IS NULL FOR SHARE
		`;
		return rows.length > 0;
	}
	registerPoolVm(
		scaler: Uint8Array,
		resourceId: string,
		vmId: string,
		createdAt?: Date,
		scaleSet?: string,
	) {
		return this.run("register an Azure VM for pairing", () =>
			this.sql.begin(async transaction => {
				if (!await this.#scalerLive(transaction, scaler)) return "unauthorized" as const;
				await this.#lockPoolVm(transaction, vmId, resourceId);
				let used = await transaction`SELECT 1 FROM pool_vm_tombstones WHERE vm_id = ${vmId}::uuid`;
				if (used.length) return "vm-used" as const;
				let prohibited = await transaction`
					SELECT 1 FROM machines WHERE resource_id = ${resourceId} AND revoked_at IS NULL
					UNION ALL
					SELECT 1 FROM pool_attestations a LEFT JOIN machines m ON a.machine_id = m.id
					WHERE a.resource_id = ${resourceId} AND (a.windows_fenced OR (m.vm_id IS NULL AND (
						${createdAt ?? null}::timestamptz IS NULL
						OR ${createdAt ?? null}::timestamptz <= greatest(a.fenced_at, m.revoked_at)
					)))
				`;
				if (prohibited.length) return false;
				await transaction`
					INSERT INTO pool_vm_mappings (resource_id, vm_id, scale_set)
					VALUES (${resourceId}, ${vmId}::uuid, ${scaleSet ?? null})
					ON CONFLICT DO NOTHING
				`;
				let [ready] = await transaction<{ scaleSet: string | null }[]>`
					SELECT scale_set AS "scaleSet" FROM pool_vm_mappings
					WHERE resource_id = ${resourceId} AND vm_id = ${vmId}::uuid AND NOT consumed
				`;
				if (!ready) return false;
				// Fixed when first said: a repeat says the same, or is refused.
				if ((ready.scaleSet ?? undefined) !== scaleSet) return "scale-set-fixed" as const;
				await transaction`
					UPDATE pool_attestations SET superseded_vm_id = ${vmId}::uuid
					WHERE resource_id = ${resourceId} AND (
						machine_id IS NULL OR EXISTS (SELECT 1 FROM machines WHERE id = pool_attestations.machine_id AND vm_id IS NULL)
					)
				`;
				return true;
			}));
	}
	poolVmScaleSet(machineId: string) {
		return this.run("read a pool machine's scale set", async () => {
			let [row] = await this.sql<{ scaleSet: string | null }[]>`
				SELECT mapping.scale_set AS "scaleSet" FROM machines
				JOIN pool_vm_mappings AS mapping
					ON mapping.resource_id = machines.resource_id AND mapping.vm_id = machines.vm_id::uuid
				WHERE machines.id = ${machineId} AND mapping.consumed
			`;
			return row?.scaleSet ?? undefined;
		});
	}
	removePoolVm(scaler: Uint8Array, resourceId: string, vmId: string) {
		return this.run("remove an Azure VM from pairing", () =>
			this.sql.begin(async transaction => {
				if (!await this.#scalerLive(transaction, scaler)) return "unauthorized" as const;
				await this.#lockPoolVm(transaction, vmId, resourceId);
				let elsewhere = await transaction`
					SELECT 1 FROM pool_vm_mappings WHERE vm_id = ${vmId}::uuid AND resource_id <> ${resourceId}
				`;
				if (elsewhere.length) return false;
				let [mapping] = await transaction<{ vmId: string }[]>`
					SELECT vm_id AS "vmId" FROM pool_vm_mappings WHERE resource_id = ${resourceId} FOR UPDATE
				`;
				if (mapping && mapping.vmId !== vmId) return false;
				let live = await transaction`
					SELECT m.id FROM pool_attestations a JOIN machines m ON m.id = a.machine_id
					WHERE a.resource_id = ${resourceId} AND m.revoked_at IS NULL
				`;
				if (live.length) return false;
				await transaction`
					INSERT INTO pool_vm_tombstones (vm_id) VALUES (${vmId}::uuid) ON CONFLICT (vm_id) DO NOTHING
				`;
				await transaction`DELETE FROM pool_vm_mappings WHERE resource_id = ${resourceId}`;
				return true;
			}));
	}
	bindPoolImageKey(
		machine: Pick<StoredMachine, "id" | "tokenHash">,
		vmId: string,
		publicKey: string,
		challenge: PoolImageChallengeUse,
		now: Date,
	) {
		return this.run("bind pool image key", () =>
			this.sql.begin(async transaction => {
				let rows = await transaction`
					UPDATE machines SET helper_public_key = ${publicKey}
					WHERE id = ${machine.id} AND token_hash = ${machine.tokenHash}
						AND kind = 'pool' AND vm_id = ${vmId}::uuid AND revoked_at IS NULL
						AND (helper_public_key IS NULL OR helper_public_key = ${publicKey})
						AND leased_at IS NULL AND spent_at IS NULL
					RETURNING id
				`;
				if (!rows.length) return false;
				if (!await this.#consumePoolImageChallenge(transaction, challenge, now)) {
					throw conflict("pool image challenge no longer usable");
				}
				return true;
			}));
	}
	fenceResource(resourceId: string, now: Date, windows = false) {
		if (windows) {
			return this.run("fence an Azure Windows VM", () =>
				this.sql.begin(async transaction => {
					await this.#lockPoolResource(transaction, resourceId);
					let linux =
						await transaction`SELECT 1 FROM pool_vm_mappings WHERE resource_id = ${resourceId}`;
					if (linux.length) {
						return { uuidRequired: true as const };
					}
					await transaction`
				INSERT INTO pool_attestations (resource_id, fenced_at) VALUES (${resourceId}, ${now})
				ON CONFLICT (resource_id) DO NOTHING
			`;
					await transaction`SELECT resource_id FROM pool_attestations WHERE resource_id = ${resourceId} FOR UPDATE`;
					let [live] = await transaction<{ machineId: string }[]>`
				SELECT m.id AS "machineId" FROM pool_attestations a JOIN machines m ON a.machine_id = m.id
				WHERE a.resource_id = ${resourceId} AND m.revoked_at IS NULL
			`;
					if (live) return live;
					await transaction`
				UPDATE pool_attestations SET fenced_at = greatest(fenced_at, ${now}::timestamptz), windows_fenced = true
				WHERE resource_id = ${resourceId}
			`;
					return {};
				}));
		}
		return this.run("fence an Azure VM", async () => {
			await this.sql`
				INSERT INTO pool_attestations (resource_id, fenced_at) VALUES (${resourceId}, ${now})
				ON CONFLICT (resource_id) DO NOTHING
			`;
			// Only a live machine has the VM: one revoked or retired never pairs again either.
			let [row] = await this.sql<{ machineId: string }[]>`
				SELECT a.machine_id AS "machineId"
				FROM pool_attestations a JOIN machines m ON m.id = a.machine_id
				WHERE a.resource_id = ${resourceId} AND m.revoked_at IS NULL
			`;
			return row ? { machineId: row.machineId } : {};
		});
	}
	get(id: string) {
		return this.run("read machine", async () => {
			let [row] = await this.sql<MachineRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines WHERE id = ${id}
			`;
			return row && machine(row);
		});
	}
	getWithRefusal(id: string, userId: string) {
		return this.run("read a machine and GitHub's refusal of a person", async () => {
			// One statement, one snapshot: the refusal as of the same moment as the machine. A row
			// refused before last_refused_at existed keeps that time in refused_at alone.
			type Refusal = {
				refusedAt: Date | string | null;
				lastRefusedAt: Date | string | null;
				pendingSince: Date | string | null;
				pendingCause: string | null;
			};
			let [row] = await this.sql<(MachineRow & Refusal)[]>`
				SELECT ${this.sql.unsafe(COLUMNS)},
					(SELECT refused_at FROM github_refusals WHERE user_id = ${userId}) AS "refusedAt",
					(SELECT COALESCE(last_refused_at, refused_at) FROM github_refusals
						WHERE user_id = ${userId}) AS "lastRefusedAt",
					(SELECT pending_since FROM github_refusals WHERE user_id = ${userId}) AS "pendingSince",
					(SELECT pending_cause FROM github_refusals WHERE user_id = ${userId}) AS "pendingCause"
				FROM machines WHERE id = ${id}
			`;
			if (!row) return {};
			let { refusedAt, lastRefusedAt, pendingSince, pendingCause, ...stored } = row;
			return {
				machine: machine(stored),
				...(refusedAt ? { refusedAt: new Date(refusedAt) } : {}),
				...(lastRefusedAt ? { lastRefusedAt: new Date(lastRefusedAt) } : {}),
				...(pendingSince
					? { pending: { since: new Date(pendingSince), cause: pendingCause ?? "" } }
					: {}),
			};
		});
	}
	byToken(tokenHash: Uint8Array) {
		return this.run("read machine", async () => {
			let [row] = await this.sql<MachineRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines
				WHERE token_hash = ${tokenHash} OR pending_token_hash = ${tokenHash}
			`;
			return row && machine(row);
		});
	}
	list(userId: string) {
		return this.run("list machines", async () => {
			let rows = await this.sql<MachineRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines
				WHERE user_id = ${userId} AND revoked_at IS NULL
				ORDER BY created_at DESC, id
			`;
			return rows.map(machine);
		});
	}
	pool() {
		return this.run("list pool machines", async () => {
			let rows = await this.sql<MachineRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines
				WHERE kind = 'pool' AND revoked_at IS NULL
				ORDER BY created_at DESC, id
			`;
			return rows.map(machine);
		});
	}
	seen(id: string, now: Date, tokenHash?: Uint8Array) {
		return this.run("record machine contact", async () => {
			await this.sql`
				UPDATE machines SET last_seen_at = ${now} WHERE id = ${id} AND revoked_at IS NULL
					${tokenHash ? this.sql`AND token_hash = ${tokenHash}` : this.sql``}
			`;
		});
	}
	issueToken(id: string, expected: MachineTokens, pending: PendingMachineToken) {
		return this.run("issue machine token", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET pending_token_hash = ${pending.hash}, pending_token_issued_at = ${pending.issuedAt}
				WHERE id = ${id} AND revoked_at IS NULL AND token_hash = ${expected.tokenHash}
					AND pending_token_hash IS NOT DISTINCT FROM ${expected.pendingHash ?? null}::bytea
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	replaceToken(
		id: string,
		expected: MachineTokens & { pendingHash: Uint8Array; issuedAfter: Date },
	) {
		return this.run("replace machine token", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET token_hash = pending_token_hash, token_issued_at = pending_token_issued_at,
					pending_token_hash = NULL, pending_token_issued_at = NULL
				WHERE id = ${id} AND revoked_at IS NULL AND token_hash = ${expected.tokenHash}
					AND pending_token_hash = ${expected.pendingHash}
					AND pending_token_issued_at > ${expected.issuedAfter}
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	vmProblem(id: string, problem?: MachineVmProblem, tokenHash?: Uint8Array) {
		return this.run("record machine capability", async () => {
			await this.sql`
				UPDATE machines SET vm_problem = ${problem ? JSON.stringify(problem) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL ${
				tokenHash ? this.sql`AND token_hash = ${tokenHash}` : this.sql``
			}
			`;
		});
	}
	drain(id: string, at?: Date) {
		return this.run("mark pool machine draining", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines SET draining_at = ${at ?? null}
				WHERE id = ${id} AND kind = 'pool' AND revoked_at IS NULL
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	lease(
		lease: Lease,
		id: string,
		runner: { key: string; document: string; userId: string },
		now: Date,
		within?: number,
	) {
		return this.run("lease pool machine", async () => {
			let write = (begin?: () => number) =>
				this.sql.begin(async transaction => {
					if (begin) {
						// No statement of it, nor any lock it waits for, the writer's included, runs past the bound.
						let left = `${begin()}ms`;
						await transaction`
							SELECT set_config('statement_timeout', ${left}, true), set_config('lock_timeout', ${left}, true)
						`;
					}
					// A single UPDATE whose WHERE decides it, and the runner key's unique index: it waits for no
					// other document's write.
					await this.fence(transaction, lease, "shared");
					let updated = await transaction<{ id: string }[]>`
						UPDATE machines
						SET runner_key = ${runner.key}, leased_document = ${runner.document},
							leased_to = ${runner.userId}, leased_at = ${now}, lease_fencing = ${lease.fencing}
						WHERE id = ${id} AND kind = 'pool' AND revoked_at IS NULL AND runner_key IS NULL
							AND spent_at IS NULL AND draining_at IS NULL
						RETURNING id
					`;
					return updated.length > 0;
				});
			try {
				return await (within === undefined
					? write()
					: landsWithin("lease pool machine", within, write));
			} catch (error) {
				// The key has a live runner already.
				if (unique(error)) return false;
				throw error;
			}
		});
	}
	leaseBuilder(
		lease: Lease,
		builder: BuilderLeaseRecord,
		_now: Date,
		tokenHash: Uint8Array,
		everyMs?: number,
	) {
		return this.run("lease pool machine as a builder", async () => {
			try {
				return await this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					if (builder.expiresAt <= builder.leasedAt) return false;
					if (everyMs !== undefined) {
						// Spaced by the database's clock, which stamps `started_at`.
						let recent = await transaction`
							SELECT 1 FROM builder_leases
							WHERE repository_id = ${builder.repositoryId} AND os = ${builder.os}
								AND image = ${builder.image}
								AND started_at > statement_timestamp() - (${everyMs} * interval '1 millisecond')
							LIMIT 1
						`;
						if (recent.length) return false;
					}
					// No builder is leased while the repository's bases are being collected.
					if (await this.#collectingBases(transaction, builder.repositoryId)) return false;
					// The lease runs from the database's clock, which alone judges it, for its length.
					let [clock] = await transaction<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
					let leasedAt = new Date(clock!.at);
					let expiresAt = new Date(
						leasedAt.getTime() + builder.expiresAt.getTime() - builder.leasedAt.getTime(),
					);
					let updated = await transaction<{ id: string }[]>`
						UPDATE machines SET runner_key = ${BUILDER_KEY + builder.id}, leased_at = ${leasedAt}
						WHERE id = ${builder.machineId} AND kind = 'pool' AND revoked_at IS NULL
							AND runner_key IS NULL AND spent_at IS NULL AND draining_at IS NULL
							AND helper_public_key IS NOT NULL AND token_hash = ${tokenHash}
						RETURNING id
					`;
					if (!updated.length) return false;
					await transaction`
						INSERT INTO builder_leases (
							id, machine_id, base_id, repository_id, repository_owner, repository_name, commit_sha,
							os, image, key_id, leased_at, expires_at, wanted_revision
						) VALUES (
							${builder.id}, ${builder.machineId}, ${builder.baseId}, ${builder.repositoryId},
							${builder.repositoryOwner}, ${builder.repositoryName}, ${builder.commit}, ${builder.os},
							${builder.image}, ${builder.keyId}, ${leasedAt}, ${expiresAt},
							${builder.wantedRevision ?? null}
						)
					`;
					return true;
				});
			} catch (error) {
				// The lease or its base id was written before.
				if (unique(error)) return false;
				throw error;
			}
		});
	}
	/**
	 * Whether a collection of `repositoryId`'s bases is under way, read with the lock such a collection
	 * takes alone held, shared, to the end of `transaction`.
	 */
	async #collectingBases(transaction: TransactionSQL, repositoryId: string) {
		await transaction`
			SELECT pg_advisory_xact_lock_shared(hashtextextended(${BASES_LOCK + repositoryId}, 0))
		`;
		let [found] = await transaction<{ scope: string }[]>`
			SELECT scope FROM snapshot_collections WHERE scope = ${basesScope(repositoryId)}
		`;
		return !!found;
	}
	builderLease(id: string) {
		return this.run("read a builder lease", async () => {
			let [row] = await this.sql<BuilderLeaseRow[]>`
				SELECT ${this.sql.unsafe(BUILDER_COLUMNS)} FROM builder_leases WHERE id = ${id}
			`;
			return row && builderLease(row);
		});
	}
	builderLeaseState(id: string, _now: Date) {
		return this.run("read a builder lease's state", async () => {
			let [row] = await this.sql<{ recorded: boolean; held: boolean; leftMs: number }[]>`
				SELECT
					EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id) AS recorded,
					(m.runner_key = ${BUILDER_KEY} || b.id::text AND m.spent_at IS NULL
						AND m.revoked_at IS NULL) AS held,
					(EXTRACT(EPOCH FROM (b.expires_at - clock_timestamp())) * 1000)::float8 AS "leftMs"
				FROM builder_leases b JOIN machines m ON m.id = b.machine_id
				WHERE b.id = ${id}
			`;
			if (!row) return undefined;
			if (row.recorded) return { recorded: true as const };
			let leftMs = Number(row.leftMs);
			return row.held && leftMs > 0 ? { leftMs } : undefined;
		});
	}
	builderHolds(id: string, tokenHash: Uint8Array, _now: Date) {
		return this.run("read whether a builder lease is open", async () => {
			let [row] = await this.sql<{ leftMs: number }[]>`
				SELECT (EXTRACT(EPOCH FROM (b.expires_at - clock_timestamp())) * 1000)::float8 AS "leftMs"
				FROM builder_leases b JOIN machines m ON m.id = b.machine_id
				WHERE b.id = ${id} AND b.expires_at > clock_timestamp()
					AND m.runner_key = ${BUILDER_KEY} || b.id::text AND m.spent_at IS NULL
					AND m.revoked_at IS NULL AND m.token_hash = ${tokenHash}
					AND NOT EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id)
			`;
			return row ? Number(row.leftMs) : undefined;
		});
	}
	endBuilder(lease: Lease, id: string, now: Date, tokenHash: Uint8Array, reason?: "too-large") {
		return this.run("end a builder lease", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				// The machine's row is held to the end, so a token replaced at the same time waits.
				let [held] = await transaction<{ id: string }[]>`
					SELECT m.id FROM machines m JOIN builder_leases b ON m.id = b.machine_id
					WHERE b.id = ${id} AND b.expires_at > clock_timestamp()
						AND m.runner_key = ${BUILDER_KEY} || b.id::text AND m.spent_at IS NULL
						AND m.revoked_at IS NULL AND m.token_hash = ${tokenHash}
						AND NOT EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id)
					FOR UPDATE OF m
				`;
				if (!held) return false;
				await transaction`UPDATE machines SET spent_at = ${now} WHERE id = ${held.id}`;
				await transaction`
					UPDATE builder_leases SET ended_at = clock_timestamp(), ended_reason = ${reason ?? null}
					WHERE id = ${id}
				`;
				return true;
			}));
	}
	/**
	 * Machine `id`'s open builder lease, if it holds one with no base and no reported end, was lost:
	 * the machine is spent or revoked before the lease ran out, by the database's clock.
	 */
	async #builderLost(transaction: TransactionSQL, id: string) {
		await transaction`
			UPDATE builder_leases b SET lost_at = clock_timestamp()
			WHERE b.machine_id = ${id} AND b.lost_at IS NULL AND b.ended_at IS NULL
				AND b.expires_at > clock_timestamp()
				AND NOT EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id)
		`;
	}
	baseRetryLeft(
		key: { repositoryId: string; os: PoolOs; image: string },
		retryMs: number,
		_now: Date,
	) {
		return this.run("read a base's wait after a build that left none", async () => {
			let [row] = await this.sql<
				{
					recorded: boolean;
					ended: boolean;
					leftMs: number | string | null;
					wantedRevision: number | string | null;
				}[]
			>`
				SELECT
					EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id) AS recorded,
					(b.ended_at IS NOT NULL
						OR (b.lost_at IS NULL AND b.expires_at <= statement_timestamp())) AS ended,
					floor(EXTRACT(EPOCH FROM (
						coalesce(b.ended_at, b.expires_at) + (${retryMs} * interval '1 millisecond')
							- statement_timestamp()
					)) * 1000) AS "leftMs",
					b.wanted_revision AS "wantedRevision"
				FROM builder_leases b
				WHERE b.repository_id = ${key.repositoryId} AND b.os = ${key.os} AND b.image = ${key.image}
				ORDER BY b.started_at DESC, b.leased_at DESC
				LIMIT 1
			`;
			if (!row || row.recorded || !row.ended) return undefined;
			let leftMs = Number(row.leftMs);
			if (!(leftMs > 0)) return undefined;
			return {
				leftMs,
				...row.wantedRevision === null ? {} : { wantedRevision: Number(row.wantedRevision) },
			};
		});
	}
	baseTooLarge(key: { repositoryId: string; os: PoolOs; image: string }, commit: string) {
		return this.run("read whether a base was too large to check", async () => {
			// Each attested pool VM counts once, however often it was paired again.
			let [row] = await this.sql<{ vms: number | string }[]>`
				SELECT count(DISTINCT m.vm_id) AS vms
				FROM builder_leases b JOIN machines m ON m.id = b.machine_id
				WHERE b.repository_id = ${key.repositoryId} AND b.os = ${key.os}
					AND b.image = ${key.image} AND b.commit_sha = ${commit}
					AND b.ended_reason = 'too-large' AND m.vm_id IS NOT NULL
					AND NOT EXISTS (
						SELECT 1 FROM builder_leases l JOIN snapshot_bases s ON s.builder_lease_id = l.id
						WHERE l.repository_id = b.repository_id AND l.os = b.os AND l.image = b.image
							AND l.commit_sha = b.commit_sha AND l.leased_at > b.leased_at
					)
			`;
			return Number(row?.vms ?? 0) >= 2;
		});
	}
	recordBase(lease: Lease, recorded: SnapshotBase, _now: Date, tokenHash: Uint8Array) {
		return this.run(
			"record a repository's base",
			() =>
				this.sql.begin(async (transaction): Promise<BaseRecorded> => {
					await this.fence(transaction, lease);
					// No base is recorded while the repository's bases are being collected.
					if (await this.#collectingBases(transaction, recorded.repositoryId)) return "refused";
					// The machine's row is held to the end, so a token replaced at the same time waits, and
					// the insert below reads the token as it then stands.
					await transaction`
						SELECT id FROM machines WHERE id = ${recorded.machineId} FOR SHARE
					`;
					// One base per builder lease, written only while its lease holds: unexpired by storage's
					// clock as it writes, and its machine still its live
					// builder, with the token that asked. Stamped with storage's own clock, which alone
					// judges its age (`currentBaseDue`).
					let [inserted] = await transaction<{ id: string }[]>`
					INSERT INTO snapshot_bases (
						id, builder_lease_id, repository_id, os, image, kind, digest, guest_base, content_id,
						raw_sha256, compact_sha256, machine_id, key_id, recorded_at
					)
					SELECT b.base_id, b.id, b.repository_id, b.os, b.image, ${recorded.kind},
						${recorded.digest}, ${
						recorded.guestBase ?? null
					}, ${recorded.contentId}, ${recorded.rawSha256},
						${recorded.compactSha256}, b.machine_id, b.key_id, clock_timestamp()
					FROM builder_leases b JOIN machines m ON m.id = b.machine_id
					WHERE b.id = ${recorded.builderLease} AND b.base_id = ${recorded.id}
						AND b.repository_id = ${recorded.repositoryId} AND b.os = ${recorded.os}
						AND b.image = ${recorded.image} AND b.machine_id = ${recorded.machineId}
						AND b.key_id = ${recorded.keyId} AND b.expires_at > clock_timestamp()
						AND m.runner_key = ${BUILDER_KEY} || b.id::text AND m.spent_at IS NULL
						AND m.revoked_at IS NULL AND m.token_hash = ${tokenHash}
					ON CONFLICT (builder_lease_id) DO NOTHING
					RETURNING id
				`;
					if (inserted) return "recorded";
					let [found] = await transaction<{ id: string }[]>`
					SELECT id FROM snapshot_bases WHERE builder_lease_id = ${recorded.builderLease}
				`;
					return found ? "already" : "refused";
				}),
		);
	}
	baseBuilds(now: Date) {
		return this.run("read the base builds", async () => {
			let leases = await this.sql<Array<BuilderLeaseRow & { open: boolean }>>`
				SELECT ${this.sql.unsafe(BUILDER_COLUMNS)}, (
					expires_at > ${now} AND EXISTS (
						SELECT 1 FROM machines m
						WHERE m.id = builder_leases.machine_id
							AND m.runner_key = ${BUILDER_KEY} || builder_leases.id::text
							AND m.spent_at IS NULL AND m.revoked_at IS NULL
					)
				) AS open
				FROM builder_leases ORDER BY leased_at, id
			`;
			let bases = await this.sql<BaseRow[]>`
				SELECT ${this.sql.unsafe(BASE_COLUMNS)} FROM snapshot_bases
			`;
			let recorded = new Map(bases.map(row => [row.builderLease, base(row)]));
			return leases.map(({ open, ...row }) => {
				let found = recorded.get(row.id);
				return { lease: builderLease(row), ...found ? { base: found } : {}, open };
			});
		});
	}
	baseAsked(lease: Lease, ask: BaseAsk) {
		return this.run("record a Planner's ask for a base", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`
					INSERT INTO snapshot_base_asks
						(repository_id, os, image, repository_owner, repository_name, asked_at)
					VALUES (${ask.repositoryId}, ${ask.os}, ${ask.image}, ${ask.repositoryOwner},
						${ask.repositoryName}, statement_timestamp())
					ON CONFLICT (repository_id, os, image) DO UPDATE
					SET repository_owner = EXCLUDED.repository_owner,
						repository_name = EXCLUDED.repository_name, asked_at = EXCLUDED.asked_at,
						seq = EXCLUDED.seq
					WHERE snapshot_base_asks.seq < EXCLUDED.seq
				`;
			}));
	}
	baseAsks(_now: Date, activeMs: number, repositoryId?: string) {
		return this.run("read the bases Planners asked for", async () => {
			let rows = await this.sql<(Omit<BaseAsk, "askedAt"> & { askedAt: Date | string })[]>`
				SELECT repository_id AS "repositoryId", os, image, repository_owner AS "repositoryOwner",
					repository_name AS "repositoryName", asked_at AS "askedAt"
				FROM snapshot_base_asks
				WHERE asked_at >= statement_timestamp() - (${activeMs} * interval '1 millisecond')
					AND (${repositoryId ?? null}::text IS NULL OR repository_id = ${repositoryId ?? null})
				ORDER BY repository_id, os, image
			`;
			return rows.map(row => ({ ...row, askedAt: new Date(row.askedAt) }));
		});
	}
	basePushed(push: BasePush, activeMs: number) {
		return this.run("keep a push for its bases", async () => {
			let kept = await this.sql<{ kept: boolean }[]>`
				INSERT INTO snapshot_base_pushes
					(repository_id, push, repository_owner, repository_name, received_at)
				SELECT ${push.repositoryId}, ${push.push}, ${push.repositoryOwner}, ${push.repositoryName},
					statement_timestamp()
				WHERE EXISTS (
					SELECT 1 FROM snapshot_base_asks
					WHERE repository_id = ${push.repositoryId}
						AND asked_at >= statement_timestamp() - (${activeMs} * interval '1 millisecond')
				)
				ON CONFLICT (repository_id, push) DO NOTHING
				RETURNING true AS kept
			`;
			if (kept.length) return "recorded" as const;
			let [found] = await this.sql`
				SELECT 1 FROM snapshot_base_pushes
				WHERE repository_id = ${push.repositoryId} AND push = ${push.push}
			`;
			return found ? "duplicate" as const : "unasked" as const;
		});
	}
	takeBasePushes(lease: Lease, _now: Date, activeMs: number, forgetMs: number) {
		return this.run("take the pushes kept for bases", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`
					DELETE FROM snapshot_base_pushes
					WHERE taken_at IS NOT NULL
						AND received_at < statement_timestamp() - (${forgetMs} * interval '1 millisecond')
				`;
				let taken = await transaction<{ repositoryId: string; owner: string; name: string }[]>`
					UPDATE snapshot_base_pushes SET taken_at = now()
					WHERE taken_at IS NULL
					RETURNING repository_id AS "repositoryId", repository_owner AS owner, repository_name AS name
				`;
				// Each push's repository's bases asked for, wanted under a new revision, in this write: a
				// push is taken only with what it asks for.
				for (let push of taken) {
					await transaction`
						INSERT INTO snapshot_base_wanted
							(repository_id, os, image, repository_owner, repository_name, revision, wanted_at)
						SELECT repository_id, os, image, ${push.owner}, ${push.name},
							nextval('snapshot_base_wanted_revision'), now()
						FROM snapshot_base_asks
						WHERE repository_id = ${push.repositoryId}
							AND asked_at >= statement_timestamp() - (${activeMs} * interval '1 millisecond')
						ON CONFLICT (repository_id, os, image) DO UPDATE
						SET repository_owner = EXCLUDED.repository_owner,
							repository_name = EXCLUDED.repository_name, revision = EXCLUDED.revision,
							wanted_at = EXCLUDED.wanted_at
					`;
				}
				return taken.length;
			}));
	}
	wantedBases(_now: Date) {
		return this.run("read the bases pushes want built", async () => {
			let rows = await this.sql<{
				repositoryId: string;
				os: PoolOs;
				image: string;
				repositoryOwner: string;
				repositoryName: string;
				revision: number | string;
				wantedAt: Date | string;
				sinceStartMs: number | string | null;
			}[]>`
				SELECT w.repository_id AS "repositoryId", w.os, w.image,
					w.repository_owner AS "repositoryOwner", w.repository_name AS "repositoryName",
					w.revision, w.wanted_at AS "wantedAt",
					(SELECT floor(extract(epoch FROM now() - max(l.started_at)) * 1000)
						FROM builder_leases l
						WHERE l.repository_id = w.repository_id AND l.os = w.os AND l.image = w.image
					) AS "sinceStartMs"
				FROM snapshot_base_wanted w
				ORDER BY w.revision
			`;
			return rows.map(({ sinceStartMs, ...row }) => ({
				...row,
				revision: Number(row.revision),
				wantedAt: new Date(row.wantedAt),
				...sinceStartMs === null ? {} : { sinceStartMs: Number(sinceStartMs) },
			}));
		});
	}
	fulfilBase(
		lease: Lease,
		key: { repositoryId: string; os: PoolOs; image: string },
		revision: number,
	) {
		return this.run("mark a wanted base built", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`
					DELETE FROM snapshot_base_wanted
					WHERE repository_id = ${key.repositoryId} AND os = ${key.os} AND image = ${key.image}
						AND revision = ${revision}
				`;
			}));
	}
	currentBase(repositoryId: string, os: PoolOs, image: string) {
		return this.run("read a repository's base", async () => {
			// The last recorded with its repository's setup, else the last plain clone.
			let [row] = await this.sql<BaseRow[]>`
				SELECT ${this.sql.unsafe(BASE_COLUMNS)} FROM snapshot_bases
				WHERE repository_id = ${repositoryId} AND os = ${os} AND image = ${image}
				ORDER BY kind = 'blueprint' DESC, seq DESC
				LIMIT 1
			`;
			return row && base(row);
		});
	}
	currentBaseDue(repositoryId: string, os: PoolOs, image: string, everyMs: number, _now: Date) {
		return this.run("read a repository's base and its age", async () => {
			let [row] = await this.sql<Array<BaseRow & { due: boolean }>>`
				SELECT ${this.sql.unsafe(BASE_COLUMNS)},
					clock_timestamp() - recorded_at >= (${everyMs} * interval '1 millisecond') AS due
				FROM snapshot_bases
				WHERE repository_id = ${repositoryId} AND os = ${os} AND image = ${image}
				ORDER BY kind = 'blueprint' DESC, seq DESC
				LIMIT 1
			`;
			if (!row) return undefined;
			let { due, ...found } = row;
			return { base: base(found), due };
		});
	}
	base(id: string) {
		return this.run("read a base", async () => {
			let [row] = await this.sql<BaseRow[]>`
				SELECT ${this.sql.unsafe(BASE_COLUMNS)} FROM snapshot_bases WHERE id = ${id}
			`;
			return row && base(row);
		});
	}
	spend(lease: Lease, id: string, now: Date) {
		return this.run("spend pool machine", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease, "shared");
				let updated = await transaction<{ id: string }[]>`
					UPDATE machines SET spent_at = ${now}
					WHERE id = ${id} AND kind = 'pool' AND spent_at IS NULL
					RETURNING id
				`;
				if (updated.length) await this.#builderLost(transaction, id);
				return updated.length > 0;
			}));
	}
	earlierRunners(key: string, exceptId: string) {
		return this.run("read the earlier runners of a runner key", async () => {
			let rows = await this.sql<
				{ id: string; spent: boolean; leaseFencing: string | number | null; tokensEnded: boolean }[]
			>`
				SELECT id, spent_at IS NOT NULL AS spent, lease_fencing AS "leaseFencing",
					tokens_ended_at IS NOT NULL AS "tokensEnded"
				FROM machines
				WHERE runner_key = ${key} AND id <> ${exceptId}
				ORDER BY id
			`;
			return rows.map((row): EarlierRunner => ({
				id: row.id,
				spent: row.spent,
				...row.leaseFencing === null ? {} : { leaseFencing: Number(row.leaseFencing) },
				tokensEnded: row.tokensEnded,
			}));
		});
	}
	markTokensEnded(lease: Lease, id: string) {
		return this.run(
			"record a runner's App tokens ended",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let updated = await transaction<{ id: string }[]>`
					UPDATE machines SET tokens_ended_at = clock_timestamp()
					WHERE id = ${id} AND kind = 'pool' AND spent_at IS NOT NULL
						AND lease_fencing = ${lease.fencing} AND tokens_ended_at IS NULL
					RETURNING id
				`;
					return updated.length > 0;
				}),
		);
	}

	markMachineDeleted(lease: Lease, id: string, _now: Date, scaler?: Uint8Array) {
		return this.run(
			"record a pool machine's VM gone",
			() =>
				this.sql.begin(async (
					transaction,
				): Promise<"recorded" | "not-retired" | "unauthorized" | undefined> => {
					await this.fence(transaction, lease);
					// The scaler that says so still holds its token, until this write commits.
					if (scaler && !await this.#scalerLive(transaction, scaler)) return "unauthorized";
					let [found] = await transaction<{ retired: boolean }[]>`
					SELECT revoked_at IS NOT NULL OR spent_at IS NOT NULL AS retired FROM machines
					WHERE id = ${id} AND kind = 'pool' FOR UPDATE
				`;
					if (!found) return undefined;
					if (!found.retired) return "not-retired";
					await transaction`
					UPDATE machines SET deleted_at = statement_timestamp()
					WHERE id = ${id} AND deleted_at IS NULL
				`;
					return "recorded";
				}),
		);
	}
	plannerRecord(lease: Lease, id: string, record: PlannerRecord, ifTurn: number | undefined) {
		let jobs = record.plannerJobs && Object.keys(record.plannerJobs).length
			? JSON.stringify(record.plannerJobs)
			: null;
		let unsaved = record.plannerUnsaved?.length ? JSON.stringify(record.plannerUnsaved) : null;
		return this.run("record a pool machine's Planner", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease, "shared");
				let updated = await transaction<{ id: string }[]>`
					UPDATE machines
					SET planner_turn = ${record.plannerTurn}, planner_turn_id = ${
					record.plannerTurnId ?? null
				},
						planner_saved = ${record.plannerSaved ?? null}, planner_jobs = ${jobs}::text::jsonb,
						planner_unsaved = ${unsaved}::text::jsonb
					WHERE id = ${id} AND kind = 'pool'
						AND planner_turn IS NOT DISTINCT FROM ${ifTurn ?? null}::integer
					RETURNING id
				`;
				return updated.length > 0;
			}));
	}
	snapshotAttachState(
		document: string,
		machineId: string,
	): Promise<SnapshotAttachState | undefined> {
		return this.run("read snapshot attach state", async () => {
			let [row] = await this.sql<
				{
					reset: Date | null;
					snapshotState: SnapshotState | string | null;
					machineId: string | null;
					revokedAt: Date | string | null;
					spentAt: Date | string | null;
					snapshotModeChain: string | null;
					snapshotMode: "image" | "legacy" | null;
					runnerKey: string | null;
					leasedDocument: string | null;
					leasedTo: string | null;
					leasedAt: Date | string | null;
				}[]
			>`
				SELECT
					c.planner_reset_at AS reset,
					s.state AS "snapshotState",
					m.id AS "machineId",
					m.revoked_at AS "revokedAt",
					m.spent_at AS "spentAt",
					m.snapshot_mode_chain AS "snapshotModeChain",
					m.snapshot_mode AS "snapshotMode",
					m.runner_key AS "runnerKey",
					m.leased_document AS "leasedDocument",
					m.leased_to AS "leasedTo",
					m.leased_at AS "leasedAt"
				FROM channels c
				LEFT JOIN snapshot_state s ON s.document = c.id
				LEFT JOIN machines m ON m.id = ${machineId} AND m.leased_document = c.id AND m.kind = 'pool'
				WHERE c.id = ${document} AND c.archived_at IS NULL
			`;
			if (!row) return undefined;
			let chain = `planner-${row.reset ? new Date(row.reset).getTime() : 0}`;
			let state = row.snapshotState === null ? undefined : parsed(row.snapshotState);
			let foundMachine: SnapshotAttachState["machine"] = row.machineId === null
				? undefined
				: {
					id: row.machineId,
					owner: { kind: "pool" },
					...(row.revokedAt ? { revokedAt: new Date(row.revokedAt) } : {}),
					...(row.spentAt ? { spentAt: new Date(row.spentAt) } : {}),
					...(row.snapshotMode && row.snapshotModeChain
						? { snapshotMode: { chain: row.snapshotModeChain, kind: row.snapshotMode } }
						: {}),
					...(row.runnerKey && row.leasedDocument && row.leasedTo && row.leasedAt
						? {
							lease: {
								key: row.runnerKey,
								document: row.leasedDocument,
								userId: row.leasedTo,
								at: new Date(row.leasedAt),
							},
						}
						: {}),
				};
			return { chain, state, machine: foundMachine };
		});
	}
	editSnapshots<T>(
		lease: Lease,
		document: string,
		machineId: string | undefined,
		change: (view: SnapshotView) => SnapshotChange<T>,
		access?: SnapshotAccess,
	) {
		return this.run("edit snapshot records", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let [channel] = await transaction<{ reset: Date | null; repositoryId: string }[]>`
				SELECT planner_reset_at AS reset, repository_id AS "repositoryId" FROM channels
				WHERE id = ${document} AND archived_at IS NULL FOR UPDATE
			`;
				if (!channel) return undefined;
				// A base is pinned only where its repository's bases aren't being collected: the lock a bases
				// collection takes alone is held, shared, before its marker is read.
				let pin = access?.pinBase;
				if (pin) {
					await transaction`
					SELECT pg_advisory_xact_lock_shared(hashtextextended(${
						BASES_LOCK + channel.repositoryId
					}, 0))
				`;
				}
				let collections = await transaction<{ scope: string }[]>`
				SELECT scope FROM snapshot_collections
				WHERE scope IN (${document}, ${basesScope(channel.repositoryId)})
			`;
				let collecting = collections.some(found => found.scope === document);
				let basePinnable: boolean | undefined;
				if (pin) {
					let [current] = await transaction<{ id: string }[]>`
					SELECT id::text AS id FROM snapshot_bases
					WHERE repository_id = ${channel.repositoryId} AND os = ${pin.os} AND image = ${pin.image}
					ORDER BY kind = 'blueprint' DESC, seq DESC
					LIMIT 1
				`;
					basePinnable = current?.id === pin.id
						&& !collections.some(found => found.scope !== document);
				}
				let [row] = await transaction<{ state: SnapshotState | string }[]>`
				SELECT state FROM snapshot_state WHERE document = ${document}
			`;
				let state = row && parsed(row.state);
				let id = machineId ?? state?.machineId;
				let [current] = id
					? await transaction<MachineRow[]>`
				SELECT ${transaction.unsafe(COLUMNS)} FROM machines
				WHERE id = ${id} AND leased_document = ${document} AND kind = 'pool'
				FOR UPDATE
			`
					: [];
				// The credential the request came with, still live for this machine's current token and
				// this document, held against its withdrawal until the change commits.
				let issued = access?.credential;
				if (issued) {
					if (!current) return undefined;
					let [held] = await transaction<{ live: number }[]>`
					SELECT 1 AS live FROM planner_credentials
					WHERE digest = ${issued.digest} AND channel_id = ${document} AND machine_id = ${current.id}
						AND expires_at > clock_timestamp()
						AND (machine_token_hash = ${current.tokenHash}
							OR (machine_token_hash IS NULL AND ${
						current.tokenIssuedAt ?? null
					}::timestamptz IS NULL))
					FOR SHARE
				`;
					if (!held) return undefined;
				}
				// The memory key version issued to this machine, and the image first recorded under it, held until
				// the change commits.
				let [issuedKey] = current
					? await transaction<
						{ version: number; image: string | null; snapshotId: string; keyId: string }[]
					>`
					SELECT version, image, memory_snapshot_id AS "snapshotId", memory_key_id AS "keyId"
					FROM snapshot_memory_write_keys
					WHERE document = ${document} AND machine_id = ${current.id}
					FOR UPDATE
				`
					: [];
				let priorLeaseActive = false;
				if (state && state.machineId !== id && !state.loss) {
					let [prior] = await transaction<{ id: string }[]>`
					SELECT id FROM machines WHERE id = ${state.machineId} AND leased_document = ${document}
						AND spent_at IS NULL AND revoked_at IS NULL
				`;
					priorLeaseActive = !!prior;
				}
				let chain = `planner-${channel.reset?.getTime() ?? 0}`;
				let signerRevoked = false;
				let signers = new Set([
					access?.baseSignerId,
					state?.chain === chain ? state.head?.signerMachineId : undefined,
					state?.chain === chain ? state.rollback?.record.signerMachineId : undefined,
					// The saved point a fork starts from, signed in another document's chain.
					state?.chain === chain ? state.fork?.record.signerMachineId : undefined,
				]);
				for (let originId of signers) {
					if (!originId) continue;
					let [origin] = originId === id ? (current ? [current] : []) : await transaction<
						{ snapshotSignerRevokedAt: Date | null }[]
					>`SELECT snapshot_signer_revoked_at AS "snapshotSignerRevokedAt"
				  FROM machines WHERE id = ${originId} FOR SHARE`;
					if (!origin || origin.snapshotSignerRevokedAt !== null) signerRevoked = true;
				}
				// The row lock above keeps the credential from being withdrawn, not from running out while
				// the other locks were waited for: its deadline is read again, now that they are held.
				let credentialEnds: number | undefined;
				if (issued) {
					// Counted from before the database is asked, so its answer's time on the way here is
					// never added to the credential's.
					let asked = performance.now();
					let [live] = await transaction<{ leftMs: number }[]>`
					SELECT (EXTRACT(EPOCH FROM (expires_at - clock_timestamp())) * 1000)::float8 AS "leftMs"
					FROM planner_credentials
					WHERE digest = ${issued.digest} AND expires_at > clock_timestamp()
				`;
					if (!live) return undefined;
					credentialEnds = asked + Number(live.leftMs);
				}
				let next = change({
					chain,
					state,
					machine: current && machine(current),
					priorLeaseActive,
					signerRevoked,
					...(issuedKey
						? {
							memoryKey: {
								version: issuedKey.version,
								snapshotId: issuedKey.snapshotId,
								keyId: issuedKey.keyId,
								...(issuedKey.image === null ? {} : { image: issuedKey.image }),
							},
						}
						: {}),
					...(credentialEnds === undefined ? {} : { credentialEnds }),
					...(collecting ? { collecting } : {}),
					...(basePinnable === undefined ? {} : { basePinnable }),
				});
				if (next.state) {
					let head = next.state.head;
					if (head && head.generation !== state?.head?.generation) {
						await transaction`
						INSERT INTO snapshot_generations (
							document, chain, generation, base_id, digest, turn_id, signer_key_id,
							signer_machine_id, attestation_fingerprint, snapshot_id, manifest_sha256, aliased_from,
							recorded_at
						) VALUES (
							${document}, ${next.state.chain}, ${head.generation}, ${head.baseId}, ${head.digest},
							${head.turn}, ${head.signerKeyId}, ${head.signerMachineId}, ${head.attestationFingerprint},
							${head.snapshotId}, ${head.manifestSha256}, ${head.aliasedFrom ?? null}, ${new Date(
							head.recordedAt,
						)}
						)
					`;
						let memory = head.memory;
						if (memory) {
							// The version is this image's from its first recording: no other is recorded under it.
							let [bound] = await transaction<{ image: string }[]>`
							UPDATE snapshot_memory_write_keys SET image = COALESCE(image, ${memory.memory.digest})
							WHERE document = ${document} AND version = ${memory.keyVersion}
							RETURNING image
						`;
							if (bound?.image !== memory.memory.digest) {
								throw new Error(
									`memory key version ${memory.keyVersion} of document ${document} is another image's`,
								);
							}
							await transaction`
							INSERT INTO snapshot_memory (
								document, chain, generation, memory_digest, memory_bytes, state_digest, state_bytes,
								config_digest, config_bytes, parent_generation, attested_document, terminal, compatibility,
								reseeds, authority, key_version
							) VALUES (
								${document}, ${next.state.chain}, ${head.generation}, ${memory.memory.digest},
								${memory.memory.bytes}, ${memory.state.digest}, ${memory.state.bytes},
								${memory.config.digest}, ${memory.config.bytes}, ${
								memory.parent ?? null
							}, ${memory.document}, ${memory.terminal},
								${JSON.stringify(memory.compatibility)}::text::jsonb, ${memory.reseeds},
								${JSON.stringify(memory.authority)}::text::jsonb, ${memory.keyVersion}
							)
						`;
						}
					}
					await transaction`
					INSERT INTO snapshot_state (document, state) VALUES (${document}, ${
						JSON.stringify(next.state)
					}::text::jsonb)
					ON CONFLICT (document) DO UPDATE SET state = EXCLUDED.state
				`;
				}
				if (current && next.mode && current.snapshotModeChain !== chain) {
					await transaction`UPDATE machines SET snapshot_mode_chain = ${chain}, snapshot_mode = ${next.mode} WHERE id = ${current.id}`;
				}
				if (current && next.planner) {
					let planner = next.planner;
					let unsaved = planner.plannerUnsaved?.length
						? JSON.stringify(planner.plannerUnsaved)
						: null;
					await transaction`
					UPDATE machines SET planner_saved = ${planner.plannerSaved ?? null},
						planner_jobs = ${JSON.stringify(planner.plannerJobs ?? {})}::text::jsonb,
						planner_unsaved = ${unsaved}::text::jsonb
					WHERE id = ${current.id}
				`;
				}
				let consume = next.consume;
				if (consume) {
					let made = await transaction<{ memory_digest: string }[]>`
					INSERT INTO snapshot_memory_consumed (memory_digest, document, machine_id)
					VALUES (${consume.digest}, ${document}, ${consume.machineId})
					ON CONFLICT (memory_digest) DO NOTHING
					RETURNING memory_digest
				`;
					if (made.length === 0) return consume.consumed(false);
					// The image's key goes with its consumption: kept nowhere once this write commits.
					let [key] = await transaction<KeyRow[]>`
					DELETE FROM snapshot_keys k
					WHERE k.document = ${document} AND k.purpose = 'memory' AND k.version = ${consume.keyVersion}
						AND EXISTS (
							SELECT 1 FROM snapshot_memory_write_keys w
							WHERE w.document = k.document AND w.version = k.version
								AND w.machine_id = ${consume.signer} AND w.image = ${consume.digest}
						)
					RETURNING ${transaction.unsafe(K_KEY_COLUMNS)}
				`;
					if (!key) return consume.consumed(true);
					let [{ snapshotId }] = await transaction<{ snapshotId: string }[]>`
					SELECT memory_snapshot_id AS "snapshotId" FROM snapshot_memory_write_keys
					WHERE document = ${document} AND version = ${consume.keyVersion}
				`;
					return consume.consumed(true, { key: snapshotKey(key), snapshotId });
				}
				return next.result;
			}));
	}
	snapshotPlacement() {
		return this.run("read snapshot placement needs", async () => {
			let rows = await this.sql<{ id: string; chain: string | null }[]>`
				SELECT id, NULL::text AS chain FROM machines
				WHERE kind = 'pool' AND helper_public_key IS NOT NULL
					AND revoked_at IS NULL AND snapshot_signer_revoked_at IS NULL AND spent_at IS NULL
				UNION ALL
				SELECT channels.id, state->>'chain' AS chain FROM snapshot_state
				JOIN channels ON channels.id = snapshot_state.document
				WHERE channels.archived_at IS NULL
					AND state->>'chain' = 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM planner_reset_at) * 1000)::bigint, 0)
					AND (state ? 'head' OR state ? 'fork' OR (state ? 'loss' AND NOT (state->'loss' ? 'settled')))
			`;
			return {
				helpers: rows.filter(row => row.chain === null).map(row => row.id),
				documents: rows.flatMap(row =>
					row.chain === null ? [] : [{ document: row.id, chain: row.chain }]
				),
			};
		});
	}
	snapshotNoticeDocuments() {
		return this.run("read pending snapshot notices", async () => {
			let rows = await this.sql<{ document: string }[]>`
				SELECT snapshot_state.document FROM snapshot_state
				JOIN channels ON channels.id = snapshot_state.document
				WHERE snapshot_state.state ? 'notices' AND channels.archived_at IS NULL
			`;
			return rows.map(row => row.document);
		});
	}
	beginDocumentCollection(lease: Lease, repositoryId: string, document: string) {
		return this.run(
			"begin collecting a document's saved files",
			() =>
				this.sql.begin(async (transaction): Promise<DocumentCollection | "busy"> => {
					await this.fence(transaction, lease);
					// Held to the end, as every wake and generation of the document holds it.
					let [channel] = await transaction<{ reset: Date | null; repositoryId: string }[]>`
					SELECT planner_reset_at AS reset, repository_id AS "repositoryId" FROM channels
					WHERE id = ${document} FOR UPDATE
				`;
					// Another repository's document by this id isn't this prefix's to judge.
					if (channel && channel.repositoryId !== repositoryId) return "busy";
					let [held] = await transaction<{ busy: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM machines WHERE leased_document = ${document} AND kind = 'pool'
							AND spent_at IS NULL AND revoked_at IS NULL
					) OR EXISTS (
						SELECT 1 FROM snapshot_collections WHERE scope = ${document}
					) OR EXISTS (
						SELECT 1 FROM snapshot_state WHERE document = ${document}
							AND state ? 'loss' AND NOT (state->'loss' ? 'settled')
					) AS busy
				`;
					if (held!.busy) return "busy";
					let chain = channel ? `planner-${channel.reset?.getTime() ?? 0}` : undefined;
					let generations: Array<Omit<KeptGeneration, "generation"> & { generation: string }> =
						chain
							? await transaction<
								Array<Omit<KeptGeneration, "generation"> & { generation: string }>
							>`
						SELECT chain, generation::text AS generation, snapshot_id AS "snapshotId",
							manifest_sha256 AS "manifestSha256"
						FROM snapshot_generations WHERE document = ${document} AND chain = ${chain}
						ORDER BY generation
					`
							: [];
					// The head's memory image, of the current chain alone: a reset's old head resumes nowhere.
					let [head] = chain
						? await transaction<{ keyVersion: string | null }[]>`
						SELECT state->'head'->'memory'->>'keyVersion' AS "keyVersion" FROM snapshot_state
						WHERE document = ${document} AND state->>'chain' = ${chain}
					`
						: [];
					// What another document's fork waits to copy from this one, whatever this one holds now: a
					// fork its document's current chain still waits on, until it records its first generation.
					let forks = await transaction<{ state: SnapshotState | string }[]>`
					SELECT snapshot_state.state FROM snapshot_state
					JOIN channels ON channels.id = snapshot_state.document
					WHERE snapshot_state.state->'fork'->>'document' = ${document}
						AND snapshot_state.state->>'chain'
							= 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM channels.planner_reset_at) * 1000)::bigint, 0)
				`;
					for (let { state } of forks) {
						let fork = parsed(state)?.fork;
						if (!fork) continue;
						generations.push({
							chain: fork.chain,
							generation: String(fork.record.generation),
							snapshotId: fork.record.snapshotId,
							manifestSha256: fork.record.manifestSha256,
						});
					}
					let [begun] = await transaction<{ epoch: string }[]>`
					INSERT INTO snapshot_collections (scope, repository_id, epoch)
					VALUES (${document}, ${repositoryId}, nextval('snapshot_collection_epochs'))
					RETURNING epoch::text AS epoch
				`;
					return {
						epoch: Number(begun!.epoch),
						...(chain ? { chain } : {}),
						generations: generations.map(row => ({ ...row, generation: Number(row.generation) })),
						...(head?.keyVersion ? { memoryKeyVersion: Number(head.keyVersion) } : {}),
					};
				}),
		);
	}
	beginBasesCollection(lease: Lease, repositoryId: string) {
		return this.run(
			"begin collecting a repository's bases",
			() =>
				this.sql.begin(async (transaction): Promise<BasesCollection | "busy"> => {
					await this.fence(transaction, lease);
					// Alone: every base pin and builder of the repository waits, or has committed.
					await transaction`
					SELECT pg_advisory_xact_lock(hashtextextended(${BASES_LOCK + repositoryId}, 0))
				`;
					let [held] = await transaction<{ busy: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM builder_leases b JOIN machines m ON m.id = b.machine_id
						WHERE b.repository_id = ${repositoryId}
							AND m.runner_key = ${BUILDER_KEY} || b.id::text
							AND m.spent_at IS NULL AND m.revoked_at IS NULL
							AND NOT EXISTS (SELECT 1 FROM snapshot_bases s WHERE s.builder_lease_id = b.id)
					) OR EXISTS (
						SELECT 1 FROM snapshot_collections WHERE scope = ${basesScope(repositoryId)}
					) AS busy
				`;
					if (held!.busy) return "busy";
					// Each OS and image's current base; each base a chain of the repository's documents is
					// pinned to (an archived document's included); each a recorded generation of a current chain
					// names.
					let kept = await transaction<{ id: string }[]>`
					SELECT id FROM (
						SELECT DISTINCT ON (os, image) id::text AS id FROM snapshot_bases
						WHERE repository_id = ${repositoryId}
						ORDER BY os, image, kind = 'blueprint' DESC, seq DESC
					) current
					UNION
					SELECT s.state->>'baseId' FROM snapshot_state s
					JOIN channels c ON c.id = s.document
					WHERE c.repository_id = ${repositoryId} AND s.state ? 'baseId'
					UNION
					SELECT g.base_id FROM snapshot_generations g
					JOIN channels c ON c.id = g.document
					WHERE c.repository_id = ${repositoryId}
						AND g.chain = 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM c.planner_reset_at) * 1000)::bigint, 0)
				`;
					let [begun] = await transaction<{ epoch: string }[]>`
					INSERT INTO snapshot_collections (scope, repository_id, epoch)
					VALUES (${
						basesScope(repositoryId)
					}, ${repositoryId}, nextval('snapshot_collection_epochs'))
					RETURNING epoch::text AS epoch
				`;
					return { epoch: Number(begun!.epoch), bases: kept.map(row => row.id) };
				}),
		);
	}
	planCollection(lease: Lease, epoch: number, plan: CollectionItem[]) {
		return this.run(
			"write a snapshot collection's plan",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let written = await transaction<{ epoch: string }[]>`
					UPDATE snapshot_collections SET plan = ${JSON.stringify(plan)}::text::jsonb
					WHERE epoch = ${epoch} AND plan IS NULL
					RETURNING epoch::text AS epoch
				`;
					return written.length > 0;
				}),
		);
	}
	endCollection(lease: Lease, epoch: number) {
		return this.run("end a snapshot collection", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`DELETE FROM snapshot_collections WHERE epoch = ${epoch}`;
			}));
	}
	unfinishedCollections() {
		return this.run("read the snapshot collections under way", async () => {
			let rows = await this.sql<
				{
					scope: string;
					repositoryId: string;
					epoch: string;
					plan: CollectionItem[] | string | null;
				}[]
			>`
				SELECT scope, repository_id AS "repositoryId", epoch::text AS epoch, plan
				FROM snapshot_collections ORDER BY epoch
			`;
			return rows.map((row): UnfinishedCollection => {
				let plan = typeof row.plan === "string"
					? JSON.parse(row.plan) as CollectionItem[]
					: row.plan;
				return {
					epoch: Number(row.epoch),
					scope: row.scope === basesScope(row.repositoryId)
						? { kind: "bases", repositoryId: row.repositoryId }
						: { kind: "document", repositoryId: row.repositoryId, document: row.scope },
					...(plan ? { plan } : {}),
				};
			});
		});
	}
	recordSnapshotUsage(lease: Lease, epoch: number, usage: SnapshotUsage) {
		return this.run(
			"record a document's snapshot storage",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					await transaction`
					INSERT INTO snapshot_storage (document, repository_id, bytes, objects, epoch, measured_at)
					VALUES (${usage.document}, ${usage.repositoryId}, ${usage.bytes}, ${usage.objects}, ${epoch},
						clock_timestamp())
					ON CONFLICT (document) DO UPDATE SET repository_id = EXCLUDED.repository_id,
						bytes = EXCLUDED.bytes, objects = EXCLUDED.objects, epoch = EXCLUDED.epoch,
						measured_at = EXCLUDED.measured_at
					WHERE snapshot_storage.epoch < EXCLUDED.epoch
				`;
				}),
		);
	}
	snapshotUsage() {
		return this.run("read the snapshot storage of documents", async () => {
			let rows = await this.sql<
				{
					document: string;
					repositoryId: string;
					bytes: string;
					objects: number;
					measuredAt: Date | string;
				}[]
			>`
				SELECT s.document, s.repository_id AS "repositoryId", s.bytes::text AS bytes, s.objects,
					s.measured_at AS "measuredAt"
				FROM snapshot_storage s JOIN channels c ON c.id = s.document
				ORDER BY s.bytes DESC, s.document
			`;
			return rows.map(row => ({
				...row,
				bytes: Number(row.bytes),
				measuredAt: new Date(row.measuredAt),
			}));
		});
	}
	snapshotGenerations(document: string) {
		return this.run("read a document's saved generations", async () => {
			let [channel] = await this.sql<{ chain: string }[]>`
				SELECT 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM planner_reset_at) * 1000)::bigint, 0)
					AS chain
				FROM channels WHERE id = ${document}
			`;
			if (!channel) return undefined;
			let rows = await this.sql<
				Array<
					Omit<SnapshotGeneration, "generation" | "recordedAt" | "aliasedFrom" | "memory"> & {
						generation: string;
						recordedAt: Date | string;
						aliasedFrom: string | null;
						memoryDigest: string | null;
						memoryBytes: string | null;
						stateDigest: string | null;
						stateBytes: string | null;
						configDigest: string | null;
						configBytes: string | null;
						parentGeneration: string | null;
						attestedDocument: string | null;
						terminal: boolean | null;
						compatibility: unknown;
						reseeds: boolean | null;
						authority: unknown;
						keyVersion: number | null;
					}
				>
			>`
				SELECT g.generation::text AS generation, g.base_id AS "baseId", g.digest, g.turn_id AS turn,
					g.signer_key_id AS "signerKeyId", g.signer_machine_id AS "signerMachineId",
					g.recorded_at AS "recordedAt", g.attestation_fingerprint AS "attestationFingerprint",
					g.snapshot_id AS "snapshotId", g.manifest_sha256 AS "manifestSha256",
					g.aliased_from::text AS "aliasedFrom",
					m.memory_digest AS "memoryDigest", m.memory_bytes::text AS "memoryBytes",
					m.state_digest AS "stateDigest", m.state_bytes::text AS "stateBytes",
					m.config_digest AS "configDigest", m.config_bytes::text AS "configBytes",
					m.parent_generation::text AS "parentGeneration",
					m.attested_document AS "attestedDocument", m.terminal, m.compatibility, m.reseeds, m.authority, m.key_version AS "keyVersion"
				FROM snapshot_generations g
				LEFT JOIN snapshot_memory m
					ON m.document = g.document AND m.chain = g.chain AND m.generation = g.generation
				WHERE g.document = ${document} AND g.chain = ${channel.chain}
				ORDER BY g.generation
			`;
			return {
				chain: channel.chain,
				generations: rows.map((
					{
						generation,
						recordedAt,
						aliasedFrom,
						memoryDigest,
						memoryBytes,
						stateDigest,
						stateBytes,
						configDigest,
						configBytes,
						parentGeneration,
						attestedDocument,
						terminal,
						compatibility,
						reseeds,
						authority,
						keyVersion,
						...row
					},
				): SnapshotGeneration => ({
					...row,
					generation: Number(generation),
					recordedAt: new Date(recordedAt).getTime(),
					...(aliasedFrom === null ? {} : { aliasedFrom: Number(aliasedFrom) }),
					...(memoryDigest === null || configBytes === null
						? {}
						: {
							memory: {
								memory: { digest: memoryDigest, bytes: Number(memoryBytes) },
								state: { digest: stateDigest!, bytes: Number(stateBytes) },
								config: { digest: configDigest!, bytes: Number(configBytes) },
								...(parentGeneration === null ? {} : { parent: Number(parentGeneration) }),
								document: attestedDocument!,
								terminal: terminal!,
								compatibility: parsed(compatibility as SnapshotMemory["compatibility"]),
								reseeds: reseeds!,
								authority: parsed(authority as SnapshotMemory["authority"]),
								keyVersion: keyVersion!,
							},
						}),
				})),
			};
		});
	}
	snapshotKey(document: string, purpose: SnapshotKeyPurpose) {
		return this.run("read a document's snapshot key", async () => {
			let [row] = await this.sql<KeyRow[]>`
				SELECT ${this.sql.unsafe(KEY_COLUMNS)} FROM snapshot_keys
				WHERE document = ${document} AND purpose = ${purpose}
				ORDER BY version DESC LIMIT 1
			`;
			return row && snapshotKey(row);
		});
	}
	addSnapshotKey(lease: Lease, key: StoredSnapshotKey) {
		return this.run("keep a document's snapshot key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let [channel] = await transaction<{ id: string }[]>`
					SELECT id FROM channels WHERE id = ${key.document} FOR SHARE
				`;
				if (!channel) return undefined;
				await transaction`
					INSERT INTO snapshot_keys (document, purpose, version, wrapper_id, wrapped)
					VALUES (${key.document}, ${key.purpose}, ${key.version}, ${key.wrapperId}, ${key.wrapped})
					ON CONFLICT (document, purpose, version) DO NOTHING
				`;
				let [row] = await transaction<KeyRow[]>`
					SELECT ${transaction.unsafe(KEY_COLUMNS)} FROM snapshot_keys
					WHERE document = ${key.document} AND purpose = ${key.purpose}
					ORDER BY version DESC LIMIT 1
				`;
				return row && snapshotKey(row);
			}));
	}
	nextMemoryKeyVersion(document: string) {
		return this.run("read the next memory key version", async () => {
			let [row] = await this.sql<{ version: number | null }[]>`
				SELECT GREATEST(
					(SELECT max(version) FROM snapshot_memory_write_keys WHERE document = ${document}),
					(SELECT max(version) FROM snapshot_keys WHERE document = ${document} AND purpose = 'memory')
				) AS version
			`;
			return (row?.version ?? 0) + 1;
		});
	}
	issueMemoryWriteKey(
		lease: Lease,
		key: StoredSnapshotKey,
		machineId: string,
		{ snapshotId, keyId }: { snapshotId: string; keyId: string },
	) {
		return this.run("issue a memory write key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let issued = await transaction<{ version: number }[]>`
					INSERT INTO snapshot_memory_write_keys (document, version, machine_id, memory_snapshot_id, memory_key_id)
					SELECT ${key.document}, ${key.version}, ${machineId}, ${snapshotId}, ${keyId}
					WHERE EXISTS (SELECT 1 FROM channels WHERE id = ${key.document})
					ON CONFLICT DO NOTHING
					RETURNING version
				`;
				if (issued.length === 0) {
					let [exists] = await transaction`SELECT 1 FROM channels WHERE id = ${key.document}`;
					return exists ? "taken" as const : "gone" as const;
				}
				let kept = await transaction<{ version: number }[]>`
					INSERT INTO snapshot_keys (document, purpose, version, wrapper_id, wrapped)
					VALUES (${key.document}, 'memory', ${key.version}, ${key.wrapperId}, ${key.wrapped})
					ON CONFLICT (document, purpose, version) DO NOTHING
					RETURNING version
				`;
				// A key of that version kept already wasn't issued here: issue none.
				if (kept.length === 0) throw new IssueConflict();
				return "issued" as const;
			}).catch((error: unknown) => {
				if (error instanceof IssueConflict) return "taken" as const;
				throw error;
			}));
	}
	eraseUnresumableMemoryKeys(lease: Lease) {
		return this.run("erase memory keys no wake can use", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				// A save that records an image under a version holds its runner's row until it commits, and a spend
				// waits for it: a version whose runner reads as spent here is already in its head, or never will be.
				let erased = await transaction<{ version: number }[]>`
					DELETE FROM snapshot_keys k
					WHERE k.purpose = 'memory'
						AND NOT EXISTS (
							SELECT 1 FROM snapshot_state s
							JOIN channels c ON c.id = s.document
							WHERE s.document = k.document
								AND (s.state -> 'head' -> 'memory' ->> 'keyVersion')::int = k.version
								-- Only the current chain's head, while some runner could resume its image (as memoryResume
								-- decides): a reset leaves the old chain's image for no wake, and one that doesn't reseed, was
								-- saved without a known CPU, or whose signer was revoked never resumes.
								AND s.state ->> 'chain' = 'planner-'
									|| COALESCE(floor(extract(epoch FROM c.planner_reset_at) * 1000)::bigint, 0)
								AND (s.state -> 'head' -> 'memory' ->> 'reseeds')::boolean
								AND s.state -> 'head' -> 'memory' -> 'compatibility' ->> 'cpuFeatures' IS NOT NULL
								AND EXISTS (
									SELECT 1 FROM machines signer
									WHERE signer.id = s.state -> 'head' ->> 'signerMachineId'
										AND signer.snapshot_signer_revoked_at IS NULL
								)
						)
						AND NOT EXISTS (
							SELECT 1 FROM snapshot_memory_write_keys w
							JOIN machines m ON m.id = w.machine_id
							WHERE w.document = k.document AND w.version = k.version
								AND m.spent_at IS NULL AND m.revoked_at IS NULL
						)
					RETURNING k.version
				`;
				return erased.length;
			}));
	}
	memoryWriteKeyOf(document: string, machineId: string) {
		return this.run("read a runner's memory write key", async () => {
			// The key's columns are null once its image was resumed or the key erased.
			let [row] = await this.sql<
				(Omit<KeyRow, "wrapped"> & {
					issued: number;
					snapshotId: string;
					wrapped: KeyRow["wrapped"] | null;
				})[]
			>`
				SELECT w.version AS issued, w.memory_snapshot_id AS "snapshotId", ${
				this.sql.unsafe(K_KEY_COLUMNS)
			}
				FROM snapshot_memory_write_keys w
				LEFT JOIN snapshot_keys k
					ON k.document = w.document AND k.purpose = 'memory' AND k.version = w.version
				WHERE w.document = ${document} AND w.machine_id = ${machineId}
			`;
			if (!row) return undefined;
			let { issued, snapshotId, wrapped, ...key } = row;
			return {
				version: issued,
				snapshotId,
				...(wrapped !== null ? { key: snapshotKey({ ...key, wrapped }) } : {}),
			};
		});
	}
	memoryImages(document: string) {
		return this.run("read a document's memory images", async () => {
			let rows = await this.sql<MemoryImage[]>`
				SELECT w.memory_snapshot_id AS "snapshotId", w.version AS "keyVersion", w.image,
					NOT EXISTS (
						SELECT 1 FROM snapshot_keys k
						WHERE k.document = w.document AND k.purpose = 'memory' AND k.version = w.version
					) AS erased,
					EXISTS (SELECT 1 FROM snapshot_memory_consumed c WHERE c.memory_digest = w.image) AS consumed
				FROM snapshot_memory_write_keys w
				WHERE w.document = ${document}
				ORDER BY w.version
			`;
			return rows.map(row => ({ ...row }));
		});
	}
	snapshotDeployment() {
		return this.run("read the deployment's ID", async (): Promise<SnapshotDeployment> => {
			let [row] = await this.sql<{ id: string | null; base_keys: boolean }[]>`
				SELECT (SELECT id FROM snapshot_deployment) AS id,
					EXISTS (SELECT 1 FROM snapshot_base_keys) AS base_keys
			`;
			return row!.id === null ? { baseKeys: row!.base_keys } : { id: row!.id };
		});
	}
	mintSnapshotDeployment(lease: Lease, id: string) {
		return this.run(
			"mint the deployment's ID",
			() =>
				this.sql.begin(async (transaction): Promise<string | undefined> => {
					await this.fence(transaction, lease);
					// One minting at a time, so a base key written meanwhile can't slip between the read and the
					// write. Documents' keys, which a database from before base keys keeps, aren't bound to it.
					await transaction`LOCK TABLE snapshot_deployment IN EXCLUSIVE MODE`;
					let [kept] = await transaction<{ id: string }[]>`SELECT id FROM snapshot_deployment`;
					if (kept) return kept.id;
					let [keys] = await transaction<{ any: boolean }[]>`
					SELECT EXISTS (SELECT 1 FROM snapshot_base_keys) AS any
				`;
					if (keys!.any) return undefined;
					await transaction`INSERT INTO snapshot_deployment (id) VALUES (${id})`;
					return id;
				}),
		);
	}
	snapshotBaseKey(repositoryId: string) {
		return this.run("read a repository's snapshot base key", async () => {
			let [row] = await this.sql<BaseKeyRow[]>`
				SELECT ${this.sql.unsafe(BASE_KEY_COLUMNS)} FROM snapshot_base_keys
				WHERE repository_id = ${repositoryId}
				ORDER BY version DESC LIMIT 1
			`;
			return row && snapshotBaseKey(row);
		});
	}
	addSnapshotBaseKey(lease: Lease, key: StoredSnapshotBaseKey) {
		return this.run(
			"keep a repository's snapshot base key",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					await transaction`
					INSERT INTO snapshot_base_keys (repository_id, version, wrapper_id, wrapped)
					VALUES (${key.repositoryId}, ${key.version}, ${key.wrapperId}, ${key.wrapped})
					ON CONFLICT (repository_id, version) DO NOTHING
				`;
					let [row] = await transaction<BaseKeyRow[]>`
					SELECT ${transaction.unsafe(BASE_KEY_COLUMNS)} FROM snapshot_base_keys
					WHERE repository_id = ${key.repositoryId}
					ORDER BY version DESC LIMIT 1
				`;
					return snapshotBaseKey(row!);
				}),
		);
	}
	snapshotBaseKeysToRewrap(wrapperId: string, limit: number) {
		return this.run("read snapshot base keys to rewrap", async () => {
			let rows = await this.sql<BaseKeyRow[]>`
				SELECT ${this.sql.unsafe(BASE_KEY_COLUMNS)} FROM snapshot_base_keys
				WHERE wrapper_id <> ${wrapperId}
				ORDER BY repository_id, version LIMIT ${limit}
			`;
			return rows.map(snapshotBaseKey);
		});
	}
	rewrapSnapshotBaseKey(
		lease: Lease,
		key: StoredSnapshotBaseKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	) {
		return this.run("rewrap a snapshot base key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let updated = await transaction<{ version: number }[]>`
					UPDATE snapshot_base_keys SET wrapper_id = ${next.wrapperId}, wrapped = ${next.wrapped}
					WHERE repository_id = ${key.repositoryId} AND version = ${key.version}
						AND wrapper_id = ${key.wrapperId} AND wrapped = ${key.wrapped}
					RETURNING version
				`;
				return updated.length > 0;
			}));
	}
	snapshotKeysToRewrap(wrapperId: string, limit: number) {
		return this.run("read snapshot keys to rewrap", async () => {
			let rows = await this.sql<KeyRow[]>`
				SELECT ${this.sql.unsafe(KEY_COLUMNS)} FROM snapshot_keys
				WHERE wrapper_id <> ${wrapperId}
				ORDER BY document, purpose, version LIMIT ${limit}
			`;
			return rows.map(snapshotKey);
		});
	}
	rewrapSnapshotKey(
		lease: Lease,
		key: StoredSnapshotKey,
		next: { wrapperId: string; wrapped: Uint8Array },
	) {
		return this.run("rewrap a snapshot key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let updated = await transaction<{ version: number }[]>`
					UPDATE snapshot_keys SET wrapper_id = ${next.wrapperId}, wrapped = ${next.wrapped}
					WHERE document = ${key.document} AND purpose = ${key.purpose} AND version = ${key.version}
						AND wrapper_id = ${key.wrapperId} AND wrapped = ${key.wrapped}
					RETURNING version
				`;
				return updated.length > 0;
			}));
	}
	startFork(
		lease: Lease,
		document: string,
		source: string,
		generation: number,
		options: { by?: string; sealed?: boolean } = {},
	) {
		return this.run(
			"start a document's Planner from a saved point",
			() =>
				this.sql.begin(async (transaction): Promise<ForkStarted | undefined> => {
					await this.fence(transaction, lease);
					// Both documents' rows, in one order, held to the end: as every wake, save and collection of
					// either holds its own.
					let rows = await transaction<
						{ id: string; reset: Date | null; repositoryId: string; archived: boolean }[]
					>`
					SELECT id, planner_reset_at AS reset, repository_id AS "repositoryId",
						archived_at IS NOT NULL AS archived
					FROM channels WHERE id IN (${document}, ${source}) ORDER BY id FOR UPDATE
				`;
					let target = rows.find(row => row.id === document);
					let from = rows.find(row => row.id === source);
					if (!target || target.archived) return undefined;
					if (!from || source === document || from.repositoryId !== target.repositoryId) {
						return "unknown";
					}
					// A collection of either under way read its roots without this fork: it waits for its end.
					let [collecting] = await transaction<{ busy: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM snapshot_collections WHERE scope IN (${document}, ${source})
					) AS busy
				`;
					if (collecting!.busy) return "busy";
					let [started] = await transaction<{ started: boolean }[]>`
					SELECT EXISTS (SELECT 1 FROM snapshot_state WHERE document = ${document})
						OR EXISTS (SELECT 1 FROM snapshot_generations WHERE document = ${document}) AS started
				`;
					if (started!.started) return "started";
					let fromChain = `planner-${from.reset?.getTime() ?? 0}`;
					let [row] = await transaction<GenerationRow[]>`
					SELECT ${transaction.unsafe(GENERATION_COLUMNS)} FROM snapshot_generations
					WHERE document = ${source} AND chain = ${fromChain} AND generation = ${generation}
				`;
					if (!row) return "unknown";
					let record = generationRecord(row);
					let [kept] = await transaction<{ state: SnapshotState | string }[]>`
					SELECT state FROM snapshot_state WHERE document = ${source}
				`;
					let sourceState = kept && parsed(kept.state);
					let baseContent = sourceState?.chain === fromChain && sourceState.baseId === record.baseId
						? sourceState.baseContent
						: undefined;
					let state: SnapshotState = {
						chain: `planner-${target.reset?.getTime() ?? 0}`,
						machineId: "",
						baseId: record.baseId,
						...(baseContent ? { baseContent } : {}),
						fork: {
							document: source,
							chain: fromChain,
							record,
							...(options.by === undefined ? {} : { by: options.by }),
						},
						...(options.sealed ? { sealed: true as const } : {}),
					};
					await transaction`
					INSERT INTO snapshot_state (document, state)
					VALUES (${document}, ${JSON.stringify(state)}::text::jsonb)
				`;
					return "forked";
				}),
		);
	}
	leaseCopier(
		lease: Lease,
		copy: { id: string; destination: string; machineId: string; forMs: number },
	) {
		return this.run(
			"lease a fork's copier",
			() =>
				this.sql.begin(async (transaction): Promise<"leased" | "busy"> => {
					await this.fence(transaction, lease);
					// The fork's row, then the machine's, as a wake takes them.
					let [found] = await transaction<{ state: SnapshotState | string; current: string }[]>`
					SELECT snapshot_state.state, 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM channels.planner_reset_at) * 1000)::bigint, 0) AS current
					FROM channels JOIN snapshot_state ON snapshot_state.document = channels.id
					WHERE channels.id = ${copy.destination} FOR UPDATE OF channels
				`;
					let state = found && parsed(found.state);
					if (!state?.fork || state.head || !state.sealed || state.chain !== found!.current) {
						return "busy";
					}
					// Never leased as a runner or a builder: a copier runs nothing else, before or after.
					let [machine] = await transaction<{ id: string }[]>`
					SELECT id FROM machines WHERE id = ${copy.machineId} AND kind = 'pool'
						AND revoked_at IS NULL AND spent_at IS NULL
						AND leased_at IS NULL AND runner_key IS NULL
						AND NOT EXISTS (SELECT 1 FROM builder_leases WHERE machine_id = machines.id)
					FOR UPDATE
				`;
					if (!machine) return "busy";
					// The saved point's signer, kept and unrevoked, held so it isn't revoked before this commits.
					if (await signerRevoked(transaction, state.fork.record.signerMachineId)) return "busy";
					// One open copy per fork, and one copy per machine, ever. Its time is the database's.
					let made = await transaction<{ id: string }[]>`
					INSERT INTO fork_copies (id, destination, machine_id, leased_at, expires_at)
					VALUES (
						${copy.id}, ${copy.destination}, ${copy.machineId}, statement_timestamp(),
						statement_timestamp() + ${copy.forMs} * interval '1 millisecond'
					)
					ON CONFLICT DO NOTHING
					RETURNING id
				`;
					return made.length ? "leased" : "busy";
				}),
		);
	}
	openCopy(machineId: string, tokenHash?: Uint8Array) {
		return this.run("read a machine's open fork copy", async () => {
			let [row] = await this.sql<
				Array<
					CopyRow & {
						state: SnapshotState | string;
						leftMs: number | string;
						signerRevoked: boolean;
					}
				>
			>`
				SELECT ${this.sql.unsafe(COPY_COLUMNS)}, snapshot_state.state,
					GREATEST(0, EXTRACT(EPOCH FROM (fork_copies.expires_at - statement_timestamp())) * 1000)
						AS "leftMs",
					signer.id IS NULL OR signer.snapshot_signer_revoked_at IS NOT NULL AS "signerRevoked"
				FROM fork_copies JOIN snapshot_state ON snapshot_state.document = fork_copies.destination
				LEFT JOIN machines AS signer
					ON signer.id = snapshot_state.state->'fork'->'record'->>'signerMachineId'
				WHERE fork_copies.machine_id = ${machineId} AND fork_copies.outcome IS NULL
				${
				tokenHash
					? this.sql`AND EXISTS (
						SELECT 1 FROM machines AS copier WHERE copier.id = fork_copies.machine_id
							AND copier.token_hash = ${tokenHash} AND copier.revoked_at IS NULL
							AND copier.spent_at IS NULL
					)`
					: this.sql``
			}
			`;
			let fork = row && parsed(row.state)?.fork;
			return row && fork
				? {
					...forkCopy(row),
					fork,
					leftMs: Math.floor(Number(row.leftMs)),
					signerRevoked: row.signerRevoked,
				}
				: undefined;
		});
	}
	copiesWaiting() {
		return this.run("read forks waiting on a copy", async () => {
			let rows = await this.sql<{ destination: string; state: SnapshotState | string }[]>`
				SELECT snapshot_state.document AS destination, snapshot_state.state
				FROM snapshot_state JOIN channels ON channels.id = snapshot_state.document
				WHERE snapshot_state.state ? 'fork' AND NOT snapshot_state.state ? 'head'
					AND snapshot_state.state->>'sealed' = 'true'
					AND snapshot_state.state->>'chain' = 'planner-' || COALESCE(floor(EXTRACT(EPOCH FROM channels.planner_reset_at) * 1000)::bigint, 0)
					AND NOT EXISTS (
						SELECT 1 FROM fork_copies
						WHERE fork_copies.destination = snapshot_state.document AND fork_copies.outcome IS NULL
					)
					AND EXISTS (
						SELECT 1 FROM machines AS signer
						WHERE signer.id = snapshot_state.state->'fork'->'record'->>'signerMachineId'
							AND signer.snapshot_signer_revoked_at IS NULL
					)
			`;
			return rows.flatMap(row => {
				let fork = parsed(row.state)?.fork;
				return fork ? [{ destination: row.destination, fork }] : [];
			});
		});
	}
	expiredCopies(_now: Date) {
		return this.run("read fork copies past their time", async () => {
			// Past its time by the database's clock, which leased it: no server's own decides.
			let rows = await this.sql<CopyRow[]>`
				SELECT ${this.sql.unsafe(COPY_COLUMNS)} FROM fork_copies
				WHERE outcome IS NULL AND expires_at <= statement_timestamp()
			`;
			return rows.map(forkCopy);
		});
	}
	endCopy(
		lease: Lease,
		id: string,
		machineId: string,
		outcome: "recorded" | "failed" | "expired",
		head?: SnapshotGeneration,
		tokenHash?: Uint8Array,
	) {
		return this.run(
			"end a fork copy",
			() =>
				this.sql.begin(async (transaction): Promise<ForkCopy["outcome"]> => {
					await this.fence(transaction, lease);
					let [copy] = await transaction<{ destination: string }[]>`
					SELECT destination FROM fork_copies
					WHERE id = ${id} AND machine_id = ${machineId} AND outcome IS NULL
					FOR UPDATE
				`;
					if (!copy) return undefined;
					// The copier that reported it, its token still the one that asked, and unrevoked: held
					// until this write commits.
					if (tokenHash) {
						let [copier] = await transaction<{ id: string }[]>`
						SELECT id FROM machines
						WHERE id = ${machineId} AND token_hash = ${tokenHash} AND revoked_at IS NULL
						FOR UPDATE
					`;
						if (!copier) return undefined;
					}
					let state: SnapshotState | undefined;
					if (outcome === "recorded") {
						let [found] = await transaction<{ state: SnapshotState | string }[]>`
						SELECT snapshot_state.state FROM channels
						JOIN snapshot_state ON snapshot_state.document = channels.id
						WHERE channels.id = ${copy.destination} FOR UPDATE OF channels
					`;
						state = found && parsed(found.state);
						if (!state?.fork || state.head || !head || head.generation !== 1) return undefined;
						// Its saved point's signer revoked meanwhile, or past its time by the database's clock
						// as read now, with the copy's, the copier's, the fork's and the signer's rows all held,
						// last: no copy is recorded.
						if (await signerRevoked(transaction, state.fork.record.signerMachineId)) {
							outcome = "failed";
						} else {
							let [time] = await transaction<{ live: boolean }[]>`
							SELECT expires_at > clock_timestamp() AS live FROM fork_copies WHERE id = ${id}
						`;
							if (!time?.live) outcome = "expired";
						}
					}
					if (outcome === "recorded" && state?.fork && head) {
						let { fork, ...rest } = state;
						let next: SnapshotState = {
							...rest,
							head,
							forkedFrom: { document: fork.document, generation: fork.record.generation },
						};
						await transaction`
						INSERT INTO snapshot_generations (
							document, chain, generation, base_id, digest, turn_id, signer_key_id,
							signer_machine_id, attestation_fingerprint, snapshot_id, manifest_sha256, aliased_from,
							recorded_at
						) VALUES (
							${copy.destination}, ${state.chain}, ${head.generation}, ${head.baseId}, ${head.digest},
							${head.turn}, ${head.signerKeyId}, ${head.signerMachineId}, ${head.attestationFingerprint},
							${head.snapshotId}, ${head.manifestSha256}, NULL, ${new Date(head.recordedAt)}
						)
					`;
						await transaction`
						UPDATE snapshot_state SET state = ${JSON.stringify(next)}::text::jsonb
						WHERE document = ${copy.destination}
					`;
					}
					// The copier is spent in the same write, whatever the copy came to.
					await transaction`
					UPDATE machines SET spent_at = COALESCE(spent_at, statement_timestamp())
					WHERE id = ${machineId}
				`;
					await transaction`
					UPDATE fork_copies SET outcome = ${outcome}, ended_at = statement_timestamp()
					WHERE id = ${id}
				`;
					return outcome;
				}),
		);
	}
	forkCopies(destination: string) {
		return this.run("read a fork's copies", async () => {
			let rows = await this.sql<Array<CopyRow & { erased: boolean }>>`
				SELECT ${this.sql.unsafe(COPY_COLUMNS)}, machines.deleted_at IS NOT NULL AS erased
				FROM fork_copies JOIN machines ON machines.id = fork_copies.machine_id
				WHERE fork_copies.destination = ${destination}
				ORDER BY fork_copies.leased_at
			`;
			return rows.map(row => ({ ...forkCopy(row), erased: row.erased }));
		});
	}
	revokeSnapshotSigner(lease: Lease, id: string, now: Date) {
		return this.run("revoke snapshot signer", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`
				UPDATE machines SET snapshot_signer_revoked_at = ${now}
				WHERE id = ${id} AND kind = 'pool' AND snapshot_signer_revoked_at IS NULL
			`;
			}));
	}
	reportCapabilities(id: string, capabilities?: string[], tokenHash?: Uint8Array) {
		return this.run("record machine capabilities", async () => {
			await this.sql`
				UPDATE machines
				SET capabilities = ${capabilities ? JSON.stringify(capabilities) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL ${
				tokenHash ? this.sql`AND token_hash = ${tokenHash}` : this.sql``
			}
			`;
		});
	}
	reportResources(id: string, report?: ResourcesReport, tokenHash?: Uint8Array) {
		return this.run("record machine resources", async () => {
			await this.sql`
				UPDATE machines SET resource_report = ${report ? JSON.stringify(report) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL ${
				tokenHash ? this.sql`AND token_hash = ${tokenHash}` : this.sql``
			}
			`;
		});
	}
	revoke(
		lease: Lease,
		id: string,
		userId: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	) {
		return this.#revoke(lease, id, now, userId, token);
	}
	revokePool(
		lease: Lease,
		id: string,
		now: Date,
		token?: { hash: Uint8Array; pendingAfter: Date },
	) {
		return this.#revoke(lease, id, now, null, token);
	}
	poolWork(id: string) {
		return this.run("read a pool machine's work", async () => {
			let [machine] = await this.sql<{ id: string }[]>`
				SELECT id FROM machines WHERE id = ${id} AND kind = 'pool' AND revoked_at IS NULL
			`;
			return machine ? poolWorkOf(await this.#poolWorkRows(this.sql, id)) : undefined;
		});
	}
	revokePoolIfWork(lease: Lease, id: string, now: Date, expectWorkHash: string, signer: boolean) {
		return this.run(
			"revoke a pool machine whose work is as expected",
			() =>
				this.sql.begin(async (transaction): Promise<PoolWorkRevoke> => {
					await this.fence(transaction, lease);
					// The machine's row held: what writes work on it with a reference to it waits for this.
					let [machine] = await transaction<{ id: string }[]>`
					SELECT id FROM machines WHERE id = ${id} AND kind = 'pool' AND revoked_at IS NULL
					FOR UPDATE
				`;
					if (!machine) return { revoked: false, reason: "not-found" };
					let work = poolWorkOf(await this.#poolWorkRows(transaction, id));
					if (work.workHash !== expectWorkHash) {
						return { revoked: false, reason: "work-changed", ...work };
					}
					await transaction`
					UPDATE machines
					SET credential_ciphertext = NULL, credential_revision = NULL, revoked_at = ${now},
						snapshot_signer_revoked_at = CASE WHEN ${signer} THEN COALESCE(snapshot_signer_revoked_at, ${now})
							ELSE snapshot_signer_revoked_at END
					WHERE id = ${id}
				`;
					await this.#builderLost(transaction, id);
					return { revoked: true, ...work };
				}),
		).finally(() => this.revoked());
	}
	/**
	 * Every instance of work whose row names machine `id`, as an operator's inventory names it
	 * (`PoolWorkRow`), its ids and times written here, in SQL, so they match the inventory's to the
	 * microsecond. A claim and a sidecar are JSON text kept in jsonb, read as either form.
	 */
	async #poolWorkRows(sql: SQL | TransactionSQL, id: string): Promise<PoolWorkRow[]> {
		return await sql<PoolWorkRow[]>`
			SELECT 'credential:' || pc.channel_id || ':' || substr(encode(sha256(pc.digest), 'hex'), 1, 16) AS id,
				true AS active
				FROM planner_credentials pc WHERE pc.machine_id = ${id}
			UNION ALL SELECT 'launch:' || ap.launch_id || ':' || ap.provider || ':'
				|| substr(encode(sha256(ap.digest), 'hex'), 1, 16), true
				FROM ai_placeholders ap WHERE ap.machine_id = ${id}
			UNION ALL SELECT 'investigation:' || x.id || '@'
				|| COALESCE(to_char(x.attempt_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '-'),
				x.state IN ('queued', 'running', 'publishing')
				FROM experiments x
				WHERE (CASE WHEN jsonb_typeof(x.claim) = 'string' THEN (x.claim #>> '{}')::jsonb ELSE x.claim END)
					->> 'machineId' = ${id}
			UNION ALL SELECT 'hold:' || h.channel_id || ':' || h.generation || ':' || h.fencing || ':'
				|| substr(encode(sha256(convert_to(h.sessions::text, 'UTF8')), 'hex'), 1, 16), true
				FROM planner_link_holds h WHERE h.machine_id = ${id}
			UNION ALL SELECT 'build:' || c.id || ':' || (b.build ->> 'id'),
				b.build ->> 'state' IN ('queued', 'starting', 'running')
				FROM channels c
				JOIN channel_state cs ON cs.channel_id = c.id
				CROSS JOIN LATERAL (SELECT cs.sidecar #>> '{}' AS text OFFSET 0) AS raw
				CROSS JOIN LATERAL (
					SELECT CASE WHEN raw.text LIKE '%"builds"%' THEN raw.text::jsonb -> 'builds' END AS builds OFFSET 0
				) AS parsed
				CROSS JOIN LATERAL jsonb_array_elements(
					CASE WHEN jsonb_typeof(parsed.builds) = 'array' THEN parsed.builds ELSE '[]'::jsonb END
				) AS b(build)
				WHERE b.build ->> 'machineId' = ${id}
			UNION ALL SELECT 'lease:' || COALESCE(m.leased_document, '-') || '@'
				|| COALESCE(to_char(m.leased_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'), '-'), true
				FROM machines m WHERE m.id = ${id} AND m.leased_to IS NOT NULL
		`;
	}
	/**
	 * Revoke a live machine of `userId`'s, or a pool machine for null, under `lease`; with `token`,
	 * only while it is its token or its pending one in time.
	 */
	#revoke(
		lease: Lease,
		id: string,
		now: Date,
		userId: string | null,
		token?: { hash: Uint8Array; pendingAfter: Date },
	) {
		return this.run("revoke machine", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let updated = await transaction<{ id: string }[]>`
					UPDATE machines
					SET credential_ciphertext = NULL, credential_revision = NULL, revoked_at = ${now}
					WHERE id = ${id} AND revoked_at IS NULL AND kind = ${userId === null ? "pool" : "user"}
						AND user_id IS NOT DISTINCT FROM ${userId}
						${
					token
						? transaction`AND (token_hash = ${token.hash} OR pending_token_hash = ${token.hash}
							AND pending_token_issued_at > ${token.pendingAfter})`
						: transaction``
				}
					RETURNING id
				`;
				if (updated.length) await this.#builderLost(transaction, id);
				return updated.length > 0;
			})).finally(() => this.revoked());
	}
}
