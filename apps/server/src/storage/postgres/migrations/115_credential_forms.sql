-- Retiring a way credentials are sealed: a Key Vault key version, every Key Vault version once the
-- key is unset, or SESSION_ENCRYPTION_KEY's local sealing. A sealed value's form is read from its
-- own bytes: `local`, `kv:<key ID with its version>`, or `unknown` for bytes that name neither.
--
-- A retirement goes in three steps, each its own transaction, which the database orders against
-- every write of every release that shares it:
-- 1. `credential_retirements` records it. From then on a session that isn't tagged as this release's
--    (`chopin.fence` = v1, set as each of its connections opens) can't claim a refresh token, so an
--    earlier release asks GitHub nothing during a retirement. A claim waits for this step, and this
--    step for every claim already under way, through its commit (the admission lock below).
-- 2. `credential_forms` fences the form, once no claim an earlier release made is still open: every
--    write of a value sealed under it waits for this step, or this step for every such write
--    already under way, through its commit (the form lock below); after it, such a write is refused
--    with SQLSTATE CF001, and its writer seals the value again under the newest form.
-- 3. A census in a snapshot taken after the fence commits counts what is still sealed under the
--    form, every custody record of it still open, and every claim an earlier release left open.
--
-- A value moved within its row, or copied by the database itself (a deleted login's credentials
-- into `revocations_owed`), takes the form lock but is never refused: it can only be a value that
-- is already stored, which the census counts.
CREATE FUNCTION credential_form(value bytea) RETURNS text LANGUAGE plpgsql IMMUTABLE STRICT AS $$
DECLARE
	id_length integer;
BEGIN
	IF octet_length(value) >= 1 AND get_byte(value, 0) = 1 THEN
		RETURN 'local';
	END IF;
	IF octet_length(value) >= 3 AND get_byte(value, 0) = 2 THEN
		id_length := get_byte(value, 1) * 256 + get_byte(value, 2);
		IF id_length > 0 AND octet_length(value) >= 3 + id_length THEN
			RETURN 'kv:' || convert_from(substring(value FROM 4 FOR id_length), 'UTF8');
		END IF;
	END IF;
	RETURN 'unknown';
EXCEPTION WHEN character_not_in_repertoire OR untranslatable_character THEN
	RETURN 'unknown';
END
$$;

-- The forms fenced: a Key Vault version, `kv:*` for every one of them, or `local`.
CREATE TABLE credential_forms (
	form text PRIMARY KEY CHECK (form = 'local' OR form LIKE 'kv:%'),
	fenced_at timestamptz NOT NULL
);

-- The retirements under way (step 1), by the form each retires.
CREATE TABLE credential_retirements (
	form text PRIMARY KEY CHECK (form = 'local' OR form LIKE 'kv:%'),
	started_at timestamptz NOT NULL
);

-- One row for each attempt that asks a provider for something that can't be asked for again (a
-- renewed or revoked token, a one-use code's grant), written before the provider is asked and kept
-- apart from every row the attempt may store into, so no sign-out, takeover or other attempt removes
-- it. Only its own attempt deletes it: as it stores what it got, as it learns for certain that
-- nothing was given, or as the provider confirms it revoked what it got; else an operator who
-- acknowledges its unknown outcome. `form` is the form the attempt prepared to seal under: while
-- the row stands, that form's retirement can't be certified.
CREATE TABLE credential_custody (
	attempt uuid PRIMARY KEY,
	kind text NOT NULL CHECK (kind IN (
		'login-renewal', 'login-revocation', 'login-sign-in', 'ai-renewal', 'ai-sign-in'
	)),
	target_table text NOT NULL CHECK (target_table IN ('web_sessions', 'ai_credentials')),
	target_row text NOT NULL,
	form text NOT NULL CHECK (form = 'local' OR form LIKE 'kv:%'),
	created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	-- Set once its attempt can't tell what the provider did: its answer was lost.
	unknown_at timestamptz,
	-- The process that wrote it, as the start of its connections' `application_name`
	-- (`chopin fence-v1 <pid>.<random>`), and the writer lease it held then: while one of its
	-- connections is open, or that lease is still held, its attempt may still store what it got, so
	-- only a record whose process is gone, or whose outcome is unknown, is acknowledged.
	process text NOT NULL DEFAULT array_to_string(
		(string_to_array(current_setting('application_name'), ' '))[1:3], ' '
	),
	lease_name text,
	lease_fencing bigint,
	CHECK ((lease_name IS NULL) = (lease_fencing IS NULL))
);
CREATE INDEX credential_custody_form ON credential_custody (form, created_at);

-- Every claim of a refresh token made by a session that isn't this release's, from this migration
-- on, recorded as it commits. An earlier release's attempt may still hold what GitHub gave it,
-- sealed under a form being retired, so a retirement waits for it. Only evidence of that exact claim
-- removes it: its attempt's own `unpresent` (which an earlier release makes only where GitHub was
-- asked nothing or refused the token) or `restage` (which keeps what GitHub gave in the owed row);
-- else an operator, once no earlier release can run, or acknowledging it by its login.
CREATE TABLE credential_legacy_claims (
	session_id text NOT NULL,
	claim bytea NOT NULL,
	recorded_at timestamptz NOT NULL DEFAULT clock_timestamp(),
	application_name text NOT NULL,
	PRIMARY KEY (session_id, claim)
);

