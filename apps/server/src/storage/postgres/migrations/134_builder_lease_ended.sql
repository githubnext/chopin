-- When a builder lease's build ended with no base, as its builder reported it (`endBuilder`), by the
-- database's clock: a writer that didn't see it end waits out the hour after it before asking for
-- that base again, as the writer that saw it does. Additive: an earlier release never reads it.
ALTER TABLE builder_leases ADD COLUMN ended_at timestamptz;
