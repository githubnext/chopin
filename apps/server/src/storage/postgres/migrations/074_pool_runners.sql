-- A pool VM serves one document's runner in its life: leased once, to the runner key of the work that
-- leased it, and spent once nothing of that document runs there (or the VM is lost). Spent is final.
-- The partial unique index refuses a second live (unspent, unrevoked) runner per key. Additive: an
-- earlier release never reads these columns.
ALTER TABLE machines ADD COLUMN runner_key text;
ALTER TABLE machines ADD COLUMN leased_document text;
ALTER TABLE machines ADD COLUMN leased_to text;
ALTER TABLE machines ADD COLUMN leased_at timestamptz;
ALTER TABLE machines ADD COLUMN spent_at timestamptz;
-- Whether the runner's Planner's last turn is saved (true) or ended not saved (false); none while it
-- isn't known, as from when a turn starts until its client says. `planner_turn` numbers its turns:
-- what its client says of a turn is written only while that turn is still the last one begun.
-- `planner_turn_id` is that turn's id, as its link sent it (none for a Planner just placed), so the
-- client's next link, after a restart, hears what it says of that turn. `planner_jobs` names the
-- background jobs whose files aren't known saved, each session with its turn begun last, from that
-- turn's start until the job itself says they are: until then the Planner isn't saved, whatever its
-- own turns say.
ALTER TABLE machines ADD COLUMN planner_saved boolean;
ALTER TABLE machines ADD COLUMN planner_turn integer;
ALTER TABLE machines ADD COLUMN planner_turn_id text;
ALTER TABLE machines ADD COLUMN planner_jobs jsonb;
CREATE UNIQUE INDEX machines_live_runner ON machines (runner_key)
	WHERE runner_key IS NOT NULL AND spent_at IS NULL AND revoked_at IS NULL;
