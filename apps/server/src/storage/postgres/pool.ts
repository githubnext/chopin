import type { SQL, TransactionSQL } from "bun";

import type {
	Lease,
	PoolCaps,
	PoolOs,
	PoolPairingKey,
	PoolScalerToken,
	PoolSize,
	PoolStatusToken,
} from "../model";
import type { PoolStore } from "../port";

type TokenRow = {
	id: string;
	digest: Uint8Array;
	name: string;
	createdBy: string;
	createdAt: Date | string;
	revokedAt: Date | string | null;
};

export class PostgresPoolStore implements PoolStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		/** Throws unless `lease` is held, in the transaction a write is made in. */
		private fence: (transaction: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	mintPairingKey(lease: Lease, key: Omit<PoolPairingKey, "usedAt" | "machineId">) {
		return this.run("mint pool pairing key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				await transaction`
					DELETE FROM pool_pairing_keys WHERE label = ${key.label} AND used_at IS NULL
				`;
				await transaction`
					INSERT INTO pool_pairing_keys (id, digest, label, created_by, created_at, expires_at)
					VALUES (
						${key.id}, ${key.digest}, ${key.label}, ${key.createdBy}, ${key.createdAt},
						${key.expiresAt}
					)
				`;
			}));
	}
	spendPairingKey(lease: Lease, digest: Uint8Array, label: string, now: Date) {
		return this.run("spend pool pairing key", () =>
			this.sql.begin(async transaction => {
				await this.fence(transaction, lease);
				let [spent] = await transaction<{ id: string }[]>`
					UPDATE pool_pairing_keys SET used_at = ${now}
					WHERE digest = ${digest} AND label = ${label} AND used_at IS NULL AND expires_at > ${now}
					RETURNING id
				`;
				return spent?.id;
			}));
	}
	pairedWith(keyId: string, machineId: string) {
		return this.run("record pool pairing", async () => {
			await this.sql`UPDATE pool_pairing_keys SET machine_id = ${machineId} WHERE id = ${keyId}`;
		});
	}
	createStatusToken(token: Omit<PoolStatusToken, "revokedAt">) {
		return this.run("create pool status token", async () => {
			await this.sql`
				INSERT INTO pool_status_tokens (id, digest, name, created_by, created_at)
				VALUES (${token.id}, ${token.digest}, ${token.name}, ${token.createdBy}, ${token.createdAt})
			`;
		});
	}
	revokeStatusToken(id: string, now: Date) {
		return this.run("revoke pool status token", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE pool_status_tokens SET revoked_at = ${now}
				WHERE id = ${id} AND revoked_at IS NULL
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	statusToken(digest: Uint8Array) {
		return this.run("read pool status token", async () => {
			let [row] = await this.sql<TokenRow[]>`
				SELECT id, digest, name, created_by AS "createdBy", created_at AS "createdAt",
					revoked_at AS "revokedAt"
				FROM pool_status_tokens WHERE digest = ${digest} AND revoked_at IS NULL
			`;
			return row && {
				id: row.id,
				digest: new Uint8Array(row.digest),
				name: row.name,
				createdBy: row.createdBy,
				createdAt: new Date(row.createdAt),
			};
		});
	}
	createScalerToken(token: Omit<PoolScalerToken, "revokedAt">) {
		return this.run("create pool scaler token", async () => {
			await this.sql`
				INSERT INTO pool_scaler_tokens (id, digest, name, created_by, created_at)
				VALUES (${token.id}, ${token.digest}, ${token.name}, ${token.createdBy}, ${token.createdAt})
			`;
		});
	}
	revokeScalerToken(id: string, now: Date) {
		return this.run("revoke pool scaler token", async () => {
			let updated = await this.sql<{ id: string }[]>`
				UPDATE pool_scaler_tokens SET revoked_at = ${now}
				WHERE id = ${id} AND revoked_at IS NULL
				RETURNING id
			`;
			return updated.length > 0;
		});
	}
	scaled() {
		return this.run("read whether a pool scaler token is live", async () => {
			let [row] = await this.sql<{ live: boolean }[]>`
				SELECT EXISTS (SELECT 1 FROM pool_scaler_tokens WHERE revoked_at IS NULL) AS live
			`;
			return !!row?.live;
		});
	}
	scalerToken(digest: Uint8Array) {
		return this.run("read pool scaler token", async () => {
			let [row] = await this.sql<TokenRow[]>`
				SELECT id, digest, name, created_by AS "createdBy", created_at AS "createdAt",
					revoked_at AS "revokedAt"
				FROM pool_scaler_tokens WHERE digest = ${digest} AND revoked_at IS NULL
			`;
			return row && {
				id: row.id,
				digest: new Uint8Array(row.digest),
				name: row.name,
				createdBy: row.createdBy,
				createdAt: new Date(row.createdAt),
			};
		});
	}
	caps() {
		return this.run("read pool caps", async () =>
			(await this.sql<PoolCaps[]>`
				SELECT user_id AS "userId", planners, runs FROM pool_caps
			`).map(row => ({ userId: row.userId, planners: row.planners, runs: row.runs })));
	}
	setCaps(caps: PoolCaps) {
		return this.run("set pool caps", async () => {
			await this.sql`
				INSERT INTO pool_caps (user_id, planners, runs)
				VALUES (${caps.userId}, ${caps.planners}, ${caps.runs})
				ON CONFLICT (user_id) DO UPDATE SET planners = EXCLUDED.planners, runs = EXCLUDED.runs
			`;
		});
	}
	sizes() {
		return this.run("read the pool sizes", async () => {
			let rows = await this.sql<
				{ os: PoolOs; cores: number; updatedAt: Date | string | null; updatedBy: string | null }[]
			>`
				SELECT os, cores, updated_at AS "updatedAt", updated_by AS "updatedBy" FROM pool_size
			`;
			let size = (os: PoolOs): PoolSize => {
				let row = rows.find(value => value.os === os);
				return {
					cores: row?.cores ?? 8,
					...(row?.updatedAt ? { updatedAt: new Date(row.updatedAt) } : {}),
					...(row?.updatedBy ? { updatedBy: row.updatedBy } : {}),
				};
			};
			return { linux: size("linux"), windows: size("windows") };
		});
	}
	setSize(os: PoolOs, cores: number, userId: string, now: Date) {
		return this.run("set a pool size", async () => {
			await this.sql`
				INSERT INTO pool_size (os, cores, updated_at, updated_by)
				VALUES (${os}, ${cores}, ${now}, ${userId})
				ON CONFLICT (os) DO UPDATE SET
					cores = EXCLUDED.cores, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by
			`;
		});
	}
}
