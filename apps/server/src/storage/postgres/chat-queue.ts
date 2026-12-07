import type { SQL, TransactionSQL } from "bun";
import type { ChatQueueRow, JsonValue, Lease } from "../model";
import type { ChatQueueStore } from "../port";

type Row = {
	channelId: string;
	thread: string;
	entryId: string;
	userId: string;
	handle: string;
	sessionId: string | null;
	focus: JsonValue | null;
	orchestrated: JsonValue | null;
	invoked: boolean;
	caller: JsonValue | null;
	repository: JsonValue | null;
	createdAt: Date | string;
};

function parsed<T>(value: JsonValue | null): T | undefined {
	if (value === null) return undefined;
	return (typeof value === "string" ? JSON.parse(value) : value) as T;
}

function row(value: Row): ChatQueueRow {
	let focus = parsed<ChatQueueRow["focus"]>(value.focus);
	let orchestrated = parsed<ChatQueueRow["orchestrated"]>(value.orchestrated);
	let repository = parsed<ChatQueueRow["repository"]>(value.repository);
	let caller = parsed<ChatQueueRow["caller"]>(value.caller);
	return {
		channelId: value.channelId,
		thread: value.thread,
		entryId: value.entryId,
		userId: value.userId,
		handle: value.handle,
		...(value.sessionId !== null ? { sessionId: value.sessionId } : {}),
		...(focus ? { focus } : {}),
		...(orchestrated ? { orchestrated } : {}),
		...(value.invoked ? { invoked: true } : {}),
		...(caller ? { caller } : {}),
		...(repository ? { repository } : {}),
		createdAt: new Date(value.createdAt),
	};
}

/** Read all waiting Chat queue rows for one channel inside a query or transaction. */
export async function readChatQueue(
	sql: SQL | TransactionSQL,
	channelId: string,
): Promise<ChatQueueRow[]> {
	let rows = await sql<Row[]>`
		SELECT * FROM (
			SELECT channel_id AS "channelId", thread, entry_id AS "entryId", user_id AS "userId",
				handle, session_id AS "sessionId", focus, orchestrated, invoked, NULL::jsonb AS caller,
				repository, created_at AS "createdAt"
			FROM chat_queue
			WHERE channel_id = ${channelId}
			UNION ALL
			SELECT channel_id, thread, entry_id, user_id, handle, session_id, focus, orchestrated,
				invoked, caller, repository, created_at
			FROM chat_queue_kept
			WHERE channel_id = ${channelId}
		) AS waiting
		ORDER BY "createdAt", "entryId"
	`;
	return rows.map(row);
}

export class PostgresChatQueueStore implements ChatQueueStore {
	constructor(
		private sql: SQL,
		private run: <T>(action: string, execute: () => Promise<T>) => Promise<T>,
		private fence: (sql: TransactionSQL, lease: Lease) => Promise<void>,
	) {}

	/**
	 * Saves `input`. A kept MCP instruction's row (`caller`) goes in `chat_queue_kept`, which no
	 * release from before it reads, so such a release never starts it unasked; every other row in
	 * `chat_queue`. Either way the row is in one table alone.
	 */
	put(lease: Lease, input: ChatQueueRow) {
		return this.run("save a message waiting in line", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				let key = [input.channelId, input.thread, input.entryId] as const;
				if (input.caller) {
					await sql`
					DELETE FROM chat_queue WHERE channel_id = ${key[0]} AND thread = ${
						key[1]
					} AND entry_id = ${key[2]}
				`;
					await sql`
					INSERT INTO chat_queue_kept
						(channel_id, thread, entry_id, user_id, handle, session_id, focus, orchestrated, invoked,
							caller, repository, created_at)
					VALUES (
						${input.channelId}, ${input.thread}, ${input.entryId}, ${input.userId}, ${input.handle},
						${input.sessionId ?? null},
						${input.focus ? JSON.stringify(input.focus) : null}::jsonb,
						${input.orchestrated ? JSON.stringify(input.orchestrated) : null}::jsonb,
						${!!input.invoked},
						${JSON.stringify(input.caller)}::jsonb,
						${input.repository ? JSON.stringify(input.repository) : null}::jsonb,
						${input.createdAt}
					)
					ON CONFLICT (channel_id, thread, entry_id) DO UPDATE SET
						user_id = excluded.user_id, handle = excluded.handle, session_id = excluded.session_id,
						focus = excluded.focus, orchestrated = excluded.orchestrated, invoked = excluded.invoked,
						caller = excluded.caller, repository = excluded.repository
				`;
					return;
				}
				await sql`
				DELETE FROM chat_queue_kept
				WHERE channel_id = ${key[0]} AND thread = ${key[1]} AND entry_id = ${key[2]}
			`;
				await sql`
				INSERT INTO chat_queue
					(channel_id, thread, entry_id, user_id, handle, session_id, focus, orchestrated, invoked,
						repository, created_at)
				VALUES (
					${input.channelId}, ${input.thread}, ${input.entryId}, ${input.userId}, ${input.handle},
					${input.sessionId ?? null},
					${input.focus ? JSON.stringify(input.focus) : null}::jsonb,
					${input.orchestrated ? JSON.stringify(input.orchestrated) : null}::jsonb,
					${!!input.invoked},
					${input.repository ? JSON.stringify(input.repository) : null}::jsonb,
					${input.createdAt}
				)
				ON CONFLICT (channel_id, thread, entry_id) DO UPDATE SET
					user_id = excluded.user_id, handle = excluded.handle, session_id = excluded.session_id,
					focus = excluded.focus, orchestrated = excluded.orchestrated, invoked = excluded.invoked,
					repository = excluded.repository
			`;
			}));
	}

	delete(lease: Lease, channelId: string, thread: string, entryId: string) {
		return this.run("let a message waiting in line go", () =>
			this.sql.begin(async sql => {
				await this.fence(sql, lease);
				await sql`
				DELETE FROM chat_queue
				WHERE channel_id = ${channelId} AND thread = ${thread} AND entry_id = ${entryId}
			`;
				await sql`
				DELETE FROM chat_queue_kept
				WHERE channel_id = ${channelId} AND thread = ${thread} AND entry_id = ${entryId}
			`;
			}));
	}

	list(channelId: string) {
		return this.run("read the messages waiting in line", () => readChatQueue(this.sql, channelId));
	}

	channels() {
		return this.run("find the documents with messages waiting in line", async () => {
			let rows = await this.sql<{ channelId: string }[]>`
				SELECT DISTINCT waiting.channel_id AS "channelId"
				FROM (
					SELECT channel_id FROM chat_queue
					UNION
					SELECT channel_id FROM chat_queue_kept
				) AS waiting
				JOIN channels ON channels.id = waiting.channel_id
				WHERE channels.archived_at IS NULL AND channels.parent_channel_id IS NULL
				ORDER BY waiting.channel_id
			`;
			return rows.map(value => value.channelId);
		});
	}
}
