import type { SQL, TransactionSQL } from "bun";
import type { BuildHold, JsonValue, Lease } from "../model";
import type { BuildHoldStore } from "../port";

type Row = {
	channelId: string;
	id: string;
	seq: number;
	userId: string;
	handle: string;
	repository: JsonValue;
	planRevision: number;
	afterBuild: string | null;
	createdAt: Date | string;
	expiresAt: Date | string;
	options: JsonValue | null;
	draftedAt: Date | string | null;
	endedAt: Date | string | null;
	ended: string | null;
};

/** Every column of `build_holds h`, named as `Row` names them. */
const COLUMNS =
	`h.channel_id AS "channelId", h.id, h.seq, h.user_id AS "userId", h.handle, h.repository,
	h.plan_revision AS "planRevision", h.after_build AS "afterBuild", h.created_at AS "createdAt",
	h.expires_at AS "expiresAt", h.options, h.drafted_at AS "draftedAt", h.ended_at AS "endedAt",
	h.ended`;

function hold(value: Row): BuildHold {
	return {
		channelId: value.channelId,
		id: value.id,
		seq: value.seq,
		userId: value.userId,
		handle: value.handle,
		repository: (typeof value.repository === "string"
			? JSON.parse(value.repository)
			: value.repository) as BuildHold["repository"],
		planRevision: value.planRevision,
		...(value.afterBuild !== null ? { afterBuild: value.afterBuild } : {}),
		createdAt: new Date(value.createdAt),
		expiresAt: new Date(value.expiresAt),
		...(value.options !== null
			? {
				options: (typeof value.options === "string"
					? JSON.parse(value.options)
					: value.options) as BuildHold["options"],
			}
			: {}),
		...(value.draftedAt !== null ? { draftedAt: new Date(value.draftedAt) } : {}),
		...(value.endedAt !== null ? { endedAt: new Date(value.endedAt) } : {}),
		...(value.ended !== null ? { ended: value.ended } : {}),
	};
}

export class PostgresBuildHoldStore implements BuildHoldStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}

	hold(lease: Lease, input: Omit<BuildHold, "seq">) {
		return this.run("keep a Build press until its Planner runs", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
					INSERT INTO build_holds
						(channel_id, id, user_id, handle, repository, plan_revision, after_build, created_at,
							expires_at, options)
					VALUES (
						${input.channelId}, ${input.id}, ${input.userId}, ${input.handle},
						${JSON.stringify(input.repository)}::jsonb, ${input.planRevision},
						${input.afterBuild ?? null}, ${input.createdAt}, ${input.expiresAt},
						${input.options ? JSON.stringify(input.options) : null}::jsonb
					)
					ON CONFLICT (channel_id) DO UPDATE SET
						id = excluded.id, seq = build_holds.seq + 1, user_id = excluded.user_id, handle = excluded.handle,
						repository = excluded.repository, plan_revision = excluded.plan_revision,
						after_build = excluded.after_build, options = excluded.options, drafted_at = NULL,
						created_at = excluded.created_at, expires_at = excluded.expires_at,
						ended_at = NULL, ended = NULL
					WHERE build_holds.ended_at IS NOT NULL
				`;
				let rows = await sql<Row[]>`
					SELECT ${sql.unsafe(COLUMNS)} FROM build_holds h WHERE h.channel_id = ${input.channelId}
				`;
				return hold(rows[0]!);
			}));
	}

	get(channelId: string) {
		return this.run("read a document's held Build press", async () => {
			let rows = await this.sql<Row[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM build_holds h WHERE h.channel_id = ${channelId}
			`;
			return rows[0] ? hold(rows[0]) : undefined;
		});
	}

	drafting(lease: Lease, channelId: string, id: string, at: Date) {
		return this.run(
			"record that a held Build press's draft started",
			() =>
				this.sql.begin(async sql => {
					await this.fence(sql, lease);
					let rows = await sql`
					UPDATE build_holds SET drafted_at = ${at}
					WHERE channel_id = ${channelId} AND id = ${id} AND ended_at IS NULL
					RETURNING channel_id
				`;
					return rows.length > 0;
				}),
		);
	}

	end(lease: Lease, channelId: string, id: string, at: Date, ended?: string) {
		return this.run("end a held Build press", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let rows = await sql`
					UPDATE build_holds SET ended_at = ${at}, ended = ${ended ?? null}
					WHERE channel_id = ${channelId} AND id = ${id} AND ended_at IS NULL
					RETURNING channel_id
				`;
				return rows.length > 0;
			}));
	}

	live() {
		return this.run("find the held Build presses", async () => {
			let rows = await this.sql<Row[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM build_holds h
				JOIN channels c ON c.id = h.channel_id
				WHERE h.ended_at IS NULL AND c.archived_at IS NULL AND c.parent_channel_id IS NULL
				ORDER BY h.created_at, h.channel_id
			`;
			return rows.map(hold);
		});
	}
}
