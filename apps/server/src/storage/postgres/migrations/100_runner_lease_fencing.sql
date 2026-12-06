-- What a waking runner's fence reads about the earlier runners of its key. `lease_fencing` is the
-- writer lease's fencing token the runner was leased under: the writer process that leased it, so a
-- later writer can tell whether its own memory of the runner's GitHub App tokens covers them all.
-- `spent_clock` is the database's clock when the runner was spent (or, for one spent by a release
-- that doesn't write it, when a fence first saw it spent), from which the runner's last tokens are
-- counted to their expiry. Additive and nullable: an earlier release neither reads nor writes them,
-- and a runner it leased or spent has NULL, which a fence treats as unknown and waits out.
ALTER TABLE machines ADD COLUMN lease_fencing bigint;
ALTER TABLE machines ADD COLUMN spent_clock timestamptz;
