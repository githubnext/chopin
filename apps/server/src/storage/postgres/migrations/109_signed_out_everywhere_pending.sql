-- A sign-out everywhere still being finished: `pending_id` names the one sign-out that may finish it,
-- and `finished_at` keeps the time the person's last finished sign-out was given meanwhile, so the
-- next one is never given an earlier time. While one is pending, `signed_out_at` holds a time later
-- than any launch's start, so every launch of theirs is refused by any release that reads it. Both
-- are empty on rows written before this migration, which are finished.
ALTER TABLE signed_out_everywhere ADD COLUMN pending_id uuid, ADD COLUMN finished_at timestamptz;
