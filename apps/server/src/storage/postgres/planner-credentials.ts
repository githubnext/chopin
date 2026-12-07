import type { SQL, TransactionSQL } from "bun";
import type { Lease, PlannerCredential } from "../model";
import type { PlannerCredentialStanding, PlannerCredentialStore } from "../port";

type Fence = (transaction: TransactionSQL, lease: Lease) => Promise<void>;

type CredentialRow = {
	digest: Uint8Array;
	machineId: string;
	channelId: string;
	expiresAt: Date | string;
	requester: string | null;
	machineTokenHash: Uint8Array | null;
	createdAt: Date | string | null;
	signOutGeneration: number | string | null;
};

const COLUMNS = `digest, machine_id AS "machineId", channel_id AS "channelId",
	expires_at AS "expiresAt", requester_id AS "requester", machine_token_hash AS "machineTokenHash",
	created_at AS "createdAt", sign_out_generation AS "signOutGeneration"`;

/**
 * A credential stands while its requester isn't being signed out everywhere, and wasn't since it was
 * handed out: by their sign-out generation where it kept one, else by its time, one without a time
 * counting as handed out before any such sign-out.
 */
const STANDS = `NOT EXISTS (
	SELECT 1 FROM signed_out_everywhere everywhere
	WHERE everywhere.user_id = planner_credentials.requester_id
		AND (everywhere.pending_id IS NOT NULL
			OR CASE WHEN planner_credentials.sign_out_generation IS NOT NULL
				THEN everywhere.generation > planner_credentials.sign_out_generation
				ELSE planner_credentials.created_at IS NULL
					OR planner_credentials.created_at <= everywhere.signed_out_at END)
)`;

/** The time a read judges expiry at: `now`, or else the database's clock as the statement runs. */
function judgedAt(sql: SQL, now: Date | undefined) {
	return now ?? sql`clock_timestamp()`;
}

function credential(row: CredentialRow): PlannerCredential {
	return {
		digest: new Uint8Array(row.digest),
		machineId: row.machineId,
		channelId: row.channelId,
		expiresAt: new Date(row.expiresAt),
		...(row.requester === null ? {} : { requester: row.requester }),
		...(row.machineTokenHash ? { machineTokenHash: new Uint8Array(row.machineTokenHash) } : {}),
		...(row.createdAt !== null ? { createdAt: new Date(row.createdAt) } : {}),
		...(row.signOutGeneration !== null
			? { signOutGeneration: Number(row.signOutGeneration) }
			: {}),
	};
}

