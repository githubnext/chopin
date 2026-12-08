# Storage and persistence

This guide explains the PostgreSQL storage model of Chopin, the schema tables, the browser cache, the writer lease, and the migration rollback procedures. It is for contributors who change persistence logic, and for operators who manage the PostgreSQL database of Chopin. For server setup and environment variables, see [Self-hosting](self-hosting.md).

Chopin stores all durable state in PostgreSQL, behind one internal interface (`StorageAdapter` in `apps/server/src/storage/port.ts`). PostgreSQL 17 is the only production storage driver. `MemoryStorage` exists only for unit tests and contract tests.

Chopin never writes these items to PostgreSQL: plaintext GitHub tokens, raw browser cookie secrets, open rooms, live cursors, and Copilot SDK sessions. Stored credentials are encrypted with `SESSION_ENCRYPTION_KEY`, which stays outside the database. Key Vault sealing adds a layer, and `SESSION_ENCRYPTION_KEY` is still necessary (see [Session boundary](authentication.md#session-boundary)). Browsers keep a read-only cache in IndexedDB (see [Documents kept in the browser](#documents-kept-in-the-browser)). PostgreSQL stays the single source of truth.

## State model and adapter guarantees

Each document ("channel") stores a versioned JSON **sidecar** next to its Yjs document. The sidecar holds revisions, questions, shared drafts, comments, parent and child links, Model Context Protocol (MCP) replay records, task graphs, and active builds. These rules apply:

- PostgreSQL stores top-level Chat messages in `chat_entries`, and removes them from `sidecar`. It puts them together again at load time (`loadStored` in `apps/server/src/plan/service.ts`).
- It keeps each comment thread as a row of `channel_threads`.
- It keeps the `revision` and the `documentSeq` of the sidecar in `channel_state`. As a result, typing writes only the threads that it moves, and those two values (see **Typing** under [PostgreSQL schema](#postgresql-schema)).

The storage adapter enforces these invariants:

- **Atomic fenced commits:** Each write checks the expected revision, and the writer lease fence of the active server. `collaboration.commit` saves Yjs updates, sidecars, and events in one transaction.
- **Monotonic Chat sequence numbers:** `transcriptSeq` (in the sidecar) and `chat_threads.last_seq` (migration `043_chat_thread_seq`) prevent the use of a sequence number again after retries or restarts.
- **Queued Planner messages:** `chat_queue` (migration `059_chat_queue`) stores the turn context, which only the server reads, for messages that wait. These rules apply:
  - An `invoke_planner` instruction that waits for the machine of its Planner keeps its row in `chat_queue_kept` instead (migration `113_chat_queue_caller`). The row stores the call time, the sign-out generation, and the OAuth grant, which Chopin checks again before it runs. Releases before migration `113` never read it.
  - At startup, the lease holder opens the unarchived documents that have queued rows, and starts them.
- **Kept Build plan clicks:** `build_holds` (migration `095_build_holds`) stores one **Build plan** click for each document while its Planner sleeps. The row has the caller, the repository, and an expiry of 1 hour. These rules apply:
  - At startup, the lease holder checks again each live click on an unarchived top-level document. After it reads the access of the person who clicked, it requests the runner again.
  - Each click ends one time, as built or with a reason. It stays until the next click replaces it.
- **Queued automatic instructions:** `planner_system_instructions` (migration `086_planner_system_instructions`) keeps automatic follow-ups separate from the messages of members. These rules apply:
  - Each expires after one hour, and cannot request a runner.
  - Rows track the delivery eligibility (`eligible`), the prompt sends in progress (`sending`), and the retries of turns that were not sent (`unsent_tries`, migration `093_planner_system_instruction_tries`).
  - Chopin writes these rows under the writer lease. As a result, a handover never sends again a prompt that was possibly sent already. If an earlier attempt recorded that it was sending, the next writer settles it without a second send.
  - If a turn ends before the prompt was sent, Chopin drops the instruction after three attempts that were not sent, in total.
- **Plan state:** `planState` in the sidecar tracks the `draft` and `ready` marks, and the last 256 idempotency keys.
- **Conversation analysis (v2):** Separate durable queues in the sidecar track decision cards and [research offers](chat.md#research-offers-from-chat).
- **Non-blocking lease checks:** `leases.peek` reads `chopin:writer` without locks. As a result, standby handover servers never stop active traffic.

## Counters

Storage keeps these counters for each document:

- **Storage revision:** Increases at each durable channel commit.
- **Storage sequence:** Strictly orders all channel commits. Commits of the sidecar only increase it without a `channel_updates` row.
- **Checkpoint `through_sequence` and Yjs epoch:** Track the updates that the checkpoint contains, and isolate collaborative histories that are not compatible.
- **Generated-description revision:** Tracks `document-summary@1` updates, without an increase of the document revision or `updated_at`.

An archive or a restore of a document does not increase the document revision or sequence. These rules apply:

- Both change the persisted Yjs epoch, and set `archived_at` and `updated_at`.
- An archive also increases `archive_generation`. It removes the AI placeholders that apply, and the queued automatic instructions.

For the complete counter table, see [Architecture](architecture.md). For job generations, see [Background jobs](background-jobs.md).

## PostgreSQL schema

The migration runner records content checksums in `chopin_migrations`. If someone edits a migration that already ran, startup fails. The two tables that follow name each table that the migrations keep. The first lists the core tables:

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

These additional schema details apply:

- **Pool runner columns on `machines`:** These rules apply:
  - Migrations `064`, `066`, `068`, `069`, `070`, `071`, `074`, and `076` track the pool kind and the capabilities. They also track the attestation resource ID, the drain state, and the token rotation.
  - They also track the one-pool cleanup (`071` dropped `machine_choices`, `machine_favorites`, and `machines.shared`), and the runner lease, spend, and save state (`074`).
  - `076_person_machines_revoked` revokes legacy user machines.
  - Migration `080` adds the UUID of the paired VM, the public key of its image helper, and `superseded_resource_id`. This is the resource ID that a revoked machine gave to a new VM at that resource.
- **Inbox and Chat performance:** These rules apply:
  - JavaScript keeps `channel_state.unanswered_decisions`, `open_cards` (`058`), and `decision_history` (`061`) current. It removes NULs and lone surrogates for `JSONB`. As a result, the Decisions inbox never reads sidecars.
  - `chat_entries` (`062`) updates only the transcript rows that changed, and keeps `sidecar_core` without the transcript.
  - Document edits keep the existing Chat (`transcriptKept`). They move `transcript_revision` forward, and do not write the rows again unless they are behind.
  - Transcripts that Chopin cannot represent stay in the sidecar.
  - To roll back past migration `062`, see [Rolling back past migration 062](#rolling-back-past-migration-062).
- **Typing:** These rules apply:
  - Each comment thread is a row in `channel_threads` (`117`). `channel_state` stores `plan_revision`, `document_seq`, and `threads_revision`.
  - Saves of the full sidecar write the changed threads and both counters, and leave the `threads` list of the sidecar empty. Threads that Chopin cannot represent stay in the sidecar.
  - Typing batches that move only threads and increase those two counters commit alone (`CommitChannel.anchors`), if `threads_revision` matches the earlier revision.
  - Loads use the rows when they are current, and use the sidecar if not.
- **Hierarchy and resets:** These columns apply:
  - `channels.parent_channel_id` enforces nesting of one level, in the same repository.
  - `channels.archive_generation` fences AI launches at an archive.
  - `channels.planner_reset_at` (`052`) discards stale Planner workspaces.
  - `channels.os_fixed` (`077`) marks a document whose runner OS can no longer change.
- **Image thumbnails:** Chopin stores originals one time, and resizes them in memory when they are requested (`?w=WIDTH`, widths `64`–`1024`). Animated GIFs stay as they are.
- **AI connections (`126`):** These rules apply:
  - Each `ai_credentials` row has the account ID that the grants of a launch use to name it (`account`).
  - An HMAC binds this ID to the person, the provider, and the sealed values of the row (`account_mac`). The HMAC uses a key derived from `SESSION_ENCRYPTION_KEY`.
  - Where the binding does not verify, as on a row written before `126`, the account ID comes from the sealed bytes, as before.
  - A trigger gives `lineage` a new value at each write that changes the sealed values, except a move to a different credential form. As a result, a renewal stores its tokens only over the row that it read, and a move during that time does not stop it.

## Checkpoints, recovery, archival, and deletion

- **Checkpointing and tail retention:** A checkpoint replaces the earlier checkpoint in one step. It removes `channel_updates` at or below `through_sequence - 200`. These rules apply:
  - Up to 200 sequence positions stay. `channel_operations`, `channel_events`, and MCP replay records are not removed.
  - With that tail, a standby takeover can apply only incremental `delta` updates when checkpoints ran after its first read. If its cursor is older, it recovers from the full checkpoint.
  - Cold loads still read only the updates strictly after `through_sequence`.
- **Checkpoint triggers:** Each acknowledged update is already durable in `channel_updates`. As a result, open documents checkpoint in these cases:
  - After 2 seconds without edits.
  - After 30 seconds of updates that are not in a checkpoint, counted from the first commit or the open.
  - After 100 updates.

  Commits that change nothing never delay a checkpoint. A close of a document also checkpoints it. The exception is when the `settle` pass of a graceful handover, before the cut, already checkpointed it with fewer than 100 updates since then.
- **Editing history (`document_versions`):** Records bursts of edits outside the critical path of the commit. These rules apply:
  - Human edits are grouped together, and Chopin edits are separate.
  - A session ends after 10 minutes idle, or after 10 minutes at most. Restores start a new session.
  - Chopin writes a session row at the first change, and at most every 30 seconds while edits continue. It never writes an older revision over a newer session.
  - `version-summary@1` writes summaries only when a person opens **History**.
- **Recovery:** When a document opens, Chopin reads the metadata, the sidecar, the checkpoint, the updates, the events, and the Planner state in one `REPEATABLE READ` snapshot. It loads `chat_entries` in parallel while it restores Yjs and MDX, so that `plan:open` responds quickly.
- **Archival and deletion:** These rules apply:
  - An archive can be undone, and you can repeat it safely.
  - A deletion of a top-level document permanently removes it and all its child documents, in one fenced transaction. It first clears the `ON DELETE RESTRICT` research and investigation links, and then cascades to all rows.
  - Deleted IDs stay cached in memory for 10 minutes, for idempotency.

## Documents kept in the browser

Browsers cache opened documents in IndexedDB (`chopin-documents` in `apps/web/src/document-cache.ts`). Each cache entry stores the Yjs state, the epoch, and a static snapshot of the top of the screen (`apps/web/src/first-screen.ts`). These rules apply to the snapshot:

- It has no scripts, handlers, or inputs.
- It shows in a closed shadow root, for a matching app build, theme, and viewport.
- As a result, reopens show the document immediately, while `plan:open` fetches the differences.

The browser cache enforces these limits and safety rules:

- **Never an authority:** Writes occur only after 2 seconds of quiet, with zero edits that are not acknowledged. An epoch that does not match discards the cache, and the document loads again from the server.
- **Isolation for each account, and refusals:** Entries are keyed by account. A sign-out, a change of account, and any `403`, `404`, or room refusal delete the cached copies immediately. They also write a refusal marker across tabs. The marker also covers renamed slugs.
- **Size limits:** The cache skips documents whose Yjs state is larger than 4 MiB. It removes the least-recently-used (LRU) entries when the cache is larger than 64 MiB in total, or holds more than 100 documents. It continues to work in a reduced way when browser storage is blocked or full.

## Writer lease and migrations

Only one Chopin server process writes to PostgreSQL at a time. The `chopin:writer` lease enforces this, with a time to live (TTL) of 30 seconds, renewed every 10 seconds on a dedicated connection. Each write holds the lease row `FOR KEY SHARE`. As a result, a takeover waits for writes in progress, and renewals do not wait behind them.

Standby `HANDOVER=wait` processes listen on PostgreSQL `NOTIFY` (`chopin_writer_lease`). As a result, they wake immediately when the active writer releases the lease. They also poll without a lock with `leases.peek` every 100 ms, as a backstop for an expiry or a listener that stopped. A server started without `HANDOVER=wait` while the lease is held waits up to the remaining TTL (30 seconds at most) for a stopped holder. It exits only if a running server still renews the lease.

Writes also take the advisory lock of the lease:

- **Shared:** These writes take the shared lock:
  - The commit of a document, and its checkpoint.
  - The lease, spend, or Planner record of a pool machine.
  - The write or removal of the Planner link hold of a document.
  - The write or removal of a Copilot token answer (`copilot_answers`, serialized for each key).
  - The system-instruction delivery steps of a document (`allow`, `claim`, `sending`, and `settle`, serialized for each document). `keep` and `expire` stay exclusive.

  A commit that changes the title of the document finds this under the lock of its channel. It then starts again as exclusive, because it reserves a slug among the documents of the repository. Shared writes lock each row or key that they decide on. As a result, writes to different documents, machines, and token keys run at the same time.
- **Exclusive:** Each other write. It waits for the shared writes already in progress. Shared writes that start after it wait for it.

The server checks the lease in the same transaction as these writes:

- It marks a runner spent.
- It saves the record of the Planner of a runner.
- It creates, changes, or deletes a repository login record.

An outgoing server cannot make these changes after a different server takes the lease. This check protects the records in the database of Chopin, not the roles on a separate repository database server.

Migrations read only `STORAGE_DRIVER` and `DATABASE_URL`. As a result, they run before you configure GitHub or an AI model. To run them manually from source, run this command:

```bash
bun run migrate
```

The Docker image runs migrations automatically at startup, unless its command is changed. To run the PostgreSQL storage contract test suite, run this command:

```bash
bun run test:postgres
```

## Rolling back past migration 062

A Chopin release older than migration `062_chat_entries` does not start on a database where migration `062` ran. It cannot read documents whose sidecars do not have the transcript.

To roll back to a release from before 062, stop each Chopin server, and run the following single transaction. The transaction does these things:

- It copies each transcript from `chat_entries` back into `sidecar`, but only where the rows match the revision of the document. It does not touch a sidecar that an earlier release wrote since then.
- It builds the JSON as raw text, to keep NULs and lone surrogates.
- It removes migration `062`.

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

Checkpoints need no changes. A later upgrade applies migration `062` again cleanly.

## Rolling back past migration 117

Migration `117_channel_threads` only adds a table and columns. These rules apply to the threads:

- The comment threads of a document are kept in their rows. Its sidecar keeps none of them: the `threads` of the sidecar is an empty list, its last field.
- Typing moves threads in their rows. It leaves the `revision` and the `documentSeq` of the sidecar as they were at the last full save.
- A full save occurs at each Chat save, comment, and Planner change. A server that stops cleanly saves each open document in full.

The procedure depends on the release that you roll back to:

- **A release whose own code includes migration `117`:** Nothing is necessary. It reads each thread from its row.
- **A release that only carries the migration file:** An example is a fallback built from an older release. It reads threads from the sidecar. Before it starts, run the following two transactions: put the threads back, and then increase the revisions.

A release without the code of 117 opens each document from its sidecar. Before such a release starts, stop each Chopin server, and run these transactions in sequence.

First, put the threads of each document back in its sidecar from its rows, where the rows are correct at the revision of the document. The transaction replaces the empty list at the end of the sidecar with the rows in sequence, as text. It does the same for the copy of the sidecar next to the rows of its Chat (`sidecar_core`). As a result, a thread that a `jsonb` value cannot hold goes back as written:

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

Then increase the revisions. These facts make this step necessary:

- A release without the code of `117` reads thread positions as they were at the last full save. It anchors threads again when a document opens.
- After a crash, the `revision` of the sidecar can be behind the `plan_revision` that agents already read.

This transaction does these things:

- It sets `revision` to one more than the newer of the sidecar and `plan_revision`.
- It sets `documentSeq` to the newer of the two.
- It clears `threads_revision`, so that later releases read the increased sidecar.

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

After that, an earlier release that lists migration `117` can start. An example is a fallback branch that carries the migration file. Its first save of a document writes the full sidecar, and moves the revision of the document past the revision of the rows. As a result, a later release reads the sidecar again.

A release older than migration `117` does not start on a database where `117` ran. To roll back to such a release, also run this transaction after the preceding transaction:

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

A later upgrade applies migration `117` again cleanly. Each document reads its threads from its sidecar until its next save.

## A live database from an earlier release

Earlier Chopin releases stored queued Planner turns in `planner_deferred_turns`. At startup, under the writer lease, `deferredTurns.retire` closes open `waiting` rows as `cancelled`, and `started` rows as `interrupted`. It does not drop the table. As a result, old Chat messages stay readable, and a rollback stays safe.
