-- Everyone whose edits a version holds, in the order of their first edit. Empty on rows written
-- before this column existed, which hold only `author_id`'s edits.
ALTER TABLE document_versions ADD COLUMN author_ids text[] NOT NULL DEFAULT '{}';
-- History is ordered by the document's revision, which only grows, rather than by clocks.
CREATE INDEX document_versions_revision
	ON document_versions(channel_id, revision DESC, updated_at DESC, id DESC);
