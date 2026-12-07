import { conflict, corrupt, missing } from "../errors";

import type { SQL, TransactionSQL } from "bun";
import type { Lease, PlannerHeldSession, PlannerLinkHold, StoredPlannerLinkHold } from "../model";
import type { PlannerLinkHoldStore } from "../port";

type Timestamp = Date | string;

type HoldRow = {
	channelId: string;
	userId: string;
	login: string;
	ownerSessionId: string | null;
	generation: string | number;
	machineId: string | null;
	machine: string | null;
	sessions: unknown;
	suspendedAt: Timestamp;
	handoverUntil: Timestamp | null;
	fencing: string | number;
};

const COLUMNS = `channel_id AS "channelId", user_id AS "userId", login,
	owner_session_id AS "ownerSessionId", generation, machine_id AS "machineId",
	machine_label AS machine, sessions, suspended_at AS "suspendedAt",
	handover_until AS "handoverUntil", fencing`;

function sessions(value: unknown): PlannerHeldSession[] {
	let decoded = typeof value === "string" ? JSON.parse(value) : value;
	if (!Array.isArray(decoded)) throw corrupt("storage returned invalid held Planner sessions");
	return decoded as PlannerHeldSession[];
}

function hold(row: HoldRow): StoredPlannerLinkHold {
	return {
		channelId: row.channelId,
		userId: row.userId,
		login: row.login,
		...(row.ownerSessionId !== null ? { ownerSessionId: row.ownerSessionId } : {}),
		generation: Number(row.generation),
		...(row.machineId !== null && row.machine !== null
			? { machineId: row.machineId, machine: row.machine }
			: {}),
		sessions: sessions(row.sessions),
		suspendedAt: new Date(row.suspendedAt),
		...(row.handoverUntil !== null ? { handoverUntil: new Date(row.handoverUntil) } : {}),
		fencing: Number(row.fencing),
	};
}

