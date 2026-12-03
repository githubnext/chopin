# Architecture

Chopin consists of three parts: a Bun server, a React web client, and a PostgreSQL database. One server process serves the web app, HTTP API, external coding-agent MCP endpoint (`/mcp`), and live collaboration WebSockets from a single origin.

GitHub handles user sign-in and repository permissions. For the document co-authoring agent (currently called the **Planner**), Chopin supports three backends selected by `HARNESS`:

- **`copilot-sdk` (default):** runs a bounded, read-only GitHub Copilot agent inside the server.
- **`atomic`:** runs a full Atomic session inside the server process with shell and filesystem access as the server user.
- **`remote`:** connects to a user's own coding agent or paired compute machine over `/api/v1/agent` (see [Agent connection](agent-connection.md)).

For deeper guides, see [Repository channels](channels.md), [Authentication](authentication.md), [Storage](storage.md), [Background jobs](background-jobs.md), and [Self-hosting](self-hosting.md).

## Vocabulary

Chopin began as a planning tool, so some internal names still say **Plan** (`plan:*`, `read_plan`, `planRevision`). In product docs, **document** refers to the general artifact and **plan** refers specifically to a planning workflow or those literal API names.

- **Document:** a collaborative, repository-linked document stored as restricted Markdown with JSX tags (MDX), edited in Lexical, and synced live with Yjs.
- **Channel:** the durable database container holding one document, its Chat, decisions, repository link, and metadata snapshot ("sidecar").
- **MCP document:** the external API view of a channel (ID, title, Markdown source, revision, optional generated description, and optional creation brief).
- **Room:** the server's live in-memory instance of an open channel.
- **Research request:** durable background research attached to a parent document. While running, it appears as an inline card rather than a separate document.
- **Child document:** a nested document created under one top-level parent (for example, from finished research). It has its own document body and Decisions, but no separate Chat; the parent's Chat and Planner read it through child-document tools. Grandchildren are not supported.
- **Planner:** Chopin's document agent, whether hosted on the server or attached from a user's machine.
- **Coding agent:** an external tool (such as Atomic or Copilot CLI) that connects over `/mcp` to read, edit, or implement a document from a local checkout.

## System context

```mermaid
flowchart LR
	B[Browser] -->|HTTP and WebSocket| S[Bun server]
	C[Local coding agent] -->|Bearer-authenticated MCP| S
	R[Remote Planner client] -->|Agent WebSocket| S
	S --> P[(PostgreSQL)]
	S --> G[GitHub API]
	S --> A[Model provider: Copilot or Atomic]
	S --> W[Built web client]
```

- **Browser traffic** authenticates with a GitHub App session cookie backed by encrypted credentials in PostgreSQL. Access requires both user permission on GitHub and the GitHub App being installed on that repository.
- **External MCP (`/mcp`) and Agent connections (`/api/v1/agent`)** authenticate directly with the caller's GitHub bearer token, checking repository permissions without requiring a GitHub App installation.
- **Instance admission** applies to every path (browser, MCP, and agent connection).
- **AI credential proxy:** Under `HARNESS=remote`, the server does not run a model itself; when a remote client uses people's connected AI accounts, its model calls route through Chopin's credential proxy so raw API keys never leave the server.
- **Single-writer lock:** Only one Chopin server process writes to a PostgreSQL database at a time, enforced by a database-wide writer lease. Starting a second process normally fails fast; starting it with `HANDOVER=wait` puts it in standby to take over cleanly during zero-downtime deploys (see [Deploys nobody can see](zero-downtime-deploys.md)).

## Workspace packages

Runtime packages do not depend on `apps/server` or `apps/web`. End-to-end and skill tests import server internals directly for test setup only.

