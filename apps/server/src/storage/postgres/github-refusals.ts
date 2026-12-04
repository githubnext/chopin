import type { SQL } from "bun";
import type { GitHubRefusalStore } from "../port";

export class PostgresGitHubRefusalStore implements GitHubRefusalStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
	) {}
	refuse(userId: string, at: Date) {
		return this.run("record that GitHub refused an authorization", async () => {
			await this.sql`
				INSERT INTO github_refusals (user_id, refused_at)
				SELECT id, ${at} FROM users WHERE id = ${userId}
				ON CONFLICT (user_id) DO UPDATE SET refused_at = EXCLUDED.refused_at
			`;
		});
	}
	refusedAt(userId: string) {
		return this.run("read whether GitHub refused an authorization", async () => {
			let [row] = await this.sql<{ refusedAt: Date | string }[]>`
				SELECT refused_at AS "refusedAt" FROM github_refusals WHERE user_id = ${userId}
			`;
			return row && new Date(row.refusedAt);
		});
	}
	clear(userId: string) {
		return this.run("forget that GitHub refused an authorization", async () => {
			await this.sql`DELETE FROM github_refusals WHERE user_id = ${userId}`;
		});
	}
}
