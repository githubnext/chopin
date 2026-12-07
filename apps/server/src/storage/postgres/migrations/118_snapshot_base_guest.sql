-- The guest base a pool base's builder disk came from, as its helper signed it: the guest base's pool
-- image digest. Every wake record of a disk made from the base carries it, so the helper sets the
-- guest up only on that guest base. A Windows base always has one; a Linux base made in place has
-- none. Additive and nullable, with no backfill: a release from before this one never reads it, and
-- a Windows base recorded before it has none, so a wake of it is refused and the base is built again.
ALTER TABLE snapshot_bases ADD COLUMN guest_base text CHECK (guest_base ~ '^[0-9a-f]{64}$');
