-- The size every new pool VM of an OS is made at, in cores at 4 GB per core, set by an operator:
-- one row per OS, seeded at 8 cores each. Additive.
CREATE TABLE pool_size (
	os text PRIMARY KEY CHECK (os IN ('linux', 'windows')),
	cores integer NOT NULL,
	updated_at timestamptz,
	updated_by text REFERENCES users (id) ON DELETE SET NULL
);
INSERT INTO pool_size (os, cores) VALUES ('linux', 8), ('windows', 8);
