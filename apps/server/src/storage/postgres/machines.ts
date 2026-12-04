import type { SQL, TransactionSQL } from "bun";
import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import { conflict } from "../errors";
import { machineUser } from "../model";
import type {
	CreateMachine,
	Lease,
	MachineCredentials,
	MachineRepository,
	MachineTokens,
	MachineVmProblem,
	PendingMachineToken,
	PlannerRecord,
	StoredMachine,
} from "../model";
import type { MachineStore } from "../port";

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
	runnerKey: string | null;
	leasedDocument: string | null;
	leasedTo: string | null;
	leasedAt: Date | string | null;
	spentAt: Date | string | null;
	plannerSaved: boolean | null;
	plannerTurn: number | null;
	plannerTurnId: string | null;
	plannerJobs: Record<string, string> | string | null;
};

const COLUMNS = `id, kind, user_id AS "userId", label, repositories, auto_run AS "autoRun",
	token_hash AS "tokenHash", token_issued_at AS "tokenIssuedAt",
	pending_token_hash AS "pendingTokenHash", pending_token_issued_at AS "pendingTokenIssuedAt",
	credential_ciphertext AS ciphertext, credential_revision AS revision,
	created_at AS "createdAt", last_seen_at AS "lastSeenAt", reauthorize_at AS "reauthorizeAt",
	revoked_at AS "revokedAt", vm_problem AS "vmProblem", resource_limits AS "resourceLimits",
	resource_report AS "resourceReport", capabilities, draining_at AS "drainingAt",
	resource_id AS "resourceId", runner_key AS "runnerKey", leased_document AS "leasedDocument",
	leased_to AS "leasedTo", leased_at AS "leasedAt", spent_at AS "spentAt",
	planner_saved AS "plannerSaved", planner_turn AS "plannerTurn",
	planner_turn_id AS "plannerTurnId", planner_jobs AS "plannerJobs"`;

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
		...(row.spentAt ? { spentAt: new Date(row.spentAt) } : {}),
		...(row.plannerSaved === null ? {} : { plannerSaved: row.plannerSaved }),
		...(row.plannerTurn === null ? {} : { plannerTurn: row.plannerTurn }),
		...(row.plannerTurnId === null ? {} : { plannerTurnId: row.plannerTurnId }),
		...(row.plannerJobs === null || !Object.keys(parsed(row.plannerJobs)).length
			? {}
			: { plannerJobs: parsed(row.plannerJobs) }),
	};
}

/** Whether `error` is PostgreSQL's unique violation. */
function unique(error: unknown): boolean {
	return (error as { errno?: unknown; code?: unknown } | undefined)?.errno === "23505"
		|| (error as { code?: unknown } | undefined)?.code === "23505";
}

