-- What an agent's kept build request asked for (options: requireSettledDecisions, its operation
-- key, retry), used when it runs; and when a kept request's draft started (drafted_at), so the
-- draft's silence limit still applies after a restart. Additive: an earlier release never reads it.
ALTER TABLE build_holds ADD COLUMN options jsonb;
ALTER TABLE build_holds ADD COLUMN drafted_at timestamptz;
