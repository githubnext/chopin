-- Everyone whose edits a version holds, in the order of their first edit. Empty on rows written
-- before this column existed, which hold only `author_id`'s edits.
ALTER TABLE document_versions ADD COLUMN author_ids text[] NOT NULL DEFAULT '{}';
