# Architecture

Chopin has four parts: a Bun server, a React web client, a PostgreSQL database, and a hosted runner pool (`chopin` CLI on Linux and Windows VMs). One server process serves the web app, HTTP API, MCP endpoint (`/mcp`), live collaboration WebSockets (`/ws`, `/ws/sidebar`), and remote agent connections (`/api/v1/agent`) from one origin.

GitHub provides identity, App installations, and repository permissions. `HARNESS` selects the Planner backend:

- **`copilot-sdk` (default):** Read-only GitHub Copilot agent inside the server.
- **`remote`:** Runs Planners on the hosted runner pool (or an external client over `/api/v1/agent`; see [Agent connection](agent-connection.md)).
- **`atomic`:** Unsandboxed Atomic session inside the server under the server user (`bash`/`edit`/`write` blocked on Planner turns).

For deeper references, see [Repository channels](channels.md), [Authentication](authentication.md), [Storage](storage.md), [Background jobs](background-jobs.md), [Hosted runner pool](chopin-cli.md), and [Self-hosting](self-hosting.md).

## Vocabulary

Internal APIs still use **Plan** (`plan:*`, `read_plan`, `planRevision`) from Chopin's planning origins. Product docs use **document** for the general artifact and **plan** for planning workflows or literal API names.

- **Document:** Collaborative repository-linked document stored as restricted MDX, edited in Lexical, synced via Yjs.
- **Channel:** Durable database container for one document, its Chat, Decisions, repository link, and metadata snapshot (**sidecar**).
- **Room:** Server's live in-memory instance of an open channel.
- **Child document:** One-level nested document under a top-level parent (published research, investigation report, or expanded decision). Has Document and Decisions views, no Chat of its own.
- **Planner:** Chopin's document AI collaborator.
- **Pool runner:** A server-owned Linux or Windows VM leased exclusively to one document until idle, closing, or spent.
- **Coding agent:** An agent running on a pool runner (over ACP) or connected directly over `/mcp`.

## System context

```mermaid
flowchart LR
	B[Browser] -->|HTTP & WebSocket| S[Bun server]
	C[External coding agent] -->|Bearer MCP /mcp| S
	R[Hosted runner pool] -->|Connector HTTP & /api/v1/agent| S
	S --> P[(PostgreSQL)]
	S --> G[GitHub API]
	S --> A[AI providers & proxy]
	S --> W[Built web client]
```

- **Browser traffic** uses an encrypted GitHub App session cookie and requires both GitHub role and App installation.
- **External MCP (`/mcp`)** authenticates a GitHub bearer token directly (no App installation required).
- **Hosted runner pool** authenticates VMs via Azure managed-identity attestation or operator keys, minting per-launch 1-hour GitHub App tokens and proxied AI stand-ins so raw keys never leave the server.
- **Single-writer lease:** One server process writes to PostgreSQL at a time; `HANDOVER=wait` overlaps deploys cleanly ([Deploys nobody can see](zero-downtime-deploys.md)).

## Workspace packages and apps

Runtime packages do not depend on `apps/*`.

| Workspace             | Responsibility                                                                           | Key internal dependencies                                                          |
| --------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| `apps/server`         | Auth, channels, live rooms, PostgreSQL storage, Planner, jobs, MCP, pool scheduling      | `agent-link`, `diagrams`, `dialect`, `draft`, `experiment`, `protocol`, `question` |
| `apps/web`            | Repository picker, sidebar, Chat, Decisions, Runners page, workspace shell               | `dialect`, `draft`, `editor`, `icons`, `protocol`, `viewport`, `visuals`           |
| `apps/connector`      | `chopin` CLI running Linux MXC sandboxes and Windows isolation sessions on pool VMs      | `experiment`, `protocol`                                                           |
| `apps/session-helper` | Rust Windows service (`chopin-session-helper` network/job isolation) and ProjFS provider | none (Rust workspace)                                                              |
| `packages/dialect`    | Restricted MDX parser, serializer, allowlist rules, Lexical nodes                        | none                                                                               |
| `packages/protocol`   | Shared WebSocket types, pool sizes, built-in agent specs, URL helpers                    | none                                                                               |
| `packages/agent-link` | `/api/v1/agent` schemas, frame types, and zero-dependency client                         | none                                                                               |
| `packages/question`   | Decision questionnaire models, shared drafts, answer resolution                          | `protocol`                                                                         |
| `packages/draft`      | Bounded collaborative plain-text draft codec                                             | none                                                                               |
| `packages/experiment` | Codebase investigation report schemas and native view types                              | `protocol`                                                                         |
| `packages/diagrams`   | Bounded `seecode` diagram renderer and interactive viewer                                | `icons`                                                                            |
| `packages/editor`     | Collaborative Lexical/Yjs editor, cursors, decisions, comments, widgets                  | `diagrams`, `dialect`, `protocol`, `question`, `viewport`, `visuals`               |
| `packages/icons`      | Chopin's 18-unit line icon set                                                           | none                                                                               |
| `packages/viewport`   | Browser viewport geometry helpers                                                        | none                                                                               |
| `packages/visuals`    | Shared design tokens (`theme.css`) and contrast tests                                    | none                                                                               |

## Trust boundaries

