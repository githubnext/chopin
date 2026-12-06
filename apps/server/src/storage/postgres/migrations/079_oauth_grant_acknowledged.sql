-- When a person first saw an app they connected, in the new-app notice or on Connected apps. Until
-- then every browser session of theirs shows the notice. Additive: an earlier release never reads
-- it, and a grant approved before this column existed shows the notice once.
ALTER TABLE oauth_grants ADD COLUMN acknowledged_at timestamptz;
