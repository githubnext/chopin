-- What Chopin's git proxy decides a push by. document_refs is the document that owns each branch it
-- pushed through the proxy: the commit GitHub confirmed for that document's last push, recorded only
-- from GitHub's answer "ok". Chopin assigns a new epoch from document_ref_epochs whenever it records a
-- creation GitHub confirmed, so a record a push was decided against is never moved after anyone else
-- created the branch again, even at the same commit. document_pull_request_branches is each
-- document's pull requests and their branches, recorded only while the document owns the branch.
-- document_ref_holds is the one operation on a branch in flight: written before it is sent to GitHub,
-- and settled by its holder, or as unknown by whoever takes the branch after it expires.
-- git_staging_refs is each staging ref the proxy uploads a pack to before any branch moves, written
-- before the upload and deleted with the ref, so a sweep can delete one a crash left. Additive: an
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

CREATE TABLE document_ref_holds (
	repository_id text NOT NULL,
	ref text NOT NULL CHECK (ref LIKE 'refs/heads/%'),
	holder text NOT NULL,
	document_id text NOT NULL,
	operation text NOT NULL
		CHECK (operation IN ('create', 'update', 'delete', 'fast-forward', 'pull-request')),
	epoch bigint CHECK (epoch >= 1),
	until timestamptz NOT NULL,
	resolved boolean NOT NULL DEFAULT false,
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
