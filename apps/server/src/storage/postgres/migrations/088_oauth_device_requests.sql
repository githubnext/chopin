-- Device authorizations (RFC 8628): what a client without a browser asked for, waiting for a person
-- to enter its user code and decide. The device code is kept only as its SHA-256 digest and the
-- user code only as a keyed digest. Once approved, the grant's code is the device code. Rows go an
-- hour after they expire. Additive: an earlier release never reads them.
CREATE TABLE oauth_device_requests (
	device_hash bytea PRIMARY KEY,
	user_code bytea NOT NULL UNIQUE,
	client_id text NOT NULL,
	client_name text NOT NULL,
	resource text NOT NULL,
	scopes text[] NOT NULL,
	created_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	interval_seconds integer NOT NULL,
	polled_at timestamptz,
	decision text CHECK (decision IN ('approved', 'denied')),
	decided_at timestamptz,
	grant_id text
);

CREATE INDEX oauth_device_requests_expiry ON oauth_device_requests (expires_at);
