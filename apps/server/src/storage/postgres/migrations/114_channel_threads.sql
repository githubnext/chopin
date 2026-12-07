ALTER TABLE channel_state
	ADD COLUMN threads_revision bigint,
	ADD COLUMN plan_revision bigint,
	ADD COLUMN document_seq bigint;
CREATE TABLE channel_threads (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	id text NOT NULL,
	ord integer NOT NULL,
	digest text NOT NULL,
	record text NOT NULL,
	PRIMARY KEY (channel_id, id)
);
