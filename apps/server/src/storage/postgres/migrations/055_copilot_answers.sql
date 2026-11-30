-- Copilot's last answer about each GitHub token people use GitHub Copilot with, by a SHA-256 of the
-- token and its Copilot account, never the token: whether Copilot took it, with the account's model
-- list, relied on until expires_at, so a restart asks Copilot again only once it lapses. Additive:
-- an earlier release never reads it.
CREATE TABLE copilot_answers (
	key text PRIMARY KEY CHECK (key ~ '^[0-9a-f]{64}$'),
	access text NOT NULL CHECK (access IN ('access', 'none')),
	models jsonb CHECK (models IS NULL OR jsonb_typeof(models) = 'object'),
	answered_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	fencing bigint NOT NULL CHECK (fencing >= 1)
);
CREATE INDEX copilot_answers_expires_at ON copilot_answers (expires_at);
