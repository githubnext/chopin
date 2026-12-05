ALTER TABLE machines ADD COLUMN vm_id uuid CHECK (kind = 'pool' OR vm_id IS NULL);
ALTER TABLE machines ADD COLUMN helper_public_key text CHECK (vm_id IS NOT NULL OR helper_public_key IS NULL);
ALTER TABLE machines DROP CONSTRAINT machines_resource_id_key;
CREATE UNIQUE INDEX machines_live_resource_id ON machines (resource_id)
	WHERE resource_id IS NOT NULL AND revoked_at IS NULL;
ALTER TABLE pool_attestations ADD COLUMN superseded_vm_id uuid;
ALTER TABLE pool_attestations ADD COLUMN windows_fenced boolean NOT NULL DEFAULT false;

CREATE TABLE pool_image_challenges (
	nonce text PRIMARY KEY CHECK (nonce ~ '^[5-9][0-9]{9}$'),
	purpose text NOT NULL CHECK (purpose = 'register-key'),
	machine_id text NOT NULL,
	payload text NOT NULL,
	issued_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	consumed_at timestamptz,
	CHECK (issued_at < expires_at AND expires_at <= issued_at + interval '5 minutes')
);
CREATE INDEX pool_image_challenges_expiry ON pool_image_challenges (expires_at);

CREATE TABLE pool_pair_nonces (
	nonce text PRIMARY KEY CHECK (nonce ~ '^[0-4][0-9]{9}$'),
	expires_at timestamptz NOT NULL
);
CREATE INDEX pool_pair_nonces_expiry ON pool_pair_nonces (expires_at);

CREATE TABLE pool_vm_mappings (
	resource_id text PRIMARY KEY CHECK (resource_id = lower(resource_id)),
	vm_id uuid NOT NULL UNIQUE,
	consumed boolean NOT NULL DEFAULT false
);

CREATE TABLE pool_vm_tombstones (
	vm_id uuid PRIMARY KEY
);
