# Repository channels

This reference explains how Chopin maps collaborative documents to GitHub repositories through **channels**, including authorization rules, HTTP and sidebar routes, the Decisions inbox, archival and deletion, and real-time room connections. It is for engineers working on server routes, permissions, sidebar synchronization, or browser room loading. For database table schemas, see [Storage and persistence](storage.md); for real-time editor sync, see [Architecture](architecture.md).

In Chopin's API and storage layer, a **channel** is the durable container for one document, its Chat history, its Decisions, and its link to one GitHub repository. Chopin stores document data in PostgreSQL and uses GitHub for identity, App installations, and repository permissions.

## Authorization

Every caller must pass the server's allowlist if configured. Repository access then depends on how the caller connects—through the browser, the hosted Planner, or the Model Context Protocol (MCP) endpoint `/mcp`—as shown in the following table:

| Access path                  | Credential                           | How repository access is checked                                                                                                                                                                                                        |
| ---------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser (HTTP and WebSocket) | Signed-in GitHub App session         | Repository must be in a GitHub App installation the user can reach.                                                                                                                                                                     |
| Hosted Planner               | Owning user's GitHub App token       | Installation access, session validity, and role recheck before tools run.                                                                                                                                                               |
| External MCP client (`/mcp`) | Chopin OAuth access token for `/mcp` | Checked with the GitHub App user access token of the person's Chopin sign-in, which reaches only repositories that both they and the App can access. A deprecated GitHub bearer token, where still allowed, is checked with that token. |

Permissions follow GitHub repository roles and enforce these rules:

- **Read (`pull`) access:** Lists and views active or archived documents and research results.
- **Write (`push`) or `admin` access:** Creates, edits, renames, archives, and restores documents, runs research, answers decisions, and starts builds.
- **Deleting a document:** Requires repository administrator access or being the document's creator while still holding write access.
- **Public repositories:** Public GitHub repositories don't make Chopin documents public; every viewer still needs an allowed Chopin sign-in and App installation access.
- **Child depth limit:** Only top-level documents can start research; child documents can't create grandchildren.

Documents created over `/mcp` in a repository without the GitHub App stay hidden in the browser and hosted Planner until an owner installs the App there.

## HTTP API overview

