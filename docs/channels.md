# Repository channels

This reference explains how Chopin maps collaborative documents to GitHub repositories through **channels**. It covers the authorization rules, the HTTP and sidebar routes, the Decisions inbox, archival and deletion, and real-time room connections. It is for engineers who work on server routes, permissions, sidebar synchronization, or the load of rooms in the browser. For database table schemas, see [Storage and persistence](storage.md). For real-time editor synchronization, see [Architecture](architecture.md).

In the API and storage layer of Chopin, a **channel** is the durable container for one document. It holds the document, its Chat history, its Decisions, and its link to one GitHub repository. Chopin stores document data in PostgreSQL. It uses GitHub for identity, App installations, and repository permissions.

## Authorization

Each caller must pass the allowlist of the server, if it is configured. Repository access then depends on how the caller connects: through the browser, the hosted Planner, or the Model Context Protocol (MCP) endpoint `/mcp`. The following table shows the checks:

| Access path                  | Credential                           | How Chopin checks repository access                                                                                                                                                                                                                           |
| ---------------------------- | ------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Browser (HTTP and WebSocket) | Signed-in GitHub App session         | The repository must be in a GitHub App installation that the user can get to.                                                                                                                                                                                 |
| Hosted Planner               | GitHub App token of the owning user  | Installation access, session validity, and role are checked again before tools run.                                                                                                                                                                           |
| External MCP client (`/mcp`) | Chopin OAuth access token for `/mcp` | Checked with the GitHub App user access token of the Chopin sign-in of the person. This token gets only to repositories that both the person and the App can access. A deprecated GitHub bearer token, where it is still allowed, is checked with that token. |

Permissions follow GitHub repository roles. These rules apply:

- **Read (`pull`) access:** Lists and views active or archived documents and research results.
- **Write (`push`) or `admin` access:** Creates, edits, renames, archives, and restores documents. It also runs research, answers decisions, and starts builds.
- **Deleting a document:** Needs repository administrator access. Or, the person must be the creator of the document, and still have write access.
- **Public repositories:** Public GitHub repositories do not make Chopin documents public. Each viewer still needs an allowed Chopin sign-in and App installation access.
- **Child depth limit:** Only top-level documents can start research. Child documents cannot create grandchildren.

Documents created over `/mcp` in a repository without the GitHub App stay hidden in the browser and in the hosted Planner. They show after an owner installs the App there.

## HTTP API overview

The following endpoints manage channels, GitHub reference previews, and research requests. `channels` paths and legacy `/research-workspaces` paths stay supported for compatibility:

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

Each group of endpoints obeys these rules:

- **Creating a document (`POST .../channels`):** Accepts a JSON body of up to 4,096 bytes, with optional `title`, `os`, and `fork` fields. Send `{}` for a document with an automatic name on the default OS of the pool. These rules apply:
  - `title` does not allow control characters other than tabs and line breaks, unpaired surrogates, or `U+FFFD`.
  - `os` is `"linux"` or `"windows"`. It can change until a person first asks Chopin to work on the document, or until the first turn of the Planner, whichever comes first.
  - `fork` (`{ "document": DOCUMENT_ID, "generation": GENERATION }`) starts the Planner of the new document from a saved point of a different document in the same repository. It needs snapshot images, and runs on Linux (see [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works)).
  - Bodies that are missing, not JSON, too large, or not valid return `400` with `error: "invalid-request"`, and a message that tells what to correct. An example is ``{ "error": "invalid-request", "message": "The request doesn't fit this route: `os` takes one of \"linux\", \"windows\"." }``.
  - Requests with unknown fields return `400`. The message names the accepted fields, but not the unknown field. An example is ``it has a field this route doesn't take (it takes only `title`, `os`, and `fork`)``.
- **Document listing (`GET .../channels`):** Supports a search that is not case-sensitive (`query`, which matches titles and generated descriptions). It also supports cursor pagination (`cursor`, `limit` 1–100, 50 by default) and `includeArchived=true`. Results sort with the newest update first, and include `unansweredDecisions` counts.
- **GitHub reference previews (`github-references`):** Summarizes up to 20 linked pull requests or issues that the App installation of the caller can read. A link is `OWNER/REPO/pull/NUMBER` or `OWNER/REPO/issues/NUMBER`, where `OWNER`, `REPO`, and `NUMBER` identify the repository and the item. Previews are cached for 60 seconds for each repository, after permission checks for each caller. Links that are missing or not authorized return `unavailable`.
- **Renaming and layout (`PATCH /api/channels/:channelId`):** Accepts one of these bodies:
  - `{ "title": "..." }`: updates the top heading and the canonical slug, and keeps old slugs as redirects. The maximum is 50 characters, and a blank title shows `Untitled`.
  - `{ "fullWidth": true | false }`: changes the shared layout, and does not increase the document revision.
