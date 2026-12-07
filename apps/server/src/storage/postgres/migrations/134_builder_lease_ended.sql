-- How a builder lease's build ended with no base, by the database's clock: as its builder reported it
-- (`ended_at`, `endBuilder`), or with its machine lost, spent or revoked while the lease was open
-- (`lost_at`). A writer that didn't see it end waits out the hour after a reported end, or after the
-- lease ran out unless its machine was lost first, before asking for that base again, as the writer
-- that saw it does. Additive: an earlier release never reads them.
ALTER TABLE builder_leases ADD COLUMN ended_at timestamptz;
ALTER TABLE builder_leases ADD COLUMN lost_at timestamptz;
