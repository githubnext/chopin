ALTER TABLE machines ADD COLUMN snapshot_signer_revoked_at timestamptz;
ALTER TABLE machines ADD COLUMN snapshot_mode_chain text;
ALTER TABLE machines ADD COLUMN snapshot_mode text CHECK (snapshot_mode IN ('image', 'legacy'));

CREATE TABLE snapshot_state (
	document text PRIMARY KEY REFERENCES channels(id) ON DELETE CASCADE,
	state jsonb NOT NULL
);
CREATE INDEX snapshot_pending_notices ON snapshot_state (document) WHERE state ? 'notices';

CREATE TABLE snapshot_generations (
	document text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	chain text NOT NULL,
	generation bigint NOT NULL CHECK (generation > 0),
	base_id text NOT NULL,
	digest text NOT NULL,
	turn_id text NOT NULL,
	signer_key_id text NOT NULL,
	signer_machine_id text NOT NULL REFERENCES machines(id),
	attestation_fingerprint text NOT NULL,
	snapshot_id text NOT NULL,
	manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
	aliased_from bigint,
	recorded_at timestamptz NOT NULL,
	PRIMARY KEY (document, chain, generation)
);
