# Repository channels

In Chopin's API and storage layer, a **channel** is the durable container for one document, its Chat history, its Decisions, and its link to a single GitHub repository. Chopin stores document data in its own database while relying on GitHub for user identity, App installations, and repository permissions.

## Authorization

Every caller must first pass the server's allowlist (if one is configured). Repository access is then checked based on how the caller connects:

| Access path                | Credential used                     | How repository access is checked                                                                 |
| -------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| Browser (HTTP / WebSocket) | Signed-in user's GitHub App session | The repository must be in a GitHub App installation the user can access.                         |
| Hosted Planner             | Owning user's GitHub App token      | Installation access, session validity, and repository role are rechecked before tools run.       |
| External MCP client        | Caller's GitHub bearer token        | Checked directly against GitHub; the GitHub App does not need to be installed on the repository. |

Permissions follow GitHub repository roles:

- **Read (pull) access** lets you list and view active or archived documents and view research results.
- **Write (push) or admin access** lets you create, edit, rename, archive, and restore documents (including via MCP `update_document`), start or manage research, and run builds.
- **Deleting a document** is restricted to repository admins and the document's creator (while they still have write access to the repository).
- **Public repositories** do not make Chopin documents public; every viewer still needs an allowed Chopin sign-in and repository access through the App installation.
- **Child depth limit.** Research can only be started from a top-level document; child documents cannot spawn grandchildren.

If a coding agent creates a document via MCP on a repository where the GitHub App is not installed yet, the document stays hidden from the browser and hosted Planner until an owner installs the App on that repository.

## HTTP API overview

```text
GET  /api/repositories/:owner/:repository/channels
POST /api/repositories/:owner/:repository/channels
GET  /api/repositories/:owner/:repository/documents/:slug
GET  /api/channels/:channelId
PATCH /api/channels/:channelId
POST /api/channels/:channelId/archive
POST /api/channels/:channelId/restore
DELETE /api/channels/:channelId
POST /api/channels/:channelId/agent/reset
GET  /api/channels/:channelId/github-references?ref=owner/repository/pull/12
POST /api/channels/:channelId/research-workspaces
GET  /api/channels/:channelId/research-workspaces/:workspaceId
POST /api/channels/:channelId/research-workspaces/:workspaceId/cancel
POST /api/channels/:channelId/research-workspaces/:workspaceId/retry
```

The `channels` and `research-workspaces` path names are internal API names kept for compatibility.

