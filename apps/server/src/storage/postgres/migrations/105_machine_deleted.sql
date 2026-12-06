-- When the pool scaler said a pool machine's VM is gone, once Azure confirmed it, on the database's
-- clock: set once, only for a machine already retired or spent. What a VM held, a key a fork's copier
-- was handed included, is known erased only from then.
-- Additive: an earlier release never reads this column.
ALTER TABLE machines ADD COLUMN deleted_at timestamptz;
