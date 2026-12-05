-- What a pool runner's Planner last named as not saved, when its client said its own last turn
-- isn't (`flushed: false`): why, and the files, commits or stash it is, so a notice that its files
-- were dropped can name them after a restart too. Cleared when it says that turn is saved, or a
-- later turn begins. Additive: an earlier release never reads it.
ALTER TABLE machines ADD COLUMN planner_unsaved jsonb;
