CREATE TABLE repository_logins (
	role_name text PRIMARY KEY CHECK (role_name ~ '^r_[0-9a-f]{40}_[0-9a-f]{16}$'),
	database_name text NOT NULL CHECK (database_name ~ '^r_[0-9a-f]{40}$'),
	repository_id text NOT NULL CHECK (char_length(repository_id) BETWEEN 1 AND 256),
	machine_id text NOT NULL REFERENCES machines(id),
	slot_key text NOT NULL UNIQUE CHECK (char_length(slot_key) BETWEEN 1 AND 1024),
	slot jsonb NOT NULL,
	ciphertext bytea NOT NULL CHECK (octet_length(ciphertext) > 29),
	revision integer NOT NULL CHECK (revision > 0),
	state text NOT NULL CHECK (state IN ('live', 'dropping', 'withdrawn')),
	expires_at timestamptz NOT NULL,
	created_at timestamptz NOT NULL,
	CONSTRAINT repository_logins_database CHECK (left(role_name, 42) = database_name)
);
CREATE INDEX repository_logins_machine ON repository_logins(machine_id);
