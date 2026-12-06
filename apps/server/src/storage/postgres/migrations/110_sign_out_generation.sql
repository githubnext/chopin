-- How many times each person's sign-out everywhere has been written and finished (`generation`): a
-- launch keeps the count it read before its person's sign-in was last checked for it, and is refused
-- once the count has grown, whatever any clock says. A launch written before this migration keeps
-- none, and is judged by its start time as before.
ALTER TABLE signed_out_everywhere ADD COLUMN generation bigint NOT NULL DEFAULT 0;
ALTER TABLE ai_placeholders ADD COLUMN sign_out_generation bigint;
ALTER TABLE planner_credentials ADD COLUMN sign_out_generation bigint;
ALTER TABLE experiments ADD COLUMN attempt_generation bigint;
ALTER TABLE experiments ADD COLUMN attempt_run bigint;

-- The database keeps the count itself: every write of a person's row, a sign-out everywhere being
-- written or finished by this release or any other that shares the database, grows it by one, and
-- no write sets it otherwise. So a release that knows nothing of it still refuses, after it is gone,
-- what a later release launched before that release's sign-out.
CREATE FUNCTION signed_out_everywhere_generation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		NEW.generation := 1;
	ELSE
		NEW.generation := OLD.generation + 1;
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER signed_out_everywhere_generation BEFORE INSERT OR UPDATE ON signed_out_everywhere
	FOR EACH ROW EXECUTE FUNCTION signed_out_everywhere_generation();

-- An investigation's latest Run, the write that moves it from requested to queued, is stamped by the
-- database too, whichever release makes it: `attempt_run` is the claim count its record has then, so
-- only claims after it are that Run's, and a credential of an earlier claim never stands on its
-- stamp. Going back to requested forgets the last Run's sign-out generation, so a Run written by a
-- release that keeps none has none, and is judged by its time, never by an earlier Run's count,
-- which may be another person's.
CREATE FUNCTION experiments_attempt_run() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	record jsonb;
BEGIN
	IF NEW.state = 'requested' THEN
		NEW.attempt_generation := NULL;
	ELSIF OLD.state = 'requested' AND NEW.state = 'queued' THEN
		record := CASE jsonb_typeof(NEW.payload)
			WHEN 'string' THEN (NEW.payload #>> '{}')::jsonb
			ELSE NEW.payload
		END;
		NEW.attempt_run := (record->>'generation')::bigint;
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER experiments_attempt_run BEFORE UPDATE ON experiments
	FOR EACH ROW EXECUTE FUNCTION experiments_attempt_run();
