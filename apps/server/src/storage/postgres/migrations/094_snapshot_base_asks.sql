-- When a Planner last asked for each repository's base, by OS and pool image, and the repository's
-- name then: which bases a push to the repository or the daily pass builds again. Additive: an
-- earlier release never reads these tables.
CREATE TABLE snapshot_base_asks (
	repository_id text NOT NULL,
	os text NOT NULL CHECK (os IN ('linux', 'windows')),
	image text NOT NULL,
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	asked_at timestamptz NOT NULL,
	PRIMARY KEY (repository_id, os, image)
);
CREATE INDEX snapshot_base_asks_asked_at ON snapshot_base_asks (asked_at);

-- Pushes that changed what a repository's bases are made from, as the GitHub App's webhook
-- delivered them to any process, by the commits they moved the default branch from and to (from
-- the signed body): each is kept once, and the writer takes each once to build from.
CREATE TABLE snapshot_base_pushes (
	repository_id text NOT NULL,
	push text NOT NULL CHECK (push ~ '^[0-9a-f]{40}\.\.[0-9a-f]{40}$'),
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	received_at timestamptz NOT NULL,
	taken_at timestamptz,
	PRIMARY KEY (repository_id, push)
);
CREATE INDEX snapshot_base_pushes_untaken ON snapshot_base_pushes (received_at) WHERE taken_at IS NULL;
