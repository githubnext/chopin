-- A token issued to replace a machine's, by its hash, and when; it becomes the machine's token at its
-- first use. And when the machine's token was issued, where one replaced the token it was paired
-- with. Numbered after the pool machines' migrations, which are still being reviewed.
ALTER TABLE machines
	ADD COLUMN pending_token_hash bytea UNIQUE CHECK (octet_length(pending_token_hash) = 32),
	ADD COLUMN pending_token_issued_at timestamptz,
	ADD COLUMN token_issued_at timestamptz,
	ADD CONSTRAINT machines_pending_token CHECK (
		(pending_token_hash IS NULL) = (pending_token_issued_at IS NULL)
	);