The following endpoints manage channels, GitHub reference previews, and research requests (`channels` and legacy `/research-workspaces` paths remain supported for compatibility):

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
GET    /api/channels/:channelId/versions
GET    /api/channels/:channelId/versions/:versionId
POST   /api/channels/:channelId/version-summaries
POST   /api/channels/:channelId/versions/:versionId/restore
GET    /api/channels/:channelId/github-references?ref=owner/repository/pull/12
POST   /api/channels/:channelId/research-requests
GET    /api/channels/:channelId/research-requests/:workspaceId
POST   /api/channels/:channelId/research-requests/:workspaceId/cancel
POST   /api/channels/:channelId/research-requests/:workspaceId/retry
```

Each endpoint group follows these rules:

- **Creating a document (`POST .../channels`):** Accepts a JSON body up to 4,096 bytes with optional `title`, `os`, and `fork` fields (send `{}` for an auto-named document on the pool's default OS):
  - `title` forbids control characters other than tabs and line breaks, unpaired surrogates, and `U+FFFD`.
  - `os` is `"linux"` or `"windows"` and can change until someone first asks Chopin to work on the document or at the Planner's first turn, whichever comes first.
  - `fork` (`{ "document": DOCUMENT_ID, "generation": GENERATION }`) starts the new document's Planner from another document's saved point in the same repository (requires snapshot images; runs on Linux; see [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works)).
  - Missing, non-JSON, oversized, or invalid bodies return `400` with `error: "invalid-request"` and a message explaining what to fix (for example, ``{ "error": "invalid-request", "message": "The request doesn't fit this route: `os` takes one of \"linux\", \"windows\"." }``); requests containing unknown fields return `400` naming the accepted fields without echoing the unknown field name (``it has a field this route doesn't take (it takes only `title`, `os`, and `fork`)``).
- **Document listing (`GET .../channels`):** Supports case-insensitive search (`query`, matching titles and generated descriptions), cursor pagination (`cursor`, `limit` 1–100, default 50), and `includeArchived=true`. Results sort newest-updated first and include `unansweredDecisions` counts.
- **GitHub reference previews (`github-references`):** Summarizes up to 20 linked pull requests or issues (`OWNER/REPO/pull/NUMBER` or `OWNER/REPO/issues/NUMBER`, where `OWNER`, `REPO`, and `NUMBER` identify the repository and item) readable through the caller's App installation. Previews cache for 60 seconds per repository after per-caller permission checks; missing or unauthorized links return `unavailable`.
- **Renaming and layout (`PATCH /api/channels/:channelId`):** Accepts `{ "title": "..." }` (updates the top heading and canonical slug while keeping old slugs as redirects; max 50 characters, blank shows `Untitled`) or `{ "fullWidth": true | false }` (changes shared layout without bumping document revision).
- **Version history and restore (`.../versions`, `.../version-summaries`):** Lists up to 200 editing sessions, each with everyone who edited in it in order of first edit (`GET .../versions`, `authors`; `author` is the first), reads one saved version's Markdown source (`GET .../versions/:versionId`), requests summaries for up to 20 unsummarized recent sessions (`POST .../version-summaries`, matching browser `Origin`), and restores a saved version (`POST .../versions/:versionId/restore`, requiring write access, matching browser `Origin`, and an unarchived, unlocked document).
- **Research requests:** Creates, inspects, cancels, or retries `/research` tasks, requiring write access and a matching browser `Origin`.

### Live sidebar updates

The **Projects** sidebar updates live over `/ws/sidebar`, separate from open document rooms:

- Up to 200 visible projects receive real-time events for create, rename, archive, restore, delete, and Decision changes. Projects beyond 200 refresh over HTTP every minute and on tab focus.
- The server verifies GitHub read access before subscribing and rechecks every minute, unsubscribing revoked repositories with `sidebar:unwatched`.
- Catalog notices carry no titles; the browser refetches through normal access checks after a short pause.
- Any commit that changes a document's open decision cards emits `sidebar:cards` with the document ID and storage revision (ordered per repository with count frames, excluding draft keystrokes). The frame carries no card data; the Decisions inbox refetches over HTTP after rechecking GitHub access.

### Decisions inbox

The following endpoints power the global **Decisions** inbox:

```text
GET  /api/decisions[?cursor=…]                  Open cards across sidebar projects (500 per page)
GET  /api/decisions?channel=:channelId          One document's open cards
GET  /api/decisions/:channelId/:cardId          One open card's definition, shared draft, and metadata
POST /api/decisions/:channelId/:cardId/answer   Save an answer at the card's revision
POST /api/decisions/seen                        Mark up to 100 cards seen
GET  /api/decisions/history[?q=…][&cursor=…]    Settled decisions (optional q filter, 25 per page)
GET  /api/decisions/history/:channelId/:cardId  One settled card to view read-only
```

The inbox endpoints enforce these access, concurrency, and search rules:

- **Listing and access:** Open and history routes recheck each sidebar project on GitHub on every request and report `refused` or `unavailable` repositories so the browser can retry. Cards sort newest asked first. Missing, archived, or unreadable documents return empty lists without leaking existence. Reading the inbox joins no room and starts no work; restored snapshots cache for 30 seconds at their revision.
- **Answering (`POST .../answer`):** Requires write access and an unarchived document (plus an unarchived parent for a child). Refuses stale revisions (`stale`), active human drafts (`draft-in-progress`), and settled cards (`already-settled`). Answering runs the same follow-up work as **Save** in the document, holding the room briefly (up to 64 rooms per process; released immediately if the Planner is off or unattached). Open the document to discard a card or add options.
- **Past decisions and search (`GET /api/decisions/history`):** Lists answered, discarded, cancelled, and expired cards using cursor pagination. When `q` is given (up to 200 characters, 10 words, no NUL bytes), every word must match case-insensitively across card title, first question, first answer, project, document title, or parent title. Malformed or repeated `q` or `cursor` values return `400`.
- **Single settled card (`GET /api/decisions/history/:channelId/:cardId`):** Returns the settled projection, answers, and metadata (reading cancelled cards from their durable record). Returns `404` if the card reopened, disappeared, or moved out of reach.

## Archive, restore, and delete

Archiving and restoring are reversible and idempotent. Archiving sets `archived_at` without changing content or revision numbers. Archived documents hide from default lists and search unless requested, remain openable by direct link, and switch to read-only while letting active builds or jobs finish reporting. Edits that weren't saved when a document was archived are discarded when it's restored; the editor shows a warning.

**Delete…** permanently removes a top-level document and all of its child documents (child documents can't be deleted alone). Only repository administrators and the creator (with write access) see **Delete…**, which always asks for confirmation. Confirming deletion runs five steps:

1. **Refuses active builds:** Fails while a build locks the document; stop the build first.
2. **Blocks new work:** Marks the document and children as deleting so no new connections, turns, or jobs start.
3. **Stops active work:** Closes editing sessions, stops the Planner, cancels background jobs, and stops running investigations.
4. **Deletes in one transaction:** Permanently removes all database rows for the document and children.
5. **Notifies everyone:** Connected browsers show who deleted the document and return to the project list (with no undo); sidebars drop the document; pool runners stop its Planner and clean up its workspace.

If deletion fails (for example, during a database outage), nothing is announced and the document stays intact. Deletion is intentionally unavailable over `/mcp` so a person always confirms in the browser.

## Identity, URLs, and creation paths

Every document has a permanent universally unique identifier (UUID) for APIs and storage and a human-readable URL slug at one of these paths:

```text
/documents/:owner/:repository/:slug
/documents/:owner/:repository/:parentSlug/children/:childSlug
```

Document identity and creation behave as follows:

- **Repository node IDs:** Documents key to GitHub's immutable repository node ID rather than `owner/name`, so transfers or renames never cross repositories.
- **Stable redirects:** Renaming creates a new canonical slug (appending `-2`, `-3`, and so on when slugs collide) while old slugs keep redirecting. Legacy `/repositories/...` and `/channels/...` URLs redirect while preserving query strings and `#` fragments.
- **Creation paths:** Browser creation generates a random UUID and starter heading. MCP `create_document` and `/research` derive deterministic IDs from their idempotency or request keys so retries never duplicate. Planner `create_document` and `orchestrate` create separate top-level documents in the same repository, recording `createdFrom`.
- **Generated descriptions:** A background job writes a one-line catalog summary stored separately from document content, so refreshing it never bumps document revisions or reorders recently updated lists.

