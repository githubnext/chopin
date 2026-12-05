-- The apps people connect to Chopin with OAuth, stored when someone first approves one (a
-- registration itself stores nothing), and the grants they approve. A grant holds no GitHub token: a code only as its SHA-256 digest, kept after it is
-- redeemed so a second redemption is recognised, and no refresh token at all, since each is
-- derived from the grant's id and generation. Additive: an earlier release never reads them.
CREATE TABLE oauth_clients (
	id text PRIMARY KEY,
	name text NOT NULL,
	redirect_uris text[] NOT NULL,
	created_at timestamptz NOT NULL,
	used_at timestamptz NOT NULL
);

CREATE TABLE oauth_grants (
	id text PRIMARY KEY,
	user_id text NOT NULL REFERENCES users (id) ON DELETE CASCADE,
	client_id text NOT NULL REFERENCES oauth_clients (id) ON DELETE CASCADE,
	resource text NOT NULL,
	scopes text[] NOT NULL,
	session_id text NOT NULL,
	created_at timestamptz NOT NULL,
	code_hash bytea NOT NULL UNIQUE,
	code_challenge text NOT NULL,
	redirect_uri text NOT NULL,
	code_expires_at timestamptz NOT NULL,
	generation integer NOT NULL DEFAULT 0,
	rotated_at timestamptz,
	used_at timestamptz NOT NULL,
	ended_at timestamptz
);

CREATE INDEX oauth_grants_user ON oauth_grants (user_id);
CREATE INDEX oauth_grants_session ON oauth_grants (session_id);

-- Browser logins that signed out, or whose person GitHub refused: an approval begun in one is
-- refused when it comes to be stored. Kept for a day, and at least as long as the login's row.
CREATE TABLE oauth_sign_outs (
	session_id text PRIMARY KEY,
	signed_out_at timestamptz NOT NULL
);
