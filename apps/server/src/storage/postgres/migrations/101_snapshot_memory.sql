-- The memory image a generation was saved with, as Chopin recorded it from the signed checkpoint: what a
-- wake checks before it resumes the Planner's processes from it instead of booting the generation's
-- disk. A row exists only for a generation saved with memory, in its own document's chain; a rollback's
-- new generation gets a copy of the row of the generation it restores. Digests stay here, in the
-- database, never next to the objects. Additive: an earlier release neither reads nor writes it, and a
-- generation without a row boots its disk.
CREATE TABLE snapshot_memory (
	document text NOT NULL,
	chain text NOT NULL,
	generation bigint NOT NULL,
	memory_digest text NOT NULL CHECK (memory_digest ~ '^[0-9a-f]{64}$'),
	memory_bytes bigint NOT NULL CHECK (memory_bytes > 0),
	state_digest text NOT NULL CHECK (state_digest ~ '^[0-9a-f]{64}$'),
	state_bytes bigint NOT NULL CHECK (state_bytes > 0),
	config_digest text NOT NULL CHECK (config_digest ~ '^[0-9a-f]{64}$'),
	parent_generation bigint,
	-- The document and terminal flag the helper's signed checkpoint carried, copied as signed.
	attested_document text NOT NULL,
	terminal boolean NOT NULL,
	compatibility jsonb NOT NULL,
	reseeds boolean NOT NULL,
	authority jsonb NOT NULL,
	key_version integer NOT NULL,
	PRIMARY KEY (document, chain, generation),
	FOREIGN KEY (document, chain, generation)
		REFERENCES snapshot_generations (document, chain, generation) ON DELETE CASCADE
);

-- Each memory image restores once at most: a wake records here, by its memory file's digest, that it
-- consumed the image, before the image's key goes out. Keyed on the digest, so a rollback's or alias's
-- generation naming the same image finds it consumed; kept when generations are deleted.
CREATE TABLE snapshot_memory_consumed (
	memory_digest text PRIMARY KEY CHECK (memory_digest ~ '^[0-9a-f]{64}$'),
	document text NOT NULL,
	machine_id text NOT NULL,
	consumed_at timestamptz NOT NULL DEFAULT clock_timestamp()
);
