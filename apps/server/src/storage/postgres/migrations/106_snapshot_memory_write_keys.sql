-- Which memory key version Chopin issued to which runner: a wake that may save memory gets its lease's own
-- version of its document's memory key, one per runner and document, the same on every wake of that lease,
-- for its one sleep checkpoint. A save report's memory image is recorded, and later resumed, only under the
-- version issued to the runner that saved it. A version is issued once and
-- never again, so a version whose key was deleted when its image was resumed is never reused. `image` is the
-- memory file digest of the first image recorded under the version: no other is recorded under it, so its
-- key opens one image. Additive: an earlier release neither reads nor writes it.
CREATE TABLE snapshot_memory_write_keys (
	document text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	version integer NOT NULL CHECK (version > 0),
	machine_id text NOT NULL,
	issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	image text,
	PRIMARY KEY (document, version),
	UNIQUE (document, machine_id)
);
