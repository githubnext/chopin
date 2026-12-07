import type { SQL, TransactionSQL } from "bun";
import type { DocumentRefOwner, GitStagingRef, Lease } from "../model";
import type {
	DocumentRefStore,
	HoldMatch,
	RefHold,
	RefOperation,
	RepositoryRef,
	StagingSweepClaimResult,
} from "../port";

type OwnerRow = { documentId: string; sha: string; epoch: number | string };
type StagedRow = {
	repositoryId: string;
	owner: string;
	name: string;
	ref: string;
	createdAt: Date | string;
};

function owner(row: OwnerRow): DocumentRefOwner {
	return { documentId: row.documentId, sha: row.sha, epoch: Number(row.epoch) };
}

type HoldRow = {
	holder: string;
	documentId: string;
	operation: RefOperation;
	epoch: number | string | null;
	until: Date | string;
	resolved: boolean;
	generation: number | string;
};

type StagedClaimRow = {
	createdAt: Date | string;
	generation: number | string;
	sweepClaim: string | null;
	sweepClaimFencing: number | string | null;
	sweepClaimedAt: Date | string | null;
};

export class PostgresDocumentRefStore implements DocumentRefStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	/** The hold on `ref`, locked until the transaction ends. */
	async #hold(sql: TransactionSQL, ref: RepositoryRef) {
		let [row] = await sql<HoldRow[]>`
			SELECT holder, document_id AS "documentId", operation, epoch, until, resolved, generation
			FROM document_ref_holds
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
			FOR UPDATE
		`;
		return row && {
			...row,
			epoch: row.epoch === null ? undefined : Number(row.epoch),
			generation: Number(row.generation),
		};
	}
	/** The unsettled hold `holder` has on `ref` for one of `operations`, matching optional exact identity fields. */
	async #held(
		sql: TransactionSQL,
		ref: RepositoryRef & { holder: string } & HoldMatch,
		operations?: RefOperation[],
	) {
		let held = await this.#hold(sql, ref);
		if (!held || held.holder !== ref.holder || held.resolved) return undefined;
		if (operations && !operations.includes(held.operation)) return undefined;
		if (ref.generation !== undefined && held.generation !== ref.generation) return undefined;
		if (ref.documentId !== undefined && held.documentId !== ref.documentId) return undefined;
		if (ref.matchEpoch && held.epoch !== ref.epoch) return undefined;
		return held;
	}
	async #end(sql: TransactionSQL, ref: RepositoryRef) {
		await sql`
			DELETE FROM document_ref_holds WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
		`;
	}
	async #leaveAll(sql: TransactionSQL, ref: RepositoryRef) {
		await sql`
			DELETE FROM document_pull_request_branches
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
		`;
	}
	async #leaveOthers(sql: TransactionSQL, ref: RepositoryRef, documentId: string) {
		await sql`
			DELETE FROM document_pull_request_branches
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref} AND document_id <> ${documentId}
		`;
	}
	async #leaveOwn(sql: TransactionSQL, ref: RepositoryRef, documentId: string) {
		await sql`
			DELETE FROM document_pull_request_branches
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref} AND document_id = ${documentId}
		`;
	}
	/** Ends every claim an operation whose outcome nobody knows could have made stale. */
	async #settleUnknown(
		sql: TransactionSQL,
		ref: RepositoryRef,
		held: { documentId: string; operation: RefOperation },
	) {
		if (held.operation === "pull-request") return;
		if (held.operation === "create") {
			await sql`DELETE FROM document_refs WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}`;
			await this.#leaveAll(sql, ref);
			return;
		}
		await sql`
			DELETE FROM document_refs
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
				AND document_id = ${held.documentId}
		`;
		await this.#leaveOwn(sql, ref, held.documentId);
	}
	owner(ref: RepositoryRef) {
		return this.run("read who owns a branch", async () => {
			let [row] = await this.sql<OwnerRow[]>`
				SELECT document_id AS "documentId", sha, epoch FROM document_refs
				WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
			`;
			return row && owner(row);
		});
	}
	async take(lease: Lease, hold: RefHold & { now: Date; until: Date }) {
		return Boolean(await this.takeHold(lease, hold));
	}
	takeHold(lease: Lease, hold: RefHold & { now: Date; until: Date }) {
		return this.run("hold a branch for one push", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#hold(sql, hold);
				if (held && held.holder === hold.holder) {
					if (
						held.resolved || new Date(held.until) <= hold.now
						|| held.documentId !== hold.documentId || held.operation !== hold.operation
						|| held.epoch !== hold.epoch
					) return undefined;
					await sql`
						UPDATE document_ref_holds
						SET until = GREATEST(until, ${hold.until}), fencing = ${lease.fencing}
						WHERE repository_id = ${hold.repositoryId} AND ref = ${hold.ref}
					`;
					return { generation: held.generation };
				}
				if (held && new Date(held.until) > hold.now) return undefined;
				if (held && !held.resolved) await this.#settleUnknown(sql, hold, held);
				if (held) await this.#end(sql, hold);
				let [taken] = await sql<{ generation: number | string }[]>`
					INSERT INTO document_ref_holds (
						repository_id, ref, holder, document_id, operation, epoch, until, resolved, fencing
					)
					VALUES (
						${hold.repositoryId}, ${hold.ref}, ${hold.holder}, ${hold.documentId},
						${hold.operation}, ${hold.epoch ?? null}, ${hold.until}, false, ${lease.fencing}
					)
					ON CONFLICT (repository_id, ref) DO NOTHING
					RETURNING generation
				`;
				return taken ? { generation: Number(taken.generation) } : undefined;
			}));
	}
	renew(lease: Lease, hold: RefHold & { now: Date; until: Date; generation?: number }) {
		return this.run("hold a branch longer for one write", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#hold(sql, hold);
				// Judged by the database's own clock too, as the row is locked: a caller's time read
				// before its request waited says nothing.
				let [{ at }] = await sql<{ at: Date }[]>`SELECT clock_timestamp() AS at`;
				let now = Math.max(hold.now.getTime(), new Date(at).getTime());
				if (
					!held || held.holder !== hold.holder || held.resolved
					|| new Date(held.until).getTime() <= now || held.documentId !== hold.documentId
					|| held.operation !== hold.operation || held.epoch !== hold.epoch
					|| (hold.generation !== undefined && held.generation !== hold.generation)
				) return false;
				await sql`
					UPDATE document_ref_holds
					SET until = GREATEST(until, ${hold.until}), fencing = ${lease.fencing}
					WHERE repository_id = ${hold.repositoryId} AND ref = ${hold.ref}
				`;
				return true;
			}));
	}
	release(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch) {
		return this.run("let a branch go after a push", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (await this.#held(sql, input)) await this.#end(sql, input);
			}));
	}
	created(
		lease: Lease,
		input: RepositoryRef & { holder: string; sha: string } & HoldMatch,
	) {
		return this.run("record a branch a document created", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#held(sql, input, ["create"]);
				if (!held) return undefined;
				await this.#end(sql, input);
				let [row] = await sql<OwnerRow[]>`
					INSERT INTO document_refs (repository_id, ref, document_id, sha, epoch, fencing)
					SELECT ${input.repositoryId}, ${input.ref}, id, ${input.sha},
						nextval('document_ref_epochs'), ${lease.fencing}
					FROM channels WHERE id = ${held.documentId}
					ON CONFLICT (repository_id, ref) DO UPDATE SET
						document_id = EXCLUDED.document_id, sha = EXCLUDED.sha, epoch = EXCLUDED.epoch,
						fencing = EXCLUDED.fencing
					RETURNING document_id AS "documentId", sha, epoch
				`;
				if (!row) {
					// GitHub made the branch anew for a document that is gone: nobody's claim on it stands.
					await sql`DELETE FROM document_refs WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}`;
					await this.#leaveAll(sql, input);
					return undefined;
				}
				await this.#leaveOthers(sql, input, held.documentId);
				return owner(row);
			}));
	}
	updated(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string; sha: string } & HoldMatch,
	) {
		return this.run("record a branch a document moved", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#held(sql, input, ["update"]);
				if (!held) return false;
				await this.#end(sql, input);
				if (held.epoch === undefined) return false;
				let moved = await sql`
					UPDATE document_refs SET sha = ${input.sha}, fencing = ${lease.fencing}
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${held.documentId} AND sha = ${input.old} AND epoch = ${held.epoch}
					RETURNING epoch
				`;
				return moved.length > 0;
			}));
	}
	deleted(
		lease: Lease,
		input: RepositoryRef & { holder: string; old: string } & HoldMatch,
	) {
		return this.run("record a branch a document deleted", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#held(sql, input, ["delete"]);
				if (!held) return;
				await this.#end(sql, input);
				if (held.epoch !== undefined) {
					await sql`
						DELETE FROM document_refs
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
							AND document_id = ${held.documentId} AND sha = ${input.old} AND epoch = ${held.epoch}
					`;
				}
				await this.#leaveOwn(sql, input, held.documentId);
			}));
	}
	unknown(lease: Lease, input: RepositoryRef & { holder: string } & HoldMatch) {
		return this.run("settle a push whose answer was lost", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#held(sql, input);
				if (!held) return;
				await this.#settleUnknown(sql, input, held);
				await sql`
					UPDATE document_ref_holds SET resolved = true, fencing = ${lease.fencing}
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
				`;
			}));
	}
	addPullRequestBranch(
		lease: Lease,
		input: RepositoryRef & { holder: string; pullRequest: number },
	) {
		return this.run("record a document's pull-request branch", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#held(sql, input, ["pull-request"]);
				if (!held) return false;
				await this.#end(sql, input);
				let [owns] = await sql<{ epoch: number | string }[]>`
					SELECT epoch FROM document_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${held.documentId}
					FOR SHARE
				`;
				if (!owns || held.epoch === undefined || Number(owns.epoch) !== held.epoch) return false;
				await sql`
					INSERT INTO document_pull_request_branches (
						document_id, repository_id, pull_request, ref, fencing
					)
					VALUES (
						${held.documentId}, ${input.repositoryId}, ${input.pullRequest}, ${input.ref},
						${lease.fencing}
					)
					ON CONFLICT (document_id, repository_id, pull_request) DO UPDATE SET
						ref = EXCLUDED.ref, fencing = EXCLUDED.fencing
				`;
				return true;
			}));
	}
	dropPullRequestBranch(
		lease: Lease,
		input: { documentId: string; repositoryId: string; pullRequest: number },
	) {
		return this.run("forget a document's pull request", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
					DELETE FROM document_pull_request_branches
					WHERE document_id = ${input.documentId} AND repository_id = ${input.repositoryId}
						AND pull_request = ${input.pullRequest}
				`;
			}));
	}
	pullRequestBranch(input: { documentId: string; repositoryId: string; pullRequest: number }) {
		return this.run("read a document's pull-request branch", async () => {
			let [row] = await this.sql<{ ref: string }[]>`
				SELECT ref FROM document_pull_request_branches
				WHERE document_id = ${input.documentId} AND repository_id = ${input.repositoryId}
					AND pull_request = ${input.pullRequest}
			`;
			return row && { ref: row.ref };
		});
	}
	inPullRequestBranches(input: RepositoryRef & { documentId: string }) {
		return this.run("read whether a branch is a document's pull-request branch", async () => {
			let [row] = await this.sql<{ found: boolean }[]>`
				SELECT EXISTS (
					SELECT 1 FROM document_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${input.documentId}
				) OR EXISTS (
					SELECT 1 FROM document_pull_request_branches
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${input.documentId}
				) AS found
			`;
			return !!row?.found;
		});
	}
	hasActiveHold(repositoryId: string, holder: string, now: Date) {
		return this.run("read whether a holder still holds a branch", async () => {
			let [row] = await this.sql<{ found: boolean }[]>`
				SELECT EXISTS (
					SELECT 1 FROM document_ref_holds
					WHERE repository_id = ${repositoryId} AND holder = ${holder}
						AND NOT resolved AND until > ${now}
				) AS found
			`;
			return !!row?.found;
		});
	}
	recordStagingForHold(
		lease: Lease,
		input: GitStagingRef & {
			holdRef: string;
			holder: string;
			documentId: string;
			holdGeneration: number;
			now: Date;
		},
	) {
		return this.run("record a staging ref for an active hold", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let held = await this.#hold(sql, {
					repositoryId: input.repositoryId,
					ref: input.holdRef,
				});
				if (
					!held || held.resolved || new Date(held.until) <= input.now
					|| held.holder !== input.holder || held.documentId !== input.documentId
					|| held.generation !== input.holdGeneration
				) return undefined;
				let [row] = await sql<{ generation: number | string }[]>`
					INSERT INTO git_staging_refs (
						repository_id, ref, repository_owner, repository_name, created_at, fencing
					)
					VALUES (
						${input.repositoryId}, ${input.ref}, ${input.owner}, ${input.name},
						${input.createdAt}, ${lease.fencing}
					)
					ON CONFLICT (repository_id, ref) DO NOTHING
					RETURNING generation
				`;
				return row ? { generation: Number(row.generation) } : undefined;
			}));
	}
	claimStagingSweep(
		lease: Lease,
		input: RepositoryRef & {
			holder?: string;
			now: Date;
			before: Date;
			claim: string;
			claimTtlMs: number;
		},
	): Promise<StagingSweepClaimResult> {
		return this.run("claim a stale staging ref for sweep", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let [row] = await sql<StagedClaimRow[]>`
					SELECT created_at AS "createdAt", generation, sweep_claim AS "sweepClaim",
						sweep_claim_fencing AS "sweepClaimFencing", sweep_claimed_at AS "sweepClaimedAt"
					FROM git_staging_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
					FOR UPDATE
				`;
				if (!row || new Date(row.createdAt) >= input.before) {
					return { status: "gone" } as const;
				}
				if (
					row.sweepClaim !== null && row.sweepClaim !== input.claim
					&& row.sweepClaimFencing !== null && Number(row.sweepClaimFencing) >= lease.fencing
					&& row.sweepClaimedAt !== null
					&& new Date(row.sweepClaimedAt).getTime() + input.claimTtlMs > input.now.getTime()
				) {
					return { status: "claimed" } as const;
				}
				if (input.holder) {
					let [held] = await sql<{ found: boolean }[]>`
						SELECT EXISTS (
							SELECT 1 FROM document_ref_holds
							WHERE repository_id = ${input.repositoryId} AND holder = ${input.holder}
								AND NOT resolved AND until > ${input.now}
						) AS found
					`;
					if (held?.found) return { status: "skip" } as const;
				}
				await sql`
					UPDATE git_staging_refs
					SET fencing = ${lease.fencing}, sweep_claim = ${input.claim},
						sweep_claim_fencing = ${lease.fencing}, sweep_claimed_at = ${input.now}
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
				`;
				return {
					status: "claim",
					generation: Number(row.generation),
					claim: input.claim,
				} as const;
			}));
	}
	confirmStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & { generation: number; claim: string; holder?: string; now: Date },
	) {
		return this.run(
			"confirm a staging sweep claim before remote delete",
			() =>
				this.sql.begin(async sql => {
					await this.fence(sql, lease);
					let [row] = await sql<StagedClaimRow[]>`
					SELECT created_at AS "createdAt", generation, sweep_claim AS "sweepClaim",
						sweep_claim_fencing AS "sweepClaimFencing", sweep_claimed_at AS "sweepClaimedAt"
					FROM git_staging_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
					FOR UPDATE
				`;
					if (
						!row || Number(row.generation) !== input.generation || row.sweepClaim !== input.claim
						|| row.sweepClaimFencing === null || Number(row.sweepClaimFencing) !== lease.fencing
					) return false;
					if (input.holder) {
						let [held] = await sql<{ found: boolean }[]>`
						SELECT EXISTS (
							SELECT 1 FROM document_ref_holds
							WHERE repository_id = ${input.repositoryId} AND holder = ${input.holder}
								AND NOT resolved AND until > ${input.now}
						) AS found
					`;
						if (held?.found) return false;
					}
					return true;
				}),
		);
	}
	releaseStagingSweepClaim(
		lease: Lease,
		input: RepositoryRef & {
			generation: number;
			claim: string;
			backoff?: { now: Date; baseMs: number; maxMs: number };
		},
	) {
		return this.run("release a staging sweep claim", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (input.backoff) {
					let [row] = await sql<{ sweepAttempts: number }[]>`
						SELECT sweep_attempts AS "sweepAttempts"
						FROM git_staging_refs
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
							AND generation = ${input.generation} AND sweep_claim = ${input.claim}
							AND sweep_claim_fencing = ${lease.fencing}
						FOR UPDATE
					`;
					if (!row) return;
					let delay = Math.min(
						input.backoff.maxMs,
						input.backoff.baseMs * 2 ** Math.min(Number(row.sweepAttempts), 10),
					);
					let nextSweepAt = new Date(input.backoff.now.getTime() + delay);
					await sql`
						UPDATE git_staging_refs
						SET sweep_claim = NULL, sweep_claim_fencing = NULL, sweep_claimed_at = NULL,
							sweep_attempts = sweep_attempts + 1, next_sweep_at = ${nextSweepAt}
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
							AND generation = ${input.generation} AND sweep_claim = ${input.claim}
							AND sweep_claim_fencing = ${lease.fencing}
					`;
				} else {
					await sql`
						UPDATE git_staging_refs
						SET sweep_claim = NULL, sweep_claim_fencing = NULL, sweep_claimed_at = NULL
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
							AND generation = ${input.generation} AND sweep_claim = ${input.claim}
							AND sweep_claim_fencing = ${lease.fencing}
					`;
				}
			}));
	}
	staging(lease: Lease, staged: GitStagingRef) {
		return this.run("record a staging ref", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
					INSERT INTO git_staging_refs (
						repository_id, ref, repository_owner, repository_name, created_at, fencing
					)
					VALUES (
						${staged.repositoryId}, ${staged.ref}, ${staged.owner}, ${staged.name},
						${staged.createdAt}, ${lease.fencing}
					)
					ON CONFLICT (repository_id, ref) DO NOTHING
				`;
			}));
	}
	unstaged(lease: Lease, ref: RepositoryRef & { generation?: number; claim?: string }) {
		return this.run("forget a staging ref", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (ref.generation !== undefined && ref.claim !== undefined) {
					await sql`
						DELETE FROM git_staging_refs
						WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
							AND generation = ${ref.generation} AND sweep_claim = ${ref.claim}
							AND sweep_claim_fencing = ${lease.fencing}
					`;
				} else if (ref.generation !== undefined) {
					await sql`
						DELETE FROM git_staging_refs
						WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
							AND generation = ${ref.generation} AND sweep_claim IS NULL
					`;
				} else {
					await sql`
						DELETE FROM git_staging_refs
						WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
					`;
				}
			}));
	}
	stagedBefore(before: Date, limit: number, now?: Date) {
		return this.run("read staging refs left behind", async () => {
			let rows = now === undefined
				? await this.sql<StagedRow[]>`
					SELECT repository_id AS "repositoryId", repository_owner AS owner,
						repository_name AS name, ref, created_at AS "createdAt"
					FROM git_staging_refs WHERE created_at < ${before}
					ORDER BY COALESCE(next_sweep_at, created_at), created_at, ref LIMIT ${limit}
				`
				: await this.sql<StagedRow[]>`
					SELECT repository_id AS "repositoryId", repository_owner AS owner,
						repository_name AS name, ref, created_at AS "createdAt"
					FROM git_staging_refs
					WHERE created_at < ${before}
						AND (next_sweep_at IS NULL OR next_sweep_at <= ${now})
					ORDER BY COALESCE(next_sweep_at, created_at), created_at, ref LIMIT ${limit}
				`;
			return rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }));
		});
	}
}
