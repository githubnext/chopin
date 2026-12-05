-- A pool machine leased as a builder runs one base build of a repository, for one OS and one pool
-- image, and no document's work. Its machines.runner_key is 'builder:<lease id>', set in the same
-- transaction as its row here, so it is never leased again, as a runner or a builder; a machine has
-- one builder lease ever, and a base id belongs to one lease. Additive: an earlier release never
-- reads these tables.
CREATE TABLE builder_leases (
	id uuid PRIMARY KEY,
	machine_id text NOT NULL UNIQUE REFERENCES machines (id),
	base_id uuid NOT NULL UNIQUE,
	repository_id text NOT NULL,
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}$'),
	os text NOT NULL CHECK (os IN ('linux', 'windows')),
	image text NOT NULL,
	key_id text NOT NULL,
	leased_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL CHECK (expires_at > leased_at)
);

-- A repository's base, recorded once for its builder lease from the builder's signed report. Rows
-- are never changed or deleted; `seq` is the order they were recorded in, which picks the current
-- base of a repository, OS and image.
CREATE TABLE snapshot_bases (
	id uuid PRIMARY KEY REFERENCES builder_leases (base_id),
	builder_lease_id uuid NOT NULL UNIQUE REFERENCES builder_leases (id),
	seq bigserial NOT NULL UNIQUE,
	repository_id text NOT NULL,
	os text NOT NULL CHECK (os IN ('linux', 'windows')),
	image text NOT NULL,
	kind text NOT NULL CHECK (kind IN ('blueprint', 'clone-only')),
	digest text NOT NULL,
	content_id text NOT NULL CHECK (content_id ~ '^base-[0-9a-f]{32}$'),
	raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
	compact_sha256 text NOT NULL CHECK (compact_sha256 ~ '^[0-9a-f]{64}$'),
	machine_id text NOT NULL REFERENCES machines (id),
	key_id text NOT NULL,
	recorded_at timestamptz NOT NULL
);
CREATE INDEX snapshot_bases_current ON snapshot_bases (repository_id, os, image, kind, seq);