export class PostgresPlannerLinkHoldStore implements PlannerLinkHoldStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	async put(lease: Lease, input: PlannerLinkHold) {
		if ((input.ownerSessionId === undefined) !== (input.machineId !== undefined)) {
			throw conflict("a Planner hold names a browser login or a paired machine, never both");
		}
		return this.run("save a Planner link hold", () =>
			this.sql.begin(async sql => {
				// Beside other documents' writes: it writes only its document's row, and decides only on
				// its machine's row, which it locks.
				await this.fence(sql, lease);
				// A machine's hold waits for a revocation of it in flight, which holds its row, and is
				// never written for one revoked: what revoking it ends is what was there as it was revoked.
				if (input.machineId !== undefined) {
					let [machine] = await sql<{ live: boolean }[]>`
						SELECT revoked_at IS NULL AS live FROM machines WHERE id = ${input.machineId} FOR SHARE
					`;
					if (machine && !machine.live) throw conflict(`machine ${input.machineId} is revoked`);
				}
				await sql`
					INSERT INTO planner_link_holds (
						channel_id, user_id, login, owner_session_id, generation, machine_id, machine_label,
						sessions, suspended_at, handover_until, fencing
					) VALUES (
						${input.channelId}, ${input.userId}, ${input.login}, ${input.ownerSessionId ?? null},
						${input.generation}, ${input.machineId ?? null}, ${input.machine ?? null},
						${JSON.stringify(input.sessions)}::text::jsonb,
						${input.suspendedAt}, ${input.handoverUntil ?? null}, ${lease.fencing}
					)
					ON CONFLICT (channel_id) DO UPDATE SET
						user_id = EXCLUDED.user_id,
						login = EXCLUDED.login,
						owner_session_id = EXCLUDED.owner_session_id,
						generation = EXCLUDED.generation,
						machine_id = EXCLUDED.machine_id,
						machine_label = EXCLUDED.machine_label,
						sessions = EXCLUDED.sessions,
						suspended_at = EXCLUDED.suspended_at,
						handover_until = EXCLUDED.handover_until,
						fencing = EXCLUDED.fencing
				`;
			}));
	}
	async putMany(lease: Lease, holds: readonly PlannerLinkHold[]) {
		if (holds.length === 0) return;
		if (holds.length === 1) return this.put(lease, holds[0]!);
		let byChannel = new Map<string, PlannerLinkHold>();
		let allMachineIds = new Set<string>();
		for (let input of holds) {
			if ((input.ownerSessionId === undefined) !== (input.machineId !== undefined)) {
				throw conflict("a Planner hold names a browser login or a paired machine, never both");
			}
			if (input.machineId !== undefined) allMachineIds.add(input.machineId);
			byChannel.set(input.channelId, input);
		}
		let unique = [...byChannel.values()].sort((a, b) =>
			a.channelId < b.channelId ? -1 : a.channelId > b.channelId ? 1 : 0
		);
		let machineIds = [...allMachineIds].sort();
		let payload = unique.map(item => ({
			channel_id: item.channelId,
			user_id: item.userId,
			login: item.login,
			owner_session_id: item.ownerSessionId ?? null,
			generation: item.generation,
			machine_id: item.machineId ?? null,
			machine_label: item.machine ?? null,
			sessions: item.sessions,
			suspended_at: item.suspendedAt.toISOString(),
			handover_until: item.handoverUntil?.toISOString() ?? null,
		}));
		return this.run("save Planner link holds", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				// Lock distinct machines in deterministic id order so concurrent revocations settle
				// before holds are written and no two batches can deadlock.
				if (machineIds.length > 0) {
					let machines = await sql<{ id: string; live: boolean }[]>`
						SELECT id, revoked_at IS NULL AS live
						FROM machines
						WHERE id IN ${sql(machineIds)}
						ORDER BY id
						FOR SHARE
					`;
					let byId = new Map(machines.map(row => [row.id, row.live]));
					for (let id of machineIds) {
						let live = byId.get(id);
						if (live === undefined) throw missing(`machine ${id} does not exist`);
						if (!live) throw conflict(`machine ${id} is revoked`);
					}
				}
				await sql`
					INSERT INTO planner_link_holds (
						channel_id, user_id, login, owner_session_id, generation, machine_id, machine_label,
						sessions, suspended_at, handover_until, fencing
					)
					SELECT
						channel_id, user_id, login, owner_session_id, generation, machine_id, machine_label,
						sessions, suspended_at, handover_until, ${lease.fencing}
					FROM jsonb_to_recordset(${JSON.stringify(payload)}::text::jsonb) AS rows(
						channel_id text,
						user_id text,
						login text,
						owner_session_id text,
						generation bigint,
						machine_id text,
						machine_label text,
						sessions jsonb,
						suspended_at timestamptz,
						handover_until timestamptz
					)
					ON CONFLICT (channel_id) DO UPDATE SET
						user_id = EXCLUDED.user_id,
						login = EXCLUDED.login,
						owner_session_id = EXCLUDED.owner_session_id,
						generation = EXCLUDED.generation,
						machine_id = EXCLUDED.machine_id,
						machine_label = EXCLUDED.machine_label,
						sessions = EXCLUDED.sessions,
						suspended_at = EXCLUDED.suspended_at,
						handover_until = EXCLUDED.handover_until,
						fencing = EXCLUDED.fencing
				`;
			}));
	}
	delete(lease: Lease, channelId: string) {
		return this.run("remove a Planner link hold", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let removed = await sql<{ channelId: string }[]>`
					DELETE FROM planner_link_holds WHERE channel_id = ${channelId}
					RETURNING channel_id AS "channelId"
				`;
				return removed.length > 0;
			}));
	}
	get(channelId: string) {
		return this.run("read a Planner link hold", async () => {
			let [row] = await this.sql<HoldRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_link_holds WHERE channel_id = ${channelId}
			`;
			return row && hold(row);
		});
	}
	list() {
		return this.run("list Planner link holds", async () => {
			let rows = await this.sql<HoldRow[]>`
				SELECT ${this.sql.unsafe(COLUMNS)} FROM planner_link_holds ORDER BY channel_id
			`;
			return rows.map(hold);
		});
	}
}