| Package               | Responsibility                                                                            | Internal dependencies                                                |
| --------------------- | ----------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| `packages/dialect`    | Restricted MDX parser, serializer, allowlist rules, and Lexical editor nodes              | none                                                                 |
| `packages/protocol`   | Shared WebSocket message types, built-in agent specs, and URL helpers                     | none                                                                 |
| `packages/agent-link` | Remote agent connection schemas, message frames, and test client                          | none                                                                 |
| `packages/question`   | Decision questionnaire models, shared drafts, and answer resolution                       | `protocol`                                                           |
| `packages/draft`      | Bounded collaborative plain-text draft codec                                              | none                                                                 |
| `packages/viewport`   | Browser viewport geometry helpers                                                         | none                                                                 |
| `packages/diagrams`   | Bounded `seecode` diagram renderer and viewer                                             | `icons` (React peer)                                                 |
| `packages/editor`     | Collaborative editor, cursors, decisions, comments, and embedded widgets                  | `diagrams`, `dialect`, `question`, `protocol`, `viewport`, `visuals` |
| `apps/server`         | Auth, channels, live rooms, PostgreSQL storage, Planner, background jobs, MCP, and builds | `agent-link`, `diagrams`, `dialect`, `draft`, `question`, `protocol` |
| `apps/web`            | Repository picker, document sidebar, Chat UI, and workspace shell                         | `dialect`, `draft`, `editor`, `protocol`, `viewport`                 |

`@chopin/diagrams` renders `seecode` code blocks inside documents as interactive diagrams while keeping the raw JSON editable and each reader's zoom/pan state local.

## Trust boundaries

### Document content

The MDX dialect uses a strict allowlist: JavaScript imports, exports, inline expressions, raw HTML, and unknown JSX tags are rejected. Documents are parsed and rendered as structured data, never executed.

### Browser and WebSocket

Every browser HTTP call and WebSocket connection requires a valid session, instance admission, an active GitHub App installation on the repository, and the required GitHub role (`pull` to read, `push` or `admin` to edit). Open sockets recheck access periodically.

### Local MCP (`/mcp`)

Authenticates a caller-supplied GitHub bearer token, enforces instance admission, and checks repository role directly (`pull` for reads; `push` or `admin` for creating/editing documents, uploading images, or reporting build progress).

### Hosted agent

Chopin loads the Planner backend through `@ai-sdk/harness` from a fixed map (`HARNESS`, default `copilot-sdk`). Unknown harness names fail startup, and auth modes that fall back to host logins are allowed only when the server binds strictly to loopback (`127.0.0.1`).

The first eligible writer to call the Planner or start model-backed research becomes that document's Planner owner for the server session. Before running any tool or action, Chopin rechecks admission, session validity, credential revision, ownership generation, repository role, and App installation.

