# Architecture

This guide explains Chopin's system architecture, workspace layout, trust boundaries, state ownership, and collaborative editing loop. It is for engineers changing cross-package behavior or debugging how browser, server, database, and pool components interact. For local setup, see [Run locally](../README.md#run-locally); for production deployment, see [Self-hosting](self-hosting.md).

Chopin has four parts: a Bun server, a React web client, a PostgreSQL database, and a hosted runner pool (`chopin` command-line interface (CLI) on Linux and Windows VMs). One server process serves the web app, HTTP API, Model Context Protocol (MCP) endpoint (`/mcp`), live collaboration WebSockets (`/ws` and `/ws/sidebar`), and remote agent connections (`/api/v1/agent`) from one origin.

GitHub provides identity, App installations, and repository permissions. The `HARNESS` environment variable selects the Planner backend:

- **`copilot-sdk` (default):** Read-only GitHub Copilot agent inside the server.
- **`remote`:** Runs Planners on the hosted runner pool, or on an external client over `/api/v1/agent` (see [Agent connection](agent-connection.md)).
- **`atomic`:** Unsandboxed Atomic session inside the server under the server user (`bash`, `edit`, and `write` stay blocked on Planner turns).

For deeper subsystem references, see [Repository channels](channels.md), [Authentication and authorization](authentication.md), [Storage and persistence](storage.md), [Background jobs and workers](background-jobs.md), [Hosted runner pool and `chopin` CLI](chopin-cli.md), and [Self-hosting](self-hosting.md).

## Vocabulary

Internal APIs retain **Plan** (`plan:*`, `read_plan`, `planRevision`) from Chopin's planning origins. Documentation uses **document** for the general artifact and **plan** for planning workflows or literal API names:

- **Document:** Collaborative repository-linked document stored as restricted MDX, edited in Lexical, and synced through Yjs.
- **Channel:** Durable database container for one document, its Chat, Decisions, repository link, and metadata snapshot (**sidecar**).
- **Room:** The server's live in-memory instance of an open channel.
- **Child document:** One-level nested document under a top-level parent (published research, investigation report, or expanded decision). A child has Document and Decisions views and no Chat of its own.
- **Planner:** Chopin's document AI collaborator.
- **Pool runner:** A server-owned Linux or Windows VM leased exclusively to one document until idle, closing, or spent.
- **Coding agent:** An agent running on a pool runner over Agent Client Protocol (ACP) or connected directly over `/mcp`.

## System context

The following diagram shows how browsers, external MCP clients, hosted pool runners, and GitHub's App webhook connect to the Bun server and its external dependencies:

```mermaid
flowchart LR
	B[Browser] -->|HTTP & WebSocket| S[Bun server]
	C[External coding agent] -->|OAuth MCP /mcp| S
	R[Hosted runner pool] -->|Connector HTTP & /api/v1/agent| S
	H[GitHub App webhook] -->|Signed POST /api/github/webhook| S
	S --> P[(PostgreSQL)]
	S --> G[GitHub API]
	S --> A[AI providers & proxy]
	S --> W[Built web client]
```

Each boundary enforces a distinct authentication and writer model:

