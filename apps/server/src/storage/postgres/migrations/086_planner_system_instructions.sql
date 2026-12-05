CREATE TABLE planner_system_instructions (
	channel_id text NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
	entry_id text NOT NULL,
	request_key text NOT NULL,
	instruction jsonb NOT NULL,
	queued_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	claim_token text,
	claim_fence bigint,
	claimed_until timestamptz,
	delivered boolean NOT NULL DEFAULT false,
	PRIMARY KEY (channel_id, entry_id),
	UNIQUE (channel_id, request_key)
);

CREATE INDEX planner_system_instructions_expiry ON planner_system_instructions (expires_at);