- **Document listing (`GET .../channels`)** supports case-insensitive search (`query`, matching titles and generated descriptions), pagination (`cursor` and `limit` from 1 to 100, default 50), and `includeArchived=true`. Results sort by most recent update and include `unansweredDecisions` counts for each document (plus a repository-wide total on unfiltered active listings).
- **GitHub reference previews (`github-references`)** summarize up to 20 linked pull requests or issues (`owner/repository/pull/N` or `owner/repository/issues/N`) that the caller can read through their GitHub App installation. Results are cached for 60 seconds per repository after verifying each caller's own permissions, and missing or unauthorized links return `unavailable`.
- **Renaming and layout (`PATCH /api/channels/:channelId`)** accepts either `{ "title": "..." }` (replacing the document's top heading and updating its URL slug while preserving old URLs as redirects) or `{ "fullWidth": true | false }` (toggling shared full-width layout without changing document content or revision). Titles are limited to 50 characters; clearing the heading displays `Untitled`.
- **Research endpoints** create a research request from a question, return its current status and published child link, or cancel/retry it (requiring write access and a matching browser Origin).

### Live sidebar updates

The Projects sidebar stays up to date over a dedicated WebSocket (`/ws/sidebar`) separate from open document rooms:

- Up to 200 visible projects receive real-time updates when documents are created, renamed, archived, restored, deleted, or gain/settle Decisions. Projects beyond that limit refresh automatically over HTTP every minute and when you return to the tab.
- The server verifies GitHub read access before subscribing a repository and rechecks access every minute, automatically unsubscribing any repository if access is revoked and telling the socket which ones (`sidebar:unwatched`).
- Catalogue change notices do not include titles over the socket; the browser refetches the repository list through normal access checks after a short quiet pause.
- After every commit that changes a document's open decision cards (one asked, answered, discarded, closed or reopened, or retitled, or an unsaved answer started or cleared on one), watching sockets get `sidebar:cards` with the document and its storage revision, even when its unanswered count is unchanged; an edit within an unsaved answer sends none. The frame carries no card; the Decisions inbox reads that document's cards again over HTTP, checking only that document's repository against GitHub. It is sent in the same per-repository order as the count frames.

### Decisions inbox

```text
GET  /api/decisions[?cursor=…]                       Open cards across the sidebar's projects, 500 a page
GET  /api/decisions?channel=:channelId               One document's open cards
GET  /api/decisions/:channelId/:cardId               One open card's definition, shared draft and meta
POST /api/decisions/:channelId/:cardId/answer        Save an answer at the card's revision
POST /api/decisions/seen                             Mark up to 100 cards seen
GET  /api/decisions/history[?q=…][&cursor=…]         Settled decisions, or those holding every word of q, 25 a page
GET  /api/decisions/history/:channelId/:cardId       One settled card, as its document shows it, to read
```

The list rechecks each sidebar project against GitHub on every request, as `/api/navigation` does, and names the projects GitHub refused (`refused`) or could not answer (`unavailable`) so the browser can try again. Cards sort newest asked first, cards without an ask time last, then by card id and document id, both descending; `total` counts every card in the same read as the page. A document read keeps no existence secret: one that is gone, unreadable or outside the sidebar answers no cards and no revision. Answering needs push access and an unarchived document (and, for a child, an unarchived top-level parent), and is refused as a Save in the document is: `stale` at an old revision, `draft-in-progress` while someone holds an unsaved answer on the card in the document, `already-settled` once someone else saved or closed it. The answer has a Save's outcomes, the Planner's turn and the passage update or write-up it starts included, run with the answering person's sign-in; the document stays loaded while that work runs, is let go at once when the hosted agent is off or no Planner is attached, or when nothing takes the work up within seconds, and a process keeps at most 64 loaded this way, letting the oldest go first. Reading the inbox joins no document and starts nothing; a stored document read for a card is kept restored for 30 seconds at its revision. Seen marks are kept only for open cards of documents the person can read now. Discarding a card or adding an option still happens in the document.

The list of past decisions (`history`) reads the same projects, checked the same way, under the same listing rule, and lists the answered, discarded, cancelled and expired cards, in the list's order and with its cursor: every one without `q`, else those whose title, first prompt, first answer, project, document or child's parent holds every word of `q` (case-insensitive, each word as typed anywhere in one of them). `q` holds at most 200 characters and 10 words and no NUL, as no stored text holds one; a longer one, an empty one, one with a NUL, or a malformed or repeated cursor (a card id with a NUL among them) answers 400, as a repeated cursor does on the open list. The last page carries no `next`, full or not. After a cursor, PostgreSQL starts each document's rows at the cursor's `(asked, card)` by a seek of the document's index. Each card carries its status and, for an answered one, the first question's answer, and opens in the inbox at `/decisions/past/<document>/<card>`, which reads it through `history/:channelId/:cardId`: the card's projection as its document holds it, the answers chosen included, and its meta, which names who settled it and when. That read applies the open card's rule (a sidebar project GitHub lets the person read now, a listed document) and answers 404 for a card that is open again, gone or out of reach; a cancelled card, which its document no longer holds, is read from its record, with no `status` of the document's. The answer route refuses every settled card (`already-settled`).

## Archive, restore, and delete

Archiving and restoring are reversible and safe to repeat. Archiving sets an archived timestamp without changing document content or revision numbers.

- Archived documents are hidden from default lists, search, and navigation unless you ask to view archived items. Direct links (including historical URLs) still open them.
- Archived documents are read-only for everyone, including writers, though writers keep permission to restore them. Archiving blocks edits, Chat messages, Decisions, new research, and new builds, and stops any running Planner session. Already-active builds or background jobs can finish reporting.

### Deleting a document

Archiving hides a document reversibly; **Delete…** removes it permanently. Only repository admins and the document's creator (with active write access) see the **Delete…** option, which always asks for confirmation first.

Deleting a top-level document removes it along with all of its research child documents (child documents cannot be deleted on their own). When a delete runs, Chopin:

1. **Checks for active builds.** If a build or implementation run currently locks the document, deletion is refused until someone stops the build first so an agent pushing branches is never cut off mid-flight.
2. **Blocks new work.** Marks the document and its children as deleting so no new connections, Planner turns, or jobs can start.
3. **Stops active work.** Closes active editing sessions, stops the Planner, cancels running background jobs, and stops machine investigations or prototypes for that document.
4. **Deletes all data in one transaction.** Permanently removes every database row for the document and its children.
5. **Notifies everyone.** Connected browsers see who deleted the document and return to the project list (there is no Undo), sidebars drop the document and its decision count, and paired machines stop its Planner and clean up its disk.

If deletion fails (for example during a database outage), nothing is announced and the document remains available. Deleting is intentionally not available over MCP because permanent deletion requires confirmation from a person in the browser.

## Document URL and channel identity

Every document has a permanent internal UUID used by APIs and storage, while browser links use human-readable slugs derived from the title:

```text
/documents/:owner/:repository/:slug
/documents/:owner/:repository/:parentSlug/children/:childSlug
```

- **Repository identity.** Chopin keys documents to GitHub's immutable repository node ID rather than its `owner/name` string, so transferring or recreating a repository name can never leak another repository's documents.
- **Stable links.** Renaming a document creates a new canonical slug (adding `-2`, `-3`, etc. if needed within the same repository), while every previous slug keeps redirecting to the same document for its lifetime.
- **Deterministic IDs for retries.** Browser creation generates a fresh random ID, whereas MCP `create_document` and research publication derive deterministic IDs from their idempotency or request key so retries never create duplicates.

## Creation paths

- **From the browser:** creates the document with a starter heading (generated automatically if you leave the title blank).
- **From MCP (`create_document` and `update_document`):** validates the brief, repository metadata, and Markdown structure before saving in one transaction. Repeating the same idempotency key returns the original document (or reports a conflict if the inputs differ).
- **From the Planner (`create_document` and `orchestrate`):** uses the same validated creation flow inside a member's turn, inheriting the creating document's repository and recording which document created it. The new document is a separate top-level document, not one nested under the document that created it.
- **From `/research`:** does not create a document while research is pending or failed. Only after the complete report validates does Chopin publish the child document and link it beneath its parent.

## Generated descriptions

Chopin can generate a short one-line description for each document to display in project lists, document pickers, and search results.

- Descriptions are stored separately from document content, so generating or refreshing one never changes the document revision or moves the document to the top of "recently updated".
- Generation runs in the background after edits, creation, or restore whenever an active Planner owner is available. The last completed description stays visible and searchable while a refresh runs.

## Browser routes

```text
/documents/:owner/:repository         Repository document list and creation
/documents/:owner/:repository/:slug   Document workspace (Chat beside Plan or Decisions)
/documents/:owner/:repository/:parentSlug/children/:childSlug
                                       Child document opened over its parent
/                                     Repository picker
```

- Clicking a published child document keeps the parent loaded in the background; pressing **Back**, **Escape**, or the close button returns to your previous scroll position in the parent.
- On wide screens, Chat sits beside either the Document (Plan) or Decisions view. On narrow screens, one view shows at a time.
- Historical slug URLs and legacy `/repositories/...` or `/channels/...` links automatically redirect to the current `/documents/...` URL while preserving query parameters and `#` anchors.
- Clicking **New document** creates a document in the current writable repository (or asks you to pick one if several are available).

## Real-time connection lifecycle

When you open a document, the browser first verifies permissions over HTTP and then opens a WebSocket connection:

1. The server validates your browser origin, login session, server allowlist, GitHub App installation, and read access.
2. The server sends initial session state (your edit permission, server clock, active collaborators, and GitHub profile avatars for participants and past authors).
3. The editor syncs only the changes missed since its last known state and replays any unsaved local edits buffered while offline.
4. While the tab stays open, the server periodically rechecks your login, allowlist status, App installation, repository role, and archive state. Losing write access or archiving switches the tab to read-only; losing read access disconnects it.
5. When the last participant leaves a document, the server checkpoints the latest state and closes the in-memory room.

## What Chopin persists per document

For each document, Chopin stores:

- Repository identity, title, slug aliases, full-width preference, and archive status
- Generated catalogue description
- Canonical Markdown plus real-time collaborative editing checkpoints and recent update log
- Decisions, shared working drafts, answer history, findings, takes, and criteria marks
- Comment threads and anchored document passages
- Chat history and Planner ownership metadata (without storing raw tokens)
- Implementation task plans, active runs, task progress, pull requests, and verification history
- Research requests and links to published child documents

Document edits are acknowledged to the browser only after they are durably saved to the database. See [Architecture](architecture.md) for how real-time sync works, [Storage](storage.md) for database tables and recovery, and [Experimental implementation lifecycle](implementation-lifecycle.md) for how builds lock documents.
