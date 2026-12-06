import { recordedAuthors } from "../version-authors";

import type { SQL } from "bun";
import type {
	DocumentVersion,
	DocumentVersionAuthor,
	RecordDocumentVersion,
	StoredDocumentVersion,
	SummarizeDocumentVersion,
} from "../model";
import type { DocumentVersionStore } from "../port";

type VersionRow = {
	id: string;
	channelId: string;
	authorId: string | null;
	authorLogin: string | null;
	authorAvatarUrl: string | null;
	authors: string;
	revision: number;
	sourceHash: string;
	startedAt: Date | string;
	updatedAt: Date | string;
	summary: string | null;
	source?: string;
};

function version(row: VersionRow): DocumentVersion {
	let authors = JSON.parse(row.authors) as Array<{ id: string; login: string; avatarUrl: string }>;
	return {
		id: row.id,
		channelId: row.channelId,
		...(row.authorId ? { authorId: row.authorId } : {}),
		...(row.authorLogin ? { authorLogin: row.authorLogin } : {}),
		...(row.authorAvatarUrl ? { authorAvatarUrl: row.authorAvatarUrl } : {}),
		authors: authors.map(author => ({
			id: author.id,
			login: author.login,
			...(author.avatarUrl ? { avatarUrl: author.avatarUrl } : {}),
		} satisfies DocumentVersionAuthor)),
		revision: Number(row.revision),
		sourceHash: row.sourceHash,
		startedAt: new Date(row.startedAt),
		updatedAt: new Date(row.updatedAt),
		...(row.summary ? { summary: row.summary } : {}),
	};
}

// A summary counts only while it describes the session's current source (summary_hash).

/** Each author of `v` with their login and picture, as JSON; a row from before `author_ids` has one. */
const AUTHORS = `COALESCE((
	SELECT json_agg(
		json_build_object('id', a.id, 'login', a.login, 'avatarUrl', a.avatar_url) ORDER BY o.ord
	)::text
	FROM unnest(CASE WHEN cardinality(v.author_ids) > 0 THEN v.author_ids ELSE ARRAY[v.author_id] END)
		WITH ORDINALITY AS o(id, ord)
	JOIN users a ON a.id = o.id
), '[]')`;

