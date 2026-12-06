import {
	OAUTH_CLIENT_IDLE_MS,
	OAUTH_GRANT_IDLE_MS,
	OAUTH_GRANT_MAX_MS,
	OAUTH_SIGN_OUT_KEPT_MS,
} from "../model";
import { missing } from "../errors";

import type { SQL, TransactionSQL } from "bun";
import type { OAuthClientRecord, OAuthGrantRecord } from "../model";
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
};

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
				used_at AS "usedAt", ended_at AS "endedAt"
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
		return this.run("store an OAuth grant", () =>
			this.sql.begin(async sql => {
				// The person's row orders an approval with a GitHub refusal of them, recorded or pending,
				// and the login's row with its sign-out: whichever comes second sees the first.
				let [person] = await sql<{ id: string }[]>`
					SELECT id FROM users WHERE id = ${value.userId} FOR UPDATE
				`;
				if (!person) throw missing(`user ${value.userId} does not exist`);
				let [login] = await sql<{ id: string }[]>`
					SELECT id FROM web_sessions
					WHERE id = ${value.sessionId} AND user_id = ${value.userId}
						AND expires_at > ${value.createdAt}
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
			}));
	}

	grant(id: string) {
		return this.run("read an OAuth grant", async () => {
			let [row] = await this.sql<GrantRow[]>`${this.#grants()} WHERE id = ${id}`;
			return row && grant(row);
		});
	}

	byCode(codeHash: Uint8Array) {
		return this.run("read an OAuth grant by its code", async () => {
			let [row] = await this.sql<GrantRow[]>`${this.#grants()} WHERE code_hash = ${codeHash}`;
			return row && grant(row);
		});
	}

	redeem(id: string, at: Date) {
		return this.run("redeem an OAuth code", () =>
			this.sql.begin(async sql => {
				// A code that can't be redeemed is said so first, so its reuse is found, hold or not.
				let held = await this.#held(sql, id);
				if (!held) return false;
				let { grant } = held;
				if (grant.generation !== 0 || grant.ended || grant.codeExpiresAt <= at) return false;
				if (held.pending) return "pending" as const;
				await sql`
					UPDATE oauth_grants SET generation = 1, rotated_at = ${at}, used_at = ${at}
					WHERE id = ${id}
				`;
				return true;
			}));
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

	sweep(now: Date) {
		return this.run("forget ended OAuth grants and unused clients", async () => {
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
			return clients.length + grants.length + signOuts.length;
		});
	}
}
