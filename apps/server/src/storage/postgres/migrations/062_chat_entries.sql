ALTER TABLE channel_state
	ADD COLUMN sidecar_core jsonb,
	ADD COLUMN transcript_revision bigint;
CREATE TABLE chat_entries (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	id text NOT NULL,
	ord integer NOT NULL,
	digest text NOT NULL,
	entry text NOT NULL,
	PRIMARY KEY (channel_id, id),
	CONSTRAINT chat_entries_order UNIQUE (channel_id, ord) DEFERRABLE INITIALLY DEFERRED
);
