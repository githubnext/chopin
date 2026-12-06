-- A collection of the snapshot store under way: one document's prefix (`scope` is the document's id)
-- or a repository's bases (`scope` is `bases:` and the repository's id). Its `epoch` comes from the
-- sequence, never a clock. While a row of a scope is here, nothing writes that scope: no wake hands
-- out a credential for the document, records a generation of it, or pins a base of the repository,
-- and no builder of the repository is leased or records its base. `plan` is the blobs it deletes,
-- each with the ETag it was listed with, written before the first delete; a row with a plan goes
-- only once every blob in it is gone, whichever server process finishes it. Additive: an earlier
-- release never reads these tables.
CREATE SEQUENCE snapshot_collection_epochs;
CREATE TABLE snapshot_collections (
	scope text PRIMARY KEY,
	repository_id text NOT NULL,
	epoch bigint NOT NULL UNIQUE,
	plan jsonb
);

-- What a document's prefix in the snapshot store held when its last collection listed it, after
-- that collection's deletes, the epoch of that collection, and when the database's clock says it was
-- measured: for operators to see what Planners' saved files cost. The time is shown, never judged.
CREATE TABLE snapshot_storage (
	document text PRIMARY KEY,
	repository_id text NOT NULL,
	bytes bigint NOT NULL CHECK (bytes >= 0),
	objects integer NOT NULL CHECK (objects >= 0),
	epoch bigint NOT NULL,
	measured_at timestamptz NOT NULL
);
