-- The people whose authorization of the GitHub App GitHub refused (a refreshed token of a sign-in of
-- theirs answered with 401, or its refresh token ended), until they sign in again: no token is
-- minted for their work, through the App or otherwise, meanwhile. Additive: an earlier release
-- never reads it.
CREATE TABLE github_refusals (
	user_id text PRIMARY KEY REFERENCES users (id) ON DELETE CASCADE,
	refused_at timestamptz NOT NULL
);
