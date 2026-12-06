-- The deployment's ID, minted once at random and never again: a repository's base key is bound to
-- it, so a wrapped base key from another deployment doesn't open here even under a shared wrapping
-- key. It lives in the database, so restoring the database restores it.
CREATE TABLE snapshot_deployment (
	singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
	id text NOT NULL
);
-- Each repository's snapshot base key, one random key per version, kept only wrapped under the
-- deployment's wrapping key (`wrapper_id` names it), and bound to the deployment, the repository's
-- immutable ID and the version. A repository's builder writes its bases under it, and its Planners
-- read them. Rotating the wrapping key rewraps a row in place.
-- Additive: an earlier release never reads these tables.
CREATE TABLE snapshot_base_keys (
	repository_id text NOT NULL,
	version integer NOT NULL CHECK (version > 0),
	wrapper_id text NOT NULL,
	wrapped bytea NOT NULL,
	PRIMARY KEY (repository_id, version)
);
CREATE INDEX snapshot_base_keys_wrapper ON snapshot_base_keys (wrapper_id);
