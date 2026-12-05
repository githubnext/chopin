import type { SQL, TransactionSQL } from "bun";
import type { DocumentRefOwner, GitStagingRef, Lease } from "../model";
import type { DocumentRefStore, RepositoryRef } from "../port";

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

export class PostgresDocumentRefStore implements DocumentRefStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}
	/** Whether `holder` has `ref`; if so, lets it go. Holds the lock row until the transaction ends. */
	async #letGo(sql: TransactionSQL, ref: RepositoryRef & { holder: string }) {
		let gone = await sql`
			DELETE FROM document_ref_locks
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref} AND holder = ${ref.holder}
			RETURNING holder
		`;
		return gone.length > 0;
	}
	/** Ends every pull-request branch row for `ref` that `keep` doesn't name the document of. */
	async #leave(sql: TransactionSQL, ref: RepositoryRef, keep: string | undefined) {
		if (keep === undefined) {
			await sql`
				DELETE FROM document_pull_request_branches
				WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
			`;
			return;
		}
		await sql`
			DELETE FROM document_pull_request_branches
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref} AND document_id <> ${keep}
		`;
	}
	async #leaveOwn(sql: TransactionSQL, ref: RepositoryRef, documentId: string) {
		await sql`
			DELETE FROM document_pull_request_branches
			WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref} AND document_id = ${documentId}
		`;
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
	take(lease: Lease, input: RepositoryRef & { holder: string; now: Date; until: Date }) {
		return this.run("take a branch for a push", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let taken = await sql`
					INSERT INTO document_ref_locks (repository_id, ref, holder, until, fencing)
					VALUES (${input.repositoryId}, ${input.ref}, ${input.holder}, ${input.until}, ${lease.fencing})
					ON CONFLICT (repository_id, ref) DO UPDATE SET
						holder = EXCLUDED.holder, until = EXCLUDED.until, fencing = EXCLUDED.fencing
					WHERE document_ref_locks.holder = EXCLUDED.holder
						OR document_ref_locks.until <= ${input.now}
					RETURNING holder
				`;
				return taken.length > 0;
			}));
	}
	release(lease: Lease, input: RepositoryRef & { holder: string }) {
		return this.run("let a branch go after a push", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await this.#letGo(sql, input);
			}));
	}
	created(
		lease: Lease,
		input: RepositoryRef & { holder: string; documentId: string; sha: string },
	) {
		return this.run("record a branch a document created", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (!(await this.#letGo(sql, input))) return undefined;
				let [row] = await sql<OwnerRow[]>`
					INSERT INTO document_refs (repository_id, ref, document_id, sha, epoch, fencing)
					VALUES (
						${input.repositoryId}, ${input.ref}, ${input.documentId}, ${input.sha},
						nextval('document_ref_epochs'), ${lease.fencing}
					)
					ON CONFLICT (repository_id, ref) DO UPDATE SET
						document_id = EXCLUDED.document_id, sha = EXCLUDED.sha, epoch = EXCLUDED.epoch,
						fencing = EXCLUDED.fencing
					RETURNING document_id AS "documentId", sha, epoch
				`;
				await this.#leave(sql, input, input.documentId);
				return owner(row!);
			}));
	}
	updated(
		lease: Lease,
		input: RepositoryRef & {
			holder: string;
			documentId: string;
			old: string;
			sha: string;
			epoch: number;
		},
	) {
		return this.run("record a branch a document moved", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (!(await this.#letGo(sql, input))) return false;
				let moved = await sql`
					UPDATE document_refs SET sha = ${input.sha}, fencing = ${lease.fencing}
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${input.documentId} AND sha = ${input.old} AND epoch = ${input.epoch}
					RETURNING epoch
				`;
				return moved.length > 0;
			}));
	}
	deleted(
		lease: Lease,
		input: RepositoryRef & { holder: string; documentId: string; old: string; epoch: number },
	) {
		return this.run("record a branch a document deleted", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				if (!(await this.#letGo(sql, input))) return;
				await sql`
					DELETE FROM document_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${input.documentId} AND sha = ${input.old} AND epoch = ${input.epoch}
				`;
				await this.#leaveOwn(sql, input, input.documentId);
			}));
	}
	unknown(
		lease: Lease,
		input: RepositoryRef & {
			documentId: string;
			command: "create" | "update" | "delete";
			epoch?: number;
		},
	) {
		return this.run(
			"forget a branch whose push went unanswered",
			() =>
				this.sql.begin(async sql => {
					await this.fence(sql, lease);
					if (input.command === "create") {
						await sql`
						DELETE FROM document_refs
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
					`;
						await this.#leave(sql, input, undefined);
						return;
					}
					if (input.epoch !== undefined) {
						await sql`
						DELETE FROM document_refs
						WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
							AND document_id = ${input.documentId} AND epoch = ${input.epoch}
					`;
					}
					if (input.command === "delete") await this.#leaveOwn(sql, input, input.documentId);
				}),
		);
	}
	addPullRequestBranch(
		lease: Lease,
		input: RepositoryRef & { documentId: string; pullRequest: number; epoch?: number },
	) {
		return this.run("record a document's pull-request branch", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let [held] = await sql<{ epoch: number | string }[]>`
					SELECT epoch FROM document_refs
					WHERE repository_id = ${input.repositoryId} AND ref = ${input.ref}
						AND document_id = ${input.documentId}
					FOR SHARE
				`;
				if (!held || (input.epoch !== undefined && Number(held.epoch) !== input.epoch)) {
					return false;
				}
				await sql`
					INSERT INTO document_pull_request_branches (
						document_id, repository_id, pull_request, ref, fencing
					)
					VALUES (
						${input.documentId}, ${input.repositoryId}, ${input.pullRequest}, ${input.ref},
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
	unstaged(lease: Lease, ref: RepositoryRef) {
		return this.run("forget a staging ref", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
					DELETE FROM git_staging_refs
					WHERE repository_id = ${ref.repositoryId} AND ref = ${ref.ref}
				`;
			}));
	}
	stagedBefore(before: Date, limit: number) {
		return this.run("read staging refs left behind", async () => {
			let rows = await this.sql<StagedRow[]>`
				SELECT repository_id AS "repositoryId", repository_owner AS owner,
					repository_name AS name, ref, created_at AS "createdAt"
				FROM git_staging_refs WHERE created_at < ${before}
				ORDER BY created_at, ref LIMIT ${limit}
			`;
			return rows.map(row => ({ ...row, createdAt: new Date(row.createdAt) }));
		});
	}
}
