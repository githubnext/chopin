-- Server-issued monotonic generations for branch holds and staging refs, plus exclusive sweep
-- claim and retry-backoff metadata on staging refs so settlement and sweep deletion only ever
-- affect the exact row generation that was authorized or claimed and unconfirmed rows never block
-- later stale refs from sweeping. Additive: an earlier release ignores them.
CREATE SEQUENCE document_ref_hold_generations;
ALTER TABLE document_ref_holds
	ADD COLUMN generation bigint NOT NULL DEFAULT nextval('document_ref_hold_generations')
		CHECK (generation >= 1);

CREATE SEQUENCE git_staging_ref_generations;
ALTER TABLE git_staging_refs
	ADD COLUMN generation bigint NOT NULL DEFAULT nextval('git_staging_ref_generations')
		CHECK (generation >= 1),
	ADD COLUMN sweep_claim text,
	ADD COLUMN sweep_claim_fencing bigint CHECK (sweep_claim_fencing >= 1),
	ADD COLUMN sweep_claimed_at timestamptz,
	ADD COLUMN sweep_attempts integer NOT NULL DEFAULT 0 CHECK (sweep_attempts >= 0),
	ADD COLUMN next_sweep_at timestamptz;
