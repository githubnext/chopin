-- A refusal Chopin couldn't confirm or rule out with GitHub: when it began and why, until GitHub
-- answers, the person signs in again, or it is recorded as a refusal. Additive: an earlier release
-- never reads it.
ALTER TABLE github_refusals
	ADD COLUMN pending_since timestamptz,
	ADD COLUMN pending_cause text;
