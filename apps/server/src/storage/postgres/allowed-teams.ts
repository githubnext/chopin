import type { SQL, TransactionSQL } from "bun";
import type { AllowedTeamRecord, Lease } from "../model";
import type { AllowedTeamStore } from "../port";

type Row = {
	entry: string;
	organizationId: number | string;
	teamId: number | string;
	boundAt: Date | string;
};

export class PostgresAllowedTeamStore implements AllowedTeamStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	list() {
		return this.run("read the teams allowed teams are bound to", async () => {
			let rows = await this.sql<Row[]>`
				SELECT entry, organization_id AS "organizationId", team_id AS "teamId",
					bound_at AS "boundAt"
				FROM allowed_teams ORDER BY entry
			`;
			return rows.map(team);
		});
	}
	bind(lease: Lease, binding: AllowedTeamRecord) {
		return this.run("bind an allowed team", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
					INSERT INTO allowed_teams (entry, organization_id, team_id, bound_at, fencing)
					VALUES (
						${binding.entry}, ${binding.organizationId}, ${binding.teamId},
						${binding.boundAt}, ${lease.fencing}
					)
					ON CONFLICT (entry) DO NOTHING
				`;
				let [row] = await sql<Row[]>`
					SELECT entry, organization_id AS "organizationId", team_id AS "teamId",
						bound_at AS "boundAt"
					FROM allowed_teams WHERE entry = ${binding.entry}
				`;
				return team(row!);
			}));
	}
	forget(lease: Lease, entry: string) {
		return this.run("forget an allowed team", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`DELETE FROM allowed_teams WHERE entry = ${entry}`;
			}));
	}
}

function team(row: Row): AllowedTeamRecord {
	return {
		entry: row.entry,
		organizationId: Number(row.organizationId),
		teamId: Number(row.teamId),
		boundAt: new Date(row.boundAt),
	};
}
