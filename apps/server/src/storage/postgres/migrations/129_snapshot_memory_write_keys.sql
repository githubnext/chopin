-- Which memory key version Chopin issued to which runner: a wake that may save memory gets its lease's own
-- version of its document's memory key, one per runner and document, the same on every wake of that lease,
-- for its one sleep checkpoint. A save report's memory image is recorded, and later resumed, only under the
-- version issued to the runner that saved it. A version is issued once and
-- never again, so a version whose key was deleted when its image was resumed is never reused. `image` is the
-- memory file digest of the first image recorded under the version: no other is recorded under it, so its
-- key opens one image. `memory_snapshot_id` names, issued with the key, the one place in the document's snapshot
-- storage (`memory/<id>/`) the runner's sleep image is written to and restored from; the row stays after its key
-- is deleted, so every place ever issued is known to the collection that drops images no wake can resume.
-- `memory_key_id` is the key's ID as the engine derives and reports it (8 bytes of HKDF-SHA256 over the key):
-- a save report's image is recorded only under the ID of the key issued with its version. It reveals nothing
-- of the key.
-- Additive: an earlier release neither reads nor writes it.
CREATE TABLE snapshot_memory_write_keys (
	document text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	version integer NOT NULL CHECK (version > 0),
	machine_id text NOT NULL,
	issued_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	image text,
	memory_snapshot_id text NOT NULL UNIQUE CHECK (memory_snapshot_id ~ '^mem-[0-9a-f]{32}$'),
	memory_key_id text NOT NULL CHECK (memory_key_id ~ '^[0-9a-f]{16}$'),
	PRIMARY KEY (document, version),
	UNIQUE (document, machine_id)
);

-- Expand-only addition to snapshot_memory (128_snapshot_memory stays immutable after merge):
-- nullable so rows written before this migration remain valid; reads fail closed when NULL.
ALTER TABLE snapshot_memory ADD COLUMN config_bytes bigint CHECK (config_bytes > 0);
