import type { SQL, TransactionSQL } from "bun";
import type { CopilotAnswerRecord, Lease } from "../model";
import type { CopilotAnswerStore } from "../port";

type Row = {
	key: string;
	access: CopilotAnswerRecord["access"];
	models: CopilotAnswerRecord["models"] | string | null;
	answeredAt: Date | string;
	expiresAt: Date | string;
};

export class PostgresCopilotAnswerStore implements CopilotAnswerStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	put(lease: Lease, answer: CopilotAnswerRecord) {
		let models = answer.models === undefined ? null : JSON.stringify(answer.models);
		return this.run("keep Copilot's answer about a token", () =>
			this.sql.begin(async sql => {
				// Beside other keys' and documents' writes: serialized per key under the lease's shared lock.
				await this.fence(sql, lease);
				await sql`SELECT pg_advisory_xact_lock(hashtext('copilot_answers'), hashtext(${answer.key}))`;
				await sql`
					INSERT INTO copilot_answers (key, access, models, answered_at, expires_at, fencing)
					VALUES (
						${answer.key}, ${answer.access}, ${models}::text::jsonb,
						${answer.answeredAt}, ${answer.expiresAt}, ${lease.fencing}
					)
					ON CONFLICT (key) DO UPDATE SET
						access = EXCLUDED.access,
						models = EXCLUDED.models,
						answered_at = EXCLUDED.answered_at,
						expires_at = EXCLUDED.expires_at,
						fencing = EXCLUDED.fencing
				`;
			}));
	}
	get(key: string) {
		return this.run("read Copilot's answer about a token", async () => {
			let [row] = await this.sql<Row[]>`
				SELECT key, access, models, answered_at AS "answeredAt", expires_at AS "expiresAt"
				FROM copilot_answers WHERE key = ${key}
			`;
			return row && answer(row);
		});
	}
	lasting(key: string, at?: Date) {
		return this.run("read Copilot's answer about a token", async () => {
			let [row] = await this.sql<(Row & { left: number | string })[]>`
				SELECT key, access, models, answered_at AS "answeredAt", expires_at AS "expiresAt",
					EXTRACT(EPOCH FROM expires_at - read.now) * 1000 AS "left"
				FROM copilot_answers,
					LATERAL (SELECT COALESCE(${at ?? null}::timestamptz, clock_timestamp()) AS now) read
				WHERE key = ${key} AND expires_at > read.now
			`;
			return row && { answer: answer(row), left: Number(row.left) };
		});
	}
	delete(lease: Lease, key: string) {
		return this.run("forget Copilot's answer about a token", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`SELECT pg_advisory_xact_lock(hashtext('copilot_answers'), hashtext(${key}))`;
				await sql`DELETE FROM copilot_answers WHERE key = ${key}`;
			}));
	}
	deleteExpired(before: Date) {
		return this.run("remove Copilot's old answers", async () => {
			let removed = await this.sql<{ key: string }[]>`
				DELETE FROM copilot_answers WHERE expires_at < ${before} RETURNING key
			`;
			return removed.length;
		});
	}
}

function answer(row: Row): CopilotAnswerRecord {
	let models = typeof row.models === "string" ? JSON.parse(row.models) : row.models;
	return {
		key: row.key,
		access: row.access,
		...(models ? { models } : {}),
		answeredAt: new Date(row.answeredAt),
		expiresAt: new Date(row.expiresAt),
	};
}
