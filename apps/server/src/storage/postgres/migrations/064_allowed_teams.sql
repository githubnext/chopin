-- The team each GITHUB_ALLOWED_TEAMS entry (`org/team-slug`, in lowercase) was bound to the first
-- time Chopin used it, by GitHub's ids for the team and its organization. A slug is free again once
-- its team is renamed or deleted, so a team made later with the same slug never takes the entry
-- over, even across restarts. Additive: an earlier release never reads it.
CREATE TABLE allowed_teams (
	entry text PRIMARY KEY CHECK (entry ~ '^[a-z0-9-]+/[a-z0-9_-]+$'),
	organization_id bigint NOT NULL CHECK (organization_id > 0),
	team_id bigint NOT NULL CHECK (team_id > 0),
	bound_at timestamptz NOT NULL,
	fencing bigint NOT NULL CHECK (fencing >= 1)
);