export class PostgresPlannerCredentialStore implements PlannerCredentialStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: Fence,
	) {}
	put(credential: PlannerCredential, authorizedBy?: string) {
		return this.run("save a Planner credential", () =>
			this.sql.begin(async transaction => {
				// Handed out no later than the database's clock says, which signing the requester out
				// everywhere is stamped on, whatever this process's clock says.
				let [{ createdAt }] = await transaction<{ createdAt: Date | null }[]>`
					SELECT CASE WHEN ${credential.createdAt ?? null}::timestamptz IS NULL THEN NULL
						ELSE LEAST(${credential.createdAt ?? null}::timestamptz, clock_timestamp()) END
						AS "createdAt"
				`;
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
				// The person's row orders this with signing them out everywhere: whichever is second sees
				// the first, and one handed out at or before that time is never stored.
				if (credential.requester !== undefined) {
					await transaction`SELECT id FROM users WHERE id = ${credential.requester} FOR SHARE`;
					let generation = credential.signOutGeneration ?? null;
					let [cut] = await transaction<{ cut: boolean }[]>`
						SELECT EXISTS (
							SELECT 1 FROM signed_out_everywhere
							WHERE user_id = ${credential.requester}
								AND (pending_id IS NOT NULL
									OR CASE WHEN ${generation}::bigint IS NOT NULL THEN generation > ${generation}::bigint
										ELSE ${createdAt}::timestamptz IS NULL
											OR signed_out_at >= ${createdAt}::timestamptz END)
						) AS cut
					`;
					if (cut!.cut) return false;
				}
				// The login it was authorized with still has its cookie: a browser's sign-out of it,
				// which locks its row, comes before this or after it.
				if (authorizedBy !== undefined) {
					let [login] = await transaction<{ id: string }[]>`
						SELECT id FROM web_sessions
						WHERE id = ${authorizedBy} AND user_id = ${credential.requester ?? null}
							AND expires_at > ${credential.createdAt ?? new Date()}
							AND signed_out_at IS NULL
						FOR SHARE
					`;
					if (!login) return false;
				}
				await transaction`
					INSERT INTO planner_credentials (
						digest, machine_id, channel_id, expires_at, requester_id, machine_token_hash, created_at,
						sign_out_generation
					)
					VALUES (
						${credential.digest}, ${credential.machineId}, ${credential.channelId},
						${credential.expiresAt}, ${credential.requester ?? null},
						${credential.machineTokenHash ?? null}, ${createdAt},
						${credential.signOutGeneration ?? null}::bigint
					)
				`;
				return true;
			}));
	}
	find(digest: Uint8Array, now?: Date) {
		return this.run("read a Planner credential", async () => {
			let [row] = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
				WHERE digest = ${digest} AND expires_at > ${judgedAt(this.sql, now)}
					AND ${this.sql.unsafe(STANDS)}
			`;
			return row && credential(row);
		});
	}
	standing(digest: Uint8Array, tokenHash: Uint8Array, now?: Date, signers?: readonly string[]) {
		return this.run("read a Planner credential and what it rests on", async () => {
			// One statement, so the credential, its machine's token, its document and the signers are read at one
			// moment.
			let [row] = await this.sql<
				(CredentialRow & {
					machineHolds: boolean;
					documentFound: boolean;
					archivedAt: Date | string | null;
					plannerResetAt: Date | string | null;
					revokedSigners: string[];
				})[]
			>`
				SELECT pc.*,
					EXISTS (
						SELECT 1 FROM machines m
						WHERE m.id = pc."machineId" AND m.token_hash = ${tokenHash} AND m.revoked_at IS NULL
					) AS "machineHolds",
					ARRAY(
						SELECT asked.id FROM unnest(${[
				...signers ?? [],
			]}::text[]) WITH ORDINALITY AS asked(id, at)
						WHERE NOT EXISTS (
							SELECT 1 FROM machines s WHERE s.id = asked.id AND s.snapshot_signer_revoked_at IS NULL
						)
						ORDER BY asked.at
					) AS "revokedSigners",
					c.id IS NOT NULL AS "documentFound",
					c.archived_at AS "archivedAt",
					c.planner_reset_at AS "plannerResetAt"
				FROM (
					SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
					WHERE digest = ${digest} AND expires_at > ${judgedAt(this.sql, now)}
						AND ${this.sql.unsafe(STANDS)}
				) pc
				LEFT JOIN channels c ON c.id = pc."channelId"
			`;
			if (!row) return undefined;
			let standing: PlannerCredentialStanding = {
				credential: credential(row),
				machineHolds: row.machineHolds,
				...(signers === undefined ? {} : { revokedSigners: row.revokedSigners }),
			};
			if (row.documentFound) {
				standing.document = {
					...(row.archivedAt ? { archivedAt: new Date(row.archivedAt) } : {}),
					...(row.plannerResetAt ? { plannerResetAt: new Date(row.plannerResetAt) } : {}),
				};
			}
			return standing;
		});
	}
	forDocument(machineId: string, channelId: string, now?: Date) {
		return this.run("read a document's Planner credentials", async () => {
			let rows = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
				WHERE machine_id = ${machineId} AND channel_id = ${channelId}
					AND expires_at > ${judgedAt(this.sql, now)} AND ${this.sql.unsafe(STANDS)}
			`;
			return rows.map(credential);
		});
	}
	live(now: Date) {
		return this.run("read the live Planner credentials", async () => {
			let rows = await this.sql<CredentialRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_credentials
				WHERE expires_at > ${now} AND ${this.sql.unsafe(STANDS)}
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
