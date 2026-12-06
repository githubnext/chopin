-- A browser sign-out keeps a login, without its cookie, while a Planner turn that rests on it runs
-- and saves, then deletes it; each such turn is a row of `login_rests`. A login whose sign-out
-- found nothing resting on it is deleted as before.
--
-- A kept login's credentials move to `held_secret_hash`, `held_ciphertext` and `held_revision`, and
-- the columns an earlier release reads are cleared: an earlier release never restores it, never lets
-- its old cookie in, and deletes it as a login without credentials when it takes the writer lease.
ALTER TABLE web_sessions
	ADD COLUMN signed_out_at timestamptz,
	ADD COLUMN held_secret_hash bytea,
	ADD COLUMN held_ciphertext bytea,
	ADD COLUMN held_revision bigint,
	ADD CONSTRAINT web_sessions_held_credentials CHECK (
		(held_secret_hash IS NULL AND held_ciphertext IS NULL AND held_revision IS NULL)
		OR (
			signed_out_at IS NOT NULL AND secret_hash IS NULL
			AND held_secret_hash IS NOT NULL AND octet_length(held_secret_hash) = 32
			AND held_ciphertext IS NOT NULL AND octet_length(held_ciphertext) > 29
			AND held_revision IS NOT NULL AND held_revision > 0
		)
	);

-- One row per agent session's turn resting on a login: the Planner's own login, or the login of the
-- person whose turn it is. A turn's rest replaces every rest of its agent session's earlier turns.
CREATE TABLE login_rests (
	session_id text NOT NULL REFERENCES web_sessions(id) ON DELETE CASCADE,
	work text NOT NULL,
	turn_session text NOT NULL,
	turn text NOT NULL,
	-- The AI launch the session held as the turn started, where it held one.
	launch_id text,
	-- New at each write of the rest, so removing one read earlier never removes a newer one.
	rest_id text NOT NULL,
	rested_at timestamptz NOT NULL,
	PRIMARY KEY (session_id, work, turn_session)
);

CREATE INDEX login_rests_turn_session ON login_rests (turn_session);

-- When each person was last signed out everywhere: every launch of theirs that started at or before
-- it is refused, after a restart and after they sign in again.
CREATE TABLE signed_out_everywhere (
	user_id text PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
	signed_out_at timestamptz NOT NULL
);

-- When each Planner credential and AI launch was handed out, to compare with that time. A row from
-- before this migration has none, and counts as handed out before any such time.
ALTER TABLE planner_credentials ADD COLUMN created_at timestamptz;
ALTER TABLE ai_placeholders ADD COLUMN created_at timestamptz;

-- When each investigation's latest attempt was asked for (Run), which the same time is compared
-- with; one asked for before this migration counts from when its card was made.
ALTER TABLE experiments ADD COLUMN attempt_at timestamptz;
