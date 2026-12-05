import { unavailable } from "../errors";

import type { SQL, TransactionSQL } from "bun";
import type { Lease } from "../model";
import type { GitHubRefusalStore } from "../port";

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
					let refused = await transaction<{ userId: string }[]>`
				INSERT INTO github_refusals (user_id, refused_at)
				SELECT id, ${at} FROM users WHERE id = ${userId}
				ON CONFLICT (user_id) DO UPDATE SET refused_at = EXCLUDED.refused_at
				WHERE github_refusals.signed_in_at IS NULL
					OR github_refusals.signed_in_at <= ${signedInAt}
				RETURNING user_id AS "userId"
			`;
					return refused.length > 0;
				}),
		);
	}
	refusedAt(userId: string) {
		return this.run("read whether GitHub refused an authorization", async () => {
			let [row] = await this.sql<{ refusedAt: Date | string | null }[]>`
				SELECT refused_at AS "refusedAt" FROM github_refusals WHERE user_id = ${userId}
			`;
			return row?.refusedAt ? new Date(row.refusedAt) : undefined;
		});
	}
	signedIn(userId: string, at: Date) {
		return this.run("record a sign-in GitHub authorized", async () => {
			await this.sql`
				INSERT INTO github_refusals (user_id, signed_in_at)
				SELECT id, ${at} FROM users WHERE id = ${userId}
				ON CONFLICT (user_id) DO UPDATE SET
					refused_at = NULL,
					signed_in_at = GREATEST(github_refusals.signed_in_at, EXCLUDED.signed_in_at)
			`;
		});
	}
}