- **Version history and restore (`.../versions`, `.../version-summaries`):** These rules apply:
  - `GET .../versions` lists up to 200 editing sessions. Each has each person who edited in it, in the sequence of their first edit (`authors`; `author` is the first).
  - `GET .../versions/:versionId` reads the Markdown source of one saved version.
  - `POST .../version-summaries` requests summaries for the newest 20 sessions, and skips the sessions that already have summaries. It needs a matching browser `Origin`.
  - `POST .../versions/:versionId/restore` restores a saved version. It needs write access, a matching browser `Origin`, and a document that is not archived or locked.
- **Research requests:** Creates, inspects, cancels, or tries again `/research` tasks. It needs write access and a matching browser `Origin`.

### Live sidebar updates

The **Projects** sidebar updates live over `/ws/sidebar`, separately from open document rooms. These rules apply:

- Up to 200 visible projects get real-time events for create, rename, archive, restore, delete, and Decision changes. Projects after the first 200 refresh over HTTP every minute, and when the tab gets focus.
- The server verifies GitHub read access before it subscribes, and checks it again every minute. It unsubscribes revoked repositories with `sidebar:unwatched`.
- Catalog notices carry no titles. After a short pause, the browser fetches again through the usual access checks.
- Each commit that changes the open decision cards of a document sends `sidebar:cards`, with the document ID and the storage revision. These frames are ordered for each repository with count frames, and draft keystrokes do not send them. The frame carries no card data. The Decisions inbox fetches again over HTTP, after it checks GitHub access again.

### Decisions inbox

The following endpoints supply the global **Decisions** inbox:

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

- **Listing and access:** These rules apply:
  - The open and history routes check each sidebar project again on GitHub at each request. They report `refused` or `unavailable` repositories, so that the browser can try again.
  - Cards sort with the newest question first.
  - Documents that are missing, archived, or not readable return empty lists, so that their existence does not leak.
  - A read of the inbox joins no room, and starts no work. Restored snapshots are cached for 30 seconds at their revision.
- **Answering (`POST .../answer`):** These rules apply:
  - It needs write access and a document that is not archived. For a child, the parent must also not be archived.
  - It refuses stale revisions (`stale`), active human drafts (`draft-in-progress`), and settled cards (`already-settled`).
  - An answer runs the same follow-up work as **Save** in the document. It holds the room for a short time, up to 64 rooms for each process. It releases the room immediately if the Planner is off or not attached.
  - To discard a card or to add options, open the document.
- **Past decisions and search (`GET /api/decisions/history`):** Lists answered, discarded, cancelled, and expired cards, with cursor pagination. These rules apply:
  - `q` can have up to 200 characters, 10 words, and no NUL bytes.
  - When `q` is given, each word must match one of these fields, without case: the card title, the first question, or the first answer. It can also match the project, the document title, or the parent title.
  - `q` or `cursor` values that are not correct or that are repeated return `400`.
- **Single settled card (`GET /api/decisions/history/:channelId/:cardId`):** Returns the settled projection, the answers, and the metadata. It reads cancelled cards from their durable record. It returns `404` if the card opened again, is gone, or moved out of reach.

## Archive, restore, and delete

Archive and restore can be undone, and you can repeat them safely. These rules apply:

- An archive sets `archived_at`, and does not change content or revision numbers.
- Archived documents do not show in default lists and search, unless you request them. You can still open them by direct link.
- An archived document becomes read-only. Active builds or jobs can still finish their reports.
- Edits that were not saved when a document was archived are discarded when it is restored. The editor shows a warning.

**Delete…** permanently removes a top-level document and all its child documents. You cannot delete a child document alone. Only repository administrators and the creator (with write access) see **Delete…**, which always asks for a confirmation. A confirmed deletion runs five steps:

1. **It refuses active builds:** It fails while a build locks the document. Stop the build first.
2. **It blocks new work:** It marks the document and its children as in deletion, so that no new connections, turns, or jobs start.
3. **It stops active work:** It closes editing sessions, stops the Planner, cancels background jobs, and stops running investigations.
4. **It deletes in one transaction:** It permanently removes all database rows of the document and its children.
5. **It tells everyone:** Connected browsers show who deleted the document, and go back to the project list (with no undo). Sidebars drop the document. Pool runners stop its Planner, and clean up its workspace.

