-- DPoP (RFC 9449) for OAuth refresh tokens. A grant whose code came with a DPoP proof keeps that
-- key's SHA-256 thumbprint, and each refresh needs a proof by the same key. Each proof is
-- remembered by a digest of its key and id until its time window closes, so a copied proof is
-- refused by every server process. Additive: an earlier release reads neither.
ALTER TABLE oauth_grants ADD COLUMN dpop_jkt text;

CREATE TABLE oauth_dpop_proofs (
	digest bytea PRIMARY KEY,
	expires_at timestamptz NOT NULL
);

CREATE INDEX oauth_dpop_proofs_expires ON oauth_dpop_proofs (expires_at);
