import type { SQL, TransactionSQL } from "bun";
import type { Lease, RepositoryLoginSlot, StoredRepositoryLogin } from "../model";
import type { RepositoryLoginStore } from "../port";

type Row = {
	role: string;
	database: string;
	repositoryId: string;
	machineId: string;
	key: string;
	slot: RepositoryLoginSlot | string;
	ciphertext: Uint8Array;
	revision: number;
	state: StoredRepositoryLogin["state"];
	expiresAt: Date | string;
	createdAt: Date | string;
};

const COLUMNS = `role_name AS role, database_name AS database, repository_id AS "repositoryId",
	machine_id AS "machineId", slot_key AS key, slot, ciphertext, revision, state,
	expires_at AS "expiresAt", created_at AS "createdAt"`;

function record(row: Row): StoredRepositoryLogin {
	return {
		role: row.role,
		database: row.database,
		repositoryId: row.repositoryId,
		machineId: row.machineId,
		slot: typeof row.slot === "string" ? JSON.parse(row.slot) as RepositoryLoginSlot : row.slot,
		key: row.key,
		ciphertext: new Uint8Array(row.ciphertext),
		revision: Number(row.revision),
		state: row.state,
		expiresAt: new Date(row.expiresAt),
		createdAt: new Date(row.createdAt),
	};
}

export class PostgresRepositoryLoginStore implements RepositoryLoginStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (transaction: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	claim(lease: Lease, input: StoredRepositoryLogin) {
		return this.run("keep a launch's repository login", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				// The slot's login is read where none was inserted; one deleted in between is tried again.
				for (let attempt = 0;; attempt++) {
					let [made] = await transaction<Row[]>`
						INSERT INTO repository_logins (
							role_name, database_name, repository_id, machine_id, slot_key, slot, ciphertext, revision,
							state, expires_at, created_at
						) VALUES (
							${input.role}, ${input.database}, ${input.repositoryId}, ${input.machineId}, ${input.key},
							${JSON.stringify(input.slot)}::text::jsonb, ${input.ciphertext}, ${input.revision},
							${input.state}, ${input.expiresAt}, ${input.createdAt}
						)
						ON CONFLICT (slot_key) DO NOTHING
						RETURNING ${transaction.unsafe(COLUMNS)}
					`;
					if (made) return record(made);
					let [kept] = await transaction<Row[]>`
						SELECT ${
						transaction.unsafe(COLUMNS)
					} FROM repository_logins WHERE slot_key = ${input.key}
					`;
					if (kept) return record(kept);
					if (attempt >= 4) throw new Error("the slot's login kept changing");
				}
			}));
	}
	get(role: string) {
		return this.run("read a launch's repository login", async () => {
			let [row] = await this.sql<Row[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM repository_logins WHERE role_name = ${role}
			`;
			return row && record(row);
		});
	}
	bySlot(key: string) {
		return this.run("read a launch's repository login", async () => {
			let [row] = await this.sql<Row[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM repository_logins WHERE slot_key = ${key}
			`;
			return row && record(row);
		});
	}
	put(lease: Lease, input: StoredRepositoryLogin, revision: number) {
		return this.run(
			"change a launch's repository login",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let rows = await transaction<{ role: string }[]>`
					UPDATE repository_logins SET
						machine_id = ${input.machineId},
						slot_key = ${input.key},
						slot = ${JSON.stringify(input.slot)}::text::jsonb,
						ciphertext = ${input.ciphertext},
						revision = ${input.revision},
						state = ${input.state},
						expires_at = ${input.expiresAt}
					WHERE role_name = ${input.role} AND revision = ${revision}
					RETURNING role_name AS role
				`;
					return rows.length > 0;
				}),
		);
	}
	delete(lease: Lease, role: string, revision: number) {
		return this.run(
			"forget a launch's repository login",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let rows = await transaction<{ role: string }[]>`
					DELETE FROM repository_logins WHERE role_name = ${role} AND revision = ${revision}
					RETURNING role_name AS role
				`;
					return rows.length > 0;
				}),
		);
	}
	list() {
		return this.run("list launches' repository logins", async () => {
			let rows = await this.sql<Row[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM repository_logins ORDER BY role_name
			`;
			return rows.map(record);
		});
	}
}
