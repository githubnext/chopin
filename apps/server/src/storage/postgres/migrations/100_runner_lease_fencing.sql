-- What a waking runner's fence reads about the earlier runners of its key, with no clock deciding.
-- `lease_fencing` is the writer lease's fencing token the runner was leased under: the writer process
-- that leased it, and so minted every GitHub App token it was handed while that process held the lease.
-- `tokens_ended_at` is set once that same process has every one of those tokens confirmed revoked by
-- GitHub or past its lifetime by its own elapsed time: a fact the next writer can trust; its time is
-- only for people reading it. Additive and nullable: an earlier release neither reads nor writes them,
-- and a runner it leased has neither, which a fence treats as tokens it can't vouch for.
ALTER TABLE machines ADD COLUMN lease_fencing bigint;
ALTER TABLE machines ADD COLUMN tokens_ended_at timestamptz;
