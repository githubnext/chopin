-- When GitHub last refused each person, kept after they sign in again, which clears refused_at.
-- Additive, and instant: no rows are rewritten under this statement's lock. A row refused before it
-- ran keeps the time in refused_at, which readers fall back to and a sign-in moves here as it clears
-- refused_at. An earlier release never reads it.
ALTER TABLE github_refusals ADD COLUMN last_refused_at timestamptz;
