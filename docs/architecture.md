# Architecture

This guide explains the system architecture of Chopin: the workspace layout, the trust boundaries, who owns each kind of state, and the collaborative editing loop. It is for engineers who change behavior across packages, or who debug how the browser, server, database, and pool components interact. For local setup, see [Run locally](../README.md#run-locally). For production deployment, see [Self-hosting](self-hosting.md).

Chopin has four parts: a Bun server, a React web client, a PostgreSQL database, and a hosted runner pool. The pool is the `chopin` command-line interface (CLI) on Linux and Windows VMs. One server process serves these from one origin:

- The web app and the HTTP API.
- The Model Context Protocol (MCP) endpoint (`/mcp`).
- The live collaboration WebSockets (`/ws` and `/ws/sidebar`).
- Remote agent connections (`/api/v1/agent`).

GitHub supplies identity, App installations, and repository permissions. The `HARNESS` environment variable selects the Planner backend:

- **`copilot-sdk` (default):** A read-only GitHub Copilot agent in the server.
- **`remote`:** Runs Planners on the hosted runner pool, or on an external client over `/api/v1/agent` (see [Agent connection](agent-connection.md)).
- **`atomic`:** An Atomic session without a sandbox, in the server, under the server user. `bash`, `edit`, and `write` stay blocked on Planner turns.

For more detailed references on subsystems, see these guides:

- [Repository channels](channels.md)
- [Authentication and authorization](authentication.md)
- [Storage and persistence](storage.md)
- [Background jobs and workers](background-jobs.md)
- [Hosted runner pool and `chopin` CLI](chopin-cli.md)
- [Self-hosting](self-hosting.md)

## Vocabulary

Internal APIs keep the name **Plan** (`plan:*`, `read_plan`, `planRevision`) from the planning origins of Chopin. The documentation uses **document** for the general artifact, and **plan** for planning workflows or literal API names:

- **Document:** A collaborative document linked to a repository. It is stored as restricted MDX, edited in Lexical, and synchronized through Yjs.
- **Channel:** A durable database container for one document: its Chat, its Decisions, its repository link, and its metadata snapshot (**sidecar**).
- **Room:** The live instance in server memory of an open channel.
- **Child document:** A document nested one level under a top-level parent: published research, an investigation report, or an expanded decision. A child has Document and Decisions views, and no Chat of its own.
- **Planner:** The document AI collaborator of Chopin.
- **Pool runner:** A Linux or Windows VM that the server owns. Chopin leases it to only one document, until it is idle, closing, or spent.
- **Coding agent:** An agent that runs on a pool runner over Agent Client Protocol (ACP), or that connects directly over `/mcp`.

## System context

The following diagram shows how browsers, external MCP clients, hosted pool runners, and the App webhook of GitHub connect to the Bun server. It also shows the external dependencies of the server:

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

Each boundary enforces a different authentication and writer model:

- **Browser traffic:** Uses an encrypted GitHub App session cookie. It needs both a GitHub repository role and an App installation.
- **External MCP (`/mcp`):** These rules apply:
  - The client signs in with OAuth, with Chopin as the authorization server. It presents a Chopin token that Chopin issued only for `/mcp`.
  - Chopin reads GitHub for the person with the GitHub App user access token of their own sign-in. This token gets only to repositories that both the person and the App can access.
  - Older clients can still send a GitHub bearer token, and Chopin reads GitHub with it, unless `GITHUB_BEARER=deny` (see [MCP clients and OAuth](authentication.md#mcp-clients-and-oauth)).
- **Hosted runner pool:** Authenticates VMs through Azure managed-identity attestation, or through pairing keys from operators. Each launch gets 1-hour GitHub App tokens, and AI stand-ins. The proxy of the server uses the real credentials with the upstream. As a result, raw AI keys never go to a pool runner.
- **GitHub App webhook (`/api/github/webhook`):** Exists only when `GITHUB_APP_WEBHOOK_SECRET` is set, on a hosted deployment. These rules apply:
  - Chopin checks the signature of each delivery before it reads it.
  - It acts on App revocations (`github_app_authorization`). It ends the sign-ins and connected app grants of the person (see [End sign-ins when someone revokes the App](authentication.md#end-sign-ins-when-someone-revokes-the-app)).
  - It acts on `push` events to the default branch that change the setup. It puts new builds of the repository bases in the queue (see [Build repository bases on pool builders](pool-image-bases.md)).
  - It ignores each other event.
- **Single-writer lease:** One server process at a time writes to PostgreSQL. `HANDOVER=wait` lets deploys overlap cleanly (see [Deploys nobody can see](zero-downtime-deploys.md)).

## Workspace packages and apps

Runtime packages never depend on `apps/*`. The following table lists each workspace and its internal dependencies:

| Workspace             | Responsibility                                                                                    | Key internal dependencies                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `apps/server`         | Auth, channels, live rooms, PostgreSQL storage, Planner, jobs, MCP, pool scheduling               | `agent-link`, `diagrams`, `dialect`, `draft`, `experiment`, `protocol`, `question`                             |
| `apps/web`            | Repository picker, sidebar, Chat, Decisions, Runners page, workspace shell                        | `diagrams`, `dialect`, `draft`, `editor`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals` |
| `apps/connector`      | The `chopin` CLI, which runs Linux MXC sandboxes and Windows isolation sessions on pool VMs       | `experiment`, `protocol`                                                                                       |
| `apps/session-helper` | Rust Windows service (`chopin-session-helper` network and job isolation), and the ProjFS provider | None (Rust workspace)                                                                                          |
| `apps/guest-bridge`   | Rust Windows service (`ChopinGuestBridge`) that relays host vsock port 1002 to the guest launcher | None (Rust workspace)                                                                                          |
| `apps/standby-purge`  | Rust Windows guest utility that removes standby cache pages before host memory snapshots          | None (Rust workspace)                                                                                          |
| `packages/dialect`    | Restricted MDX parser, serializer, allowlist rules, Lexical nodes                                 | None                                                                                                           |
| `packages/protocol`   | Shared WebSocket types, pool sizes, specifications of built-in agents, URL helpers                | None                                                                                                           |
| `packages/agent-link` | `/api/v1/agent` schemas, frame types, and a client with no dependencies                           | None                                                                                                           |
| `packages/question`   | Decision questionnaire models, shared drafts, answer resolution                                   | `icons`, `protocol`, `visuals`                                                                                 |
| `packages/draft`      | Bounded collaborative plain-text draft codec                                                      | None                                                                                                           |
| `packages/experiment` | Codebase investigation report schemas and native view types                                       | `diagrams`                                                                                                     |
| `packages/diagrams`   | Bounded `seecode` diagram renderer and interactive viewer                                         | `icons`                                                                                                        |
| `packages/editor`     | Collaborative Lexical/Yjs editor, cursors, decisions, comments, widgets                           | `diagrams`, `dialect`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals`                    |
| `packages/icons`      | The line icon set of Chopin, on a grid of 18 units                                                | None                                                                                                           |
| `packages/viewport`   | Browser viewport geometry helpers                                                                 | None                                                                                                           |
| `packages/visuals`    | Shared design tokens (`theme.css`) and contrast tests                                             | `icons`                                                                                                        |

## Trust boundaries

Each subsystem enforces its own access and isolation boundary:

- **Document content:** A strict MDX allowlist refuses JavaScript imports and exports, inline expressions, raw HTML, and unknown JSX tags.
- **Browser and WebSocket:** Checks the session, the instance admission, the GitHub App installation, and the repository role (`pull` to read, `push` or `admin` to edit). It checks them again at intervals on open sockets.
- **Local MCP (`/mcp`):** Checks the OAuth access token that Chopin issued for `/mcp`, the admission, and the repository role. A GitHub bearer token is still accepted, but deprecated, unless `GITHUB_BEARER=deny`.
- **Hosted agent (`HARNESS`):** These rules apply:
  - `copilot-sdk` gives only bounded repository-read tools and document tools.
  - `atomic` runs without a sandbox, as the server user (see [Full Atomic Planner](hosted-agent.md#full-atomic-planner)).
  - `remote` runs models on pool VMs, while Chopin enforces the document tools, the Decisions, and the AI credentials through the proxy (see [Remote Planner](hosted-agent.md#remote-planner)).
- **Pool runners:** For each launch, the VM fetches the repository from GitHub with a 1-hour App token for one repository. These rules apply:
  - A launch that has no working copy yet clones one from that fetch, in an isolated Linux MXC sandbox or Windows isolation session.
  - A resumed Planner keeps its existing working copy.
  - An allowlist proxy restricts outbound traffic (see [Isolated agent sessions](sessions/README.md)).

## State ownership

Chopin divides its state across four storage tiers:

- **PostgreSQL (durable):** See [Storage and persistence](storage.md). PostgreSQL holds these items:
  - Users, encrypted sessions, and AI credentials.
  - Documents, slugs, Yjs checkpoints and updates, and sidecars.
  - Chat entries, threads and queues, and Decisions.
  - Background jobs, research and investigations, and builds.
  - Pool VMs and sizes, and the writer lease.
- **Server memory (local to the process):** Decrypted session tokens, live rooms, pending edit batches, disposable model sessions, and short-lived permission caches.
- **Browser IndexedDB (cache only):** Yjs state that the server acknowledged, the epoch, and a snapshot of the top of the screen, for fast reopens. IndexedDB is never an authority. It clears at a sign-out, a change of account, or a refusal (see [Documents kept in the browser](storage.md#documents-kept-in-the-browser)).
- **Ephemeral:** Live cursors and selections through Yjs Awareness, and recent highlights of Planner edits (up to 50 for each tab).

## Counters and identities

Documents have a permanent universally unique identifier (UUID) for APIs and storage. They also have readable slugs (`/documents/OWNER/REPO/SLUG`), with permanent redirects after a rename. `OWNER`, `REPO`, and `SLUG` identify the repository owner, the repository name, and the document slug. The following table lists the independent version counters of Chopin:

| Counter                  | Purpose                                                                                                |
| ------------------------ | ------------------------------------------------------------------------------------------------------ |
| Yjs epoch                | A compatible collaborative timeline. Rebuilds increase the epoch, so that clients reset cleanly.       |
| Document sequence        | Orders accepted edits (`seq` in `plan:update` and `plan:ack`).                                         |
| Plan revision            | The optimistic concurrency version for reads and Planner edits.                                        |
| Storage channel revision | Increases at each durable channel commit, including Chat, Decisions, and builds.                       |
| Storage sequence         | Orders all durable commits. Commits of the sidecar only increase it without a Yjs row.                 |
| Description revision     | Tracks AI-generated descriptions separately, without a change of the document revision or `updatedAt`. |
| Graph version / revision | Binds an approved task graph to one exact `planRevision`.                                              |
| Research revision        | Orders durable updates of research requests separately.                                                |

## Collaborative document model and edits

Open documents stay synchronized across three layers: **Lexical** (browser editing and server validation), **Yjs** (conflict-free merging), and **Canonical MDX** (stored Markdown). The `Y.Doc` and the headless Lexical instance of the server are authoritative.

The following diagram shows how edits move between the browser editor, the Yjs documents, the WebSocket transport, and the server validation:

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

Edits and the opening of a room work as follows:

- **Human edits:** The server groups them in batches over 5 ms, and validates them through headless Lexical. It commits them to PostgreSQL under the writer lease before it sends `plan:ack` and broadcasts `plan:update`. An invalid batch rebuilds from the last valid state, under a new Yjs epoch (`plan:reset`).
- **Incremental validation and sidecar commits:** These rules apply:
  - Batches of plain-prose paragraphs convert and validate only the paragraphs that they touch. This occurs when the server verified the earlier state, the blocks align with the source, and no footnote definitions or unreadable components exist.
  - Other batches convert the full document.
  - Commits of document edits do not touch Chat (`transcriptKept`).
  - Batches that change only the anchors of comment threads, plus the document revision and sequence, commit only those fields. They do not write the rest of the sidecar again (see **Typing** under [PostgreSQL schema](storage.md#postgresql-schema)).
- **Planner edits (`edit_plan`):** These steps occur:
  1. Chopin stages them structurally against the Markdown Abstract Syntax Tree (MDAST).
  2. It checks them against the MDX dialect.
  3. It sends them through Lexical and back. This keeps unchanged nodes, selections, and undo history.
  4. It commits them to PostgreSQL, and broadcasts them with change highlights.
- **Opening a room:** Chopin sends the document state (`plan:open`) first. Then it sends Decisions, comments, and Chat. As a result, long Chat histories never block documents.

## Chat, Decisions, and research

Three collaborative workflows use the room and storage layers:

- **Chat addressing and paging:** `@chopin` sets the wire destination `to = "planner"`. Ordinary team messages send `to = "room"`. Browsers that send `chatPages=1` load the newest 200 entries when they join. They fetch older pages of up to 500 entries by a `(ts, seq)` cursor (`apps/web/src/chat/transcript-state.ts`), and keep the scroll position when they mount older rows.
- **Decisions and inbox:** The authoritative records are in the sidecar. These rules apply:
  - The `<Questionnaire>` and `<Decision>` document tags are read-only projections. Yjs relative positions anchor them, with content-digest fallbacks.
  - Summaries of open cards (`channel_state.open_cards`) and settled cards (`decision_history`) supply the global Decisions inbox without a load of the sidecars (see [Decisions inbox](channels.md#decisions-inbox)).
- **Research pipeline:** `/research` keeps public web search apart from private document analysis and synthesis. Web search gets only the submitted brief. Analysis and synthesis have no web access. Chopin publishes validated reports as child documents in one fenced transaction (see [Background jobs and workers](background-jobs.md)). Under `CONVERSATION_PLAN=on`, Chat messages also go to separate queues for decisions and research offers (see [Research offers from Chat](chat.md#research-offers-from-chat)).

## Known implementation gaps

These gaps stay in the server implementation:

- The server does not enforce each size and sequence limit of the browser on custom comment locators sent directly over the wire.
- Implementation lifecycle updates authorize by repository write access. They do not let only the user who claimed the run report.
- `start_implementation` does not separately need MCP creation metadata, although `read_implementation` does.

## Main implementation points

The primary implementation files for each subsystem are at these paths:

- Browser collaboration and early connect: `packages/editor/src/{collaboration.tsx,provider.ts}`, `apps/web/src/{early-room.ts,wire.ts}`
- Rooms, persistence, and edits: `apps/server/src/plan/{room.ts,service.ts,edit.ts}`, `apps/server/src/agent/tools.ts`
- Harnesses and AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Pool scheduling and runners: `apps/server/src/experiments/{routes.ts,pool-queue.ts,runner-machine.ts}`, `apps/connector/src/`
- Storage and migrations: `apps/server/src/storage/{port.ts,postgres/}`
- Decisions, channels, research, and tasks: `apps/server/src/{questions/,conversation-plan/,channels/,research/,tasks/}`
