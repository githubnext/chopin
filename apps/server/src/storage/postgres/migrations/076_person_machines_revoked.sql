-- Chopin runs nothing on a person's own machine and hands it nothing: every one still paired is
-- revoked, holding no GitHub authorization, so its token is refused from here on. The machine-store
-- sweep turns off a revoked machine's database login as ever. Rows and columns stay.
UPDATE machines
SET revoked_at = now(), credential_ciphertext = NULL, credential_revision = NULL
WHERE kind = 'user' AND revoked_at IS NULL;