export class PostgresMachineStore implements MachineStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		/** Throws unless `lease` is held, in the transaction a revocation is written in. */
		private fence: (transaction: TransactionSQL, lease: Lease) => Promise<void>,
		/** Told once a revocation settles, committed or not, before its caller hears so. */
		private revoked: () => void,
	) {}
	create(input: CreateMachine) {
		return this.run("pair machine", () =>
			this.sql.begin(async transaction => {
				await transaction`
				INSERT INTO machines (
					id, kind, user_id, label, repositories, auto_run, token_hash,
					credential_ciphertext, credential_revision, created_at, last_seen_at, resource_id
				) VALUES (
					${input.id}, ${input.owner.kind}, ${machineUser(input) ?? null}, ${input.label}, ${
					JSON.stringify(input.repositories)
				}::text::jsonb,
					${input.autoRun}, ${input.tokenHash}, ${input.credentials?.ciphertext ?? null},
					${input.credentials?.revision ?? null}, ${input.createdAt}, ${input.lastSeenAt},
					${input.resourceId ?? null}
				)
			`;
				// The VM's row is the gate: one that paired or was fenced before refuses this one.
				if (input.resourceId !== undefined) {
					await transaction`
					INSERT INTO pool_attestations (resource_id, machine_id, paired_at)
					VALUES (${input.resourceId}, ${input.id}, ${input.createdAt})
				`;
				}
			}));
	}
	fenceResource(resourceId: string, now: Date) {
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
	rotate(id: string, expectedRevision: number, credentials: MachineCredentials) {
		return this.run("rotate machine credentials", async () => {
			if (credentials.revision !== expectedRevision + 1) {
				throw conflict("invalid credential revision");
			}
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET credential_ciphertext = ${credentials.ciphertext},
					credential_revision = ${credentials.revision}
				WHERE id = ${id} AND revoked_at IS NULL AND credential_revision = ${expectedRevision}
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	reauthorize(id: string, expectedRevision: number, now: Date) {
		return this.run("mark machine for re-authorization", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET credential_ciphertext = NULL, credential_revision = NULL, reauthorize_at = ${now}
				WHERE id = ${id} AND revoked_at IS NULL AND credential_revision = ${expectedRevision}
				RETURNING id
			`;
			return updated.length > 0;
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
		expected: MachineTokens & { pendingHash: Uint8Array; issuedAfter: Date; revision?: number },
		credentials?: MachineCredentials,
	) {
		return this.run("replace machine token", async () => {
			if (
				(credentials === undefined) !== (expected.revision === undefined)
				|| credentials && credentials.revision !== expected.revision! + 1
			) throw conflict("invalid credential revision");
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET token_hash = pending_token_hash, token_issued_at = pending_token_issued_at,
					pending_token_hash = NULL, pending_token_issued_at = NULL,
					credential_ciphertext = ${credentials?.ciphertext ?? null},
					credential_revision = ${credentials?.revision ?? null}
				WHERE id = ${id} AND revoked_at IS NULL AND token_hash = ${expected.tokenHash}
					AND pending_token_hash = ${expected.pendingHash}
					AND pending_token_issued_at > ${expected.issuedAfter}
					AND credential_revision IS NOT DISTINCT FROM ${expected.revision ?? null}::bigint
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	rename(id: string, userId: string, label: string) {
		return this.run("rename machine", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines SET label = ${label}
				WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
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
	limitResources(id: string, userId: string, limits: ResourceLimits) {
		return this.run("save machine resource limits", async () => {
			let saved = Object.keys(limits).length ? JSON.stringify(limits) : null;
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines SET resource_limits = ${saved}::text::jsonb
				WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
				RETURNING id
			`;
			return updated.length > 0;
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
	) {
		return this.run("lease pool machine", async () => {
			try {
				return await this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let updated = await transaction<{ id: string }[]>`
						UPDATE machines
						SET runner_key = ${runner.key}, leased_document = ${runner.document},
							leased_to = ${runner.userId}, leased_at = ${now}
						WHERE id = ${id} AND kind = 'pool' AND revoked_at IS NULL AND runner_key IS NULL
							AND spent_at IS NULL AND draining_at IS NULL
						RETURNING id
					`;
					return updated.length > 0;
				});
			} catch (error) {
				// The key has a live runner already.
				if (unique(error)) return false;
				throw error;
			}
		});
	}
	spend(id: string, now: Date) {
		return this.run("spend pool machine", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines SET spent_at = ${now}
				WHERE id = ${id} AND kind = 'pool' AND spent_at IS NULL
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	plannerRecord(id: string, record: PlannerRecord, ifTurn: number | undefined) {
		let jobs = record.plannerJobs && Object.keys(record.plannerJobs).length
			? JSON.stringify(record.plannerJobs)
			: null;
		return this.run("record a pool machine's Planner", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE machines
				SET planner_turn = ${record.plannerTurn}, planner_turn_id = ${record.plannerTurnId ?? null},
					planner_saved = ${record.plannerSaved ?? null}, planner_jobs = ${jobs}::text::jsonb
				WHERE id = ${id} AND kind = 'pool'
					AND planner_turn IS NOT DISTINCT FROM ${ifTurn ?? null}::integer
				RETURNING id
			`;
			return updated.length > 0;
		});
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
				return updated.length > 0;
			})).finally(() => this.revoked());
	}
	serve(id: string, repository: MachineRepository, tokenHash?: Uint8Array) {
		return this.run("record a machine's repository", async () => {
			let entry = JSON.stringify([repository]);
			await this.sql`
				UPDATE machines SET repositories = repositories || ${entry}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL ${
				tokenHash ? this.sql`AND token_hash = ${tokenHash}` : this.sql``
			}
					AND NOT repositories @> ${
				JSON.stringify([{ repositoryId: repository.repositoryId }])
			}::text::jsonb
			`;
		});
	}
}
