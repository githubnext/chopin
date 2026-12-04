# Repository channels

In Chopin's API and storage layer, a **channel** is the durable container for one document, its Chat history, its Decisions, and its link to one GitHub repository. Chopin stores document data in PostgreSQL and uses GitHub for identity, App installations, and repository permissions.

## Authorization

Every caller must pass the server's allowlist (if configured). Repository access then depends on how the caller connects:

| Access path                  | Credential                     | How repository access is checked                                          |
| ---------------------------- | ------------------------------ | ------------------------------------------------------------------------- |
| Browser (HTTP / WebSocket)   | Signed-in GitHub App session   | Repository must be in a GitHub App installation the user can reach.       |
| Hosted Planner               | Owning user's GitHub App token | Installation access, session validity, and role recheck before tools run. |
| External MCP client (`/mcp`) | Caller's GitHub bearer token   | Checked directly on GitHub; no App installation is required.              |

Permissions follow GitHub repository roles:

- **Read (`pull`) access** lists and views active or archived documents and research results.
- **Write (`push`) or admin access** creates, edits, renames, archives, and restores documents, runs research, answers decisions, and starts builds.
- **Deleting a document** requires repository admin access or being the document's creator (while still holding write access).
- **Public repositories** do not make Chopin documents public; every viewer still needs an allowed Chopin sign-in and App installation access.
- **Child depth limit.** Only top-level documents can start research; child documents cannot create grandchildren.

Documents created over `/mcp` in a repository without the GitHub App stay hidden in the browser and hosted Planner until an owner installs the App there.

## HTTP API overview

```text
GET    /api/repositories/:owner/:repository/channels
POST   /api/repositories/:owner/:repository/channels
GET    /api/repositories/:owner/:repository/documents/:slug
GET    /api/channels/:channelId
PATCH  /api/channels/:channelId
POST   /api/channels/:channelId/archive
POST   /api/channels/:channelId/restore
DELETE /api/channels/:channelId
POST   /api/channels/:channelId/agent/reset
GET    /api/channels/:channelId/github-references?ref=owner/repository/pull/12
POST   /api/channels/:channelId/research-requests
GET    /api/channels/:channelId/research-requests/:workspaceId
POST   /api/channels/:channelId/research-requests/:workspaceId/cancel
POST   /api/channels/:channelId/research-requests/:workspaceId/retry
```

(`channels` and legacy `/research-workspaces` endpoints remain in API paths for compatibility.)

- **Document listing (`GET .../channels`)** supports case-insensitive search (`query`, matching titles and generated descriptions), cursor pagination (`cursor`, `limit` 1–100, default 50), and `includeArchived=true`. Results sort newest-updated first and include `unansweredDecisions` counts.
- **GitHub reference previews (`github-references`)** summarize up to 20 linked pull requests or issues (`owner/repository/pull/N` or `owner/repository/issues/N`) readable through the caller's App installation. Previews cache for 60 seconds per repository after per-caller permission checks; missing or unauthorized links return `unavailable`.
- **Renaming and layout (`PATCH /api/channels/:channelId`)** takes either `{ "title": "..." }` (updates the top heading and canonical slug while keeping old slugs as redirects; max 50 characters, blank shows `Untitled`) or `{ "fullWidth": true | false }` (toggles shared layout without bumping document revision).
- **Research requests** create, inspect, cancel, or retry `/research` tasks (requiring write access and matching browser `Origin`).

### Live sidebar updates

The Projects sidebar updates live over `/ws/sidebar`, separate from open document rooms:

- Up to 200 visible projects receive real-time events for create, rename, archive, restore, delete, and Decision changes. Projects beyond 200 refresh over HTTP every minute and on tab focus.
- The server verifies GitHub read access before subscribing and rechecks every minute, unsubscribing revoked repositories with `sidebar:unwatched`.
- Catalogue notices carry no titles; the browser refetches through normal access checks after a short pause.
- Any commit that changes a document's open decision cards emits `sidebar:cards` with the document ID and storage revision (ordered per repository with count frames, excluding draft keystrokes). The frame carries no card data; the Decisions inbox refetches over HTTP after rechecking GitHub access.

### Decisions inbox

```text
GET  /api/decisions[?cursor=…]                  Open cards across sidebar projects (500 per page)
GET  /api/decisions?channel=:channelId          One document's open cards
GET  /api/decisions/:channelId/:cardId          One open card's definition, shared draft, and metadata
POST /api/decisions/:channelId/:cardId/answer   Save an answer at the card's revision
POST /api/decisions/seen                        Mark up to 100 cards seen
GET  /api/decisions/history[?q=…][&cursor=…]    Settled decisions (optional q filter, 25 per page)
GET  /api/decisions/history/:channelId/:cardId  One settled card to view read-only
```

