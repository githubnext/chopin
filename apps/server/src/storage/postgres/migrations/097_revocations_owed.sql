-- A login's sealed GitHub credentials outlive its delete, in `revocations_owed`, until the process
-- holding the writer lease has revoked its grant at GitHub. The trigger below moves them there in
-- the same statement as any delete of a login that holds credentials, whatever ends it: a sign-out,
-- a sign-out everywhere, a refusal, its expiry, or the reset a writer makes as it starts.
--
-- `presented` is one attempt's claim that it presents the login's refresh token to GitHub, to renew
-- the login or to revoke it: the token's SHA-256, then bytes unique to that attempt. It is written
-- before GitHub is asked, and cleared as the next revision is stored, or by that attempt alone where
-- it asked GitHub nothing or GitHub refused the token: a refresh token GitHub may have spent is never
-- presented again. A revocation that gets a grant from GitHub keeps it here, sealed, in place of
-- what was owed, before revoking it. `presented_at` is when the claim was recorded, by the
-- database's clock: a claim whose attempt recorded no outcome for a while is taken over by its age
-- on that clock alone, whatever any process's clock says.
--
-- An earlier release never reads or deletes these rows, and nothing it deletes removes them: no
-- foreign key ties them to a login or a person. They wait for a release that revokes them.
ALTER TABLE web_sessions ADD COLUMN presented bytea;
ALTER TABLE web_sessions ADD COLUMN presented_at timestamptz;

CREATE TABLE revocations_owed (
	session_id text PRIMARY KEY,
	user_id text NOT NULL,
	created_at timestamptz NOT NULL,
	expires_at timestamptz NOT NULL,
	secret_hash bytea NOT NULL,
	ciphertext bytea NOT NULL,
	revision bigint NOT NULL,
	presented bytea,
	presented_at timestamptz,
	ended_at timestamptz NOT NULL DEFAULT now(),
	attempts integer NOT NULL DEFAULT 0,
	next_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX revocations_owed_next ON revocations_owed (next_at);

CREATE FUNCTION revocations_owed_on_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
	IF COALESCE(OLD.credential_ciphertext, OLD.held_ciphertext) IS NOT NULL THEN
		INSERT INTO revocations_owed (
			session_id, user_id, created_at, expires_at, secret_hash, ciphertext, revision, presented,
			presented_at
		)
		VALUES (
			OLD.id, OLD.user_id, OLD.created_at, OLD.expires_at,
			COALESCE(OLD.secret_hash, OLD.held_secret_hash),
			COALESCE(OLD.credential_ciphertext, OLD.held_ciphertext),
			COALESCE(OLD.credential_revision, OLD.held_revision),
			OLD.presented,
			OLD.presented_at
		)
		ON CONFLICT (session_id) DO NOTHING;
	END IF;
	RETURN OLD;
END
$$;

CREATE TRIGGER web_sessions_revocations_owed
	BEFORE DELETE ON web_sessions
	FOR EACH ROW EXECUTE FUNCTION revocations_owed_on_delete();
