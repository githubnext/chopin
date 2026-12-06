-- Which memory key version Chopin issued to which runner: a wake that may save memory gets a fresh version
-- of its document's memory key for its lease's one sleep checkpoint, and a save report's memory image is
-- recorded only under the version issued to the runner that reports it. A version is issued once and
-- never again, so a version whose key was deleted when its image was resumed is never reused. Additive:
-- an earlier release neither reads nor writes it.
CREATE TABLE snapshot_memory_write_keys (
	document text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	version integer NOT NULL CHECK (version > 0),
	machine_id text NOT NULL,
	issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	PRIMARY KEY (document, version)
);
