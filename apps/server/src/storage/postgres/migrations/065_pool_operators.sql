-- One-time keys operators mint to pair pool machines, one label each, kept only as digests.
CREATE TABLE pool_pairing_keys (
	id text PRIMARY KEY,
	digest bytea NOT NULL UNIQUE CHECK (octet_length(digest) = 32),
	label text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 100),
	created_by text NOT NULL REFERENCES users(id),
	created_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	used_at timestamptz,
	machine_id text REFERENCES machines(id),
	CHECK (machine_id IS NULL OR used_at IS NOT NULL)
);
CREATE INDEX pool_pairing_keys_unused ON pool_pairing_keys(label) WHERE used_at IS NULL;

-- Tokens that read the pool's status and nothing else, kept only as digests.
CREATE TABLE pool_status_tokens (
	id text PRIMARY KEY,
	digest bytea NOT NULL UNIQUE CHECK (octet_length(digest) = 32),
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
	created_by text NOT NULL REFERENCES users(id),
	created_at timestamptz NOT NULL,
	revoked_at timestamptz
);

-- An operator's caps for one person on machines that aren't theirs, in place of the server's.
CREATE TABLE pool_caps (
	user_id text PRIMARY KEY REFERENCES users(id),
	planners integer NOT NULL CHECK (planners BETWEEN 0 AND 100),
	runs integer NOT NULL CHECK (runs BETWEEN 0 AND 100)
);
