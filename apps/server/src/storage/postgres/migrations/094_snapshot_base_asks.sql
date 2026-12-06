-- When a Planner last asked for each repository's base, by OS and pool image, and the repository's
-- name then: which bases a push to the repository or the daily pass builds again. Additive: an
-- earlier release never reads these tables. The time is the database's; of two asks, the one with
-- the later `seq` is the newer, whatever time each process's clock read.
CREATE SEQUENCE snapshot_base_asks_seq;
CREATE TABLE snapshot_base_asks (
	repository_id text NOT NULL,
	os text NOT NULL CHECK (os IN ('linux', 'windows')),
	image text NOT NULL,
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	asked_at timestamptz NOT NULL,
	seq bigint NOT NULL DEFAULT nextval('snapshot_base_asks_seq'),
	PRIMARY KEY (repository_id, os, image)
);
CREATE INDEX snapshot_base_asks_asked_at ON snapshot_base_asks (asked_at);

-- Pushes that changed what a repository's bases are made from, as the GitHub App's webhook
-- delivered them to any process, by the commits they moved the default branch from and to and the
-- time GitHub gives the push (from the signed body): each is kept once, at the database's time, and
-- the writer takes each once to build from.
CREATE TABLE snapshot_base_pushes (
	repository_id text NOT NULL,
	push text NOT NULL CHECK (push ~ '^[0-9a-f]{40}\.\.[0-9a-f]{40}@[0-9]{1,15}$'),
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	received_at timestamptz NOT NULL,
	taken_at timestamptz,
	PRIMARY KEY (repository_id, push)
);
CREATE INDEX snapshot_base_pushes_untaken ON snapshot_base_pushes (received_at) WHERE taken_at IS NULL;

-- The bases a taken push asks the writer to build again, one row per repository, OS and image, with
-- a revision each take moves on (`revision`, from the sequence, so no two takes share one). A row
-- stays until a build that read the repository at that revision ends (`fulfilBase`), so a writer
-- that stops first leaves it for the next.
CREATE SEQUENCE snapshot_base_wanted_revision;
CREATE TABLE snapshot_base_wanted (
	repository_id text NOT NULL,
	os text NOT NULL CHECK (os IN ('linux', 'windows')),
	image text NOT NULL,
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	revision bigint NOT NULL,
	wanted_at timestamptz NOT NULL,
	PRIMARY KEY (repository_id, os, image)
);

-- When each builder lease was written, by the store's own clock, which spaces the builds pushes ask
-- for whichever process's clock wrote `leased_at`.
ALTER TABLE builder_leases ADD COLUMN started_at timestamptz NOT NULL DEFAULT now();

-- The wanted revision a builder lease's build is for (`snapshot_base_wanted.revision`), if a push
-- asked for it: a writer that reads the lease back knows which revision ends with it.
ALTER TABLE builder_leases ADD COLUMN wanted_revision bigint;