- **Listing and access.** Open and history routes recheck each sidebar project on GitHub on every request and report `refused` or `unavailable` repositories so the browser can retry. Cards sort newest asked first. Missing, archived, or unreadable documents return empty lists without leaking existence. Reading the inbox joins no room and starts no work; restored snapshots cache for 30 seconds at their revision.
- **Answering (`POST .../answer`).** Requires write access and an unarchived document (plus unarchived parent for a child). Refuses stale revisions (`stale`), active human drafts (`draft-in-progress`), and settled cards (`already-settled`). Answering runs the same follow-up work as **Save** in the document, holding the room briefly (up to 64 rooms per process; released immediately if the Planner is off or unattached). Open the document to discard a card or add options.
- **Past decisions and search (`GET /api/decisions/history`).** Lists answered, discarded, cancelled, and expired cards using cursor pagination. When `q` is given (up to 200 characters, 10 words, no NUL bytes), every word must match case-insensitively across card title, first question, first answer, project, document title, or parent title. Malformed or repeated `q` or `cursor` values return `400`.
- **Single settled card (`GET /api/decisions/history/:channelId/:cardId`).** Returns the settled projection, answers, and metadata (reading cancelled cards from their durable record). Returns `404` if the card reopened, disappeared, or moved out of reach.

## Archive, restore, and delete

Archiving and restoring are reversible and idempotent. Archiving sets `archived_at` without changing content or revision numbers. Archived documents hide from default lists and search unless requested, remain openable by direct link, and switch to read-only while letting active builds or jobs finish reporting.

**Delete…** permanently removes a top-level document and all of its child documents (child documents cannot be deleted alone). Only repository admins and the creator (with write access) see **Delete…**, which always asks for confirmation:

1. **Refuses active builds.** Deletion fails while a build locks the document; stop the build first.
2. **Blocks new work.** Marks the document and children as deleting so no new connections, turns, or jobs start.
3. **Stops active work.** Closes editing sessions, stops the Planner, cancels background jobs, and stops running investigations.
4. **Deletes in one transaction.** Permanently removes all database rows for the document and children.
5. **Notifies everyone.** Connected browsers see who deleted the document and return to the project list (no Undo); sidebars drop the document; pool runners stop its Planner and clean up its workspace.

If deletion fails (for example during a database outage), nothing is announced and the document stays intact. Deletion is intentionally unavailable over `/mcp` so a person always confirms in the browser.

## Identity, URLs, and creation paths

Every document has a permanent UUID for APIs and storage and a human-readable URL slug:

```text
/documents/:owner/:repository/:slug
/documents/:owner/:repository/:parentSlug/children/:childSlug
```

- **Repository node IDs.** Documents key to GitHub's immutable repository node ID rather than `owner/name`, so transfers or renames never cross repositories.
- **Stable redirects.** Renaming creates a new canonical slug (adding `-2`, `-3`, etc. on collisions) while old slugs keep redirecting. Legacy `/repositories/...` and `/channels/...` URLs redirect while preserving query strings and `#` anchors.
- **Creation paths.** Browser creation generates a random UUID and starter heading; MCP `create_document` and `/research` use deterministic IDs from their idempotency/request keys so retries never duplicate; Planner `create_document` and `orchestrate` create separate top-level documents in the same repository (recording `createdFrom`).
- **Generated descriptions.** A background job writes a one-line catalogue summary stored separately from document content, so refreshing it never bumps document revisions or reorders "recently updated".

## Browser routes

```text
/                                                              Repository picker
/documents/:owner/:repository                                  Document list and creation
/documents/:owner/:repository/:slug                            Document workspace (Chat beside Document or Decisions)
/documents/:owner/:repository/:parentSlug/children/:childSlug  Child document over its parent
```

Opening a child document keeps the parent mounted so **Back**, **Escape**, or close returns to your scroll position. On wide screens, Chat sits beside Document or Decisions; on narrow screens, one view shows at a time.

## Real-time connection lifecycle

When you open a document, the browser verifies permissions over HTTP and opens a `/ws` connection:

1. The server checks browser `Origin`, login session, server allowlist, GitHub App installation, and read access.
2. The server sends initial state (edit permission, server clock, active collaborators, and avatars).
3. The editor syncs only changes missed since its cached state and replays any offline edits.
4. While open, the server rechecks login, allowlist, installation, role, and archive state periodically. Losing write access or archiving switches the tab to read-only; losing read access disconnects it.
5. When the last participant leaves, the server checkpoints the latest state and closes the in-memory room.

On direct loads of a top-level document URL, `apps/web/src/early-room.ts` starts the lookup and `/ws` handshake immediately in parallel with session and sidebar fetches (sending cached IndexedDB epoch/state vector if present; see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). The document view adopts that socket and buffered frames on mount; if anything fails or 30 seconds pass unadopted, it closes quietly and reconnects normally.

## Persisted state per document

Chopin commits every edit to PostgreSQL before acknowledging browsers:

- Repository identity, title, slug aliases, full-width setting, archive status, and generated description
- Canonical MDX plus Yjs checkpoints and incremental update log
- Decisions, shared drafts, answer history, findings, takes, criteria marks, and comment threads
- Chat history and Planner ownership metadata (no raw tokens)
- Implementation task plans, active runs, task progress, pull requests, and verification records
- Research requests and published child links

See [Architecture](architecture.md) for live sync, [Storage](storage.md) for tables and recovery, and [Building from a plan](implementation-lifecycle.md) for build locking.