-- Takes the form lock of `form`, and of every Key Vault form when it is one, shared until the
-- transaction ends; then, in a statement of its own and so with a snapshot taken after the wait,
-- refuses where `refuse` and the form or its family is fenced. A value that may be refused is
-- written at READ COMMITTED only: a snapshot taken before the wait could miss a fence committed
-- during it. A value already stored, moved or copied, may be written at any level: nothing is
-- decided from the fence for it.
CREATE FUNCTION credential_form_locked(sealed_as text, refuse boolean) RETURNS void
LANGUAGE plpgsql AS $$
BEGIN
	IF refuse AND current_setting('transaction_isolation') <> 'read committed' THEN
		RAISE EXCEPTION 'a sealed credential is written only at READ COMMITTED'
			USING ERRCODE = 'CF003';
	END IF;
	PERFORM pg_advisory_xact_lock_shared(2043237440, hashtext(sealed_as));
	IF sealed_as LIKE 'kv:%' THEN
		PERFORM pg_advisory_xact_lock_shared(2043237440, hashtext('kv:*'));
	END IF;
	IF refuse AND EXISTS (
		SELECT 1 FROM credential_forms fenced
		WHERE fenced.form = sealed_as OR (sealed_as LIKE 'kv:%' AND fenced.form = 'kv:*')
	) THEN
		RAISE EXCEPTION 'credentials sealed as % are being retired', sealed_as USING ERRCODE = 'CF001';
	END IF;
END
$$;

-- One sealed value written: `kept` is every sealed value its row held before (none for a new row).
CREATE FUNCTION credential_written(value bytea, kept bytea[]) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
	IF value IS NULL THEN
		RETURN;
	END IF;
	PERFORM credential_form_locked(
		credential_form(value),
		pg_trigger_depth() = 1 AND NOT COALESCE(value = ANY (kept), false)
	);
END
$$;

CREATE FUNCTION web_sessions_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	kept bytea[] := CASE WHEN TG_OP = 'UPDATE'
		THEN ARRAY[OLD.credential_ciphertext, OLD.held_ciphertext] END;
BEGIN
	IF TG_OP = 'INSERT' OR NEW.credential_ciphertext IS DISTINCT FROM OLD.credential_ciphertext THEN
		PERFORM credential_written(NEW.credential_ciphertext, kept);
	END IF;
	IF TG_OP = 'INSERT' OR NEW.held_ciphertext IS DISTINCT FROM OLD.held_ciphertext THEN
		PERFORM credential_written(NEW.held_ciphertext, kept);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER web_sessions_credential_forms
	BEFORE INSERT OR UPDATE OF credential_ciphertext, held_ciphertext ON web_sessions
	FOR EACH ROW EXECUTE FUNCTION web_sessions_credential_forms();

CREATE FUNCTION revocations_owed_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' OR NEW.ciphertext IS DISTINCT FROM OLD.ciphertext THEN
		PERFORM credential_written(
			NEW.ciphertext,
			CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.ciphertext] END
		);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER revocations_owed_credential_forms
	BEFORE INSERT OR UPDATE OF ciphertext ON revocations_owed
	FOR EACH ROW EXECUTE FUNCTION revocations_owed_credential_forms();

CREATE FUNCTION repository_logins_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' OR NEW.ciphertext IS DISTINCT FROM OLD.ciphertext THEN
		PERFORM credential_written(
			NEW.ciphertext,
			CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.ciphertext] END
		);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER repository_logins_credential_forms
	BEFORE INSERT OR UPDATE OF ciphertext ON repository_logins
	FOR EACH ROW EXECUTE FUNCTION repository_logins_credential_forms();

CREATE FUNCTION ai_credentials_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	kept bytea[] := CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.ciphertext, OLD.tokens] END;
BEGIN
	IF TG_OP = 'INSERT' OR NEW.ciphertext IS DISTINCT FROM OLD.ciphertext THEN
		PERFORM credential_written(NEW.ciphertext, kept);
	END IF;
	IF TG_OP = 'INSERT' OR NEW.tokens IS DISTINCT FROM OLD.tokens THEN
		PERFORM credential_written(NEW.tokens, kept);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER ai_credentials_credential_forms
	BEFORE INSERT OR UPDATE OF ciphertext, tokens ON ai_credentials
	FOR EACH ROW EXECUTE FUNCTION ai_credentials_credential_forms();

-- Paired machines' credentials and machines' database logins: no release seals a new one today, and
-- every write keeps the value it read, but every column the census counts is fenced all the same.
CREATE FUNCTION machines_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF TG_OP = 'INSERT' OR NEW.credential_ciphertext IS DISTINCT FROM OLD.credential_ciphertext THEN
		PERFORM credential_written(
			NEW.credential_ciphertext,
			CASE WHEN TG_OP = 'UPDATE' THEN ARRAY[OLD.credential_ciphertext] END
		);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER machines_credential_forms
	BEFORE INSERT OR UPDATE OF credential_ciphertext ON machines
	FOR EACH ROW EXECUTE FUNCTION machines_credential_forms();

