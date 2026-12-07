import type { SQL, TransactionSQL } from "bun";
import type { Lease, PendingSystemInstruction } from "../model";
import type { SystemInstructionStore } from "../port";

type Body = PendingSystemInstruction["instruction"];

export class PostgresSystemInstructionStore implements SystemInstructionStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (
			transaction: TransactionSQL,
			lease: Lease,
			mode?: "exclusive" | "shared",
		) => Promise<void>,
	) {}

	keep(lease: Lease, input: PendingSystemInstruction, limit: number) {
		return this.run("keep a system instruction for the Planner", () =>
			this.sql.begin(async db => {
				await this.fence(db, lease);
				// The focused child's row too, so archiving it either comes first or removes this one.
				let ids = [
					input.channelId,
					...input.instruction.focus ? [input.instruction.focus.channelId] : [],
				];
				let live = await db`
				SELECT id FROM channels WHERE id IN ${
					db(ids)
				} AND archived_at IS NULL ORDER BY id FOR UPDATE
			`;
				if (live.length < ids.length) return { result: "closed" as const, expired: false };
				let removed = await db<{ delivered: boolean }[]>`
				DELETE FROM planner_system_instructions WHERE channel_id = ${input.channelId}
					AND expires_at <= ${input.queuedAt} RETURNING delivered
			`;
				let expired = removed.some(row => !row.delivered);
				let [already] = await db<{ entryId: string; delivered: boolean }[]>`
				SELECT entry_id AS "entryId", delivered FROM planner_system_instructions
				WHERE channel_id = ${input.channelId} AND request_key = ${input.key}
			`;
				if (already && (!already.delivered || already.entryId === input.id)) {
					return { result: "kept" as const, expired };
				}
				let [pending] = await db<{ count: number }[]>`
				SELECT count(*)::int AS count FROM planner_system_instructions
				WHERE channel_id = ${input.channelId} AND NOT delivered
			`;
				if (pending!.count >= limit) {
					return { result: "full" as const, expired };
				}
				if (already) {
					await db`
					DELETE FROM planner_system_instructions
					WHERE channel_id = ${input.channelId} AND entry_id = ${already.entryId}
				`;
				}
				await db`
				INSERT INTO planner_system_instructions
					(channel_id, entry_id, request_key, focus_id, instruction, queued_at, expires_at, eligible)
				VALUES (${input.channelId}, ${input.id}, ${input.key}, ${
					input.instruction.focus?.channelId ?? null
				}, ${JSON.stringify(input.instruction)}::jsonb, ${input.queuedAt}, ${input.expiresAt}, ${
					input.eligible === true
				})
			`;
				return { result: "kept" as const, expired };
			}));
	}

	seen(channelId: string, id: string, now: Date) {
		return this.run("find a stored system instruction", async () => {
			let [row] = await this.sql`
				SELECT 1 FROM planner_system_instructions
				WHERE channel_id = ${channelId} AND entry_id = ${id} AND expires_at > ${now}
			`;
			return !!row;
		});
	}

	waiting(channelId: string, key: string, now: Date) {
		return this.run("find a waiting system instruction", async () => {
			let [row] = await this.sql`
				SELECT 1 FROM planner_system_instructions
				WHERE channel_id = ${channelId} AND request_key = ${key} AND NOT delivered
					AND expires_at > ${now}
			`;
			return !!row;
		});
	}

	allow(lease: Lease, channelId: string, before: Date) {
		return this.run("let system instructions reach the Planner", async () => {
			// Skip opening a fenced transaction when no ineligible row awaits this document.
			let [pending] = await this.sql`
				SELECT 1 FROM planner_system_instructions
				WHERE channel_id = ${channelId} AND queued_at < ${before} AND NOT delivered AND NOT eligible
				LIMIT 1
			`;
			if (!pending) return;
			await this.sql.begin(async db => {
				await this.fence(db, lease, "shared");
				await db`
					SELECT pg_advisory_xact_lock(hashtext('planner_system_instructions'), hashtext(${channelId}))
				`;
				await db`
					UPDATE planner_system_instructions SET eligible = true
					WHERE channel_id = ${channelId} AND queued_at < ${before} AND NOT delivered AND NOT eligible
				`;
			});
		});
	}

	claim(lease: Lease, input: Parameters<SystemInstructionStore["claim"]>[1]) {
		return this.run("claim a system instruction for the Planner", async () => {
			// Skip opening a fenced transaction when no eligible claimable row awaits this document.
			let [pending] = await this.sql`
				SELECT 1 FROM planner_system_instructions
				WHERE channel_id = ${input.channelId} AND NOT delivered AND eligible
					AND expires_at > ${input.now}
					AND (claimed_until IS NULL OR claimed_until <= ${input.now}
						OR claim_fence <> ${lease.fencing})
				LIMIT 1
			`;
			if (!pending) return undefined;
			return this.sql.begin(async db => {
				await this.fence(db, lease, "shared");
				await db`
					SELECT pg_advisory_xact_lock(hashtext('planner_system_instructions'), hashtext(${input.channelId}))
				`;
				let [row] = await db<{
					id: string;
					key: string;
					queuedAt: Date;
					expiresAt: Date;
					instruction: Body | string;
					sending: boolean;
					unsentTries: number;
				}[]>`
				UPDATE planner_system_instructions AS instruction
				SET claim_token = ${input.token}, claim_fence = ${lease.fencing}, claimed_until = ${input.until}
				WHERE channel_id = ${input.channelId}
					AND entry_id = (
						SELECT p.entry_id FROM planner_system_instructions p JOIN channels c ON c.id = p.channel_id
						WHERE p.channel_id = ${input.channelId} AND c.archived_at IS NULL
							AND NOT p.delivered AND p.eligible AND p.expires_at > ${input.now}
						ORDER BY p.queued_at, p.entry_id LIMIT 1
					)
					AND NOT delivered AND (claimed_until IS NULL OR claimed_until <= ${input.now}
						OR claim_fence <> ${lease.fencing})
				RETURNING entry_id AS id, request_key AS key, queued_at AS "queuedAt", expires_at AS "expiresAt",
					instruction.instruction, instruction.sending, instruction.unsent_tries AS "unsentTries"
			`;
				return row && {
					...row,
					channelId: input.channelId,
					queuedAt: new Date(row.queuedAt),
					expiresAt: new Date(row.expiresAt),
					instruction: typeof row.instruction === "string"
						? JSON.parse(row.instruction) as Body
						: row.instruction,
				};
			});
		});
	}

	sending(lease: Lease, channelId: string, id: string, token: string, now: Date) {
		return this.run(
			"record that a system instruction is being sent",
			() =>
				this.sql.begin(async db => {
					await this.fence(db, lease, "shared");
					await db`
						SELECT pg_advisory_xact_lock(hashtext('planner_system_instructions'), hashtext(${channelId}))
					`;
					let marked = await db`
				UPDATE planner_system_instructions SET sending = true
				WHERE channel_id = ${channelId} AND entry_id = ${id} AND claim_token = ${token}
					AND NOT delivered AND expires_at > ${now}
				RETURNING 1
			`;
					return marked.length > 0;
				}),
		);
	}

	settle(
		lease: Lease,
		channelId: string,
		id: string,
		token: string,
		outcome: "delivered" | "waiting" | "unsent",
	) {
		let delivered = outcome === "delivered";
		return this.run(
			"settle a system instruction for the Planner",
			() =>
				this.sql.begin(async db => {
					await this.fence(db, lease, "shared");
					await db`
						SELECT pg_advisory_xact_lock(hashtext('planner_system_instructions'), hashtext(${channelId}))
					`;
					await db`
				UPDATE planner_system_instructions
				SET delivered = ${delivered}, sending = sending AND ${delivered},
					unsent_tries = unsent_tries + ${outcome === "unsent" ? 1 : 0}, claim_token = NULL,
					claim_fence = NULL, claimed_until = NULL
				WHERE channel_id = ${channelId} AND entry_id = ${id} AND claim_token = ${token}
			`;
				}),
		);
	}

	expire(lease: Lease, now: Date) {
		return this.run("expire old system instructions", () =>
			this.sql.begin(async db => {
				await this.fence(db, lease);
				let removed = await db<{ channelId: string; delivered: boolean }[]>`
				DELETE FROM planner_system_instructions WHERE expires_at <= ${now}
				RETURNING channel_id AS "channelId", delivered
			`;
				return [...new Set(removed.filter(row => !row.delivered).map(row => row.channelId))];
			}));
	}
}
