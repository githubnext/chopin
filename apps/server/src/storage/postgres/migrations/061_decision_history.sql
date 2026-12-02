ALTER TABLE channel_state
	ADD COLUMN history_digest text,
	ADD COLUMN history_revision bigint;
CREATE TABLE decision_history (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	card_id text NOT NULL,
	card jsonb NOT NULL,
	search text NOT NULL,
	asked_key bigint NOT NULL,
	PRIMARY KEY (channel_id, card_id)
);
CREATE INDEX decision_history_newest ON decision_history (
	channel_id,
	asked_key DESC,
	card_id COLLATE "C" DESC
);
