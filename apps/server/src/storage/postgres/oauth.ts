import {
	OAUTH_CLIENT_IDLE_MS,
	OAUTH_DEVICE_KEPT_MS,
	OAUTH_GRANT_IDLE_MS,
	OAUTH_GRANT_MAX_MS,
	OAUTH_SIGN_OUT_KEPT_MS,
} from "../model";
import { missing } from "../errors";

import type { SQL, TransactionSQL } from "bun";
import type { OAuthClientRecord, OAuthDeviceRecord, OAuthGrantRecord } from "../model";
import type { OAuthStore } from "../port";

type ClientRow = {
	id: string;
	name: string;
	redirectUris: string[];
	createdAt: Date | string;
	usedAt: Date | string;
};

type GrantRow = {
	id: string;
	userId: string;
	clientId: string;
	resource: string;
	scopes: string[];
	sessionId: string;
	createdAt: Date | string;
	codeHash: Uint8Array;
	codeChallenge: string;
	redirectUri: string;
	codeExpiresAt: Date | string;
	generation: number;
	rotatedAt: Date | string | null;
	usedAt: Date | string;
	endedAt: Date | string | null;
	acknowledgedAt: Date | string | null;
	dpopJkt: string | null;
};

/** The advisory lock device sign-ins start under, so the waiting cap holds across processes. */
const DEVICE_START_LOCK = 2_043_237_435;

type DeviceRow = {
	deviceHash: Uint8Array;
	userCode: Uint8Array;
	clientId: string;
	clientName: string;
	resource: string;
	scopes: string[];
	createdAt: Date | string;
	expiresAt: Date | string;
	intervalSeconds: number;
	polledAt: Date | string | null;
	decision: "approved" | "denied" | null;
	decidedAt: Date | string | null;
	grantId: string | null;
};

function device(row: DeviceRow): OAuthDeviceRecord {
	return {
		deviceHash: new Uint8Array(row.deviceHash),
		userCode: new Uint8Array(row.userCode),
		clientId: row.clientId,
		clientName: row.clientName,
		resource: row.resource,
		scopes: [...row.scopes],
		createdAt: new Date(row.createdAt),
		expiresAt: new Date(row.expiresAt),
		intervalSeconds: Number(row.intervalSeconds),
		...(row.polledAt ? { polledAt: new Date(row.polledAt) } : {}),
		...(row.decision ? { decision: row.decision } : {}),
		...(row.decidedAt ? { decidedAt: new Date(row.decidedAt) } : {}),
		...(row.grantId ? { grantId: row.grantId } : {}),
	};
}

function client(row: ClientRow): OAuthClientRecord {
	return {
		id: row.id,
		name: row.name,
		redirectUris: [...row.redirectUris],
		createdAt: new Date(row.createdAt),
		usedAt: new Date(row.usedAt),
	};
}

function grant(row: GrantRow): OAuthGrantRecord {
	return {
		id: row.id,
		userId: row.userId,
		clientId: row.clientId,
		resource: row.resource,
		scopes: [...row.scopes],
		sessionId: row.sessionId,
		createdAt: new Date(row.createdAt),
		codeHash: new Uint8Array(row.codeHash),
		codeChallenge: row.codeChallenge,
		redirectUri: row.redirectUri,
		codeExpiresAt: new Date(row.codeExpiresAt),
		generation: Number(row.generation),
		...(row.rotatedAt ? { rotatedAt: new Date(row.rotatedAt) } : {}),
		usedAt: new Date(row.usedAt),
		...(row.endedAt ? { endedAt: new Date(row.endedAt) } : {}),
		...(row.acknowledgedAt ? { acknowledgedAt: new Date(row.acknowledgedAt) } : {}),
		...(row.dpopJkt ? { dpopJkt: row.dpopJkt } : {}),
	};
}