The deletion can fail before its commit, for example during a database outage. Then the documents are not deleted, and Chopin sends no deletion notice. But work can already be stopped, because Chopin stops it before the database transaction. Chopin serves the documents again, but does not start the stopped sessions or investigations again. Deletion is intentionally not available over `/mcp`, so that a person always confirms it in the browser.

## Identity, URLs, and creation paths

Each document has a permanent universally unique identifier (UUID) for APIs and storage. It also has a URL slug that people can read, at one of these paths:

```text
/documents/:owner/:repository/:slug
/documents/:owner/:repository/:parentSlug/children/:childSlug
```

Document identity and creation work as follows:

- **Repository node IDs:** Documents are keyed to the permanent repository node ID of GitHub, not to `owner/name`. As a result, transfers or renames never cross repositories.
- **Stable redirects:** A rename creates a new canonical slug, and old slugs continue to redirect. When slugs are the same, Chopin adds `-2`, `-3`, and so on. Legacy `/repositories/...` and `/channels/...` URLs redirect, and keep query strings and `#` fragments.
- **Creation paths:** These rules apply:
  - Creation in the browser makes a random UUID and a starter heading.
  - MCP `create_document` and `/research` derive deterministic IDs from their idempotency or request keys, so that retries never make duplicates.
  - The Planner `create_document` and `orchestrate` create separate top-level documents in the same repository, and record `createdFrom`.
- **Generated descriptions:** A background job writes a one-line catalog summary, stored separately from the document content. As a result, a refresh of it never increases document revisions, and never changes the sequence of recently updated lists.

## Browser routes

The web client serves these workspace routes:

```text
/                                                              Repository picker
/documents/:owner/:repository                                  Document list and creation
/documents/:owner/:repository/:slug                            Document workspace (Chat beside Document or Decisions)
/documents/:owner/:repository/:parentSlug/children/:childSlug  Child document over its parent
```

When you open a child document, the parent stays mounted. As a result, **Back**, **Escape**, or close takes you back to your scroll position. On wide screens, Chat is next to Document or Decisions. On narrow screens, one view shows at a time.

## Real-time connection lifecycle

When you open a document, the browser verifies permissions over HTTP, and opens a `/ws` connection in five steps:

1. The server checks the browser `Origin`, the login session, the server allowlist, the GitHub App installation, and read access.
2. The server sends the initial state: edit permission, server clock, active collaborators, and avatars.
3. The editor synchronizes only the changes that it missed since its cached state, and sends again the edits made offline.
4. While the document is open, the server checks these items again at intervals:
   - The login, the allowlist, and the installation.
   - The role and the archive state.

   A loss of write access, or an archive, changes the tab to read-only. A loss of read access disconnects it.
5. When the last participant leaves, the server checkpoints the latest state, and closes the room in memory.

Edits that the server did not save yet stay in the tab. The tab sends them again until the server saves them. These rules apply:

- They exist only in that tab. As a result, keep it open until they are saved. If you close or reload it, they are lost.
- If more than 64 MiB of them wait, for example while the database is not available, the document stops input and shows **Editing paused**.
- Editing starts again automatically when less than 48 MiB waits. A pause discards nothing.

Chopin saves a paste or a drop as one edit. The server accepts 512 KiB at most in one edit. This count includes the document structure that the edit adds: about 150 bytes for each paragraph, list item, tab, or formatted run. These rules apply:

- A few thousand short lines can be too many.
- Chopin undoes an edit that is too large to save before anyone else sees it, and shows **Can't paste**.
- What you pasted stays on your clipboard, so you can add it in smaller parts.

A browser can load a top-level document URL directly. Then `apps/web/src/early-room.ts` starts the lookup and the `/ws` handshake immediately, in parallel with the session and sidebar fetches. It sends the cached IndexedDB epoch and state vector, if they exist (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)). The document view adopts that socket and the buffered frames when it mounts. If anything fails, or 30 seconds pass without an adoption, it closes quietly and connects again as usual.

## Persisted state per document

Chopin commits each edit to PostgreSQL before it acknowledges browsers. Chopin stores these items for each document:

- Repository identity, title, slug aliases, the full-width setting, archive status, and the generated description.
- Canonical MDX, and Yjs checkpoints with an incremental update log.
- Decisions, shared drafts, answer history, findings, takes, criteria marks, and comment threads.
- Chat history, and Planner ownership metadata (no raw tokens).
- Implementation task plans, active runs, task progress, pull requests, and verification records.
- Research requests, and published child links.

For live synchronization, see [Architecture](architecture.md). For tables and recovery, see [Storage and persistence](storage.md). For build locks, see [Build from a plan](implementation-lifecycle.md).
