-- A document's OS is fixed once its Planner starts (its first Chat message or turn), or from its
-- creation where an agent made it: the os: labels of its needs never change after that. Whether an
-- earlier document's Planner ever started isn't recorded, so every document made before this column
-- is fixed on the OS it runs on now; documents made from now on start unfixed. Additive: an earlier
-- release never reads it.
ALTER TABLE channels ADD COLUMN os_fixed boolean NOT NULL DEFAULT true;
ALTER TABLE channels ALTER COLUMN os_fixed SET DEFAULT false;
