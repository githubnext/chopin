-- An MCP caller's instruction kept in line while a machine starts its document's Planner waits in a
-- table of its own, with what its start reads again of its caller: when the call began on the
-- database's clock, their sign-out generation then, and the OAuth grant it came through. A release
-- from before this one never reads this table, so it finds such an instruction's entry with no row
-- and never starts it, rather than start it without asking about its caller.
CREATE TABLE chat_queue_kept (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	thread text NOT NULL DEFAULT '' CHECK (char_length(thread) <= 128),
	entry_id text NOT NULL CHECK (char_length(entry_id) BETWEEN 1 AND 128),
	user_id text NOT NULL,
	handle text NOT NULL,
	session_id text,
	focus jsonb,
	orchestrated jsonb,
	invoked boolean NOT NULL DEFAULT false,
	caller jsonb NOT NULL,
	repository jsonb,
	created_at timestamptz NOT NULL,
	PRIMARY KEY (channel_id, thread, entry_id)
);