export class PostgresOAuthStore implements OAuthStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
	) {}

	#grants() {
		return this.sql`
			SELECT id, user_id AS "userId", client_id AS "clientId", resource, scopes,
				session_id AS "sessionId", created_at AS "createdAt", code_hash AS "codeHash",
				code_challenge AS "codeChallenge", redirect_uri AS "redirectUri",
				code_expires_at AS "codeExpiresAt", generation, rotated_at AS "rotatedAt",
				used_at AS "usedAt", ended_at AS "endedAt", acknowledged_at AS "acknowledgedAt",
				dpop_jkt AS "dpopJkt"
			FROM oauth_grants
		`;
	}

	client(id: string) {
		return this.run("read an OAuth client", async () => {
			let [row] = await this.sql<ClientRow[]>`
				SELECT id, name, redirect_uris AS "redirectUris", created_at AS "createdAt",
					used_at AS "usedAt"
				FROM oauth_clients WHERE id = ${id}
			`;
			return row && client(row);
		});
	}

	useClient(id: string, at: Date) {
		return this.run("record an OAuth client's use", async () => {
			await this.sql`
				UPDATE oauth_clients SET used_at = GREATEST(used_at, ${at}) WHERE id = ${id}
			`;
		});
	}

	approve(value: OAuthGrantRecord, client: OAuthClientRecord) {
		return this.run(
			"store an OAuth grant",
			() => this.sql.begin(sql => PostgresOAuthStore.#approveIn(sql, value, client)),
		);
	}

	/** `approve`'s checks and writes, inside the transaction `sql`. */
	static async #approveIn(
		sql: TransactionSQL,
		value: OAuthGrantRecord,
		client: OAuthClientRecord,
	): Promise<boolean> {
		// The person's row orders an approval with a GitHub refusal of them, recorded or pending,
		// and the login's row with its sign-out: whichever comes second sees the first.
		let [person] = await sql<{ id: string }[]>`
					SELECT id FROM users WHERE id = ${value.userId} FOR UPDATE
				`;
		if (!person) throw missing(`user ${value.userId} does not exist`);
		let [login] = await sql<{ id: string }[]>`
					SELECT id FROM web_sessions
					WHERE id = ${value.sessionId} AND user_id = ${value.userId}
						AND expires_at > ${value.createdAt} AND signed_out_at IS NULL
					FOR SHARE
				`;
		if (!login) return false;
		// A login signed out of, or one the person had when GitHub refused them, can't approve,
		// even once a later sign-in has lifted the refusal; nor can any while a refusal of them is
		// pending (`GitHubRefusalStore.pend`).
		let [blocked] = await sql<{ blocked: boolean }[]>`
					SELECT EXISTS (
						SELECT 1 FROM oauth_sign_outs WHERE session_id = ${value.sessionId}
					) OR EXISTS (
						SELECT 1 FROM github_refusals
						WHERE user_id = ${value.userId}
							AND (refused_at IS NOT NULL OR pending_since IS NOT NULL)
					) AS blocked
				`;
		if (blocked!.blocked) return false;
		await sql`
					INSERT INTO oauth_clients (id, name, redirect_uris, created_at, used_at)
					VALUES (
						${client.id}, ${client.name}, ${client.redirectUris}::text[], ${client.createdAt},
						${client.usedAt}
					)
					ON CONFLICT (id) DO UPDATE SET used_at = GREATEST(oauth_clients.used_at, EXCLUDED.used_at)
				`;
		await sql`
					INSERT INTO oauth_grants (
						id, user_id, client_id, resource, scopes, session_id, created_at, code_hash,
						code_challenge, redirect_uri, code_expires_at, generation, used_at
					) VALUES (
						${value.id}, ${value.userId}, ${value.clientId}, ${value.resource},
						${value.scopes}::text[], ${value.sessionId}, ${value.createdAt}, ${value.codeHash},
						${value.codeChallenge}, ${value.redirectUri}, ${value.codeExpiresAt}, 0,
						${value.usedAt}
					)
				`;
		return true;
	}

	grant(id: string) {
		return this.run("read an OAuth grant", async () => {
			let [row] = await this.sql<GrantRow[]>`${this.#grants()} WHERE id = ${id}`;
			return row && grant(row);
		});
	}

	grantNow(id: string) {
		return this.run("read an OAuth grant and the database's clock", async () => {
			let [row] = await this.sql<(GrantRow & { now: Date | string })[]>`
				SELECT clock_timestamp() AS now, found.*
				FROM (${this.#grants()} WHERE id = ${id}) AS found
			`;
			if (!row) return undefined;
			let { now, ...found } = row;
			return { grant: grant(found), now: new Date(now) };
		});
	}

	byCode(codeHash: Uint8Array) {
		return this.run("read an OAuth grant by its code", async () => {
			let [row] = await this.sql<GrantRow[]>`${this.#grants()} WHERE code_hash = ${codeHash}`;
			return row && grant(row);
		});
	}

	redeem(id: string, at: Date, dpopJkt?: string) {
		return this.run("redeem an OAuth code", () =>
			this.sql.begin(async sql => {
				// A code that can't be redeemed is said so first, so its reuse is found, hold or not.
				let held = await this.#held(sql, id);
				if (!held) return false;
				let { grant } = held;
				if (grant.generation !== 0 || grant.ended || grant.codeExpiresAt <= at) return false;
				if (held.pending) return "pending" as const;
				await sql`
					UPDATE oauth_grants SET generation = 1, rotated_at = ${at}, used_at = ${at},
						dpop_jkt = ${dpopJkt ?? null}
					WHERE id = ${id}
				`;
				return true;
			}));
	}

	spendProof(digest: Uint8Array, until: Date) {
		return this.run("record a DPoP proof's use", async () => {
			let rows = await this.sql<{ digest: Uint8Array }[]>`
				INSERT INTO oauth_dpop_proofs (digest, expires_at) VALUES (${digest}, ${until})
				ON CONFLICT (digest) DO NOTHING
				RETURNING digest
			`;
			return rows.length > 0;
		});
	}

	rotate(id: string, from: number, at: Date) {
		return this.run("rotate an OAuth refresh token", () =>
			this.sql.begin(async sql => {
				let held = await this.#held(sql, id);
				if (!held || from < 1 || held.grant.generation !== from || held.grant.ended) return false;
				if (held.pending) return "pending" as const;
				await sql`
					UPDATE oauth_grants SET generation = ${from + 1}, rotated_at = ${at},
						used_at = GREATEST(used_at, ${at})
					WHERE id = ${id}
				`;
				return true;
			}));
	}

	standsAt(id: string, generation: number) {
		return this.run(
			"read an OAuth grant and its person's refusal",
			() =>
				this.sql.begin(async sql => {
					let held = await this.#held(sql, id);
					if (!held || held.grant.generation !== generation || held.grant.ended) return false;
					return held.pending ? "pending" as const : true;
				}),
		);
	}

	/**
	 * Grant `id` and whether a GitHub refusal of its person is pending, read as one decision: the
	 * person's row is held first, so a pending refusal recorded meanwhile (`GitHubRefusalStore.pend`)
	 * or a refusal recorded from one (`refusePending`, which ends the grant), both of which take that
	 * row, waits for this transaction, or this for it; and the grant's row, for the change to it.
	 */
	async #held(sql: TransactionSQL, id: string) {
		let [person] = await sql<{ id: string }[]>`
			SELECT id FROM users
			WHERE id = (SELECT user_id FROM oauth_grants WHERE id = ${id})
			FOR SHARE
		`;
		if (!person) return undefined;
		// Read after the person's row is held, so they see what was recorded before this took it.
		let [grant] = await sql<
			{ generation: number | string; ended: boolean; codeExpiresAt: Date | string }[]
		>`
			SELECT generation, ended_at IS NOT NULL AS ended, code_expires_at AS "codeExpiresAt"
			FROM oauth_grants WHERE id = ${id}
			FOR UPDATE
		`;
		if (!grant) return undefined;
		let [pending] = await sql`
			SELECT 1 FROM github_refusals WHERE user_id = ${person.id} AND pending_since IS NOT NULL
		`;
		return {
			grant: {
				generation: Number(grant.generation),
				ended: grant.ended,
				codeExpiresAt: new Date(grant.codeExpiresAt),
			},
			pending: !!pending,
		};
	}

	revoke(id: string, at: Date) {
		return this.run("revoke an OAuth grant", async () => {
			let rows = await this.sql<{ id: string }[]>`
				UPDATE oauth_grants SET ended_at = ${at}
				WHERE id = ${id} AND ended_at IS NULL
				RETURNING id
			`;
			return rows.length > 0;
		});
	}

	acknowledge(id: string, at: Date) {
		return this.run("acknowledge an OAuth grant", async () => {
			let rows = await this.sql<{ id: string }[]>`
				UPDATE oauth_grants SET acknowledged_at = ${at}
				WHERE id = ${id} AND generation > 0 AND ended_at IS NULL AND acknowledged_at IS NULL
				RETURNING id
			`;
			return rows.length > 0;
		});
	}

	signOut(sessionId: string, at: Date) {
		return this.run("end the OAuth grants a sign-in approved", () =>
			this.sql.begin(async sql => {
				// Waits for an approval in this login that holds its row, so its grant is seen below.
				await sql`SELECT id FROM web_sessions WHERE id = ${sessionId} FOR UPDATE`;
				await sql`
					INSERT INTO oauth_sign_outs (session_id, signed_out_at) VALUES (${sessionId}, ${at})
					ON CONFLICT (session_id) DO NOTHING
				`;
				let rows = await sql<{ id: string }[]>`
					UPDATE oauth_grants SET ended_at = ${at}
					WHERE session_id = ${sessionId} AND ended_at IS NULL
					RETURNING id
				`;
				return rows.length;
			}));
	}

	list(userId: string) {
		return this.run("list a person's OAuth grants", async () => {
			let rows = await this.sql<GrantRow[]>`
				${this.#grants()}
				WHERE user_id = ${userId} AND generation > 0 AND ended_at IS NULL
				ORDER BY created_at DESC, id
			`;
			return rows.map(grant);
		});
	}

	#devices() {
		return this.sql`
			SELECT device_hash AS "deviceHash", user_code AS "userCode", client_id AS "clientId",
				client_name AS "clientName", resource, scopes, created_at AS "createdAt",
				expires_at AS "expiresAt", interval_seconds AS "intervalSeconds", polled_at AS "polledAt",
				decision, decided_at AS "decidedAt", grant_id AS "grantId"
			FROM oauth_device_requests
		`;
	}

	startDevice(request: OAuthDeviceRecord, limit: number) {
		return this.run("store a device authorization", () =>
			this.sql.begin(async sql => {
				// Device sign-ins start one at a time across every process on this database, so `limit`
				// holds exactly: the count and the insert see the same rows.
				await sql`SELECT pg_advisory_xact_lock(${DEVICE_START_LOCK})`;
				// Every request not expired when this one began counts, whenever it began: requests can
				// reach this lock in another order than they began.
				let [waiting] = await sql<{ count: number }[]>`
					SELECT count(*)::int AS count FROM oauth_device_requests
					WHERE expires_at > ${request.createdAt}
				`;
				if (waiting!.count >= limit) return false;
				await sql`
					INSERT INTO oauth_device_requests (
						device_hash, user_code, client_id, client_name, resource, scopes, created_at,
						expires_at, interval_seconds
					) VALUES (
						${request.deviceHash}, ${request.userCode}, ${request.clientId}, ${request.clientName},
						${request.resource}, ${request.scopes}::text[], ${request.createdAt},
						${request.expiresAt}, ${request.intervalSeconds}
					)
				`;
				return true;
			}));
	}

	device(deviceHash: Uint8Array) {
		return this.run("read a device authorization", async () => {
			let [row] = await this.sql<DeviceRow[]>`${this.#devices()} WHERE device_hash = ${deviceHash}`;
			return row && device(row);
		});
	}

	deviceByUserCode(userCode: Uint8Array) {
		return this.run("read a device authorization by its user code", async () => {
			let [row] = await this.sql<DeviceRow[]>`${this.#devices()} WHERE user_code = ${userCode}`;
			return row && device(row);
		});
	}

	approveDevice(deviceHash: Uint8Array, value: OAuthGrantRecord, client: OAuthClientRecord) {
		return this.run("approve a device authorization", () =>
			this.sql.begin(async sql => {
				// Holds the request's row first: a second approval, or a denial, waits and then finds
				// it decided.
				let [open] = await sql<{ deviceHash: Uint8Array }[]>`
					SELECT device_hash AS "deviceHash" FROM oauth_device_requests
					WHERE device_hash = ${deviceHash} AND decision IS NULL
						AND expires_at > ${value.createdAt}
					FOR UPDATE
				`;
				if (!open) return "decided" as const;
				if (!await PostgresOAuthStore.#approveIn(sql, value, client)) return "refused" as const;
				await sql`
					UPDATE oauth_device_requests
					SET decision = 'approved', decided_at = ${value.createdAt}, grant_id = ${value.id}
					WHERE device_hash = ${deviceHash}
				`;
				return "approved" as const;
			}));
	}

	denyDevice(deviceHash: Uint8Array, at: Date) {
		return this.run("deny a device authorization", async () => {
			let rows = await this.sql<{ deviceHash: Uint8Array }[]>`
				UPDATE oauth_device_requests SET decision = 'denied', decided_at = ${at}
				WHERE device_hash = ${deviceHash} AND decision IS NULL AND expires_at > ${at}
				RETURNING device_hash AS "deviceHash"
			`;
			return rows.length > 0;
		});
	}

	pollDevice(deviceHash: Uint8Array, at: Date) {
		return this.run("record a device authorization's poll", async () => {
			let [row] = await this.sql<{ slowDown: boolean; intervalSeconds: number }[]>`
				WITH previous AS (
					SELECT device_hash, polled_at, interval_seconds FROM oauth_device_requests
					WHERE device_hash = ${deviceHash}
					FOR UPDATE
				)
				UPDATE oauth_device_requests AS request
				SET polled_at = ${at},
					interval_seconds = request.interval_seconds + CASE
						WHEN previous.polled_at IS NOT NULL
							AND ${at}::timestamptz < previous.polled_at
								+ make_interval(secs => previous.interval_seconds)
						THEN 5 ELSE 0 END
				FROM previous
				WHERE request.device_hash = previous.device_hash
				RETURNING request.interval_seconds AS "intervalSeconds",
					(request.interval_seconds <> previous.interval_seconds) AS "slowDown"
			`;
			return row && { slowDown: row.slowDown, intervalSeconds: Number(row.intervalSeconds) };
		});
	}

	sweep(now: Date) {
		return this.run("forget ended OAuth grants, unused clients and old DPoP proofs", async () => {
			let idle = new Date(now.getTime() - OAUTH_CLIENT_IDLE_MS);
			let grants = await this.sql<{ id: string }[]>`
				DELETE FROM oauth_grants
				WHERE ended_at IS NOT NULL
					OR (generation = 0 AND code_expires_at <= ${now})
					OR used_at <= ${new Date(now.getTime() - OAUTH_GRANT_IDLE_MS)}
					OR created_at <= ${new Date(now.getTime() - OAUTH_GRANT_MAX_MS)}
					OR client_id IN (SELECT id FROM oauth_clients WHERE used_at <= ${idle})
				RETURNING id
			`;
			let clients = await this.sql<{ id: string }[]>`
				DELETE FROM oauth_clients WHERE used_at <= ${idle} RETURNING id
			`;
			// Only once its login is gone: while the row stays, an approval in it could still come.
			let signOuts = await this.sql<{ sessionId: string }[]>`
				DELETE FROM oauth_sign_outs
				WHERE signed_out_at <= ${new Date(now.getTime() - OAUTH_SIGN_OUT_KEPT_MS)}
					AND NOT EXISTS (
						SELECT 1 FROM web_sessions WHERE web_sessions.id = oauth_sign_outs.session_id
					)
				RETURNING session_id AS "sessionId"
			`;
			let devices = await this.sql<{ deviceHash: Uint8Array }[]>`
				DELETE FROM oauth_device_requests
				WHERE expires_at <= ${new Date(now.getTime() - OAUTH_DEVICE_KEPT_MS)}
				RETURNING device_hash AS "deviceHash"
			`;
			let proofs = await this.sql<{ digest: Uint8Array }[]>`
				DELETE FROM oauth_dpop_proofs WHERE expires_at <= ${now} RETURNING digest
			`;
			return clients.length + grants.length + signOuts.length + devices.length + proofs.length;
		});
	}
}