- **Document content:** Strict MDX allowlist rejects JS imports/exports, inline expressions, raw HTML, and unknown JSX tags.
- **Browser and WebSocket:** Checks session, instance admission, GitHub App installation, and repository role (`pull` to read, `push`/`admin` to edit), rechecked periodically on open sockets.
- **Local MCP (`/mcp`):** Checks GitHub bearer token, admission, and repository role directly.
- **Hosted agent (`HARNESS`):** `copilot-sdk` exposes only bounded repo-read and document tools. `atomic` runs unsandboxed as the server user ([Full Atomic Planner](hosted-agent.md#full-atomic-planner)). `remote` runs models on pool VMs while Chopin enforces document tools, Decisions, and proxied AI credentials ([Remote Planner](hosted-agent.md#remote-planner)).
- **Pool runners:** Every launch clones from GitHub with a 1-hour single-repo App token inside an isolated Linux MXC sandbox or Windows isolation session, with outbound traffic restricted by an allow-list proxy ([Isolated agent sessions](sessions/README.md)).

## State ownership

- **PostgreSQL (durable):** Users, encrypted sessions, AI credentials, documents, slugs, Yjs checkpoints/updates, sidecars, Chat entries/threads/queues, Decisions, background jobs, research/investigations, builds, pool VMs/sizes, and the writer lease ([Storage](storage.md)).
- **Server memory (process-local):** Decrypted session tokens, live rooms, pending edit batches, disposable model sessions, and short-lived permission caches.
- **Browser IndexedDB (cache only):** Server-acknowledged Yjs state, epoch, and top-screen snapshot for instant reopens; never an authority and cleared on sign-out, account switch, or refusal ([Documents kept in the browser](storage.md#documents-kept-in-the-browser)).
- **Ephemeral:** Live cursors and selections via Yjs Awareness; recent Planner edit highlights (up to 50 per tab).

## Counters and identities

| Counter                  | Purpose                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| Yjs epoch                | Compatible collaborative timeline; rebuilds bump the epoch so clients reset cleanly.              |
| Document sequence        | Orders accepted edits (`seq` in `plan:update` / `plan:ack`).                                      |
| Plan revision            | Optimistic concurrency version for reads and Planner edits.                                       |
| Storage channel revision | Increments on every durable channel commit (including Chat, Decisions, builds).                   |
| Storage sequence         | Orders all durable commits (sidecar-only commits advance it without a Yjs row).                   |
| Description revision     | Tracks AI-generated descriptions independently without changing document revision or `updatedAt`. |
| Graph version / revision | Binds an approved task graph to one exact `planRevision`.                                         |
| Research revision        | Orders durable research request updates independently.                                            |

Documents have a permanent UUID for APIs/storage and readable slugs (`/documents/:owner/:repo/:slug`) with persistent redirects on rename.

## Collaborative document model and edits

Open documents stay synced across three layers: **Lexical** (browser editing and server validation), **Yjs** (conflict-free merging), and **Canonical MDX** (stored Markdown). The server's `Y.Doc` and headless Lexical instance are authoritative.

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

- **Human edits:** Batched over 5 ms on the server, validated through headless Lexical, committed to PostgreSQL under the writer lease before emitting `plan:ack` and broadcasting `plan:update`. Invalid batches rebuild from the last valid state under a new Yjs epoch (`plan:reset`).
- **Planner edits (`edit_plan`):** Staged structurally against MDAST, checked against the MDX dialect, round-tripped through Lexical (preserving unchanged nodes, selections, and undo history), committed to PostgreSQL, then broadcast with change highlights.
- **Opening a room:** Sends document state (`plan:open`) first, yields one event-loop turn, then sends Decisions, comments, and Chat so documents never block on long Chat histories.

## Chat, Decisions, and research

- **Chat addressing and paging:** `@chopin` sets wire destination `to = "planner"` (ordinary team messages send `to = "room"`). Browsers sending `chatPages=1` load the newest 200 entries on join and fetch older pages of up to 500 entries by `(ts, seq)` cursor (`apps/web/src/chat/transcript-state.ts`), preserving scroll position when mounting older rows above the viewport.
- **Decisions and inbox:** Authoritative records live in the sidecar; `<Questionnaire>` and `<Decision>` document tags are read-only projections anchored by Yjs relative positions plus content-digest fallbacks. Open-card summaries (`channel_state.open_cards`) and settled cards (`decision_history`) power the global Decisions inbox without loading sidecars ([Decisions inbox](channels.md#decisions-inbox)).
- **Research pipeline:** `/research` isolates public web search (sees only the submitted brief) from private document analysis and synthesis (zero web access), publishing validated reports as child documents in one fenced transaction ([Background jobs](background-jobs.md)). Under `CONVERSATION_PLAN=on`, Chat messages also feed separate decision and research-offer queues ([Chat](chat.md#research-offers-from-chat)).

## Known implementation gaps

- The server does not yet enforce every browser-side size and ordering bound on custom comment locators sent directly over the wire.
- Implementation lifecycle updates authorize by repository write access rather than restricting reporting solely to the user who claimed the run.
- `start_implementation` does not independently require MCP creation metadata, even though `read_implementation` does.

## Main implementation points

- Browser collaboration & early connect: `packages/editor/src/{collaboration.tsx,provider.ts}`, `apps/web/src/{early-room.ts,wire.ts}`
- Rooms, persistence & edits: `apps/server/src/plan/{room.ts,service.ts,edit.ts}`, `apps/server/src/agent/tools.ts`
- Harnesses & AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Pool scheduling & runners: `apps/server/src/experiments/{routes.ts,pool-queue.ts,runner-machine.ts}`, `apps/connector/src/`
- Storage & migrations: `apps/server/src/storage/{port.ts,postgres/}`
- Decisions, channels, research, tasks: `apps/server/src/{questions/,conversation-plan/,channels/,research/,tasks/}`
