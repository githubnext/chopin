-- A pool VM serves one document's runner in its life: leased once, to the runner key of the work that
-- leased it, and spent once nothing of that document runs there (or the VM is lost). Spent is final.
-- The partial unique index refuses a second live (unspent, unrevoked) runner per key. Additive: an
-- earlier release never reads these columns.
ALTER TABLE machines ADD COLUMN runner_key text;
ALTER TABLE machines ADD COLUMN leased_document text;
ALTER TABLE machines ADD COLUMN leased_to text;
ALTER TABLE machines ADD COLUMN leased_at timestamptz;
ALTER TABLE machines ADD COLUMN spent_at timestamptz;
CREATE UNIQUE INDEX machines_live_runner ON machines (runner_key)
	WHERE runner_key IS NOT NULL AND spent_at IS NULL AND revoked_at IS NULL;
