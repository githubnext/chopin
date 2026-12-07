-- How a builder lease's build ended, where it ended as its pool image helper found the base too large
-- to check: Chopin leases no builder for that repository, OS, image and commit again, unless a later
-- lease at that commit recorded a base. Additive and nullable, with no backfill: a release from before
-- this one never reads it, and leases that commit again as before.
ALTER TABLE builder_leases ADD COLUMN ended_reason text CHECK (ended_reason IN ('too-large'));
CREATE INDEX builder_leases_commit ON builder_leases (repository_id, os, image, commit_sha, leased_at);
