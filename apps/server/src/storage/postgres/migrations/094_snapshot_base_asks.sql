-- When a Planner last asked for each repository's base, by OS and pool image, and the repository's
-- name then: which bases a push to the repository or the daily pass builds again. Additive: an
-- earlier release never reads this table.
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
