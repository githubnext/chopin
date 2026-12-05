# Storage and persistence

This guide explains Chopin's PostgreSQL storage model, schema tables, browser cache, writer lease, and migration rollback procedures. It is for contributors modifying persistence logic and operators managing Chopin's PostgreSQL database. For server setup and environment variables, see [Self-hosting](self-hosting.md).

Chopin stores all durable state in PostgreSQL behind one internal interface (`StorageAdapter` in `apps/server/src/storage/port.ts`). PostgreSQL 17 is the only production storage driver; `MemoryStorage` exists solely for unit and contract tests.

Plaintext GitHub tokens, raw browser cookie secrets, open rooms, live cursors, and Copilot SDK sessions are never written to PostgreSQL. Stored credentials encrypt with `SESSION_ENCRYPTION_KEY`, kept outside the database (see [Session boundary](authentication.md#session-boundary)). Browsers keep a read-only cache in IndexedDB (see [Documents kept in the browser](#documents-kept-in-the-browser)); PostgreSQL remains the single source of truth.

## State model and adapter guarantees

Each document ("channel") stores a versioned JSON **sidecar** beside its Yjs document. The sidecar holds revisions, questions, shared drafts, comments, parent and child links, Model Context Protocol (MCP) replay records, task graphs, and active builds. PostgreSQL stores top-level Chat messages in `chat_entries` and strips them from `sidecar`, reassembling them on load (`loadStored` in `apps/server/src/plan/service.ts`).

The storage adapter enforces these invariants:

- **Atomic fenced commits:** Every write checks the expected revision and the active server's writer lease fence. `collaboration.commit` saves Yjs updates, sidecars, and events in one transaction.
- **Monotonic Chat sequence numbers:** `transcriptSeq` (in the sidecar) and `chat_threads.last_seq` (migration `043_chat_thread_seq`) prevent reusing sequence numbers after retries or restarts.
- **Queued Planner messages:** `chat_queue` (migration `059_chat_queue`) stores server-only turn context for waiting messages. At startup, the lease holder opens unarchived documents with queued rows and starts them.
- **Queued automatic instructions:** `planner_system_instructions` (migration `086_planner_system_instructions`) keeps automatic follow-ups separate from member messages. Each expires after one hour and cannot request a runner. A row records whether a person's request let it through (`eligible`) and whether a delivery attempt began sending its prompt (`sending`), so another server process neither loses nor repeats it. The writer lease protects acceptance and delivery records.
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

The migration runner records content checksums in `chopin_migrations`; editing an already-applied migration fails startup. The following table summarizes key tables beyond the core channels, checkpoints, updates, events, operations, sessions, machines, and background jobs tables:

| Table                                                                 | What it stores                                                                                                                                                                                                  |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document_versions`                                                   | Activity history: editing sessions with author, canonical MDX snapshot, revision, hash, and timestamps.                                                                                                         |
| `planner_link_holds`                                                  | Saved state for dropped `resumable-sessions` or zero-downtime handover remote Planner links (sessions, open questions, owed answers, handover deadline, fence). No secrets.                                     |
| `planner_model_choices`                                               | Per-document model and reasoning-level selection, chooser, and timestamp.                                                                                                                                       |
| `planner_catalogs`                                                    | Last model list reported per remote Planner account for instant picker display while reconnecting.                                                                                                              |
| `planner_credentials`                                                 | SHA-256 digest, machine, document, requester (`063`), and expiry of short-lived `chopin_p_` credentials.                                                                                                        |
| `repository_logins`                                                   | Per-launch PostgreSQL login (`060`) to a repository's Atomic database: role, database, repository, machine, launch, AES-GCM encrypted password, state, and deadline.                                            |
| `machine_databases`                                                   | Legacy per-machine store table retained for schema compatibility (pool runners use `repository_logins`).                                                                                                        |
| `ai_credentials`                                                      | Per-user encrypted API keys or OAuth tokens for `github-copilot`, `openai`, `anthropic`, `chatgpt`, and `claude`, plus `last_used_at` and `rejected_at`.                                                        |
| `ai_placeholders`                                                     | SHA-256 digests of active AI proxy stand-in tokens bound to `owner`, `account`, and `archive_generation`.                                                                                                       |
| `copilot_answers`                                                     | 30-minute cached Copilot access (`access` or `none`) and model list keyed by token or account SHA-256 (no tokens stored).                                                                                       |
| `ai_usage`                                                            | Proxied AI request ledger (`pending`, `ok`, `error`, `unsent`, or `unknown`, status, and token counts; purged after 90 days; no prompts).                                                                       |
| `mcp_sessions` / `mcp_invocations`                                    | Active `/mcp` sessions (30-day expiry) and 7-day `invoke_planner` idempotency records (no instruction text).                                                                                                    |
| `planner_system_instructions`                                         | Automatic follow-ups waiting for a sleeping Planner (`086`): instruction text, request key, focused child, eligibility, send mark, and delivery, each kept for one hour.                                        |
| `decision_seen` / `decision_history`                                  | Per-user Decisions inbox seen marks (`058`) and indexed settled decision summaries (`061`) for inbox search.                                                                                                    |
| `chat_entries` / `chat_threads` / `chat_queue` / `chat_session_state` | Top-level Chat rows (`062`), Chat threads and compaction or fork state (`037`; `042` and `043` added notes and `last_seq`), and queued Planner messages (`059`).                                                |
| `decision_answers` / `chat_attachments` / `plan_images`               | Pending and delivered Planner decision answers, uploaded Chat files (`036`; `040` added original dimensions), and SHA-256-keyed document images.                                                                |
| `pool_pairing_keys` / `pool_status_tokens` / `pool_scaler_tokens`     | Digests of operator one-time pool pairing keys (`065`), read-only status tokens (`065`), and scaler tokens (`068`).                                                                                             |
| `pool_attestations`                                                   | Fenced or paired Azure VM resource IDs (`068`) ensuring each VM pairs by attestation at most once.                                                                                                              |
| `pool_caps` / `pool_size`                                             | Per-user pool concurrency overrides (`065`) and operator-configured per-OS runner core counts (`075`, seeded at 8 cores each).                                                                                  |
| `allowed_teams` / `github_refusals`                                   | Bound GitHub organization and team IDs for `GITHUB_ALLOWED_TEAMS` (`072`), and recorded GitHub token revocations (`073`) with refusals pending GitHub's answer (`085`).                                         |
| `oauth_clients` / `oauth_grants`                                      | Apps registered with Chopin's OAuth authorization server, and people's grants to them (`078`): codes as SHA-256 digests, no tokens. `079` records when the person first saw each grant, for the new-app notice. |
| `oauth_dpop_proofs`                                                   | DPoP proofs that OAuth requests used, kept until their window closes so none works twice (`083`). A grant's DPoP key thumbprint is `oauth_grants.dpop_jkt`.                                                     |
| `document_refs` / `document_pull_request_branches`                    | Git proxy ref ownership (`087`): each branch's owning document, its confirmed commit and creation epoch, and each document's pull requests by branch.                                                           |
| `document_ref_holds` / `git_staging_refs`                             | The one push or pull-request write in flight per branch (`087`, settled as unknown if its process stops) and staging refs recorded before each pack upload.                                                     |
| `github_revocations`                                                  | GitHub App webhook revocations taken, by delivery ID, each with its time and refusal, kept 7 days so a redelivery refuses nothing anew (`082`).                                                                 |
| `oauth_device_requests`                                               | Device sign-ins waiting for a person's decision (`088`): device codes as SHA-256 digests, user codes as keyed digests, removed an hour after they expire.                                                       |
| `workflow_run_stages` / `planner_deferred_turns`                      | Legacy compatibility tables (no longer written; old deferred turns retire at startup).                                                                                                                          |

Keep these additional schema details in mind:

- **Pool runner columns on `machines`:** Migrations `064`, `066`, `068`, `069`, `070`, `071`, `074`, and `076` track pool kind, capabilities, attestation resource ID, drain state, token rotation, one-pool cleanup (`071` dropped `machine_choices`, `machine_favorites`, and `machines.shared`), runner lease, spend, and save state (`074`), and revocation of legacy user machines (`076_person_machines_revoked`). Migration `080` adds the paired VM's UUID, its image helper's public key, and `superseded_resource_id`, the resource ID a revoked machine gave up to a new VM at that resource.
- **Inbox and Chat performance:** JavaScript code maintains `channel_state.unanswered_decisions`, `open_cards` (`058`), and `decision_history` (`061`), sanitizing NULs and lone surrogates for `JSONB`, so the Decisions inbox never reads sidecars. `chat_entries` (`062`) updates only changed transcript rows and stores `sidecar_core` without the transcript; to roll back past migration `062`, see [Rolling back past migration 062](#rolling-back-past-migration-062).
- **Hierarchy and resets:** `channels.parent_channel_id` enforces one-level, same-repository nesting; `channels.archive_generation` fences AI launches on archive; `channels.planner_reset_at` (`052`) discards stale Planner workspaces.
- **Image thumbnails:** Originals store once and resize on demand in memory (`?w=WIDTH`, widths `64`–`1024`; animated GIFs remain untouched).

## Checkpoints, recovery, archival, and deletion

- **Checkpointing:** Atomically replaces the prior checkpoint and deletes covered `channel_updates` rows without pruning `channel_operations`, `channel_events`, or MCP replay records. `document_versions` records editing sessions separately outside the commit critical path (10-minute same-author session window; `version-summary@1` writes summaries lazily when someone opens **History**).
- **Recovery:** Opening a document reads metadata, sidecar, checkpoint, updates, events, and Planner state in one `REPEATABLE READ` snapshot, loading `chat_entries` in parallel while restoring Yjs and MDX so `plan:open` responds quickly.
- **Archival and deletion:** Archiving is reversible and idempotent. Deleting a top-level document permanently removes it and all child documents in one fenced transaction (clearing `ON DELETE RESTRICT` research and investigation links first, then cascading all rows). Deleted IDs stay cached in memory for 10 minutes for idempotency.

## Documents kept in the browser

Browsers cache opened documents in IndexedDB (`chopin-documents` in `apps/web/src/document-cache.ts`). Each cache entry stores Yjs state, epoch, and a static top-screen snapshot (`apps/web/src/first-screen.ts`, stripped of scripts, handlers, and inputs and rendered in a closed shadow root for matching app build, theme, and viewport) so reopens paint immediately while `plan:open` fetches diffs.

The browser cache enforces these bounds and safety rules:

- **Never an authority:** Writes occur only after 2 seconds quiet with zero unacknowledged edits. Epoch mismatches discard the cache and load fresh from the server.
- **Per-account isolation and refusals:** Entries are keyed by account. Sign-out, account switch, or any `403`, `404`, or room refusal deletes cached copies immediately and writes a refusal marker across tabs (covering renamed slugs as well).
- **Size bounds:** Skips documents whose Yjs state exceeds 4 MiB, evicts least-recently-used (LRU) entries when the cache exceeds 64 MiB total or 100 documents, and degrades cleanly when browser storage is blocked or full.

## Writer lease and migrations

Only one Chopin server process writes to PostgreSQL at a time, enforced by the `chopin:writer` lease, which has a 30-second time to live (TTL) and renews every 10 seconds on a dedicated connection. Writes acquire `FOR KEY SHARE` plus an advisory lock so renewals don't stall behind writes, and standby `HANDOVER=wait` processes poll lock-free with `leases.peek`.

The server checks the lease in the same transaction that marks a runner spent, saves its Planner's record, or creates, changes, or deletes a repository login record. An outgoing server cannot make these changes after another server takes the lease. This check protects the records in Chopin's database, not the roles on a separate repository database server.

Migrations read only `STORAGE_DRIVER` and `DATABASE_URL`, so they run before you configure GitHub or an AI model. To run them manually from source, run:

```bash
bun run migrate
```

The Docker image runs migrations automatically at startup unless its command is overridden. To run the PostgreSQL storage contract test suite, run:

```bash
bun run test:postgres
```

## Rolling back past migration 062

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

## A live database from an earlier release

Earlier Chopin releases stored queued Planner turns in `planner_deferred_turns`. At startup under the writer lease, `deferredTurns.retire` closes open `waiting` rows as `cancelled` and `started` rows as `interrupted` without dropping the table, leaving old Chat messages readable and keeping rollback safe.
