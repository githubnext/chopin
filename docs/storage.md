# Storage and persistence

Chopin stores all durable state in PostgreSQL behind one internal interface (`StorageAdapter` in `apps/server/src/storage/port.ts`). PostgreSQL 17 is the only production storage driver; `MemoryStorage` exists solely for unit and contract tests.

Plaintext GitHub tokens, raw browser cookie secrets, open rooms, live cursors, and Copilot SDK sessions are never written to PostgreSQL. Stored credentials encrypt with `SESSION_ENCRYPTION_KEY`, kept outside the database ([Session boundary](authentication.md#session-boundary)). Browsers keep a read-only cache in IndexedDB ([Documents kept in the browser](#documents-kept-in-the-browser)); PostgreSQL remains the only authority.

## State model and adapter guarantees

Each document ("channel") stores a versioned JSON **sidecar** beside its Yjs document holding revisions, questions, shared drafts, comments, parent/child links, MCP replay records, task graphs, and active builds. PostgreSQL stores top-level Chat messages in `chat_entries` and strips them from `sidecar`, reassembling them on load (`loadStored` in `apps/server/src/plan/service.ts`).

- **Atomic fenced commits:** Every write checks expected revision and the active server's writer lease fence. `collaboration.commit` saves Yjs updates, sidecars, and events in one transaction.
- **Monotonic Chat sequence numbers:** `transcriptSeq` (sidecar) and `chat_threads.last_seq` (migration `043_chat_thread_seq`) prevent reusing sequence numbers after Retries or restarts.
- **Queued Planner messages:** `chat_queue` (migration `059_chat_queue`) stores server-only turn context for messages waiting in line; on startup the lease holder opens unarchived documents with queued rows and starts them.
- **Plan state:** `planState` in the sidecar tracks `draft`/`ready` marks and the last 256 idempotency keys.
- **Conversation analysis (v2):** Separate durable queues in the sidecar track decision cards and [research offers](chat.md#research-offers-from-chat).
- **Non-blocking lease checks:** `leases.peek` reads `chopin:writer` without locks so standby handover servers never stall active traffic.

## Counters

- **Storage revision:** Increments on every durable channel commit.
- **Storage sequence:** Strictly orders all channel commits (sidecar-only commits advance it without adding a `channel_updates` row).
- **Checkpoint `through_sequence` & Yjs epoch:** Tracks updates folded into the checkpoint and isolates incompatible collaborative histories.
- **Generated-description revision:** Tracks `document-summary@1` updates without bumping document revision or `updated_at`.
- **Archive/restore:** Updates `archived_at` and `updated_at` only.

See [Architecture](architecture.md) for the full counter table and [Background jobs](background-jobs.md) for job generations.

## PostgreSQL schema

The migration runner tracks content checksums in `chopin_migrations`; editing an applied migration fails startup. Key tables beyond core channels, checkpoints, updates, events, operations, sessions, machines, and background jobs:

| Table                                                                 | What it stores                                                                                                                                                              |
| --------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `document_versions`                                                   | Activity history: editing sessions with author, canonical MDX snapshot, revision, hash, and timestamps.                                                                     |
| `planner_link_holds`                                                  | Saved state for dropped `resumable-sessions` or zero-downtime handover remote Planner links (sessions, open questions, owed answers, handover deadline, fence). No secrets. |
| `planner_model_choices`                                               | Per-document model and reasoning-level selection, chooser, and timestamp.                                                                                                   |
| `planner_catalogs`                                                    | Last model list reported per remote Planner account for instant picker display while reconnecting.                                                                          |
| `planner_credentials`                                                 | SHA-256 digest, machine, document, requester (`063`), and expiry of short-lived `chopin_p_` credentials.                                                                    |
| `repository_logins`                                                   | Per-launch PostgreSQL login (`060`) to a repository's Atomic database: role, database, repo, machine, launch, AES-GCM encrypted password, state, deadline.                  |
| `machine_databases`                                                   | Legacy per-machine store table retained for schema compatibility (pool runners use `repository_logins`).                                                                    |
| `ai_credentials`                                                      | Per-user encrypted API keys or OAuth tokens for `github-copilot`, `openai`, `anthropic`, `chatgpt`, `claude`, plus `last_used_at` and `rejected_at`.                        |
| `ai_placeholders`                                                     | SHA-256 digests of active AI proxy stand-in tokens bound to `owner`, `account`, and `archive_generation`.                                                                   |
| `copilot_answers`                                                     | 30-minute cached Copilot access (`access`/`none`) and model list keyed by token/account SHA-256 (no tokens stored).                                                         |
| `ai_usage`                                                            | Proxied AI request ledger (`pending`/`ok`/`error`/`unsent`/`unknown`, status, token counts; purged after 90 days; no prompts).                                              |
| `mcp_sessions` / `mcp_invocations`                                    | Active `/mcp` sessions (30-day expiry) and 7-day `invoke_planner` idempotency records (no instruction text).                                                                |
| `decision_seen` / `decision_history`                                  | Per-user Decisions inbox seen marks (`058`) and indexed settled decision summaries (`061`) for inbox search.                                                                |
| `chat_entries` / `chat_threads` / `chat_queue` / `chat_session_state` | Top-level Chat rows (`062`), Chat threads and compaction/fork state (`037`; `042`/`043` added notes and `last_seq`), and queued Planner messages (`059`).                   |
| `decision_answers` / `chat_attachments` / `plan_images`               | Pending/delivered Planner decision answers, uploaded Chat files (`036`; `040` added original dimensions), and SHA-256-keyed document images.                                |
| `pool_pairing_keys` / `pool_status_tokens` / `pool_scaler_tokens`     | Digests of operator one-time pool pairing keys (`065`), read-only status tokens (`065`), and scaler tokens (`068`).                                                         |
| `pool_attestations`                                                   | Fenced or paired Azure VM resource IDs (`068`) ensuring each VM pairs by attestation at most once.                                                                          |
| `pool_caps` / `pool_size`                                             | Per-user pool concurrency overrides (`065`) and operator-configured per-OS runner core counts (`075`, seeded at 8 cores each).                                              |
| `allowed_teams` / `github_refusals`                                   | Bound GitHub org/team IDs for `GITHUB_ALLOWED_TEAMS` (`072`) and recorded GitHub token revocations (`073`).                                                                 |
| `workflow_run_stages` / `planner_deferred_turns`                      | Legacy compatibility tables (no longer written; old deferred turns retire at startup).                                                                                      |

Additional schema notes:

- **Pool runner columns on `machines`:** Migrations `064`, `066`, `068`, `069`, `070`, `071`, `074`, and `076` track pool kind, capabilities, attestation resource ID, drain state, token rotation, one-pool cleanup (`071` dropped `machine_choices`, `machine_favorites`, and `machines.shared`), runner lease/spend/save state (`074`), and revocation of legacy user machines (`076_person_machines_revoked`).
- **Inbox and Chat performance:** `channel_state.unanswered_decisions` and `open_cards` (`058`) plus `decision_history` (`061`) are maintained in JavaScript (sanitizing NULs/lone surrogates for `JSONB`) so the Decisions inbox never reads sidecars. `chat_entries` (`062`) updates only changed transcript rows and stores `sidecar_core` without the transcript; rolling back before `062` requires the SQL below.
- **Hierarchy and resets:** `channels.parent_channel_id` enforces one-level same-repo nesting; `channels.archive_generation` fences AI launches on archive; `channels.planner_reset_at` (`052`) discards stale Planner workspaces.
- **Image thumbnails:** Originals store once and resize on demand in memory (`?w=<width>`, widths `64`–`1024`; animated GIFs untouched).

## Checkpoints, recovery, archival, and deletion

- **Checkpointing:** Atomically replaces the prior checkpoint and deletes covered `channel_updates` rows (does not prune `channel_operations`, `channel_events`, or MCP replay records). `document_versions` records editing sessions separately outside the commit critical path (10-minute same-author session window; `version-summary@1` writes summaries lazily when opening History).
- **Recovery:** Opening a document reads metadata, sidecar, checkpoint, updates, events, and Planner state in one `REPEATABLE READ` snapshot, loading `chat_entries` in parallel while restoring Yjs/MDX so `plan:open` answers quickly.
- **Archival and deletion:** Archiving is reversible and idempotent. Deleting a top-level document removes it and all children permanently in one fenced transaction (clearing `ON DELETE RESTRICT` research/investigation links first, then cascading all rows); deleted IDs cache in memory for 10 minutes for idempotency.

## Documents kept in the browser

Browsers cache opened documents in IndexedDB (`chopin-documents` in `apps/web/src/document-cache.ts`)—Yjs state, epoch, and a static top-screen snapshot (`apps/web/src/first-screen.ts`, stripped of scripts/handlers/inputs and rendered in a closed shadow root for matching app build, theme, and viewport)—so reopens render immediately while `plan:open` fetches diffs.

- **Never an authority:** Writes occur only after 2 seconds quiet with zero unacknowledged edits. Epoch mismatches discard the cache and load fresh.
- **Per-account isolation and refusals:** Keyed by account; sign-out, account switch, or any `403`/`404`/room refusal deletes copies immediately and writes a refusal marker across tabs (covering renamed slugs too).
- **Bounds:** Skips documents >4 MiB Yjs state; evicts LRU above 64 MiB total or 100 documents; degrades cleanly when storage is blocked or full.

## Writer lease and migrations

Only one Chopin server process writes to PostgreSQL at a time, enforced by `chopin:writer` (30 s TTL, renewed every 10 s on a dedicated connection; writes lock `FOR KEY SHARE` + advisory lock so renewals do not stall behind writes; standby `HANDOVER=wait` polls lock-free with `leases.peek`).

Run migrations manually from source with all required runtime env vars set:

```bash
bun run migrate
```

The Docker image runs migrations automatically on startup unless its command is overridden. Run the PostgreSQL storage contract suite with `bun run test:postgres`.

## Rolling back past migration 062

A Chopin release older than migration `062_chat_entries` refuses to start on a database where 062 ran, and cannot read documents whose sidecars omit the transcript.

To roll back to a pre-062 release, stop every Chopin server and run this single transaction. It copies each transcript from `chat_entries` back into `sidecar` only where the rows are current at the document's revision—leaving untouched any sidecar written since by an earlier release, which is already whole—building the JSON as raw text (preserving NULs and lone surrogates), and then undoes migration 062:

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

Checkpoints need no changes, and upgrading again later re-applies migration 062 cleanly.

## A live database from an earlier release

Older Chopin releases stored queued Planner turns in `planner_deferred_turns`. On startup under the writer lease, `deferredTurns.retire` closes open `waiting` rows as `cancelled` and `started` rows as `interrupted` without dropping the table, leaving old Chat messages readable and keeping rollback safe.