CREATE FUNCTION machine_databases_credential_forms() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	kept bytea[] := CASE WHEN TG_OP = 'UPDATE'
		THEN ARRAY[OLD.ciphertext, OLD.candidate_ciphertext] END;
BEGIN
	IF TG_OP = 'INSERT' OR NEW.ciphertext IS DISTINCT FROM OLD.ciphertext THEN
		PERFORM credential_written(NEW.ciphertext, kept);
	END IF;
	IF TG_OP = 'INSERT' OR NEW.candidate_ciphertext IS DISTINCT FROM OLD.candidate_ciphertext THEN
		PERFORM credential_written(NEW.candidate_ciphertext, kept);
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER machine_databases_credential_forms
	BEFORE INSERT OR UPDATE OF ciphertext, candidate_ciphertext ON machine_databases
	FOR EACH ROW EXECUTE FUNCTION machine_databases_credential_forms();

-- A custody record is written only while its form may be: one written after its form was fenced
-- is refused, before anything is asked of the provider.
CREATE FUNCTION credential_custody_form() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	PERFORM credential_form_locked(NEW.form, true);
	RETURN NEW;
END
$$;
CREATE TRIGGER credential_custody_form BEFORE INSERT ON credential_custody
	FOR EACH ROW EXECUTE FUNCTION credential_custody_form();

-- Every claim of a refresh token takes the admission lock, shared until its transaction ends, then
-- reads in a statement of its own whether a retirement is under way. A claim from a session that
-- isn't this release's is refused during one (SQLSTATE CF002), and otherwise recorded.
CREATE FUNCTION credential_claimed(login text, claimed bytea) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
	-- A snapshot taken before the wait below could miss a retirement committed during it.
	IF current_setting('transaction_isolation') <> 'read committed' THEN
		RAISE EXCEPTION 'a refresh token is claimed only at READ COMMITTED' USING ERRCODE = 'CF003';
	END IF;
	PERFORM pg_advisory_xact_lock_shared(2043237441, 0);
	IF current_setting('chopin.fence', true) IS NOT DISTINCT FROM 'v1' THEN
		RETURN;
	END IF;
	IF EXISTS (SELECT 1 FROM credential_retirements) THEN
		RAISE EXCEPTION 'a refresh token is claimed only by Chopin''s current release during a retirement'
			USING ERRCODE = 'CF002';
	END IF;
	INSERT INTO credential_legacy_claims (session_id, claim, application_name)
	VALUES (login, claimed, current_setting('application_name'))
	ON CONFLICT DO NOTHING;
END
$$;

-- On a login, an attempt clears its own claim by `unpresent`, which changes nothing else; storing
-- a revision clears it too (`rotate`), but so do rewrites that store nothing an attempt got, so only
-- the first is evidence of that attempt's outcome.
CREATE FUNCTION web_sessions_credential_claims() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.presented IS NOT NULL AND NEW.presented IS DISTINCT FROM OLD.presented THEN
		PERFORM credential_claimed(NEW.id, NEW.presented);
	ELSIF OLD.presented IS NOT NULL AND NEW.presented IS NULL
		AND NEW.credential_revision IS NOT DISTINCT FROM OLD.credential_revision
		AND NEW.held_revision IS NOT DISTINCT FROM OLD.held_revision
		AND NEW.credential_ciphertext IS NOT DISTINCT FROM OLD.credential_ciphertext
		AND NEW.held_ciphertext IS NOT DISTINCT FROM OLD.held_ciphertext
	THEN
		DELETE FROM credential_legacy_claims legacy
		WHERE legacy.session_id = OLD.id AND legacy.claim = OLD.presented;
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER web_sessions_credential_claims BEFORE UPDATE OF presented ON web_sessions
	FOR EACH ROW EXECUTE FUNCTION web_sessions_credential_claims();

-- On an owed revocation, a claim is cleared only by its own attempt: by `unpresent`, or by
-- `restage`, which keeps what GitHub gave that attempt in its place.
CREATE FUNCTION revocations_owed_credential_claims() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF NEW.presented IS NOT NULL AND NEW.presented IS DISTINCT FROM OLD.presented THEN
		PERFORM credential_claimed(NEW.session_id, NEW.presented);
	ELSIF OLD.presented IS NOT NULL AND NEW.presented IS NULL THEN
		DELETE FROM credential_legacy_claims legacy
		WHERE legacy.session_id = OLD.session_id AND legacy.claim = OLD.presented;
	END IF;
	RETURN NEW;
END
$$;
CREATE TRIGGER revocations_owed_credential_claims BEFORE UPDATE OF presented ON revocations_owed
	FOR EACH ROW EXECUTE FUNCTION revocations_owed_credential_claims();