- **Browser traffic:** Uses an encrypted GitHub App session cookie and requires both a GitHub repository role and an App installation.
- **External MCP (`/mcp`):** Signs in with OAuth, with Chopin as the authorization server, and presents a Chopin token issued for `/mcp` alone; Chopin reads GitHub for the person with the GitHub App user access token of their own sign-in, which reaches only repositories that both they and the App can access. Older clients may still send a GitHub bearer token, which Chopin reads GitHub with, unless `GITHUB_BEARER=deny` (see [MCP clients and OAuth](authentication.md#mcp-clients-and-oauth)).
- **Hosted runner pool:** Authenticates VMs through Azure managed-identity attestation or operator pairing keys, minting per-launch 1-hour GitHub App tokens and proxied AI stand-ins so raw keys never leave the server.
- **GitHub App webhook (`/api/github/webhook`):** Exists only when `GITHUB_APP_WEBHOOK_SECRET` is set, on a hosted deployment. Chopin checks each delivery's signature before reading it, acts on App revocations (`github_app_authorization`, ending the person's sign-ins and connected app grants; see [End sign-ins when someone revokes the App](authentication.md#end-sign-ins-when-someone-revokes-the-app)) and default-branch setup-changing `push` events (queuing repository base rebuilds; see [Build repository bases on pool builders](pool-image-bases.md)), and ignores every other event.
- **Single-writer lease:** One server process writes to PostgreSQL at a time; `HANDOVER=wait` overlaps deploys cleanly (see [Deploys nobody can see](zero-downtime-deploys.md)).

## Workspace packages and apps

Runtime packages never depend on `apps/*`. The following table lists every workspace and its internal dependencies:

| Workspace             | Responsibility                                                                             | Key internal dependencies                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| `apps/server`         | Auth, channels, live rooms, PostgreSQL storage, Planner, jobs, MCP, pool scheduling        | `agent-link`, `diagrams`, `dialect`, `draft`, `experiment`, `protocol`, `question`                             |
| `apps/web`            | Repository picker, sidebar, Chat, Decisions, Runners page, workspace shell                 | `diagrams`, `dialect`, `draft`, `editor`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals` |
| `apps/connector`      | `chopin` CLI running Linux MXC sandboxes and Windows isolation sessions on pool VMs        | `experiment`, `protocol`                                                                                       |
| `apps/session-helper` | Rust Windows service (`chopin-session-helper` network/job isolation) and ProjFS provider   | None (Rust workspace)                                                                                          |
| `apps/guest-bridge`   | Rust Windows service (`ChopinGuestBridge`) relaying host vsock port 1002 to guest launcher | None (Rust workspace)                                                                                          |
| `apps/standby-purge`  | Rust Windows guest utility purging standby cache pages before host memory snapshots        | None (Rust workspace)                                                                                          |
| `packages/dialect`    | Restricted MDX parser, serializer, allowlist rules, Lexical nodes                          | None                                                                                                           |
| `packages/protocol`   | Shared WebSocket types, pool sizes, built-in agent specs, URL helpers                      | None                                                                                                           |
| `packages/agent-link` | `/api/v1/agent` schemas, frame types, and zero-dependency client                           | None                                                                                                           |
| `packages/question`   | Decision questionnaire models, shared drafts, answer resolution                            | `icons`, `protocol`, `visuals`                                                                                 |
| `packages/draft`      | Bounded collaborative plain-text draft codec                                               | None                                                                                                           |
| `packages/experiment` | Codebase investigation report schemas and native view types                                | `diagrams`                                                                                                     |
| `packages/diagrams`   | Bounded `seecode` diagram renderer and interactive viewer                                  | `icons`                                                                                                        |
| `packages/editor`     | Collaborative Lexical/Yjs editor, cursors, decisions, comments, widgets                    | `diagrams`, `dialect`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals`                    |
| `packages/icons`      | Chopin's 18-unit line icon set                                                             | None                                                                                                           |
| `packages/viewport`   | Browser viewport geometry helpers                                                          | None                                                                                                           |
| `packages/visuals`    | Shared design tokens (`theme.css`) and contrast tests                                      | `icons`                                                                                                        |

## Trust boundaries

Each subsystem enforces its own access and isolation boundary:

- **Document content:** Strict MDX allowlist rejects JavaScript imports and exports, inline expressions, raw HTML, and unknown JSX tags.
- **Browser and WebSocket:** Checks session, instance admission, GitHub App installation, and repository role (`pull` to read, `push` or `admin` to edit), rechecked periodically on open sockets.
- **Local MCP (`/mcp`):** Checks the OAuth access token Chopin issued for `/mcp` (or, deprecated, a GitHub bearer token unless `GITHUB_BEARER=deny`), admission, and repository role.
- **Hosted agent (`HARNESS`):** `copilot-sdk` exposes only bounded repository-read and document tools. `atomic` runs unsandboxed as the server user (see [Full Atomic Planner](hosted-agent.md#full-atomic-planner)). `remote` runs models on pool VMs while Chopin enforces document tools, Decisions, and proxied AI credentials (see [Remote Planner](hosted-agent.md#remote-planner)).
- **Pool runners:** For every launch, the VM fetches the repository from GitHub with a 1-hour, single-repository App token, and a launch that has no working copy yet clones one from that fetch inside an isolated Linux MXC sandbox or Windows isolation session (a resumed Planner keeps its existing working copy), with outbound traffic restricted by an allow-list proxy (see [Isolated agent sessions](sessions/README.md)).

## State ownership

Chopin divides state across four storage tiers:

- **PostgreSQL (durable):** Users, encrypted sessions, AI credentials, documents, slugs, Yjs checkpoints and updates, sidecars, Chat entries, threads, and queues, Decisions, background jobs, research and investigations, builds, pool VMs and sizes, and the writer lease (see [Storage and persistence](storage.md)).
- **Server memory (process-local):** Decrypted session tokens, live rooms, pending edit batches, disposable model sessions, and short-lived permission caches.
- **Browser IndexedDB (cache only):** Server-acknowledged Yjs state, epoch, and top-screen snapshot for instant reopens. IndexedDB is never an authority and clears on sign-out, account switch, or refusal (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)).
- **Ephemeral:** Live cursors and selections through Yjs Awareness, plus recent Planner edit highlights (up to 50 per tab).

## Counters and identities

Documents carry a permanent universally unique identifier (UUID) for APIs and storage alongside readable slugs (`/documents/OWNER/REPO/SLUG`, where `OWNER`, `REPO`, and `SLUG` identify the repository owner, repository name, and document slug) with persistent redirects on rename. The following table lists the independent version counters Chopin maintains:

| Counter                  | Purpose                                                                                           |
| ------------------------ | ------------------------------------------------------------------------------------------------- |
| Yjs epoch                | Compatible collaborative timeline; rebuilds bump the epoch so clients reset cleanly.              |
| Document sequence        | Orders accepted edits (`seq` in `plan:update` and `plan:ack`).                                    |
| Plan revision            | Optimistic concurrency version for reads and Planner edits.                                       |
| Storage channel revision | Increments on every durable channel commit, including Chat, Decisions, and builds.                |
| Storage sequence         | Orders all durable commits; sidecar-only commits advance it without adding a Yjs row.             |
| Description revision     | Tracks AI-generated descriptions independently without changing document revision or `updatedAt`. |
| Graph version / revision | Binds an approved task graph to one exact `planRevision`.                                         |
| Research revision        | Orders durable research request updates independently.                                            |

## Collaborative document model and edits

Open documents stay synchronized across three layers: **Lexical** (browser editing and server validation), **Yjs** (conflict-free merging), and **Canonical MDX** (stored Markdown). The server's `Y.Doc` and headless Lexical instance are authoritative.

The following diagram shows how edits flow between the browser editor, Yjs documents, WebSocket transport, and server validation:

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

Edits and room opening work as follows:

- **Human edits:** Batched over 5 ms on the server, validated through headless Lexical, and committed to PostgreSQL under the writer lease before emitting `plan:ack` and broadcasting `plan:update`. Invalid batches rebuild from the last valid state under a new Yjs epoch (`plan:reset`).
- **Incremental validation and sidecar commits:** Plain-prose paragraph batches convert and validate only the touched paragraphs when the server verified the prior state, blocks align with source, and no footnote definitions or unreadable components exist; other batches convert the whole document. Document edit commits leave Chat untouched (`transcriptKept`), and batches changing only comment-thread anchors plus document revision and sequence commit those fields alone without rewriting the rest of the sidecar (see **Typing** under [PostgreSQL schema](storage.md#postgresql-schema)).
- **Planner edits (`edit_plan`):** Staged structurally against the Markdown Abstract Syntax Tree (MDAST), checked against the MDX dialect, round-tripped through Lexical (preserving unchanged nodes, selections, and undo history), committed to PostgreSQL, and broadcast with change highlights.
- **Opening a room:** Sends document state (`plan:open`) first, yields one event-loop turn, and then sends Decisions, comments, and Chat so documents never block on long Chat histories.

## Chat, Decisions, and research

Three collaborative workflows build on the room and storage layers:

- **Chat addressing and paging:** `@chopin` sets wire destination `to = "planner"`; ordinary team messages send `to = "room"`. Browsers sending `chatPages=1` load the newest 200 entries on join and fetch older pages of up to 500 entries by `(ts, seq)` cursor (`apps/web/src/chat/transcript-state.ts`), preserving scroll position when mounting older rows.
- **Decisions and inbox:** Authoritative records live in the sidecar; `<Questionnaire>` and `<Decision>` document tags are read-only projections anchored by Yjs relative positions plus content-digest fallbacks. Open-card summaries (`channel_state.open_cards`) and settled cards (`decision_history`) power the global Decisions inbox without loading sidecars (see [Decisions inbox](channels.md#decisions-inbox)).
- **Research pipeline:** `/research` isolates public web search (which receives only the submitted brief) from private document analysis and synthesis (zero web access), publishing validated reports as child documents in one fenced transaction (see [Background jobs and workers](background-jobs.md)). Under `CONVERSATION_PLAN=on`, Chat messages also feed separate decision and research-offer queues (see [Research offers from Chat](chat.md#research-offers-from-chat)).

## Known implementation gaps

The following gaps remain in the server implementation:

- The server doesn't enforce every browser-side size and ordering bound on custom comment locators sent directly over the wire.
- Implementation lifecycle updates authorize by repository write access rather than restricting reporting solely to the user who claimed the run.
- `start_implementation` doesn't independently require MCP creation metadata, even though `read_implementation` does.

## Main implementation points

The primary implementation files for each subsystem live at these paths:

- Browser collaboration and early connect: `packages/editor/src/{collaboration.tsx,provider.ts}`, `apps/web/src/{early-room.ts,wire.ts}`
- Rooms, persistence, and edits: `apps/server/src/plan/{room.ts,service.ts,edit.ts}`, `apps/server/src/agent/tools.ts`
- Harnesses and AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Pool scheduling and runners: `apps/server/src/experiments/{routes.ts,pool-queue.ts,runner-machine.ts}`, `apps/connector/src/`
- Storage and migrations: `apps/server/src/storage/{port.ts,postgres/}`
- Decisions, channels, research, and tasks: `apps/server/src/{questions/,conversation-plan/,channels/,research/,tasks/}`
