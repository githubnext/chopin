-- Every time github_refusals keeps is the database's, whichever release writes it. A time a write
-- gives that is later than the database's clock is kept as the database's clock then, or as the time
-- already kept, if that is later still. A time the write leaves as it was is left alone, and a time
-- at or before the database's clock is kept as given. So no write moves a kept time back: a cutoff
-- such as last_refused_at, left ahead by a database clock set back, stands until `clampFuture`, the
-- one repair that moves kept times back, runs as the next writer takes over. A row refused before
-- last_refused_at existed keeps that cutoff in refused_at alone, which readers fall back to, so it
-- counts as the last_refused_at already kept.
--
-- A release from before refusals were ordered on the database's clock stamps a sign-in and a
-- confirmation on its own process's clock, which can run ahead. During a hand-over its process may
-- still finish one after the next writer ran `clampFuture`. Kept ahead, a sign-in would keep a
-- refusal of a login GitHub took after it from being recorded, and a confirmation a pending refusal
-- asked after it. An upsert's EXCLUDED row carries what this trigger does to the row it proposes, so
-- its own comparisons, an older release's included, see the time as kept.
CREATE FUNCTION github_refusals_time(given timestamptz, kept timestamptz, database_now timestamptz)
	RETURNS timestamptz LANGUAGE sql IMMUTABLE AS $$
	SELECT CASE
		WHEN given > database_now AND given IS DISTINCT FROM kept THEN GREATEST(database_now, kept)
		ELSE given
	END
$$;

CREATE FUNCTION github_refusals_database_clock() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	database_now timestamptz := clock_timestamp();
BEGIN
	IF TG_OP = 'INSERT' THEN
		NEW.signed_in_at := github_refusals_time(NEW.signed_in_at, NULL, database_now);
		NEW.confirmed_at := github_refusals_time(NEW.confirmed_at, NULL, database_now);
		NEW.refused_at := github_refusals_time(NEW.refused_at, NULL, database_now);
		NEW.last_refused_at := github_refusals_time(NEW.last_refused_at, NULL, database_now);
		NEW.pending_since := github_refusals_time(NEW.pending_since, NULL, database_now);
	ELSE
		NEW.signed_in_at := github_refusals_time(NEW.signed_in_at, OLD.signed_in_at, database_now);
		NEW.confirmed_at := github_refusals_time(NEW.confirmed_at, OLD.confirmed_at, database_now);
		NEW.refused_at := github_refusals_time(NEW.refused_at, OLD.refused_at, database_now);
		NEW.last_refused_at := github_refusals_time(
			NEW.last_refused_at, COALESCE(OLD.last_refused_at, OLD.refused_at), database_now
		);
		NEW.pending_since := github_refusals_time(NEW.pending_since, OLD.pending_since, database_now);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER github_refusals_database_clock BEFORE INSERT OR UPDATE ON github_refusals
	FOR EACH ROW EXECUTE FUNCTION github_refusals_database_clock();
