-- The Azure virtual machine a pool machine is, where it paired with that VM's attestation.
ALTER TABLE machines
	ADD COLUMN resource_id text UNIQUE CHECK (
		resource_id IS NULL OR (kind = 'pool' AND resource_id = lower(resource_id))
	);

-- Each Azure VM that paired as a pool machine by its attestation, or that the pool's scaler fenced
-- before deleting it unpaired. A VM with a row here never pairs so again: its row is written in
-- the same transaction as its machine, so of two pairings, or a pairing and a fence, one wins.
CREATE TABLE pool_attestations (
	resource_id text PRIMARY KEY CHECK (resource_id = lower(resource_id)),
	machine_id text UNIQUE REFERENCES machines(id),
	paired_at timestamptz,
	fenced_at timestamptz,
	CHECK ((machine_id IS NULL) = (paired_at IS NULL)),
	CHECK (machine_id IS NOT NULL OR fenced_at IS NOT NULL)
);

-- Tokens the pool's scaler holds: they read the pool's demand, drain, undrain and retire pool
-- machines, and fence VMs that never paired, and nothing else; kept only as digests.
CREATE TABLE pool_scaler_tokens (
	id text PRIMARY KEY,
	digest bytea NOT NULL UNIQUE CHECK (octet_length(digest) = 32),
	name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 100),
	created_by text NOT NULL REFERENCES users(id),
	created_at timestamptz NOT NULL,
	revoked_at timestamptz
);
