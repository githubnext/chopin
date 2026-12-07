-- An AI connection's identity, kept apart from the bytes it is sealed in, so moving a credential to
-- another form (re-sealing the same secret under a new Key Vault key version, or back to local
-- sealing) never makes it look like another connection. Expand-only: every column is nullable or has
-- a default, and a release from before this one writes none of them.
--
-- `account`: the id a launch's grants name the connection by. Application code writes it with each
-- connection it makes, and with each move of a row made before this release (the id that row had).
-- `account_mac`: an HMAC, under a key of the deployment's own, over the person, the provider,
-- `account`, the sealed values' digests and `tokens_bound`. Where it verifies over the row as it is,
-- `account` is the row's identity; otherwise the row's identity is computed from its sealed bytes, as
-- before this release. So a write that edits `account` alone, or an earlier release's write that
-- changes the sealed values, leaves the row with the identity its bytes give it.
-- `tokens_bound`: whether the sealed secret and the refreshed tokens were written as one pair, by a
-- connection this release made. A move keeps it as it found it.
ALTER TABLE ai_credentials
	ADD COLUMN account text,
	ADD COLUMN account_mac bytea,
	ADD COLUMN tokens_bound boolean NOT NULL DEFAULT false;

-- `lineage`: a value no earlier version of the row had, taken on every write that changes the sealed
-- secret or tokens, by any release, except a move. A renewal stores its successor only where the row
-- keeps the lineage it read: a move in between keeps it, so the renewal still stores; any other write
-- in between takes a new one, so the renewal doesn't overwrite it.
CREATE SEQUENCE credential_lineage;
ALTER TABLE ai_credentials ADD COLUMN lineage bigint NOT NULL DEFAULT nextval('credential_lineage');

-- A move runs with `SET LOCAL chopin.move = 'on'` and must leave lineage as it is; any other write
-- that changes the sealed values takes a new lineage, and no write sets one of its own.
CREATE FUNCTION ai_credentials_lineage() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' THEN
		NEW.lineage := nextval('credential_lineage');
		RETURN NEW;
	END IF;
	IF current_setting('chopin.move', true) IS NOT DISTINCT FROM 'on' THEN
		IF NEW.lineage IS DISTINCT FROM OLD.lineage THEN
			RAISE EXCEPTION 'a move keeps the lineage of what it moves' USING ERRCODE = 'CF004';
		END IF;
		RETURN NEW;
	END IF;
	IF NEW.ciphertext IS DISTINCT FROM OLD.ciphertext OR NEW.tokens IS DISTINCT FROM OLD.tokens THEN
		NEW.lineage := nextval('credential_lineage');
	ELSE
		NEW.lineage := OLD.lineage;
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER ai_credentials_lineage
	BEFORE INSERT OR UPDATE ON ai_credentials
	FOR EACH ROW EXECUTE FUNCTION ai_credentials_lineage();
