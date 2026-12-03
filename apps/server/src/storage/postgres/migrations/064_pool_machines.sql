-- A pool machine belongs to the server: an operator pairs it, every admitted person may use it, and
-- nobody owns it. It has no owner and holds no GitHub authorization of its own.
ALTER TABLE machines
	ADD COLUMN kind text NOT NULL DEFAULT 'user' CHECK (kind IN ('user', 'pool')),
	ALTER COLUMN user_id DROP NOT NULL,
	ADD CONSTRAINT machines_owner CHECK ((kind = 'pool') = (user_id IS NULL)),
	ADD CONSTRAINT machines_pool_credentials CHECK (kind = 'user' OR credential_ciphertext IS NULL);
CREATE INDEX machines_pool ON machines(created_at DESC) WHERE kind = 'pool' AND revoked_at IS NULL;
