import { investigationSchema } from "@chopin/experiment/records";
import type { Investigation } from "@chopin/experiment/records";
import type { SQL, TransactionSQL } from "bun";
import { deterministicChannelId } from "../../channels/id";
import {
	type ExperimentStore,
	type InvestigationChildInput,
	type InvestigationClaim,
	investigationClaimSchema,
	type StoredInvestigation,
} from "../experiments";
import type { ChannelRecord, CreateChannel, Lease } from "../model";
import { conflict, missing } from "../errors";
import { restoredInvestigation } from "../../experiments/reasons";

type Row = { payload: unknown; claim: unknown };

function decode({ payload, claim }: Row): StoredInvestigation {
	let value = restoredInvestigation(
		investigationSchema.parse(typeof payload === "string" ? JSON.parse(payload) : payload),
	);
	return claim == null ? value : {
		...value,
		claim: investigationClaimSchema.parse(typeof claim === "string" ? JSON.parse(claim) : claim),
	};
}

export class PostgresExperimentStore implements ExperimentStore {
	constructor(
		private sql: SQL,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
		private createChannel: (sql: TransactionSQL, input: CreateChannel) => Promise<ChannelRecord>,
	) {}
	async get(id: string) {
		let [row] = await this.sql<Row[]>`SELECT payload, claim FROM experiments WHERE id = ${id}`;
		return row ? decode(row) : undefined;
	}
	async list(documentId: string) {
		let rows = await this.sql<Row[]>`SELECT payload, claim FROM experiments
			WHERE channel_id = ${documentId} ORDER BY created_at DESC LIMIT 100`;
		return rows.map(decode);
	}
	async published(childId: string) {
		let [row] = await this.sql<Row[]>`SELECT experiments.payload, experiments.claim FROM experiments
			JOIN channels ON channels.id = experiments.channel_id
			WHERE experiments.child_channel_id = ${childId}`;
		return row ? decode(row) : undefined;
	}
	async attemptAt(id: string) {
		let [row] = await this.sql<{ at: Date | string | null }[]>`
			SELECT attempt_at AS at FROM experiments WHERE id = ${id}
		`;
		return row?.at ? new Date(row.at) : undefined;
	}
	async attempt(id: string) {
		let [row] = await this.sql<
			(Row & {
				at: Date | string | null;
				generation: number | string | null;
				run: number | string | null;
			})[]
		>`
			SELECT payload, claim, attempt_at AS at, attempt_generation AS generation, attempt_run AS run
			FROM experiments WHERE id = ${id}
		`;
		if (!row) return undefined;
		return {
			value: decode(row),
			...(row.run === null ? {} : { run: Number(row.run) }),
			...(row.at === null ? {} : { at: new Date(row.at) }),
			...(row.generation === null ? {} : { generation: Number(row.generation) }),
		};
	}
	async active() {
		let rows = await this.sql<Row[]>`SELECT payload, claim FROM experiments
			WHERE state IN ('queued', 'running', 'publishing')`;
		return rows.map(decode);
	}
	async save(
		value: StoredInvestigation,
		expected: number | undefined,
		lease: Lease,
		assigned?: InvestigationClaim,
		attemptGeneration?: number,
	): Promise<boolean> {
		let { claim, ...record } = value;
		let parsed = investigationSchema.parse(record);
		let assignment = claim ? JSON.stringify(investigationClaimSchema.parse(claim)) : null;
		if (value.revision !== (expected === undefined ? 0 : expected + 1)) {
			throw conflict("invalid experiment revision");
		}
		return await this.sql.begin(async sql => {
			await this.fence(sql, lease);
			let [channel] =
				await sql`SELECT id, archived_at FROM channels WHERE id = ${value.documentId} FOR UPDATE`;
			if (!channel) throw missing("experiment document not found");
			if (channel.archived_at && !["failed", "cancelled", "interrupted"].includes(value.state)) {
				throw conflict("experiment document archived");
			}
			if (assigned) {
				let [machine] = await sql`SELECT id FROM machines WHERE id = ${assigned.machineId}
					AND kind = 'pool' AND revoked_at IS NULL AND spent_at IS NULL
					AND leased_document = ${value.documentId}
					AND token_hash = ${Buffer.from(assigned.tokenHash, "hex")} FOR SHARE`;
				if (!machine) return false;
			}
			let rows = expected === undefined
				? await sql`INSERT INTO experiments (id, channel_id, revision, state, created_at, payload, claim)
					VALUES (${value.id}, ${value.documentId}, 0, ${value.state}, LEAST(${new Date(
					value.createdAt,
				)}::timestamptz, clock_timestamp()), ${JSON.stringify(parsed)}::jsonb, ${assignment}::jsonb)
					ON CONFLICT DO NOTHING RETURNING id`
				: await sql`UPDATE experiments SET revision = ${value.revision}, state = ${value.state},
					payload = ${JSON.stringify(parsed)}::jsonb, claim = ${assignment}::jsonb,
					-- An attempt asked for (Run) moves it from requested to queued: when, for attemptAt, no
					-- later than the database's clock says, which signing its person out everywhere is
					-- stamped on, whatever this process's clock says.
					attempt_at = CASE
						WHEN state = 'requested' AND ${value.state} = 'queued'
						THEN LEAST(${new Date(value.updatedAt)}::timestamptz, clock_timestamp())
						ELSE attempt_at
					END,
					attempt_generation = CASE
						WHEN state = 'requested' AND ${value.state} = 'queued'
						THEN ${attemptGeneration ?? null}::bigint
						ELSE attempt_generation
					END
					WHERE id = ${value.id} AND channel_id = ${value.documentId} AND revision = ${expected} RETURNING id`;
			return rows.length === 1;
		}) as boolean;
	}
	async publish(
		value: Investigation,
		expected: number,
		child: InvestigationChildInput,
		lease: Lease,
	): Promise<Investigation | false> {
		if (
			value.revision !== expected + 1 || value.state !== "completed" || !value.result
			|| value.spike
		) {
			throw conflict("invalid experiment publication");
		}
		return await this.sql.begin(async sql => {
			await this.fence(sql, lease);
			let [channel] = await sql<{
				repositoryId: string;
				repositoryOwner: string;
				repositoryName: string;
				parentChannelId: string | null;
				archivedAt: Date | null;
			}[]>`SELECT repository_id AS "repositoryId", repository_owner AS "repositoryOwner",
					repository_name AS "repositoryName", parent_channel_id AS "parentChannelId",
					archived_at AS "archivedAt"
				FROM channels WHERE id = ${value.documentId} FOR UPDATE`;
			if (!channel) throw missing("experiment document not found");
			let [row] = await sql<(Row & { revision: string | number })[]>`
				SELECT revision, payload, claim FROM experiments
				WHERE id = ${value.id} AND channel_id = ${value.documentId} FOR UPDATE`;
			if (!row) throw missing("experiment not found");
			let current = decode(row);
			if (current.childId) return current;
			if (Number(row.revision) !== expected) return false;
			if (channel.archivedAt) throw conflict("experiment document archived");
			// A child document never holds investigations, so it never publishes one either.
			if (channel.parentChannelId) throw conflict("experiment document is a child");
			let childId = deterministicChannelId(channel.repositoryId, `investigation:${value.id}`);
			await this.createChannel(sql, {
				id: childId,
				repositoryId: channel.repositoryId,
				repositoryOwner: channel.repositoryOwner,
				repositoryName: channel.repositoryName,
				parentChannelId: value.documentId,
				title: child.title,
				createdBy: value.requester,
				now: child.now,
				initial: child.initial,
			});
			let saved = investigationSchema.parse({ ...value, childId });
			await sql`UPDATE experiments SET revision = ${saved.revision}, state = ${saved.state},
				child_channel_id = ${childId}, payload = ${JSON.stringify(saved)}::jsonb, claim = NULL
				WHERE id = ${saved.id}`;
			return saved;
		}) as Investigation | false;
	}
}
