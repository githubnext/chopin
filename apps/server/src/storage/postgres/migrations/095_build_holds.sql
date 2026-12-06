-- A Build plan press kept until its document's Planner runs: one per document, live until it ends
-- (ended_at): built once its build is queued, or without a build (ended says why). The ended row
-- stays until the next press replaces it, whose seq is one more.
-- after_build names the document's last build when it was pressed: any later build is its build.
-- Additive: an earlier release never reads it.
CREATE TABLE build_holds (
	channel_id text PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
	id text NOT NULL CHECK (char_length(id) BETWEEN 1 AND 128),
	seq integer NOT NULL DEFAULT 1 CHECK (seq >= 1),
	user_id text NOT NULL,
	handle text NOT NULL,
	repository jsonb NOT NULL,
	plan_revision integer NOT NULL CHECK (plan_revision >= 0),
	after_build text,
	created_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	ended_at timestamptz,
	ended text,
	CHECK (ended IS NULL OR ended_at IS NOT NULL)
);
