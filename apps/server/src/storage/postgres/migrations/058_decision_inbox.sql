ALTER TABLE channel_state
	ADD COLUMN open_cards jsonb NOT NULL DEFAULT '[]'::jsonb,
	ADD COLUMN open_cards_revision bigint;
CREATE TABLE decision_seen (
	user_id text NOT NULL REFERENCES users(id) ON DELETE CASCADE,
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	card_id text NOT NULL CHECK (char_length(card_id) BETWEEN 1 AND 128),
	generation integer NOT NULL CHECK (generation >= 1),
	seen_at timestamptz NOT NULL,
	PRIMARY KEY (user_id, channel_id, card_id)
);
CREATE INDEX decision_seen_channel ON decision_seen(channel_id);
