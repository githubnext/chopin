import { unavailable } from "../errors";
import { REVOCATION_LOGINS } from "../port";

import type { SQL, TransactionSQL } from "bun";
import type { Lease } from "../model";
import type { GitHubRefusalStore, GitHubRevocation } from "../port";

type RevocationRow = { userId: string; at: Date | string; refused: boolean };

function revocation(row: RevocationRow): GitHubRevocation {
	return { userId: row.userId, at: new Date(row.at), refused: row.refused };
}

export class PostgresGitHubRefusalStore implements GitHubRefusalStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private assertLease: (transaction: TransactionSQL, held: Lease) => Promise<void>,
	) {}
	refuse(userId: string, at: Date, signedInAt: Date, lease?: Lease) {
		return this.run(
			"record that GitHub refused an authorization",
			() =>
				this.sql.begin(async transaction => {
					if (lease) {
						await this.assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable("recording a refusal needs the writer lease", err);
						});
					}
					// The person's row orders this with an approval of an app for them (OAuthStore.approve).
					await transaction`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
					return this.#refuse(transaction, userId, at, signedInAt);
				}),
		);
	}
	/** `refuse`, in a transaction holding the person's row. */
	async #refuse(sql: SQL, userId: string, at: Date, signedInAt: Date) {
		let refused = await sql<{ userId: string }[]>`
			WITH refused AS (
				INSERT INTO github_refusals (user_id, refused_at, last_refused_at)
				SELECT id, ${at}, ${at} FROM users WHERE id = ${userId}
				-- Never moved back: a refusal that took longer to record keeps the later one's time. A
				-- recorded refusal ends a pending one.
				ON CONFLICT (user_id) DO UPDATE SET
					refused_at = GREATEST(github_refusals.refused_at, EXCLUDED.refused_at),
					last_refused_at = GREATEST(
						COALESCE(github_refusals.last_refused_at, github_refusals.refused_at),
						EXCLUDED.last_refused_at
					),
					pending_since = NULL,
					pending_cause = NULL
				WHERE github_refusals.signed_in_at IS NULL
					OR github_refusals.signed_in_at <= ${signedInAt}
				RETURNING user_id
			), ended AS (
				UPDATE oauth_grants SET ended_at = ${at}
				WHERE user_id IN (SELECT user_id FROM refused) AND ended_at IS NULL
			), signed_out AS (
				-- Every login the person has now: none of them approves an app again, whatever
				-- a later sign-in lifts.
				INSERT INTO oauth_sign_outs (session_id, signed_out_at)
				SELECT id, ${at} FROM web_sessions WHERE user_id IN (SELECT user_id FROM refused)
				ON CONFLICT (session_id) DO NOTHING
			)
			SELECT user_id AS "userId" FROM refused
		`;
		return refused.length > 0;
	}
	revoked(
		userId: string,
		delivery: string,
		at: Date,
		stale: boolean,
		kept?: ReadonlyMap<string, number>,
	) {
		return this.run(
			"record GitHub's word that a person revoked the App",
			() =>
				this.sql.begin(async sql => {
					let [user] = await sql`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
					if (!user) return undefined;
					if (kept && !stale) {
						// Held until this commits, so none is refreshed meanwhile.
						let logins = await sql<{ id: string; revision: number | string }[]>`
							SELECT id, credential_revision AS revision FROM web_sessions
							WHERE user_id = ${userId} AND expires_at > ${at}
								AND credential_ciphertext IS NOT NULL
							ORDER BY created_at DESC, id
							LIMIT ${REVOCATION_LOGINS}
							FOR SHARE
						`;
						if (logins.some(login => kept.get(login.id) !== Number(login.revision))) {
							return "changed";
						}
					}
					// A delivery taken at once elsewhere waits here for that to commit, and is then found.
					let [taken] = await sql<{ id: string }[]>`
						INSERT INTO github_revocations (delivery, user_id, taken_at, refused)
						VALUES (${delivery}, ${userId}, ${at}, false)
						ON CONFLICT (delivery) DO NOTHING
						RETURNING delivery AS id
					`;
					if (!taken) {
						let [row] = await sql<RevocationRow[]>`
							SELECT user_id AS "userId", taken_at AS at, refused
							FROM github_revocations WHERE delivery = ${delivery}
						`;
						return { ...revocation(row!), first: false };
					}
					let refused = !stale && await this.#refuse(sql, userId, at, at);
					if (refused) {
						await sql`UPDATE github_revocations SET refused = true WHERE delivery = ${delivery}`;
					}
					return { userId, at: new Date(at), refused, first: true };
				}),
		);
	}
	revocation(delivery: string) {
		return this.run("read a GitHub webhook delivery taken", async () => {
			let [row] = await this.sql<RevocationRow[]>`
				SELECT user_id AS "userId", taken_at AS at, refused
				FROM github_revocations WHERE delivery = ${delivery}
			`;
			return row && revocation(row);
		});
	}
	forgetRevocations(before: Date) {
		return this.run("forget old GitHub webhook deliveries", async () => {
			let rows = await this.sql`
				DELETE FROM github_revocations WHERE taken_at < ${before} RETURNING delivery
			`;
			return rows.length;
		});
	}
	refusedAt(userId: string) {
		return this.run("read whether GitHub refused an authorization", async () => {
			let [row] = await this.sql<{ refusedAt: Date | string | null }[]>`
				SELECT refused_at AS "refusedAt" FROM github_refusals WHERE user_id = ${userId}
			`;
			return row?.refusedAt ? new Date(row.refusedAt) : undefined;
		});
	}
	lastRefusedAt(userId: string) {
		return this.refusal(userId).then(found => found.lastRefusedAt);
	}
	refusal(userId: string) {
		return this.run("read when GitHub refused an authorization, now and last", async () => {
			// A row refused before last_refused_at existed keeps that time in refused_at alone.
			let [row] = await this.sql<
				{ refusedAt: Date | string | null; lastRefusedAt: Date | string | null }[]
			>`
				SELECT refused_at AS "refusedAt",
					COALESCE(last_refused_at, refused_at) AS "lastRefusedAt"
				FROM github_refusals WHERE user_id = ${userId}
			`;
			return {
				...(row?.refusedAt ? { refusedAt: new Date(row.refusedAt) } : {}),
				...(row?.lastRefusedAt ? { lastRefusedAt: new Date(row.lastRefusedAt) } : {}),
			};
		});
	}
	lastRefusedAmong(userIds: readonly string[]) {
		return this.run("read when GitHub last refused authorizations", async () => {
			if (userIds.length === 0) return new Map<string, Date>();
			// A row refused before last_refused_at existed keeps that time in refused_at alone.
			let rows = await this.sql<{ userId: string; at: Date | string }[]>`
				SELECT user_id AS "userId", COALESCE(last_refused_at, refused_at) AS at
				FROM github_refusals
				WHERE COALESCE(last_refused_at, refused_at) IS NOT NULL AND user_id = ANY(${[...userIds]})
			`;
			return new Map(rows.map(row => [row.userId, new Date(row.at)]));
		});
	}
	refusedAmong(userIds: readonly string[]) {
		return this.run("read whether GitHub refused authorizations", async () => {
			if (userIds.length === 0) return new Map<string, Date>();
			let rows = await this.sql<{ userId: string; refusedAt: Date | string }[]>`
				SELECT user_id AS "userId", refused_at AS "refusedAt" FROM github_refusals
				WHERE refused_at IS NOT NULL AND user_id = ANY(${[...userIds]})
			`;
			return new Map(rows.map(row => [row.userId, new Date(row.refusedAt)]));
		});
	}
	signedIn(userId: string, at: Date) {
		return this.run("record a sign-in GitHub authorized", async () => {
			await this.sql`
				INSERT INTO github_refusals (user_id, signed_in_at)
				SELECT id, ${at} FROM users WHERE id = ${userId}
				ON CONFLICT (user_id) DO UPDATE SET
					-- The refusal it lifts is still when GitHub last refused them.
					last_refused_at = COALESCE(github_refusals.last_refused_at, github_refusals.refused_at),
					-- Only a refusal recorded before its authorization's exchange began: one at or after it
					-- stands, as the sign-in may rest on the authorization GitHub refused.
					refused_at = CASE
						WHEN github_refusals.refused_at < EXCLUDED.signed_in_at THEN NULL
						ELSE github_refusals.refused_at
					END,
					signed_in_at = GREATEST(github_refusals.signed_in_at, EXCLUDED.signed_in_at),
					-- Only one begun before it: at the same moment, which came first can't be told.
					pending_since = CASE
						WHEN github_refusals.pending_since < EXCLUDED.signed_in_at THEN NULL
						ELSE github_refusals.pending_since
					END,
					pending_cause = CASE
						WHEN github_refusals.pending_since < EXCLUDED.signed_in_at THEN NULL
						ELSE github_refusals.pending_cause
					END
			`;
		});
	}
	pend(userId: string, at: Date, cause: string, lease?: Lease) {
		return this.run(
			"record a GitHub refusal Chopin couldn't confirm",
			() =>
				this.sql.begin(async transaction => {
					if (lease) {
						await this.assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable(
								"recording a refusal Chopin couldn't confirm needs the writer lease",
								err,
							);
						});
					}
					// The person's row orders this with an approval of an app for them (OAuthStore.approve).
					await transaction`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
					await transaction`
					INSERT INTO github_refusals (user_id, pending_since, pending_cause)
					SELECT id, ${at}, ${cause} FROM users WHERE id = ${userId}
					ON CONFLICT (user_id) DO UPDATE SET
						pending_since = EXCLUDED.pending_since,
						pending_cause = EXCLUDED.pending_cause
					WHERE github_refusals.refused_at IS NULL AND github_refusals.pending_since IS NULL
						AND (github_refusals.signed_in_at IS NULL
							OR github_refusals.signed_in_at <= EXCLUDED.pending_since)
						AND (github_refusals.confirmed_at IS NULL
							OR github_refusals.confirmed_at <= EXCLUDED.pending_since)
				`;
				}),
		);
	}
	pending(userId: string) {
		return this.run("read a GitHub refusal Chopin couldn't confirm", async () => {
			let [row] = await this.sql<{ since: Date | string; cause: string | null }[]>`
				SELECT pending_since AS since, pending_cause AS cause FROM github_refusals
				WHERE user_id = ${userId} AND pending_since IS NOT NULL
			`;
			return row ? { since: new Date(row.since), cause: row.cause ?? "" } : undefined;
		});
	}
	status(userId: string) {
		return this.run("read whether GitHub refused an authorization or it is pending", async () => {
			let [row] = await this.sql<
				{ refusedAt: Date | string | null; since: Date | string | null; cause: string | null }[]
			>`
				SELECT refused_at AS "refusedAt", pending_since AS since, pending_cause AS cause
				FROM github_refusals WHERE user_id = ${userId}
			`;
			return {
				...(row?.refusedAt ? { refusedAt: new Date(row.refusedAt) } : {}),
				...(row?.since ? { pending: { since: new Date(row.since), cause: row.cause ?? "" } } : {}),
			};
		});
	}
	settle(userId: string, authorizedAt: Date, lease?: Lease) {
		return this.run(
			"end a GitHub refusal Chopin couldn't confirm",
			() =>
				this.sql.begin(async transaction => {
					if (lease) {
						await this.assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable(
								"ending a refusal Chopin couldn't confirm needs the writer lease",
								err,
							);
						});
					}
					await transaction`
					INSERT INTO github_refusals (user_id, confirmed_at)
					SELECT id, ${authorizedAt} FROM users WHERE id = ${userId}
					ON CONFLICT (user_id) DO UPDATE SET
						confirmed_at = GREATEST(github_refusals.confirmed_at, EXCLUDED.confirmed_at),
						-- Only one begun before it: at the same moment, which came first can't be told.
						pending_since = CASE
							WHEN github_refusals.pending_since < EXCLUDED.confirmed_at THEN NULL
							ELSE github_refusals.pending_since
						END,
						pending_cause = CASE
							WHEN github_refusals.pending_since < EXCLUDED.confirmed_at THEN NULL
							ELSE github_refusals.pending_cause
						END
				`;
				}),
		);
	}
	refusePending(userId: string, since: Date, at: Date, lease?: Lease) {
		return this.run(
			"record a GitHub refusal Chopin couldn't confirm in time",
			() =>
				this.sql.begin(async transaction => {
					if (lease) {
						await this.assertLease(transaction, lease).catch((err: unknown) => {
							throw unavailable("recording a refusal needs the writer lease", err);
						});
					}
					// As `refuse`: ordered with an approval by the person's row, and every grant of theirs
					// ends, and every login they have can't approve again, in the same write.
					await transaction`SELECT id FROM users WHERE id = ${userId} FOR UPDATE`;
					let refused = await transaction<{ userId: string }[]>`
					WITH refused AS (
						UPDATE github_refusals
						SET refused_at = ${at}, pending_since = NULL, pending_cause = NULL,
							last_refused_at = GREATEST(COALESCE(last_refused_at, refused_at), ${at})
						WHERE user_id = ${userId} AND pending_since = ${since}
						RETURNING user_id
					), ended AS (
						UPDATE oauth_grants SET ended_at = ${at}
						WHERE user_id IN (SELECT user_id FROM refused) AND ended_at IS NULL
					), signed_out AS (
						INSERT INTO oauth_sign_outs (session_id, signed_out_at)
						SELECT id, ${at} FROM web_sessions WHERE user_id IN (SELECT user_id FROM refused)
						ON CONFLICT (session_id) DO NOTHING
					)
					SELECT user_id AS "userId" FROM refused
				`;
					return refused.length > 0;
				}),
		);
	}
	pendingPeople() {
		return this.run("list GitHub refusals Chopin couldn't confirm", async () => {
			let rows = await this.sql<{ userId: string; since: Date | string; cause: string | null }[]>`
				SELECT user_id AS "userId", pending_since AS since, pending_cause AS cause
				FROM github_refusals WHERE pending_since IS NOT NULL ORDER BY pending_since, user_id
			`;
			return rows.map(row => ({
				userId: row.userId,
				since: new Date(row.since),
				cause: row.cause ?? "",
			}));
		});
	}
	clampFuture(_now: Date) {
		return this.run("move refusal times later than the database's clock back to it", async () => {
			let rows = await this.sql<{ userId: string }[]>`
				WITH now AS (SELECT clock_timestamp() AS at)
				UPDATE github_refusals SET
					refused_at = CASE WHEN refused_at > now.at THEN now.at ELSE refused_at END,
					last_refused_at = CASE WHEN last_refused_at > now.at THEN now.at ELSE last_refused_at END,
					signed_in_at = CASE WHEN signed_in_at > now.at THEN now.at ELSE signed_in_at END,
					pending_since = CASE WHEN pending_since > now.at THEN now.at ELSE pending_since END,
					confirmed_at = CASE WHEN confirmed_at > now.at THEN now.at ELSE confirmed_at END
				FROM now
				WHERE refused_at > now.at OR last_refused_at > now.at OR signed_in_at > now.at
					OR pending_since > now.at OR confirmed_at > now.at
				RETURNING user_id AS "userId"
			`;
			return rows.length;
		});
	}
}
