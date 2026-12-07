# Storage and persistence

This guide explains Chopin's PostgreSQL storage model, schema tables, browser cache, writer lease, and migration rollback procedures. It is for contributors modifying persistence logic and operators managing Chopin's PostgreSQL database. For server setup and environment variables, see [Self-hosting](self-hosting.md).

Chopin stores all durable state in PostgreSQL behind one internal interface (`StorageAdapter` in `apps/server/src/storage/port.ts`). PostgreSQL 17 is the only production storage driver; `MemoryStorage` exists solely for unit and contract tests.

Plaintext GitHub tokens, raw browser cookie secrets, open rooms, live cursors, and Copilot SDK sessions are never written to PostgreSQL. Stored credentials encrypt with `SESSION_ENCRYPTION_KEY`, kept outside the database (see [Session boundary](authentication.md#session-boundary)). Browsers keep a read-only cache in IndexedDB (see [Documents kept in the browser](#documents-kept-in-the-browser)); PostgreSQL remains the single source of truth.

## State model and adapter guarantees

Each document ("channel") stores a versioned JSON **sidecar** beside its Yjs document. The sidecar holds revisions, questions, shared drafts, comments, parent and child links, Model Context Protocol (MCP) replay records, task graphs, and active builds. PostgreSQL stores top-level Chat messages in `chat_entries` and strips them from `sidecar`, reassembling them on load (`loadStored` in `apps/server/src/plan/service.ts`). It also keeps each comment thread as a row of `channel_threads`, and the sidecar's `revision` and `documentSeq` in `channel_state`, so that typing writes only the threads it moves and those two values (see **Typing** under [PostgreSQL schema](#postgresql-schema)).

The storage adapter enforces these invariants:

- **Atomic fenced commits:** Every write checks the expected revision and the active server's writer lease fence. `collaboration.commit` saves Yjs updates, sidecars, and events in one transaction.
- **Monotonic Chat sequence numbers:** `transcriptSeq` (in the sidecar) and `chat_threads.last_seq` (migration `043_chat_thread_seq`) prevent reusing sequence numbers after retries or restarts.
- **Queued Planner messages:** `chat_queue` (migration `059_chat_queue`) stores server-only turn context for waiting messages. An `invoke_planner` instruction waiting for its Planner's machine keeps its row in `chat_queue_kept` instead (migration `113_chat_queue_caller`), storing the call time, sign-out generation, and OAuth grant for recheck before running; releases before migration `113` never read it. At startup, the lease holder opens unarchived documents with queued rows and starts them.
- **Kept Build plan clicks:** `build_holds` (migration `095_build_holds`) stores one **Build plan** click per document while its Planner sleeps (caller, repository, and 1-hour expiry). At startup, the lease holder rechecks each live click on an unarchived top-level document and re-requests its runner after reading the clicker's access. Each click ends once (built or with a reason) and stays until replaced by the next click.
- **Queued automatic instructions:** `planner_system_instructions` (migration `086_planner_system_instructions`) keeps automatic follow-ups separate from member messages. Each expires after one hour and can't request a runner. Rows track delivery eligibility (`eligible`), active prompt sends (`sending`), and unsent turn retries (`unsent_tries`, migration `093_planner_system_instruction_tries`) under the writer lease so server handovers neither lose, duplicate, nor retry an instruction more than three times.
- **Plan state:** `planState` in the sidecar tracks `draft` and `ready` marks plus the last 256 idempotency keys.
- **Conversation analysis (v2):** Separate durable queues in the sidecar track decision cards and [research offers](chat.md#research-offers-from-chat).
- **Non-blocking lease checks:** `leases.peek` reads `chopin:writer` without locks so standby handover servers never stall active traffic.

## Counters

Storage keeps these counters for each document:

- **Storage revision:** Increments on every durable channel commit.
- **Storage sequence:** Strictly orders all channel commits. Sidecar-only commits advance it without adding a `channel_updates` row.
- **Checkpoint `through_sequence` and Yjs epoch:** Tracks updates folded into the checkpoint and isolates incompatible collaborative histories.
- **Generated-description revision:** Tracks `document-summary@1` updates without bumping document revision or `updated_at`.

Archiving or restoring a document changes only `archived_at` and `updated_at`, not any counter. For the complete counter table, see [Architecture](architecture.md); for job generations, see [Background jobs](background-jobs.md).

## PostgreSQL schema

The migration runner records content checksums in `chopin_migrations`; editing an already-applied migration fails startup. The two tables that follow name every table the migrations keep. The first lists the core tables:

| Table                                                                                                 | What it stores                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `users` / `web_sessions`                                                                              | People who signed in with GitHub, and their browser sessions with expiry (`001`).                                                                                                                              |
| `channels`                                                                                            | One row per document: repository, title, creator, revision, and next update sequence (`001`); **Hierarchy and resets**, after the second table, covers its hierarchy, reset, and OS columns.                   |
| `channel_updates` / `channel_operations` / `channel_events`                                           | Each document's Yjs updates in order, the operation IDs recorded with the sequence and revision each produced, and its events with JSONB payloads (`001`).                                                     |
| `channel_snapshots`                                                                                   | The latest Yjs checkpoint per document: generation, revision, the update sequence it covers, source hash, and the encoded document (`001`).                                                                    |
| `channel_state`                                                                                       | Per-document JSONB sidecar (`001`), plus the Decisions inbox, transcript, and thread columns later migrations add (`017`, `058`, `061`, `062`, `117`).                                                         |
| `channel_threads`                                                                                     | One row per comment thread of a document, in order, with a SHA-256 digest of its record (`117`).                                                                                                               |
| `channel_slugs`                                                                                       | Each repository's document URL slugs: the canonical one, and earlier ones kept to redirect (`002`).                                                                                                            |
| `agent_state`                                                                                         | Each document's Planner owner session, generation, summary, transcript cursor, and status, `ready` or `unavailable` (`001`).                                                                                   |
| `storage_leases`                                                                                      | Named leases with an owner, fencing number, and expiry, such as the writer lease `chopin:writer` (`001`).                                                                                                      |
| `user_projects` / `user_navigation`                                                                   | Each person's ordered sidebar repositories, and the document they last opened (`003`; `009` adds a revision).                                                                                                  |
| `background_jobs` / `background_job_channels` / `background_job_targets` / `background_job_artifacts` | Background jobs with their state, claims, and attempts; each document's job revision and target generations; and each job's stored results (`004`).                                                            |
| `research_workspaces` / `research_turns` / `research_messages`                                        | `/research` requests per document, their turns, and their messages in order (`007`).                                                                                                                           |
| `experiments`                                                                                         | Codebase investigations per document, with a state from `requested` through `completed`, `failed`, `cancelled`, or `interrupted`, and a JSONB payload (`017`; `019` links the investigation's child document). |
| `machines`                                                                                            | Connected machines and pool runners (see **Pool runner columns on `machines`** in the list after the next table).                                                                                              |

The second table lists the other tables:

| Table                                                                                             | What it stores                                                                                                                                                                                                                            |
| ------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document_versions`                                                                               | Activity history: editing sessions with their authors in order of first edit (`103`), canonical MDX snapshot, revision, hash, and timestamps.                                                                                             |
| `planner_link_holds`                                                                              | Saved state for dropped `resumable-sessions` or zero-downtime handover remote Planner links (sessions, open questions, owed answers, handover deadline, fence). No secrets.                                                               |
| `planner_model_choices`                                                                           | Per-document model and reasoning-level selection, chooser, and timestamp.                                                                                                                                                                 |
| `planner_catalogs`                                                                                | Last model list reported per remote Planner account for instant picker display while reconnecting.                                                                                                                                        |
| `planner_credentials`                                                                             | SHA-256 digest, machine, document, requester (`063`), and expiry of short-lived `chopin_p_` credentials.                                                                                                                                  |
| `repository_logins`                                                                               | Per-launch PostgreSQL login (`060`) to a repository's Atomic database: role, database, repository, machine, launch, AES-GCM encrypted password, state, and deadline.                                                                      |
| `machine_databases`                                                                               | Legacy per-machine store table retained for schema compatibility (pool runners use `repository_logins`).                                                                                                                                  |
| `ai_credentials`                                                                                  | Per-user encrypted API keys or OAuth tokens for `github-copilot`, `openai`, `anthropic`, `chatgpt`, and `claude`, plus `last_used_at` and `rejected_at`.                                                                                  |
| `ai_placeholders`                                                                                 | SHA-256 digests of active AI proxy stand-in tokens bound to `owner`, `account`, and `archive_generation`.                                                                                                                                 |
| `copilot_answers`                                                                                 | 30-minute cached Copilot access (`access` or `none`) and model list keyed by token or account SHA-256 (no tokens stored).                                                                                                                 |
| `ai_usage`                                                                                        | Proxied AI request ledger (`pending`, `ok`, `error`, `unsent`, or `unknown`, status, and token counts; purged after 90 days; no prompts).                                                                                                 |
| `mcp_sessions` / `mcp_invocations`                                                                | Active `/mcp` sessions (30-day expiry) and 7-day `invoke_planner` idempotency records (no instruction text).                                                                                                                              |
| `planner_system_instructions`                                                                     | Automatic follow-ups waiting for a sleeping Planner (`086`): instruction text, request key, focused child, eligibility, send mark, delivery, and unsent tries (`093`), each kept for one hour.                                            |
| `decision_seen` / `decision_history`                                                              | Per-user Decisions inbox seen marks (`058`) and indexed settled decision summaries (`061`) for inbox search.                                                                                                                              |
| `chat_entries` / `chat_threads` / `chat_queue` / `chat_queue_kept` / `chat_session_state`         | Top-level Chat rows (`062`), Chat threads and compaction or fork state (`037`; `042` and `043` added notes and `last_seq`), and queued Planner messages (`059`; `113` added `chat_queue_kept` for waiting `invoke_planner` instructions). |
| `build_holds`                                                                                     | **Build plan** clicks kept until the document's Planner runs (`095`), one per document, with how the last one ended (built, or why not).                                                                                                  |
| `decision_answers` / `chat_attachments` / `plan_images`                                           | Pending and delivered Planner decision answers, uploaded Chat files (`036`; `040` added original dimensions), and SHA-256-keyed document images.                                                                                          |
| `pool_pairing_keys` / `pool_status_tokens` / `pool_scaler_tokens`                                 | Digests of operator one-time pool pairing keys (`065`), read-only status tokens (`065`), and scaler tokens (`068`).                                                                                                                       |
| `pool_attestations`                                                                               | Fenced or paired Azure VM resource IDs (`068`) ensuring each VM pairs by attestation at most once.                                                                                                                                        |
| `pool_vm_mappings` / `pool_vm_tombstones`                                                         | Each Linux pool VM's Azure resource ID mapped to its VM UUID by the scaler before the VM pairs, marked used after it pairs, and the UUIDs fenced for good (`080`).                                                                        |
| `pool_image_challenges` / `pool_pair_nonces`                                                      | Key-registration challenges issued to pool image helpers (payload, purpose, expiry, use timestamp; no signatures) and accepted pairing nonces kept until expiry (`080`).                                                                  |
| `snapshot_state` / `snapshot_generations`                                                         | Per-document snapshot chain state and pending notices, plus recorded saved generations with digests, manifest SHA-256s, signer key IDs, and restore alias links (`081`).                                                                  |
| `builder_leases` / `snapshot_bases`                                                               | Single-use pool builder leases (`084`; `094` adds `started_at` and `wanted_revision`, `134` adds `ended_at`) and immutable recorded repository bases (`blueprint` or `clone-only`, digests, and content IDs).                             |
| `snapshot_collections` / `snapshot_storage`                                                       | In-flight snapshot store cleanup scopes (`epoch` and deletion plan) and post-cleanup per-document byte and object measurements (`120`).                                                                                                   |
| `snapshot_keys` / `snapshot_base_keys` / `snapshot_deployment`                                    | Wrapped per-document disk/memory data keys (`127`), wrapped per-repository base keys (`130`), and the singleton deployment ID binding wrapped base keys (`130`).                                                                          |
| `snapshot_memory` / `snapshot_memory_consumed` / `snapshot_memory_write_keys`                     | Recorded sleep memory images (`128`; `129` adds `config_bytes`), one-time memory restore consumption records (`128`), and per-runner memory write key issuances and storage prefixes (`129`).                                             |
| `fork_copies`                                                                                     | Single-use fork-copier leases copying sealed saved points into new forked documents (`132`).                                                                                                                                              |
| `pool_caps` / `pool_size`                                                                         | Per-user pool concurrency overrides (`065`) and operator-configured per-OS runner core counts (`075`, seeded at 8 cores each).                                                                                                            |
| `snapshot_base_asks`                                                                              | When a Planner last asked for each repository's pool base, by OS and pool image, and the repository's name then (`094`), by the database's clock: which bases a push or the daily pass builds again.                                      |
| `snapshot_base_pushes`                                                                            | Pushes that changed a repository's setup, from the GitHub App's webhook (`094`): kept once by the commits they moved the default branch from and to and GitHub's time of the push, and taken once by the writer.                          |
| `snapshot_base_wanted`                                                                            | Bases queued for rebuild by setup-changing pushes (`094`), ordered by a database sequence until a post-push build finishes.                                                                                                               |
| `login_rests` / `signed_out_everywhere` / `revocations_owed`                                      | Active Planner turns holding signed-out logins until completion (`090`), per-user sign-out-everywhere timestamps (`090`), and sealed GitHub credentials awaiting upstream grant revocation (`097`).                                       |
| `credential_forms` / `credential_retirements` / `credential_custody` / `credential_legacy_claims` | Fenced credential sealing forms, active form retirements, in-flight provider-token custody records, and pre-fence legacy refresh-token claims (`115`).                                                                                    |
| `allowed_teams` / `github_refusals`                                                               | Bound GitHub organization and team IDs for `GITHUB_ALLOWED_TEAMS` (`072`), and recorded GitHub token revocations (`073`) with refusals pending GitHub's answer (`085`).                                                                   |
| `oauth_clients` / `oauth_grants`                                                                  | Apps registered with Chopin's OAuth authorization server, and people's grants to them (`078`): codes as SHA-256 digests, no tokens. `079` records when the person first saw each grant, for the new-app notice.                           |
| `oauth_dpop_proofs`                                                                               | DPoP proofs that OAuth requests used, kept until their window closes so none works twice (`083`). A grant's DPoP key thumbprint is `oauth_grants.dpop_jkt`.                                                                               |
| `oauth_sign_outs`                                                                                 | Browser sign-ins that signed out, or whose person GitHub refused, so an app approval begun in one is refused when it would be stored; each kept for a day, and at least as long as its sign-in's row (`078`).                             |
| `document_refs` / `document_pull_request_branches`                                                | Git proxy ref ownership (`087`): each branch's owning document, its confirmed commit and creation epoch, and each document's pull requests by branch.                                                                                     |
| `document_ref_holds` / `git_staging_refs`                                                         | The one push or pull-request write in flight per branch (`087`, settled as unknown if its process stops) and staging refs recorded before each pack upload.                                                                               |
| `github_revocations`                                                                              | GitHub App webhook revocations taken, by delivery ID, each with its time and refusal, kept 7 days so a redelivery refuses nothing anew (`082`).                                                                                           |
| `oauth_device_requests`                                                                           | Device sign-ins waiting for a person's decision (`088`): device codes as SHA-256 digests, user codes as keyed digests, removed an hour after they expire.                                                                                 |
| `workflow_run_stages` / `planner_deferred_turns`                                                  | Legacy compatibility tables (no longer written; old deferred turns retire at startup).                                                                                                                                                    |

Keep these additional schema details in mind:

- **Pool runner columns on `machines`:** Migrations `064`, `066`, `068`, `069`, `070`, `071`, `074`, and `076` track pool kind, capabilities, attestation resource ID, drain state, token rotation, one-pool cleanup (`071` dropped `machine_choices`, `machine_favorites`, and `machines.shared`), runner lease, spend, and save state (`074`), and revocation of legacy user machines (`076_person_machines_revoked`). Migration `080` adds the paired VM's UUID, its image helper's public key, and `superseded_resource_id`, the resource ID a revoked machine gave up to a new VM at that resource.
- **Inbox and Chat performance:** JavaScript maintains `channel_state.unanswered_decisions`, `open_cards` (`058`), and `decision_history` (`061`) (sanitizing NULs and lone surrogates for `JSONB`) so the Decisions inbox never reads sidecars. `chat_entries` (`062`) updates only changed transcript rows and keeps `sidecar_core` without the transcript; document edits preserve existing Chat (`transcriptKept`) and move `transcript_revision` forward without rewriting rows unless behind. Unrepresentable transcripts stay in the sidecar. To roll back past migration `062`, see [Roll back past migration 062](#rolling-back-past-migration-062).
- **Typing:** Each comment thread is a row in `channel_threads` (`117`), and `channel_state` stores `plan_revision`, `document_seq`, and `threads_revision`. Whole-sidecar saves write changed threads and both counters while leaving the sidecar's `threads` list empty (unrepresentable threads remain in the sidecar). Typing batches that move only threads and advance those two counters commit alone (`CommitChannel.anchors`) if `threads_revision` matches the prior revision; loads use the rows when current and fall back to the sidecar otherwise.
- **Hierarchy and resets:** `channels.parent_channel_id` enforces one-level, same-repository nesting; `channels.archive_generation` fences AI launches on archive; `channels.planner_reset_at` (`052`) discards stale Planner workspaces; `channels.os_fixed` (`077`) marks a document whose runner OS can no longer change.
- **Image thumbnails:** Originals store once and resize on demand in memory (`?w=WIDTH`, widths `64`–`1024`; animated GIFs remain untouched).
- **AI connections (`126`):** Each `ai_credentials` row carries the account id a launch's grants name it by (`account`), bound to the row's person, provider and sealed values by an HMAC under a key derived from `SESSION_ENCRYPTION_KEY` (`account_mac`). Where the binding doesn't verify, as on a row written before `126`, the account id comes from the sealed bytes, as before. A trigger gives `lineage` a new value on every write that changes the sealed values, except a move to another credential form, so a renewal stores its tokens only over the row it read, and a move in between doesn't stop it.

## Checkpoints, recovery, archival, and deletion

- **Checkpointing and tail retention:** Checkpoints atomically replace the prior checkpoint and prune `channel_updates` at or below `through_sequence - 200` (retaining up to 200 sequence positions without pruning `channel_operations`, `channel_events`, or MCP replay records). That tail lets a standby takeover apply only incremental `delta` updates when checkpoints ran after its pre-read, falling back to full checkpoint recovery if its cursor is older; cold loads still read only updates strictly after `through_sequence`.
- **Checkpoint triggers:** Because every acknowledged update is already durable in `channel_updates`, open documents checkpoint after 2 seconds without edits, after 30 seconds of uncheckpointed updates (counted from the first commit or open), or after 100 updates; no-op commits never delay a checkpoint. Closing a document also checkpoints it unless a graceful handover's pre-cut `settle` pass already checkpointed it with fewer than 100 updates since.
- **Editing history (`document_versions`):** Records editing bursts outside the commit critical path (human edits grouped together, Chopin edits separate; a session ends after 10 minutes idle or 10 minutes max, and restores start a new session). Chopin writes a session row on first change and at most every 30 seconds while edits continue, never writing an older revision over a newer session; `version-summary@1` writes summaries lazily when someone opens **History**.
- **Recovery:** Opening a document reads metadata, sidecar, checkpoint, updates, events, and Planner state in one `REPEATABLE READ` snapshot, loading `chat_entries` in parallel while restoring Yjs and MDX so `plan:open` responds quickly.
- **Archival and deletion:** Archiving is reversible and idempotent. Deleting a top-level document permanently removes it and all child documents in one fenced transaction (clearing `ON DELETE RESTRICT` research and investigation links first, then cascading all rows). Deleted IDs stay cached in memory for 10 minutes for idempotency.

## Documents kept in the browser

Browsers cache opened documents in IndexedDB (`chopin-documents` in `apps/web/src/document-cache.ts`). Each cache entry stores Yjs state, epoch, and a static top-screen snapshot (`apps/web/src/first-screen.ts`, stripped of scripts, handlers, and inputs and rendered in a closed shadow root for matching app build, theme, and viewport) so reopens paint immediately while `plan:open` fetches diffs.

The browser cache enforces these bounds and safety rules:

- **Never an authority:** Writes occur only after 2 seconds quiet with zero unacknowledged edits. Epoch mismatches discard the cache and load fresh from the server.
- **Per-account isolation and refusals:** Entries are keyed by account. Sign-out, account switch, or any `403`, `404`, or room refusal deletes cached copies immediately and writes a refusal marker across tabs (covering renamed slugs as well).
- **Size bounds:** Skips documents whose Yjs state exceeds 4 MiB, evicts least-recently-used (LRU) entries when the cache exceeds 64 MiB total or 100 documents, and degrades cleanly when browser storage is blocked or full.

## Writer lease and migrations

Only one Chopin server process writes to PostgreSQL at a time, enforced by the `chopin:writer` lease (30-second time to live (TTL), renewed every 10 seconds on a dedicated connection). Each write holds the lease row `FOR KEY SHARE`, so a takeover waits for in-flight writes while renewals don't stall behind them.

Standby `HANDOVER=wait` processes listen on PostgreSQL `NOTIFY` (`chopin_writer_lease`) for immediate wakeups when the active writer releases the lease, while continuing to poll lock-free with `leases.peek` every 100 ms as a backstop for expiry or a dropped listener. A server started without `HANDOVER=wait` while the lease is held waits up to the remaining TTL (at most 30 seconds) for a stopped holder and exits only if a running server still renews it.

Writes also take the lease's advisory lock:

- **Shared:** a document's commit, its checkpoint, a pool machine's lease, spend, or Planner record, the write or removal of a document's Planner link hold, a Copilot token answer's write or removal (`copilot_answers`, serialized per key), and a document's system-instruction delivery steps (`allow`, `claim`, `sending`, and `settle`, serialized per document; `keep` and `expire` stay exclusive). A commit that changes the document's title finds so under its channel's lock and starts again exclusive, as it reserves a slug among the repository's documents. These lock every row or key they decide on, so writes to different documents, machines, and token keys run at the same time.
- **Exclusive:** every other write. It waits for the shared writes already in progress, and shared writes that start after it wait for it.

The server checks the lease in the same transaction that marks a runner spent, saves its Planner's record, or creates, changes, or deletes a repository login record. An outgoing server can't make these changes after another server takes the lease. This check protects the records in Chopin's database, not the roles on a separate repository database server.

Migrations read only `STORAGE_DRIVER` and `DATABASE_URL`, so they run before you configure GitHub or an AI model. To run them manually from source, run:

```bash
bun run migrate
```

The Docker image runs migrations automatically at startup unless its command is overridden. To run the PostgreSQL storage contract test suite, run:

```bash
bun run test:postgres
```

<a id="rolling-back-past-migration-062"></a>

## Roll back past migration 062

A Chopin release older than migration `062_chat_entries` refuses to start on a database where migration `062` ran and can't read documents whose sidecars omit the transcript.

To roll back to a pre-062 release, stop every Chopin server and run the following single transaction. It copies each transcript from `chat_entries` back into `sidecar` only where rows match the document's revision (leaving any sidecar written since by an earlier release untouched), builds the JSON as raw text to preserve NULs and lone surrogates, and removes migration `062`:

```sql
BEGIN;
LOCK TABLE channels, channel_state, chat_entries IN ACCESS EXCLUSIVE MODE;
UPDATE channel_state
SET sidecar = to_jsonb(
	left(channel_state.sidecar_core #>> '{}', -1)
	|| CASE WHEN channel_state.sidecar_core #>> '{}' = '{}' THEN '' ELSE ',' END
	|| '"transcript":['
	|| coalesce((
		SELECT string_agg(chat_entries.entry, ',' ORDER BY chat_entries.ord)
		FROM chat_entries WHERE chat_entries.channel_id = channel_state.channel_id
	), '')
	|| ']}'
)
FROM channels
WHERE channels.id = channel_state.channel_id
	AND channel_state.sidecar_core IS NOT NULL
	AND channel_state.transcript_revision = channels.revision;
DROP TABLE chat_entries;
ALTER TABLE channel_state DROP COLUMN sidecar_core, DROP COLUMN transcript_revision;
DELETE FROM chopin_migrations WHERE id = '062_chat_entries';
COMMIT;
```

Checkpoints need no changes, and upgrading again later re-applies migration `062` cleanly.

<a id="rolling-back-past-migration-117"></a>

## Roll back past migration 117

Migration `117_channel_threads` only adds a table and columns. A document's comment threads are kept in their rows, and its sidecar keeps none of them: the sidecar's `threads` is an empty list, its last field. Typing moves threads in their rows and leaves the sidecar's `revision` and `documentSeq` as of the last whole save. A whole save happens on every Chat save, comment, and Planner change, and a server that stops cleanly saves every open document whole.

Rolling back to a release whose own code includes migration `117` needs nothing: it reads every thread from its row. A release that only carries the migration file, as a fallback built from an older release does, reads threads from the sidecar: run the following two transactions, putting the threads back and then raising revisions, before it starts.

A release without 117's code opens every document from its sidecar. Before such a release starts, stop every Chopin server and run these transactions in order.

First, put every document's threads back in its sidecar from its rows, where the rows are true at the document's revision. It replaces the empty list that ends the sidecar, and the copy of the sidecar beside its Chat's rows (`sidecar_core`), with the rows in order, as text, so a thread that a `jsonb` value can't hold is put back as written:

```sql
BEGIN;
LOCK TABLE channel_state IN ACCESS EXCLUSIVE MODE;
WITH held AS (
	SELECT
		channel_state.channel_id,
		'"threads":' || coalesce((
			SELECT '[' || string_agg(record, ',' ORDER BY ord) || ']'
			FROM channel_threads
			WHERE channel_threads.channel_id = channel_state.channel_id
		), '[]') || '}' AS threads
	FROM channel_state
	JOIN channels ON channels.id = channel_state.channel_id
	WHERE channel_state.threads_revision = channels.revision
)
UPDATE channel_state
SET
	sidecar = CASE
		WHEN jsonb_typeof(sidecar) = 'string' AND right(sidecar #>> '{}', 14) = ',"threads":[]}'
		THEN to_jsonb(left(sidecar #>> '{}', -13) || held.threads)
		ELSE sidecar
	END,
	sidecar_core = CASE
		WHEN jsonb_typeof(sidecar_core) = 'string'
			AND right(sidecar_core #>> '{}', 14) = ',"threads":[]}'
		THEN to_jsonb(left(sidecar_core #>> '{}', -13) || held.threads)
		ELSE sidecar_core
	END
FROM held
WHERE channel_state.channel_id = held.channel_id;
COMMIT;
```

Then raise revisions. A release without `117`'s code reads thread positions as of the last whole save and re-anchors threads on open; after a crash, the sidecar's `revision` might lag behind `plan_revision` that agents already read. This transaction sets `revision` one past the newer of the sidecar and `plan_revision`, sets `documentSeq` to the newer of the two, and clears `threads_revision` so later releases read the raised sidecar:

```sql
BEGIN;
LOCK TABLE channel_state IN ACCESS EXCLUSIVE MODE;
UPDATE channel_state
SET
	sidecar = to_jsonb(regexp_replace(
		sidecar #>> '{}',
		'^\{"version":1,"revision":[0-9]+,"documentSeq":[0-9]+',
		'{"version":1,"revision":' || (greatest(
			substring(sidecar #>> '{}' from '^\{"version":1,"revision":([0-9]+),')::bigint,
			plan_revision
		) + 1) || ',"documentSeq":' || greatest(
			substring(sidecar #>> '{}' from '^\{"version":1,"revision":[0-9]+,"documentSeq":([0-9]+)')::bigint,
			document_seq
		)
	)),
	sidecar_core = CASE WHEN sidecar_core IS NULL THEN NULL ELSE to_jsonb(regexp_replace(
		sidecar_core #>> '{}',
		'^\{"version":1,"revision":[0-9]+,"documentSeq":[0-9]+',
		'{"version":1,"revision":' || (greatest(
			substring(sidecar_core #>> '{}' from '^\{"version":1,"revision":([0-9]+),')::bigint,
			plan_revision
		) + 1) || ',"documentSeq":' || greatest(
			substring(sidecar_core #>> '{}' from '^\{"version":1,"revision":[0-9]+,"documentSeq":([0-9]+)')::bigint,
			document_seq
		)
	)) END,
	threads_revision = NULL
WHERE plan_revision IS NOT NULL
	AND jsonb_typeof(sidecar) = 'string'
	AND sidecar #>> '{}' ~ '^\{"version":1,"revision":[0-9]+,"documentSeq":[0-9]+';
COMMIT;
```

An earlier release that lists migration `117` (a fallback branch that carries the migration file) can start after that. Its first save of a document writes the sidecar whole and moves the document's revision past the rows', so a later release reads the sidecar again.

A release older than migration `117` refuses to start on a database where `117` ran. To roll back to one, also run this transaction after the preceding transaction:

```sql
BEGIN;
DROP TABLE channel_threads;
ALTER TABLE channel_state
	DROP COLUMN threads_revision,
	DROP COLUMN plan_revision,
	DROP COLUMN document_seq;
DELETE FROM chopin_migrations WHERE id = '117_channel_threads';
COMMIT;
```

Upgrading again later re-applies migration `117` cleanly, and each document reads its threads from its sidecar until its next save.

## A live database from an earlier release

Earlier Chopin releases stored queued Planner turns in `planner_deferred_turns`. At startup under the writer lease, `deferredTurns.retire` closes open `waiting` rows as `cancelled` and `started` rows as `interrupted` without dropping the table, leaving old Chat messages readable and keeping rollback safe.
