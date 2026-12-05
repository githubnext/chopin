import type { SQL, TransactionSQL } from "bun";
import type { Lease, PlannerCredential } from "../model";
import type { PlannerCredentialStore } from "../port";

type Fence = (transaction: TransactionSQL, lease: Lease) => Promise<void>;

type CredentialRow = {
	digest: Uint8Array;
	machineId: string;
	channelId: string;
	expiresAt: Date | string;
	requester: string | null;
	machineTokenHash: Uint8Array | null;
};

const COLUMNS = `digest, machine_id AS "machineId", channel_id AS "channelId",
	expires_at AS "expiresAt", requester_id AS "requester", machine_token_hash AS "machineTokenHash"`;

function credential(row: CredentialRow): PlannerCredential {
	return {
		digest: new Uint8Array(row.digest),
		machineId: row.machineId,
		channelId: row.channelId,
		expiresAt: new Date(row.expiresAt),
		...(row.requester === null ? {} : { requester: row.requester }),
		...(row.machineTokenHash ? { machineTokenHash: new Uint8Array(row.machineTokenHash) } : {}),
	};
}

export class PostgresPlannerCredentialStore implements PlannerCredentialStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: Fence,
	) {}
	put(credential: PlannerCredential) {
		return this.run("save a Planner credential", () =>
			this.sql.begin(async transaction => {
				// Shared, so replacing the machine's token, or revoking it, waits for this to commit,
				// or commits first and this reads it replaced.
				if (credential.machineTokenHash) {
					let [held] = await transaction<{ id: string }[]>`
						SELECT id FROM machines
						WHERE id = ${credential.machineId} AND token_hash = ${credential.machineTokenHash}
							AND revoked_at IS NULL
						FOR SHARE
					`;
					if (!held) return false;
				}
				await transaction`
					INSERT INTO planner_credentials (
						digest, machine_id, channel_id, expires_at, requester_id, machine_token_hash
					)
					VALUES (
						${credential.digest}, ${credential.machineId}, ${credential.channelId},
						${credential.expiresAt}, ${credential.requester ?? null},
						${credential.machineTokenHash ?? null}
					)
				`;
				return true;
			}));
	}
	find(digest: Uint8Array, now: Date) {
		return this.run("read a Planner credential", async () => {
			let [row] = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
				WHERE digest = ${digest} AND expires_at > ${now}
			`;
			return row && credential(row);
		});
	}
	forDocument(machineId: string, channelId: string, now: Date) {
		return this.run("read a document's Planner credentials", async () => {
			let rows = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
				WHERE machine_id = ${machineId} AND channel_id = ${channelId} AND expires_at > ${now}
			`;
			return rows.map(credential);
		});
	}
	live(now: Date) {
		return this.run("read the live Planner credentials", async () => {
			let rows = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials WHERE expires_at > ${now}
			`;
			return rows.map(credential);
		});
	}
	delete(digest: Uint8Array) {
		return this.run("remove a Planner credential", async () => {
			let removed = await this.sql<{ machineId: string }[]>`
				DELETE FROM planner_credentials WHERE digest = ${digest} RETURNING machine_id AS "machineId"
			`;
			return removed.length > 0;
		});
	}
	deleteForMachine(lease: Lease, machineId: string, channelId?: string) {
		return this.run(
			"remove a machine's Planner credentials",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let removed = await transaction<{ machineId: string }[]>`
					DELETE FROM planner_credentials
					WHERE machine_id = ${machineId}
						${channelId === undefined ? transaction`` : transaction`AND channel_id = ${channelId}`}
					RETURNING machine_id AS "machineId"
				`;
					return removed.length;
				}),
		);
	}
	deleteReplaced(lease: Lease, machineId: string, tokenHash: Uint8Array) {
		return this.run(
			"remove a machine's Planner credentials of a replaced token",
			() =>
				this.sql.begin(async transaction => {
					await this.fence(transaction, lease);
					let [held] = await transaction<{ id: string }[]>`
					SELECT id FROM machines
					WHERE id = ${machineId} AND token_hash = ${tokenHash} AND revoked_at IS NULL
					FOR SHARE
				`;
					if (!held) return 0;
					let removed = await transaction<{ machineId: string }[]>`
					DELETE FROM planner_credentials
					WHERE machine_id = ${machineId} AND machine_token_hash IS DISTINCT FROM ${tokenHash}
					RETURNING machine_id AS "machineId"
				`;
					return removed.length;
				}),
		);
	}
	deleteExpired(now: Date) {
		return this.run("remove expired Planner credentials", async () => {
			let removed = await this.sql<{ machineId: string }[]>`
				DELETE FROM planner_credentials WHERE expires_at <= ${now}
				RETURNING machine_id AS "machineId"
			`;
			return removed.length;
		});
	}
}
