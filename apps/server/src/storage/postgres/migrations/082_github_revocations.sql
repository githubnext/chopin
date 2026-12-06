-- The GitHub webhook deliveries of people revoking the GitHub App that Chopin took, by their
-- X-GitHub-Delivery id, which GitHub keeps when it redelivers one. Each is taken once, with the
-- refusal it records (refused) in the same transaction, so a redelivery changes nothing and ends
-- no sign-in that began after taken_at. Kept a week, longer than the 3 days GitHub redelivers
-- within. Additive: an earlier release never reads it.
CREATE TABLE github_revocations (
	delivery text PRIMARY KEY,
	user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	taken_at timestamptz NOT NULL,
	refused boolean NOT NULL
);

CREATE INDEX github_revocations_taken ON github_revocations (taken_at);

-- A person's sealed logins, newest first, read when GitHub reports they revoked the App.
CREATE INDEX web_sessions_user_created ON web_sessions (user_id, created_at DESC);
