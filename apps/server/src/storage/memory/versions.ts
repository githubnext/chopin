import { missing } from "../errors";
import { recordedAuthors } from "../version-authors";

import type {
	DocumentVersion,
	RecordDocumentVersion,
	StoredDocumentVersion,
	SummarizeDocumentVersion,
	UserRecord,
} from "../model";
import type { DocumentVersionStore } from "../port";

type Row =
	& Omit<StoredDocumentVersion, "authorLogin" | "authorAvatarUrl" | "authors" | "summary">
	& {
		authorIds: string[];
		summary?: { text: string; sourceHash: string };
	};

/** Sessions by the document's revision, newest first, as PostgreSQL orders them. */
function newestFirst(rows: Row[]): Row[] {
	return rows.toSorted((a, b) =>
		b.revision - a.revision || b.updatedAt.getTime() - a.updatedAt.getTime()
		|| (a.id < b.id ? 1 : a.id > b.id ? -1 : 0)
	);
}

export class MemoryDocumentVersionStore implements DocumentVersionStore {
	#versions = new Map<string, Row[]>();
	constructor(
		private options: {
			channelExists: (id: string) => boolean;
			user: (id: string) => UserRecord | undefined;
		},
	) {}
	#public(row: Row): DocumentVersion {
		let { source: _source, summary, authorIds, ...value } = row;
		let author = row.authorId ? this.options.user(row.authorId) : undefined;
		return {
			...value,
			...(summary?.sourceHash === row.sourceHash ? { summary: summary.text } : {}),
			...(author?.login ? { authorLogin: author.login } : {}),
			...(author?.avatarUrl ? { authorAvatarUrl: author.avatarUrl } : {}),
			authors: authorIds.flatMap(id => {
				let user = this.options.user(id);
				return user
					? [{ id, login: user.login, ...(user.avatarUrl ? { avatarUrl: user.avatarUrl } : {}) }]
					: [];
			}),
			startedAt: new Date(row.startedAt),
			updatedAt: new Date(row.updatedAt),
		};
	}
	async record(input: RecordDocumentVersion) {
		if (!this.options.channelExists(input.channelId)) {
			throw missing(`channel ${input.channelId} does not exist`);
		}
		let authors = recordedAuthors(input);
		for (let id of authors) {
			if (!this.options.user(id)) throw missing(`user ${id} does not exist`);
		}
		let rows = this.#versions.get(input.channelId) ?? [];
		let latest = newestFirst(rows)[0];
		if (latest && latest.revision > input.revision) return undefined;
		let now = input.now.getTime();
		let continued = latest
				&& !input.newSession
				&& (latest.authorId === undefined) === (authors.length === 0)
				&& now - latest.updatedAt.getTime() <= input.idleMs
				&& (input.spanMs === undefined || now - latest.startedAt.getTime() < input.spanMs)
			? latest
			: undefined;
		if (latest?.sourceHash === input.sourceHash) {
			let moved: Row = {
				...latest,
				revision: Math.max(latest.revision, input.revision),
				...(continued
					? {
						authorIds: [...new Set([...latest.authorIds, ...authors])],
						updatedAt: new Date(Math.max(latest.updatedAt.getTime(), now)),
					}
					: {}),
			};
			this.#versions.set(input.channelId, rows.map(item => item === latest ? moved : item));
			return undefined;
		}
		let startedAt = input.startedAt && input.startedAt < input.now ? input.startedAt : input.now;
		let row: Row = continued
			? {
				...continued,
				authorIds: [...new Set([...continued.authorIds, ...authors])],
				revision: input.revision,
				source: input.source,
				sourceHash: input.sourceHash,
				updatedAt: new Date(Math.max(continued.updatedAt.getTime(), now)),
			}
			: {
				id: crypto.randomUUID(),
				channelId: input.channelId,
				...(authors[0] ? { authorId: authors[0] } : {}),
				authorIds: authors,
				revision: input.revision,
				source: input.source,
				sourceHash: input.sourceHash,
				startedAt: new Date(startedAt),
				updatedAt: new Date(input.now),
			};
		this.#versions.set(
			input.channelId,
			continued ? rows.map(item => item === continued ? row : item) : [...rows, row],
		);
		return this.#public(row);
	}
	async list(channelId: string, limit: number) {
		return newestFirst(this.#versions.get(channelId) ?? []).slice(0, limit).map(row =>
			this.#public(row)
		);
	}
	async get(channelId: string, id: string) {
		let row = this.#versions.get(channelId)?.find(item => item.id === id);
		return row && { ...this.#public(row), source: row.source };
	}
	async previous(channelId: string, id: string) {
		let rows = newestFirst(this.#versions.get(channelId) ?? []);
		let index = rows.findIndex(item => item.id === id);
		let row = index >= 0 ? rows[index + 1] : undefined;
		return row && { ...this.#public(row), source: row.source };
	}
	async summarize(input: SummarizeDocumentVersion) {
		let rows = this.#versions.get(input.channelId) ?? [];
		let index = rows.findIndex(item => item.id === input.id);
		let row = rows[index];
		if (!row || row.sourceHash !== input.sourceHash) return false;
		rows[index] = { ...row, summary: { text: input.summary, sourceHash: input.sourceHash } };
		return true;
	}
	deleteChannel(channelId: string) {
		this.#versions.delete(channelId);
	}
}
