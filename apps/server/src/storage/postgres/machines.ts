import type { SQL, TransactionSQL } from "bun";
import { POOL_CHOICE } from "@chopin/protocol/connector";
import type { ResourceLimits, ResourcesReport } from "@chopin/protocol/connector";
import { conflict, missing } from "../errors";
import { machineUser } from "../model";
import type {
	CreateMachine,
	Lease,
	MachineChoice,
	MachineCredentials,
	MachineFavorite,
	MachineRepository,
	MachineVmProblem,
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
	shared: boolean;
	tokenHash: Uint8Array;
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
};

const COLUMNS = `id, kind, user_id AS "userId", label, repositories, auto_run AS "autoRun", shared,
	token_hash AS "tokenHash", credential_ciphertext AS ciphertext, credential_revision AS revision,
	created_at AS "createdAt", last_seen_at AS "lastSeenAt", reauthorize_at AS "reauthorizeAt",
	revoked_at AS "revokedAt", vm_problem AS "vmProblem", resource_limits AS "resourceLimits",
	resource_report AS "resourceReport", capabilities, draining_at AS "drainingAt",
	resource_id AS "resourceId"`;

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
		...(row.shared ? { shared: true } : {}),
		tokenHash: new Uint8Array(row.tokenHash),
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
	};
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
					id, kind, user_id, label, repositories, auto_run, shared, token_hash,
					credential_ciphertext, credential_revision, created_at, last_seen_at, resource_id
				) VALUES (
					${input.id}, ${input.owner.kind}, ${machineUser(input) ?? null}, ${input.label}, ${
					JSON.stringify(input.repositories)
				}::text::jsonb,
					${input.autoRun}, ${input.shared ?? false}, ${input.tokenHash}, ${
					input.credentials?.ciphertext ?? null
				},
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
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines WHERE token_hash = ${tokenHash}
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
	shared() {
		return this.run("list shared machines", async () => {
			let rows = await this.sql<MachineRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM machines
				WHERE shared AND revoked_at IS NULL
				ORDER BY created_at DESC, id
			`;
			return rows.map(machine);
		});
	}
	seen(id: string, now: Date) {
		return this.run("record machine contact", async () => {
			await this.sql`
				UPDATE machines SET last_seen_at = ${now} WHERE id = ${id} AND revoked_at IS NULL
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
	vmProblem(id: string, problem?: MachineVmProblem) {
		return this.run("record machine capability", async () => {
			await this.sql`
				UPDATE machines SET vm_problem = ${problem ? JSON.stringify(problem) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL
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
	reportCapabilities(id: string, capabilities?: string[]) {
		return this.run("record machine capabilities", async () => {
			await this.sql`
				UPDATE machines
				SET capabilities = ${capabilities ? JSON.stringify(capabilities) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL
			`;
		});
	}
	reportResources(id: string, report?: ResourcesReport) {
		return this.run("record machine resources", async () => {
			await this.sql`
				UPDATE machines SET resource_report = ${report ? JSON.stringify(report) : null}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL
			`;
		});
	}
	revoke(lease: Lease, id: string, userId: string, now: Date) {
		return this.#revoke(lease, id, now, userId);
	}
	revokePool(lease: Lease, id: string, now: Date) {
		return this.#revoke(lease, id, now, null);
	}
	/**
	 * Revoke a live machine of `userId`'s, or a pool machine for null, with its choices and
	 * favorites, under `lease`.
	 */
	#revoke(lease: Lease, id: string, now: Date, userId: string | null) {
		return this.run("revoke machine", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let updated = await transaction<{ id: string }[]>`
					UPDATE machines
					SET credential_ciphertext = NULL, credential_revision = NULL, revoked_at = ${now}
					WHERE id = ${id} AND revoked_at IS NULL AND kind = ${userId === null ? "pool" : "user"}
						AND user_id IS NOT DISTINCT FROM ${userId}
					RETURNING id
				`;
				if (updated.length) {
					await transaction`DELETE FROM machine_choices WHERE machine_id = ${id}`;
					await transaction`DELETE FROM machine_favorites WHERE machine_id = ${id}`;
				}
				return updated.length > 0;
			})).finally(() => this.revoked());
	}
	share(id: string, userId: string, shared: boolean) {
		return this.run("share machine", () =>
			this.sql.begin(async transaction => {
				let updated = await transaction<{ id: string }[]>`
					UPDATE machines SET shared = ${shared}
					WHERE id = ${id} AND user_id = ${userId} AND revoked_at IS NULL
					RETURNING id
				`;
				if (updated.length && !shared) {
					await transaction`
						DELETE FROM machine_favorites WHERE machine_id = ${id} AND user_id <> ${userId}
					`;
				}
				return updated.length > 0;
			}));
	}
	serve(id: string, repository: MachineRepository) {
		return this.run("record a machine's repository", async () => {
			let entry = JSON.stringify([repository]);
			await this.sql`
				UPDATE machines SET repositories = repositories || ${entry}::text::jsonb
				WHERE id = ${id} AND revoked_at IS NULL
					AND NOT repositories @> ${
				JSON.stringify([{ repositoryId: repository.repositoryId }])
			}::text::jsonb
			`;
		});
	}
	choices() {
		return this.run("list machine choices", async () => {
			let rows = await this.sql<MachineChoice[]>`
				SELECT c.channel_id AS "channelId", c.user_id AS "userId",
					coalesce(c.machine_id, ${POOL_CHOICE}) AS "machineId"
				FROM machine_choices c LEFT JOIN machines m ON m.id = c.machine_id
				WHERE c.pool OR m.revoked_at IS NULL AND m.id IS NOT NULL
			`;
			return rows.map(row => ({ ...row }));
		});
	}
	choose(choice: Omit<MachineChoice, "machineId"> & { machineId?: string }, now: Date) {
		return this.run("choose a machine", async () => {
			if (!choice.machineId) {
				await this.sql`
					DELETE FROM machine_choices
					WHERE channel_id = ${choice.channelId} AND user_id = ${choice.userId}
				`;
				return;
			}
			if (choice.machineId === POOL_CHOICE) {
				await this.sql`
					INSERT INTO machine_choices (channel_id, user_id, machine_id, pool, chosen_at)
					VALUES (${choice.channelId}, ${choice.userId}, NULL, true, ${now})
					ON CONFLICT (channel_id, user_id)
					DO UPDATE SET machine_id = NULL, pool = true, chosen_at = EXCLUDED.chosen_at
				`;
				return;
			}
			// The person's own unrevoked machine, or one its owner shares with teammates; anything
			// else is missing.
			let inserted = await this.sql<{ machineId: string }[]>`
				INSERT INTO machine_choices (channel_id, user_id, machine_id, chosen_at)
				SELECT ${choice.channelId}, ${choice.userId}, id, ${now} FROM machines
				WHERE id = ${choice.machineId} AND (user_id = ${choice.userId} OR shared)
					AND revoked_at IS NULL
				ON CONFLICT (channel_id, user_id)
				DO UPDATE SET machine_id = EXCLUDED.machine_id, pool = false, chosen_at = EXCLUDED.chosen_at
				RETURNING machine_id AS "machineId"
			`;
			if (!inserted.length) throw missing(`machine ${choice.machineId} is not the person's`);
		});
	}
	favorites() {
		return this.run("list favorite machines", async () => {
			let rows = await this.sql<MachineFavorite[]>`
				SELECT f.user_id AS "userId", coalesce(f.machine_id, ${POOL_CHOICE}) AS "machineId"
				FROM machine_favorites f LEFT JOIN machines m ON m.id = f.machine_id
				WHERE f.pool OR m.revoked_at IS NULL AND m.id IS NOT NULL
			`;
			return rows.map(row => ({ ...row }));
		});
	}
	favor(favorite: Omit<MachineFavorite, "machineId"> & { machineId?: string }, now: Date) {
		return this.run("choose a favorite machine", async () => {
			if (!favorite.machineId) {
				await this.sql`DELETE FROM machine_favorites WHERE user_id = ${favorite.userId}`;
				return;
			}
			if (favorite.machineId === POOL_CHOICE) {
				await this.sql`
					INSERT INTO machine_favorites (user_id, machine_id, pool, chosen_at)
					VALUES (${favorite.userId}, NULL, true, ${now})
					ON CONFLICT (user_id)
					DO UPDATE SET machine_id = NULL, pool = true, chosen_at = EXCLUDED.chosen_at
				`;
				return;
			}
			// The person's own unrevoked machine, or one its owner shares with teammates; anything
			// else is missing.
			let inserted = await this.sql<{ machineId: string }[]>`
				INSERT INTO machine_favorites (user_id, machine_id, chosen_at)
				SELECT ${favorite.userId}, id, ${now} FROM machines
				WHERE id = ${favorite.machineId} AND (user_id = ${favorite.userId} OR shared)
					AND revoked_at IS NULL
				FOR SHARE
				ON CONFLICT (user_id)
				DO UPDATE SET machine_id = EXCLUDED.machine_id, pool = false, chosen_at = EXCLUDED.chosen_at
				RETURNING machine_id AS "machineId"
			`;
			if (!inserted.length) throw missing(`machine ${favorite.machineId} is not the person's`);
		});
	}
}
