-- Every time github_refusals keeps is the database's, whichever release writes it: a time later than
-- the database's clock as the row is written is kept as the database's clock then, and one at or
-- before it is kept as written. A release from before refusals were ordered on the database's clock
-- stamps a sign-in and a confirmation on its own process's clock, which can run ahead. During a
-- hand-over its process may still finish one after the next writer moved every time kept ahead back
-- (`clampFuture`). Kept ahead, a sign-in would keep a refusal of a login GitHub took after it from
-- being recorded, and a confirmation a pending refusal asked after it. A time a database clock that
-- stepped back left ahead is still moved back by `clampFuture`.
CREATE FUNCTION github_refusals_database_clock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	database_now timestamptz := clock_timestamp();
BEGIN
	IF NEW.signed_in_at > database_now THEN NEW.signed_in_at := database_now; END IF;
	IF NEW.confirmed_at > database_now THEN NEW.confirmed_at := database_now; END IF;
	IF NEW.refused_at > database_now THEN NEW.refused_at := database_now; END IF;
	IF NEW.last_refused_at > database_now THEN NEW.last_refused_at := database_now; END IF;
	IF NEW.pending_since > database_now THEN NEW.pending_since := database_now; END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER github_refusals_database_clock BEFORE INSERT OR UPDATE ON github_refusals
	FOR EACH ROW EXECUTE FUNCTION github_refusals_database_clock();
