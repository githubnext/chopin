-- What Chopin's git proxy decides a push by. document_refs is the document that owns each branch it
-- pushed through the proxy: the commit GitHub said the branch holds after that document's last push,
-- recorded only from GitHub's answer "ok". Every creation the proxy sees succeed takes a new epoch
-- from document_ref_epochs, so a record a push was decided against is never moved after anyone else
-- created the branch again, even at the same commit. document_pull_request_branches is each
-- document's pull requests and their branches, recorded only while the document owns the branch.
-- document_ref_locks holds a branch for one push, so no other push or pull-request write is decided
-- or sent until it ends. git_staging_refs is each staging ref the proxy pushes a pack to, written
-- before the push and deleted with the ref, so a sweep can delete one a crash left. Additive: an
-- earlier release never reads them.
CREATE SEQUENCE document_ref_epochs;

CREATE TABLE document_refs (
	repository_id text NOT NULL,
	ref text NOT NULL CHECK (ref LIKE 'refs/heads/%'),
	document_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
	sha text NOT NULL CHECK (sha ~ '^([0-9a-f]{40}|[0-9a-f]{64})$'),
	epoch bigint NOT NULL CHECK (epoch >= 1),
	fencing bigint NOT NULL CHECK (fencing >= 1),
	PRIMARY KEY (repository_id, ref)
);
CREATE INDEX document_refs_document ON document_refs (document_id);

CREATE TABLE document_pull_request_branches (
	document_id text NOT NULL REFERENCES channels (id) ON DELETE CASCADE,
	repository_id text NOT NULL,
	pull_request integer NOT NULL CHECK (pull_request > 0),
	ref text NOT NULL CHECK (ref LIKE 'refs/heads/%'),
	fencing bigint NOT NULL CHECK (fencing >= 1),
	PRIMARY KEY (document_id, repository_id, pull_request)
);
CREATE INDEX document_pull_request_branches_ref ON document_pull_request_branches (repository_id, ref);

CREATE TABLE document_ref_locks (
	repository_id text NOT NULL,
	ref text NOT NULL CHECK (ref LIKE 'refs/heads/%'),
	holder text NOT NULL,
	until timestamptz NOT NULL,
	fencing bigint NOT NULL CHECK (fencing >= 1),
	PRIMARY KEY (repository_id, ref)
);

CREATE TABLE git_staging_refs (
	repository_id text NOT NULL,
	ref text NOT NULL CHECK (ref LIKE 'refs/chopin/staging/%'),
	repository_owner text NOT NULL,
	repository_name text NOT NULL,
	created_at timestamptz NOT NULL,
	fencing bigint NOT NULL CHECK (fencing >= 1),
	PRIMARY KEY (repository_id, ref)
);
CREATE INDEX git_staging_refs_created ON git_staging_refs (created_at);