## Browser routes

The web client serves these workspace routes:

```text
/                                                              Repository picker
/documents/:owner/:repository                                  Document list and creation
/documents/:owner/:repository/:slug                            Document workspace (Chat beside Document or Decisions)
/documents/:owner/:repository/:parentSlug/children/:childSlug  Child document over its parent
```

Opening a child document keeps the parent mounted so **Back**, **Escape**, or close returns to your scroll position. On wide screens, Chat sits beside Document or Decisions; on narrow screens, one view appears at a time.

## Real-time connection lifecycle

When you open a document, the browser verifies permissions over HTTP and opens a `/ws` connection in five steps:

1. The server checks browser `Origin`, login session, server allowlist, GitHub App installation, and read access.
2. The server sends initial state (edit permission, server clock, active collaborators, and avatars).
3. The editor syncs only changes missed since its cached state and replays any offline edits.
4. While open, the server rechecks login, allowlist, installation, role, and archive state periodically. Losing write access or archiving switches the tab to read-only; losing read access disconnects it.
5. When the last participant leaves, the server checkpoints the latest state and closes the in-memory room.

Edits the server hasn't saved yet stay in the tab, which sends them again until the server saves them. They exist only in that tab, so keep it open until they're saved: closing or reloading it loses them. If more than 64 MiB of them are waiting, for example while the database is unavailable, the document stops taking input and shows **Editing paused**. Editing resumes on its own when less than 48 MiB is waiting. Pausing discards nothing.

Chopin saves a paste or drop as one edit, and the server takes at most 512 KiB in one edit, counting the document structure the edit adds: about 150 bytes for each paragraph, list item, tab or formatted run. A few thousand short lines can be too many. Chopin undoes an edit too large to save before anyone else sees it and shows **Can't paste**. Anything you pasted stays on your clipboard, so you can add it in smaller parts.

On direct loads of a top-level document URL, `apps/web/src/early-room.ts` starts the lookup and `/ws` handshake immediately in parallel with session and sidebar fetches, sending the cached IndexedDB epoch and state vector if present (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). The document view adopts that socket and buffered frames on mount; if anything fails or 30 seconds pass unadopted, it closes quietly and reconnects normally.

## Persisted state per document

Chopin commits every edit to PostgreSQL before acknowledging browsers:

- Repository identity, title, slug aliases, full-width setting, archive status, and generated description.
- Canonical MDX plus Yjs checkpoints and incremental update log.
- Decisions, shared drafts, answer history, findings, takes, criteria marks, and comment threads.
- Chat history and Planner ownership metadata (no raw tokens).
- Implementation task plans, active runs, task progress, pull requests, and verification records.
- Research requests and published child links.

For live synchronization, see [Architecture](architecture.md); for tables and recovery, see [Storage and persistence](storage.md); for build locking, see [Build from a plan](implementation-lifecycle.md).
