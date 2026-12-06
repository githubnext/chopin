-- When GitHub last refused each person, kept after they sign in again, which clears refused_at: a
-- sign-in on a code whose exchange began by then is refused, even when a newer sign-in cleared the
-- refusal first. Additive: an earlier release never reads it.
ALTER TABLE github_refusals ADD COLUMN last_refused_at timestamptz;

UPDATE github_refusals SET last_refused_at = refused_at WHERE refused_at IS NOT NULL;