- Under `copilot-sdk`, the Planner has only bounded, repository-scoped read tools and document editing tools (no shell, local checkout, or host filesystem).
- Under `atomic`, every Planner session is a [full Atomic session](hosted-agent.md#full-atomic-planner) with shell and filesystem access as the server user.
- Background `active-planner` workers share the owner's credentials in fresh, isolated model sessions (see [Background jobs](background-jobs.md)).

### Agent connection (`/api/v1/agent`)

Under `HARNESS=remote`, external clients connect via WebSocket using the `chopin.agent.v1` subprotocol with a GitHub bearer token or paired machine Planner credential. Each connection attaches to one document (one active client per document) and requires repository write access, rechecked before every turn and periodically while connected.

While no client is attached, `@chopin` and `invoke_planner` fail immediately with `planner-not-attached` without queuing messages. The client runs the AI model, while Chopin's server still executes document tools, Decision cards, and room writes under the server's permission checks. See [Remote Planner](hosted-agent.md#remote-planner) and [Agent connection](agent-connection.md).

## State ownership

### Local investigations and builds

A paired machine runs the `chopin` connector, which talks to coding agents via ACP and claims work over a scoped `/connector/mcp` endpoint. Work runs only for an authorized user who started it. Investigations and builds persist their records, results, and evidence in PostgreSQL, displayed in the document via `<Investigation id>` cards, `<Experiment>` views, and the Build view. Completed investigations publish atomically as child documents. See [Local investigations](local-experiments.md) and [Experimental implementation lifecycle](implementation-lifecycle.md#running-builds-on-a-paired-machine).

### Durable PostgreSQL state

PostgreSQL holds all state that survives server restarts:

- user accounts, session metadata, and encrypted hosted session credentials;
- document metadata, repository links, URL slugs/aliases, and optional generated descriptions;
- complete Yjs document checkpoints and incremental update journals;
- canonical MDX and the versioned sidecar (questions, shared drafts, comments, decisions, Chat transcript, MCP rewrite records, implementation graphs, active runs, and run history);
- background job requests, inputs, progress, and immutable results;
- research requests and parent-to-child links;
- Planner ownership metadata, migrations, and the writer lease.

### Process-local state

Memory inside the running Bun process holds cookie verifiers, decrypted GitHub access/refresh tokens, live rooms, pending edit batches, disposable model sessions, and short-lived permission caches.

On startup, Chopin clears expired and metadata-only sessions and resets Planner owners (except remote Planner holds saved for zero-downtime handover). Hosted browser sessions restore automatically from cookies and encrypted rows in PostgreSQL.

### Browser state

A reader's browser keeps a copy of each document they open (its Yjs state and epoch, in IndexedDB, with a picture of its first screen), so opening it again shows that first screen as soon as the session names the same account (taken down, and the copy deleted, if the server then refuses the document) and the document itself, read-only, as soon as the editor is built, while `plan:open` asks the server only for what changed since. The copy is a cache, never an authority: it holds only what the server acknowledged, is never sent back as an edit, is dropped when the server's epoch differs, and is deleted when the reader signs out, when another account opens a document in that browser, or when the server refuses or deletes the document. See [Documents kept in the browser](storage.md#documents-kept-in-the-browser).

### Ephemeral state

Live user cursors, text selections, and the active Planner cursor travel through Yjs Awareness without being stored. Recent Planner edit highlights are also browser-only (up to 50 unseen marks per tab until viewed or cleared).

## Browser view transitions

`ContentSwapLayer` manages animated transitions when switching views (such as navigating between documents or swapping active questions). Inactive layers become `inert` and hidden from screen readers immediately while exiting visually. Keyboard navigation and `prefers-reduced-motion` finish transitions immediately, whereas the sidebar and Chat panel still slide smoothly for keyboard shortcuts unless reduced motion is enabled. While a newly opened document is loading, the current document stays interactive until the next document is ready.

## Counters and identities

Chopin keeps separate counters for distinct concerns so unrelated changes do not conflict:

| Counter                    | Purpose                                                                                                                 |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Yjs epoch                  | Identifies one compatible collaborative timeline; document rebuilds bump the epoch so clients reset cleanly.            |
| Document sequence          | Orders accepted document edits (`seq` in `plan:update` and `plan:ack`).                                                 |
| Plan revision              | Optimistic concurrency version for document reads and Planner block edits; increments on each accepted document change. |
| Storage channel revision   | Increments on every durable database commit to a channel (including Chat, decision, or build updates).                  |
| Storage sequence           | Orders all durable channel commits; sidecar-only commits advance it without adding a Yjs update row.                    |
| Description revision       | Tracks AI-generated sidebar descriptions independently without touching document revisions or `updatedAt`.              |
| Graph version and revision | Tracks implementation task graph drafts and binds an approved build to one exact plan revision.                         |
| Research revision          | Orders durable research request updates independently from document and job revisions.                                  |

**Document addresses:** Every document has a permanent internal UUID used in APIs, WebSockets, and storage. Browsers display readable URLs (`/documents/:owner/:repo/:slug`, or `/documents/:owner/:repo/:parentSlug/children/:childSlug` for children). Renaming a document updates its heading, title, and canonical slug in one transaction while keeping old slugs as reserved aliases and keeping the UUID unchanged. MCP read/update tools accept either the canonical URL or the UUID.

## Research requests and child publication

Typing `/research` in a document opens an inline brief box. Submitting it saves the exact brief and starts a strict three-stage pipeline designed so private repository data never leaks to web search:

1. **Public evidence worker:** sees _only_ the submitted brief (zero document context) and calls `web_search` via GitHub MCP, returning validated sources.
2. **Private document analysis worker:** has zero web access; reads the brief and parent document snapshot to extract private findings.
3. **Private synthesis worker:** has zero web access; combines the brief, public evidence, and private findings into a complete report.

Once validated and converted to canonical MDX, one fenced database transaction creates the child document (at revision 0) and links it to the research card. Failures or cancellations create no child document, and retries reuse the same request and brief.

In the browser, opening a child document slides it over the dimmed parent document while keeping the parent mounted so closing or pressing Escape restores exact scroll position and focus.

## Collaborative document model

Every open document exists in three synced representations:

- **Lexical** for rich-text editing in the browser (and validation on the server).
- **Yjs (`Y.Doc`)** for conflict-free real-time merging across collaborators.
- **Canonical MDX** as the clean, portable Markdown source stored in PostgreSQL and exposed to agents.

While a room is open, the server's `Y.Doc` and its headless Lexical instance are the single source of truth; the server never trusts browsers to serialize canonical Markdown.

```mermaid
flowchart LR
	MDX[MDXEditor] --> BL[Browser Lexical]
	BL <--> BY[Browser Y.Doc]
	BL -. cursors .-> BA[Yjs Awareness]
	BY <--> WP[WebSocket]
	BA <--> WP
	WP <--> SY[Server Y.Doc]
	SY <--> SL[Headless Lexical]
	SL --> CM[Canonical MDX]
```

A browser that opens a document is answered with the document first (`plan:open`: its Yjs state,
anchors and limits). The server then lets its event loop turn once, so what other rooms sent
meanwhile is served, and only then reads and sends the rest in one step: questions, comments, the
Chat history and the conversation state. The document's queue is not held across that turn, so a
change someone makes during it is saved, or refused and undone, before the rest is read, and what
the room was told about it reaches the browser between the reply and the rest. Building a long
Chat's history takes a while; the document does not wait for it, and other rooms wait only while
that one frame is built and sent.

## Human edit flow

1. Typing updates Lexical in the browser, producing a Yjs update held locally until acknowledged.
2. The server batches incoming client updates over a 5 ms window and applies them to its authoritative `Y.Doc`.
3. The server's headless Lexical editor validates the tree and serializes canonical MDX.
4. The update and sidecar commit atomically to PostgreSQL under the writer lease.
5. Only after the database commit succeeds does the server send `plan:ack` to the author and broadcast `plan:update` to other connected tabs.
6. If a batch produces invalid MDX (because Yjs cannot roll back an in-memory edit), the server rebuilds from the last valid state under a new Yjs epoch and sends `plan:reset` so all clients resync cleanly.

```mermaid
sequenceDiagram
	participant U as User
	participant B as Browser editor
	participant S as Plan service
	participant D as Server Y.Doc / Lexical
	participant ST as PostgreSQL
	participant P as Other tabs

	U->>B: Edit document
	B->>S: plan:update(epoch, id, update)
	Note over S: Batch updates for 5 ms
	S->>D: Apply and validate
	alt valid
		S->>ST: Commit update + sidecar under writer lease
		ST-->>S: New storage revision & sequence
		S-->>B: plan:ack(document seq)
		S-->>P: plan:update(document seq)
	else invalid
		S->>D: Rebuild last valid state with new epoch
		S-->>B: plan:reset
		S-->>P: plan:reset
	end
```

## Hosted agent edit flow

Instead of fragile text diffs, the Planner edits documents using structural block operations (`edit_plan`) against the current `planRevision` and block outline:

1. Operations stage against the parsed Markdown syntax tree (MDAST) without modifying the live room.
2. New fragments are parsed, restricted components are blocked, and missing component IDs are generated by the server.
3. The assembled document is serialized, re-parsed, dialect-checked, and round-tripped through Lexical.
4. Unchanged or moved blocks keep their existing Lexical nodes (preserving user selections, cursors, and undo history); new blocks get new nodes.
5. The resulting Yjs delta and updated sidecar commit to PostgreSQL before broadcasting.
6. The server sends the Yjs update first, followed by visual change highlights and the updated Planner cursor position.

## Chat addressing

In the web composer, typing `@chopin` sets the wire destination `to = "planner"`, while ordinary team messages send `to = "room"`. The server trusts the wire field (and strips `@chopin` before sending the prompt to the model). Recent Chat messages enter each Planner turn as a bounded window rather than resending the entire history on every turn.

## Chat history in pages

The server keeps a document's whole Chat in memory, but a browser is sent only its newest part. A browser asks for this with `chatPages=1` on its room socket. It is greeted with the newest 200 entries (`chat:history` with `more` when older ones are left out) and asks for older ones with `chat:page` as its reader scrolls up, or follows a link to an older message (`until`). A page is named by the place the browser has read back to: the time and sequence of the first entry it read, not the entry itself, which may since have been taken out. The server cuts the page at that entry where it still is, else at the first entry read strictly after the place (never by id order: entries saved before sequences keep only their list order), and answers with the entries read just before it, at most 500, read in the document's queue as the greeting is and sent in one step, so a page takes its place among the socket's other frames: what changed before it is in it, what changes after it follows it, and a change still being saved is in it only once saved. Once a restart's cut has begun, no page is answered. A browser that predates pages is sent everything, as before; a server that predates them sends everything and is never asked. A turn says the sequence it began at (`Turn.startSeq`), so a browser holding only the newest entries can tell which of them are the turn's.

The browser (`apps/web/src/chat/transcript-state.ts`) holds every entry once and in the server's order across pages, live frames and reconnects. A live message for an entry it does not hold is dropped only when it reads before the place the pages have reached, since a later page brings it. That place moves to each page's first entry, even one that brings nothing new, so no page is asked for twice. An ask the server turned away, or a lost connection cut short, is made again after two seconds, or at once on a new greeting. After a reconnect, the entries held from before the new greeting stay where the reader sees them and are read again, page by page, so what changed or was taken out meanwhile is brought up to date in place. A randomized model of the server and socket checks this (`transcript-pages.test.ts`), with appends, streaming, reactions, edits, removals, thread replies, reconnects and second greetings, and entries saved before sequences read back to the first whatever is taken out. A page's rows mount above the rows mounted, which stay mounted: the first is found by the message it holds, not its place among the rows (`newest-first.ts`), and a page of the reader's own old messages does not take them to the newest line, as their own new message does. The reader's place is kept whenever rows go above it: the message at the top of the pane is noted before and put back after, since the browser's own scroll anchoring does nothing at the very top, where a page lands. Reaching the top reads at most one page for each thing the reader does to go up: a scroll up of their own near the top, one that moves the message at the top of the pane down (the browser keeping its place as rows above are first drawn does not, nor does a message growing below, nor Chat's own scrolls, a jump or the place kept), a turn of the wheel, a press, a touch, or Home, PageUp or ArrowUp at the very top, where they scroll nothing. So a page that lands never reads the next one by itself. One page is asked for at a time, and an ask is over only once its reply has been applied, so the next is never asked for from the same place; a page that brings nothing to draw, or a reply that was not applied, does not count, and the next is read. While the messages can scroll they are a region the keyboard reaches, so these keys reach it. Two limits are known, each costing at most one older page read above the reader, whose place is kept, with nothing lost or shown twice: a row near the top that something other than Chat resizes (an image or a font), laid out by a script's read before the frame that brings a jump's scroll; and content above the view taken out or folding while the reader is within a screen below the 1,200 px margin, laid out by a script's read in that frame, which can take them into the margin with no move of their own. A pane too short to scroll is the exception: there is nothing for the reader to scroll, so it reads pages by itself, several in a row where older pages draw little or nothing, and stops once the pane can scroll or no older page is left. A link to an older message asks for its page with `until`, which the server answers with a screenful of entries before it (`UNTIL_CONTEXT`), and the browser mounts a screenful of rows above it, so the message is shown in the middle of the pane. A message that draws nothing is shown at the drawn row before it, and older pages are read until that row is held.

## Decisions and anchors

### Conversation research offers

When conversation analysis is enabled, human Chat messages also feed a background research classifier. If it spots a helpful research topic, an isolated `research-brief@1` worker drafts a collaborative brief (editable via a shared `json-joy` text draft; human edits stop automatic overwrites). Clicking Start captures the brief atomically and launches the standard research pipeline. See [Research offers from Chat](conversation-research.md).

### Decision records

Chat-derived Decision cards first run a `refine` job to produce a crisp question (at most 100 characters) and optional context (at most 300 characters), followed by an option-suggestion job that preserves human source quotes.

Answered decisions and accepted comments live in authoritative records inside the sidecar; `<Questionnaire>` and `<Decision>` tags in the document are read-only projections of those records. Document validation lets people move those blocks around while rejecting manual edits or deletions that bypass the record API.

Each card records when it was asked (`askedAt`, Unix seconds) and, for a card a person asked, who (`askedBy`); cards asked before those fields existed have neither.

### Decisions inbox

The Decisions inbox lists every open or reopened card across all unarchived documents in a user's sidebar projects (including child documents), rechecking GitHub read access on every request. It counts cards, not individual questions.

- **Fast listing without opening rooms:** Each commit stores open-card summaries in `channel_state.open_cards` and settled-card rows in `decision_history`, so both open (`GET /api/decisions`) and past/search (`GET /api/decisions/history`) pages query PostgreSQL directly without loading sidecars. Reading a single card (`readOpenCard` or `readSettledCard`) uses the live room if open or the stored document without joining the room.
- **Saving from the inbox:** `POST /api/decisions/:channelId/:cardId/answer` shares the fenced `answerDecision` path with MCP `orchestrate answer`, requiring write access and refusing stale revisions or active drafts. It binds the saver's Chat context so any triggered Planner follow-up or prose write-up runs under their sign-in while holding the room loaded briefly (up to `INBOX_WORK_MS`, capped at `INBOX_HOLDS` rooms per process).
- **Live updates and seen state:** `/ws/sidebar` pushes `sidebar:cards` notices whenever a document's open cards change; `decision_seen` tracks per-user seen state by card generation so reopened cards appear new again. See [Repository channels](channels.md#decisions-inbox) for the full route list.

Each card anchors to document text using two mechanisms together:

- a **Yjs relative position** that tracks surrounding edits automatically; and
- a **content digest / quote fallback** to reattach if a block moves or resets across epochs (marking the anchor orphaned rather than guessing if two matches look identical).

## Persistence and recovery

Every accepted edit commits to PostgreSQL before clients are notified. Periodic checkpoints compact the Yjs update journal into a full snapshot and delete covered journal rows, while operation IDs and events keep their own retention rules. On room open, PostgreSQL reads metadata, sidecar, checkpoint, and updates inside one consistent snapshot, verifies the Yjs state matches canonical MDX, replays newer updates, and repairs broken anchors conservatively. See [Storage](storage.md).

## Generated document descriptions

Chopin can lazily generate a one-line catalog description for each document using the `document-summary@1` background job (`output: "description"`, keyed by `description-v1:<plan revision>:<source hash>`). Blank documents become `Empty document` without calling a model.

Descriptions project into channel metadata without changing collaboration revisions or `updatedAt`, appear in document pickers and search, and are treated as untrusted model output (distinct from MCP creation briefs and Chat transcripts).

## Implementation graphs

The Planner can draft a versioned task graph bound to a document revision. For MCP-created documents, external agents can read and claim an approved graph via `/mcp`, locking conflicting document edits while tasks run and persisting PRs, blockers, and verification results before publishing updates. See [Experimental implementation lifecycle](implementation-lifecycle.md).

## Known implementation gaps

Current prototype limitations to keep in mind:

- The server does not yet enforce every browser-side size and ordering bound on custom comment locators sent directly over the wire.
- Implementation lifecycle updates authorize by repository write access rather than restricting reporting solely to the user who originally claimed the run.
- `start_implementation` does not independently require MCP creation metadata, even though `read_implementation` does.

## Main implementation points

- Browser collaboration: `packages/editor/src/collaboration.tsx`, `packages/editor/src/provider.ts`
- Opening a document as its page loads: `apps/web/src/early-room.ts`, `apps/web/src/wire.ts` (`held`, `takeOpen`)
- Protocol types: `packages/protocol/*.d.ts`
- Server rooms and persistence: `apps/server/src/plan/room.ts`, `apps/server/src/plan/service.ts`
- Planner tools and block edits: `apps/server/src/agent/tools.ts`, `apps/server/src/plan/edit.ts`
- Harnesses and sessions: `apps/server/src/harness/` (`harnesses.ts`, `agents.ts`, `session.ts`, `github-tools.ts`, `copilot-sdk/adapter.ts`, `atomic/adapter.ts`, `remote/`)
- Agent connection schemas: `packages/agent-link`
- Channels and research: `apps/server/src/channels/`, `apps/server/src/research/service.ts`, `apps/web/src/research-requests.ts`, `apps/web/src/anchored-child-surface.tsx`
- Storage and PostgreSQL migrations: `apps/server/src/storage/port.ts`, `apps/server/src/storage/postgres/`
- Implementation graphs: `apps/server/src/tasks/`
