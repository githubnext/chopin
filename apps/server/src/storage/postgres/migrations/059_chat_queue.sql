CREATE TABLE chat_queue (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	thread text NOT NULL DEFAULT '' CHECK (char_length(thread) <= 128),
	entry_id text NOT NULL CHECK (char_length(entry_id) BETWEEN 1 AND 128),
	user_id text NOT NULL,
	handle text NOT NULL,
	session_id text,
	focus jsonb,
	orchestrated jsonb,
	invoked boolean NOT NULL DEFAULT false,
	repository jsonb,
	created_at timestamptz NOT NULL,
	PRIMARY KEY (channel_id, thread, entry_id)
);
