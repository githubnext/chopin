-- Each copy of a fork's saved point made for a deployment whose saved files are sealed: a single-use
-- copier machine reads the source's saved point under the source's key and saves it as the fork's
-- first generation under the fork's own. At most one is open per fork, and a machine copies once.
-- Additive: an earlier release never reads this table.
CREATE TABLE fork_copies (
	id uuid PRIMARY KEY,
	destination text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	machine_id text NOT NULL UNIQUE REFERENCES machines(id),
	leased_at timestamptz NOT NULL DEFAULT statement_timestamp(),
	expires_at timestamptz NOT NULL,
	outcome text CHECK (outcome IN ('recorded', 'failed', 'expired')),
	ended_at timestamptz
);
CREATE UNIQUE INDEX fork_copies_open ON fork_copies (destination) WHERE outcome IS NULL;