export class PostgresDocumentVersionStore implements DocumentVersionStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
	) {}
	record(input: RecordDocumentVersion) {
		let authors = recordedAuthors(input);
		return this.run("record document version", () =>
			this.sql.begin(async transaction => {
				// Sessions are decided from the latest row, so two recorders for one document take turns.
				await transaction`
					SELECT pg_advisory_xact_lock(hashtext(${`document_versions:${input.channelId}`}))
				`;
				// The latest by the document's revision, which only grows; clocks of two processes may not.
				let [latest] = await transaction<
					{
						id: string;
						authorId: string | null;
						authorIds: string[];
						revision: number;
						sourceHash: string;
						startedAt: Date | string;
						updatedAt: Date | string;
					}[]
				>`
					SELECT id, author_id AS "authorId", author_ids AS "authorIds", revision,
						source_hash AS "sourceHash", started_at AS "startedAt", updated_at AS "updatedAt"
					FROM document_versions
					WHERE channel_id = ${input.channelId}
					ORDER BY revision DESC, updated_at DESC, id DESC
					LIMIT 1
				`;
				// A late record, such as one from a writer that handed the document over, never takes its
				// history back to an earlier document.
				if (latest && Number(latest.revision) > input.revision) return undefined;
				let now = input.now.getTime();
				let continues = latest
					&& !input.newSession
					&& (latest.authorId === null) === (authors.length === 0)
					&& now - new Date(latest.updatedAt).getTime() <= input.idleMs
					&& (input.spanMs === undefined
						|| now - new Date(latest.startedAt).getTime() < input.spanMs);
				let earlier = !latest
					? []
					: latest.authorIds.length > 0
					? latest.authorIds
					: latest.authorId
					? [latest.authorId]
					: [];
				if (latest?.sourceHash === input.sourceHash) {
					// Back to what the newest session holds: nothing new to keep, but its revision moves on,
					// so an earlier record stays refused, and whoever continued it is credited.
					await (continues
						? transaction`
							UPDATE document_versions
							SET revision = GREATEST(revision, ${input.revision}),
								author_ids = ${[...new Set([...earlier, ...authors])]}::text[],
								updated_at = GREATEST(updated_at, ${input.now})
							WHERE id = ${latest.id}
						`
						: transaction`
							UPDATE document_versions SET revision = GREATEST(revision, ${input.revision})
							WHERE id = ${latest.id}
						`);
					return undefined;
				}
				let id = continues ? latest.id : crypto.randomUUID();
				if (continues) {
					await transaction`
						UPDATE document_versions
						SET revision = ${input.revision}, source = ${input.source},
							source_hash = ${input.sourceHash},
							author_ids = ${[...new Set([...earlier, ...authors])]}::text[],
							updated_at = GREATEST(updated_at, ${input.now})
						WHERE id = ${id}
					`;
				} else {
					let startedAt = input.startedAt && input.startedAt < input.now
						? input.startedAt
						: input.now;
					await transaction`
						INSERT INTO document_versions (
							id, channel_id, author_id, author_ids, revision, source, source_hash, started_at,
							updated_at
						) VALUES (
							${id}, ${input.channelId}, ${authors[0] ?? null}, ${authors}::text[],
							${input.revision}, ${input.source}, ${input.sourceHash}, ${startedAt}, ${input.now}
						)
					`;
				}
				let [row] = await transaction<VersionRow[]>`
					SELECT v.id, v.channel_id AS "channelId", v.author_id AS "authorId",
					u.login AS "authorLogin", u.avatar_url AS "authorAvatarUrl", v.revision,
					v.source_hash AS "sourceHash", v.started_at AS "startedAt", v.updated_at AS "updatedAt",
					CASE WHEN v.summary_hash = v.source_hash THEN v.summary END AS summary,
					${transaction.unsafe(AUTHORS)} AS authors
					FROM document_versions v LEFT JOIN users u ON u.id = v.author_id
					WHERE v.id = ${id}
				`;
				return version(row!);
			}));
	}
	list(channelId: string, limit: number) {
		return this.run("list document versions", async () => {
			let rows = await this.sql<VersionRow[]>`
				SELECT v.id, v.channel_id AS "channelId", v.author_id AS "authorId",
					u.login AS "authorLogin", u.avatar_url AS "authorAvatarUrl", v.revision,
					v.source_hash AS "sourceHash", v.started_at AS "startedAt", v.updated_at AS "updatedAt",
					CASE WHEN v.summary_hash = v.source_hash THEN v.summary END AS summary,
					${this.sql.unsafe(AUTHORS)} AS authors
				FROM document_versions v LEFT JOIN users u ON u.id = v.author_id
				WHERE v.channel_id = ${channelId}
				ORDER BY v.revision DESC, v.updated_at DESC, v.id DESC
				LIMIT ${limit}
			`;
			return rows.map(version);
		});
	}
	get(channelId: string, id: string) {
		return this.run("read document version", async () => {
			let [row] = await this.sql<VersionRow[]>`
				SELECT v.id, v.channel_id AS "channelId", v.author_id AS "authorId",
					u.login AS "authorLogin", u.avatar_url AS "authorAvatarUrl", v.revision,
					v.source_hash AS "sourceHash", v.started_at AS "startedAt", v.updated_at AS "updatedAt",
					CASE WHEN v.summary_hash = v.source_hash THEN v.summary END AS summary, v.source,
					${this.sql.unsafe(AUTHORS)} AS authors
				FROM document_versions v LEFT JOIN users u ON u.id = v.author_id
				WHERE v.channel_id = ${channelId} AND v.id = ${id}
			`;
			return row
				? { ...version(row), source: row.source! } satisfies StoredDocumentVersion
				: undefined;
		});
	}
	previous(channelId: string, id: string) {
		return this.run("read previous document version", async () => {
			let [row] = await this.sql<VersionRow[]>`
				SELECT v.id, v.channel_id AS "channelId", v.author_id AS "authorId",
					u.login AS "authorLogin", u.avatar_url AS "authorAvatarUrl", v.revision,
					v.source_hash AS "sourceHash", v.started_at AS "startedAt", v.updated_at AS "updatedAt",
					CASE WHEN v.summary_hash = v.source_hash THEN v.summary END AS summary, v.source,
					${this.sql.unsafe(AUTHORS)} AS authors
				FROM document_versions v
				LEFT JOIN users u ON u.id = v.author_id
				JOIN document_versions anchor ON anchor.id = ${id} AND anchor.channel_id = ${channelId}
				WHERE v.channel_id = ${channelId}
					AND (v.revision, v.updated_at, v.id) < (anchor.revision, anchor.updated_at, anchor.id)
				ORDER BY v.revision DESC, v.updated_at DESC, v.id DESC
				LIMIT 1
			`;
			return row
				? { ...version(row), source: row.source! } satisfies StoredDocumentVersion
				: undefined;
		});
	}
	summarize(input: SummarizeDocumentVersion) {
		return this.run("summarize document version", async () => {
			let rows = await this.sql`
				UPDATE document_versions
				SET summary = ${input.summary}, summary_hash = ${input.sourceHash}
				WHERE channel_id = ${input.channelId} AND id = ${input.id}
					AND source_hash = ${input.sourceHash}
				RETURNING id
			`;
			return rows.length > 0;
		});
	}
}
