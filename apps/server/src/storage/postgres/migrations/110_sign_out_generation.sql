-- How many times each person's sign-out everywhere has been written and finished (`generation`): a
-- launch keeps the count it read before its person's sign-in was last checked for it, and is refused
-- once the count has grown, whatever any clock says. A launch written before this migration keeps
-- none, and is judged by its start time as before.
ALTER TABLE signed_out_everywhere ADD COLUMN generation bigint NOT NULL DEFAULT 0;
ALTER TABLE ai_placeholders ADD COLUMN sign_out_generation bigint;
ALTER TABLE planner_credentials ADD COLUMN sign_out_generation bigint;
ALTER TABLE experiments ADD COLUMN attempt_generation bigint;
