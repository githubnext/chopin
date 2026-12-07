-- Each document's snapshot data keys, one random key per purpose and version, kept only wrapped
-- under the deployment's wrapping key (`wrapper_id` names it: a Key Vault key version, or a local
-- secret's ID), and bound to its document, purpose and version. Deleting a document deletes its
-- keys, so nothing it saved can be read again. Rotating the wrapping key rewraps a row in place.
-- Additive: an earlier release never reads this table.
CREATE TABLE snapshot_keys (
	document text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	purpose text NOT NULL CHECK (purpose IN ('disk', 'memory')),
	version integer NOT NULL CHECK (version > 0),
	wrapper_id text NOT NULL,
	wrapped bytea NOT NULL,
	PRIMARY KEY (document, purpose, version)
);
CREATE INDEX snapshot_keys_wrapper ON snapshot_keys (wrapper_id);
