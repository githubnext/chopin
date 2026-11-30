-- Which of the person's connections of its provider each placeholder's grant named: an HMAC under a
-- key derived from SESSION_ENCRYPTION_KEY, never a credential. A link's catalog launch lists the
-- models of that connection alone. Placeholders from before keep none and expire as they did.
ALTER TABLE ai_placeholders
	ADD COLUMN account text CHECK (account IS NULL OR account ~ '^[A-Za-z0-9_-]{1,43}$');
