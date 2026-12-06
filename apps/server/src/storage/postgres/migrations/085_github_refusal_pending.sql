-- A refusal Chopin couldn't confirm or rule out with GitHub: when it began and why, until GitHub
-- answers, the person signs in again, or it is recorded as a refusal; and the latest GitHub was
-- found taking their authorization, which no pending refusal from before it outlasts. Additive: an
-- earlier release never reads them.
ALTER TABLE github_refusals
	ADD COLUMN pending_since timestamptz,
	ADD COLUMN pending_cause text,
	ADD COLUMN confirmed_at timestamptz;
