-- The capability labels a machine's connector last reported, such as os:linux and tool:verus, and
-- those a document needs of a machine that takes a teammate's or pool launch of it.
ALTER TABLE machines
	ADD COLUMN capabilities jsonb CHECK (capabilities IS NULL OR jsonb_typeof(capabilities) = 'array');
ALTER TABLE channels
	ADD COLUMN needs text[] NOT NULL DEFAULT '{}' CHECK (cardinality(needs) <= 16);
