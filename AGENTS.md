# Working on Chopin

Use this guide when changing Chopin's code, tests, or documentation.

Chopin is an experimental collaborative authoring system: several people and a hosted agent share one rich, repository-connected document. Plans are one document workflow, not the product boundary.

- **New to this repo?** Follow [Run locally](README.md#run-locally) for prerequisites, GitHub App setup, `.env`, PostgreSQL, and starting Chopin locally.
- **Changing cross-package behavior?** Read [README.md](README.md) for product framing and [Architecture](docs/architecture.md) first.
- **Changing UI or interface copy?** Read [design guidance](apps/web/DESIGN.md) first. Design jigs are temporary local artifacts—keep them out of commits and pull requests.
- **Opening a PR or fixing CI?** Use the [PR readiness skill](.agents/skills/chopin-pr-readiness/SKILL.md).

Key technical references:

- [Authentication and authorization](docs/authentication.md)
- [Repository channels](docs/channels.md)
- [Storage and persistence](docs/storage.md)
- [Hosted agent (Planner)](docs/hosted-agent.md)
- [Agent connection](docs/agent-connection.md)
- [Background jobs and workers](docs/background-jobs.md)
- [Experimental implementation lifecycle](docs/implementation-lifecycle.md)
- [Adding an assistant-ui element](docs/assistant-ui.md)
- [Self-hosting](docs/self-hosting.md)
- [Deploys nobody can see](docs/zero-downtime-deploys.md)

## Commands

```bash
bun install                 # install workspace dependencies
bun run dev                 # Vite and Bun development supervisor
bun run dev:exe             # exe.dev proxy and HMR mode
bun run connector           # run the chopin CLI directly from source
bun run db:up               # start the local PostgreSQL service
bun run db:down             # tear down the local Compose project
bun run migrate             # apply PostgreSQL migrations
bun test                    # unit, domain, and memory-adapter tests
bun run test:postgres       # PostgreSQL contract and lifecycle tests
bun run e2e                 # Chromium system integration suite
bun run e2e:ui              # Playwright UI mode
bun run e2e:browsers        # install Chromium once
bun run design:behavior     # Playwright design behavior and contrast suite
bun run diagrams:test       # Playwright diagram gallery suite
bun run types               # TypeScript checks across packages and E2E
bun run ci                  # dprint, oxlint, token, storage, design-contract, design-record, and Impeccable checks
bun run fix                 # format and apply safe lint fixes
bun run build               # build the web client (@chopin/web) and connector (@chopin/connector)
bun run start               # start the server; build and migrate first
bun run docker:up           # build and start app plus PostgreSQL locally
bun run docker:down         # tear down the local Compose project
```

**Bun version:** Pinned at `1.4.5` (`mise.toml` selects it automatically for [mise](https://mise.jdx.dev) users; run `mise install` once). Keep `package.json`, `mise.toml`, `Dockerfile`, CI workflows, and docs synchronized when changing it.

**Local E2E topology (`bun run e2e`):** Starts four disposable PostgreSQL services, migrates them, builds the client and connector, starts apps on ports `8788` and `8789` (`AGENT=off`) plus an isolated `AGENT=on` fake-harness server on `8792` (fake GitHub MCP on `8797`), then runs Chromium. The local-auth test runs its own app on port `8791` against the fourth database. Set `E2E_SKIP_BUILD=1` only when the existing build is known to match the checkout.

**CI layout (`.github/workflows/ci.yml`):** Starts all jobs in parallel:

- **Gate `format, lint, types, tests`:** `format, lint, and types`, unit tests in 3 shards (`.github/bun-test-timings.json`), and `PostgreSQL contract`.
- **Gate `e2e`:** browser integration in 32 shards (`e2e/shard-timings.json`), browser design in 8 shards (`e2e/design/shard-timings.json`; shard 1 also runs development startup checks), and `browser diagrams`.
- **Independent jobs (outside those two gates):** `container` (Docker image build), `chopin CLI` (compiled binary smoke test) followed by `chopin CLI (Windows)` (`.exe` startup + `install.ps1` test), `conversation plan` in 6 shards of its sealed image (`e2e/conversation-plan.Dockerfile`, `e2e/conversation-plan.shard-timings.json`), and `microVMs (KVM)`.

`e2e/shard-balance.ts` assigns whole files and splits files longer than a worker's share of a shard into runs of consecutive tests unless the file runs in `serial` mode. Timings files only balance shards; a missing or stale entry never drops a test. Refresh timings with:

- Unit shards: `bun test --parallel --no-isolate --timings=.github/bun-test-timings.json --update-timings`
- Browser or conversation-plan shards: `bun scripts/e2e-shard-timings.ts <report.json> <timings.json>` (using the `browser-test-summary` artifact, or the `report.json` left beside conversation-plan results)

Browser shards reuse a client build cached on a hash of its sources. A documentation-only change must still pass `bun run ci`.

## Repository map

| Area                  | Responsibility                                            | Internal workspace dependencies                                                                                |
| --------------------- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `packages/dialect`    | Restricted MDX, MDAST, and Lexical schema                 | none                                                                                                           |
| `packages/protocol`   | WebSocket declarations and addressing helper              | none                                                                                                           |
| `packages/agent-link` | Agent connection messages, schemas, and test client       | none                                                                                                           |
| `packages/icons`      | Shared SVG icon set                                       | none (React peer)                                                                                              |
| `packages/visuals`    | Shared design tokens, theme, and UI primitives            | `icons` (React peer)                                                                                           |
| `packages/question`   | Questionnaire definitions and shared drafts               | `icons`, `protocol`, `visuals`                                                                                 |
| `packages/draft`      | Bounded collaborative plain-text drafts                   | none                                                                                                           |
| `packages/viewport`   | Browser geometry and subscriptions                        | none                                                                                                           |
| `packages/diagrams`   | Bounded diagram rendering and scoped React viewing        | `icons` (React peer)                                                                                           |
| `packages/experiment` | Investigation result schemas, selections and native views | `diagrams` (React peer)                                                                                        |
| `apps/connector`      | Local ACP client, NVX runner, and run-scoped MCP bridge   | `experiment`, `protocol`                                                                                       |
| `packages/editor`     | Collaborative editor, decisions, comments, and widgets    | `diagrams`, `dialect`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals`                    |
| `apps/server`         | Auth, channels, rooms, storage, Planner, MCP, tasks       | `agent-link`, `diagrams`, `dialect`, `draft`, `experiment`, `protocol`, `question`                             |
| `apps/web`            | Repository picker, navigation, conversation, workspace    | `diagrams`, `dialect`, `draft`, `editor`, `experiment`, `icons`, `protocol`, `question`, `viewport`, `visuals` |
| `e2e`                 | Browser and system integration harness                    | may import server internals as fixtures                                                                        |

Runtime workspace packages do not depend on an application. E2E and skill contract tests may deliberately import server internals; do not treat those test harnesses as runtime package boundaries.

## Runtime model

- **Authoritative server mirror:** The browser edits Lexical bound to Yjs. One WebSocket (`/ws`) multiplexes session, document (`plan:*` on the wire), conversation, questions, comments, and implementation lifecycle messages. The server keeps each open channel as an authoritative `Y.Doc` with a headless Lexical mirror so it can validate and serialize without trusting a browser.
- **Sidebar and Decisions inbox:** `/ws/sidebar` pushes decision counts and notices whenever a repository's documents or a document's open decision cards change. The Decisions inbox reads cards over HTTP (`/api/decisions`); answering goes through the same fenced server-side path as `orchestrate answer` with a Save's outcomes (lending the saver's Chat context to follow-up work), loading the room without a member and holding it briefly while that work runs.
- **Human edit commit loop:** Human updates group for 5 ms, apply, project to canonical MDX, validate, and commit with sidecar state before acknowledgement or relay. An invalid Yjs batch cannot be undone; the room rebuilds the latest known-good state under a fresh epoch and clients reopen.
- **Planner edit reconciliation:** The Planner reads a plan revision and edits through structural block operations staged against MDAST, validated through dialect and Lexical round-trip, reconciled into the live tree, and emitted as one Yjs delta. Unchanged or moved MDAST object identity preserves existing Lexical nodes, selections, and undo history.
- **Single-writer storage and handover:** PostgreSQL is the only runtime storage adapter. One renewable `chopin:writer` lease permits one application process per database. A second process started with `HANDOVER=wait` waits in standby (reading the lease without a lock) and takes over when the holder's cut releases it; only the holder serves (see [Deploys nobody can see](docs/zero-downtime-deploys.md)). Hosted browser sessions use encrypted credentials in PostgreSQL and restore on cookie presentation. Startup clears Planner ownership (except a remote Planner's persisted handover hold) and metadata-only local sessions; collaborative state, saved Planner requests, and external implementation runs remain durable.

## Authority and security

### Dialect, decisions, and persistence

- **The dialect is an allowlist.** Document MDX is parsed and rendered, never evaluated. Keep imports, exports, expressions, raw HTML, and unknown JSX out.
- **Records own decisions.** Question answers and accepted comment decisions live in sidecar records; document components are projections. Browser CRDT validation allows unchanged projections to move but rejects their creation, removal, or alteration. Domain operations update records and projections together—do not treat projections as authority.
- **Persistence precedes publication.** Do not acknowledge or broadcast a domain mutation before its fenced durable commit.
- **Repository node IDs are authoritative.** Owner and repository names resolve GitHub requests but never replace the stored node identity.

### Admission, GitHub App, and MCP

- **Admission is not authorization.** Optional user and organization lists admit an identity; browser routes, sockets, and Planner tools separately recheck the App installation and repository role.
- **MCP credential boundary.** `/mcp` checks a caller-supplied GitHub bearer directly without requiring the App installation and allows mutations (`answer_decision`, `build_plan`, `orchestrate`) for callers with push or admin access. Paired-machine work instead presents a launch-scoped MCP token (`apps/server/src/experiments/mcp-token.ts`): a Planner launch token reaches its document, direct children, and direct same-repo top-level `createdFrom` documents (non-transitive; cannot create new documents over `/mcp`), while a run token reaches its own document alone. `/mcp` never accepts a GitHub App installation token or a launch's Planner or run credential.

### AI credentials and proxy

- **Credentials stay in Chopin.** Encrypted user keys (`ai_credentials`) are never returned by any route. Runners receive only short-lived random placeholders (`chopin_ai_…`), a launch credential (`chopin_launch_…`, kept outside the agent sandbox by the runner), and proxy base URLs. All are stored only as SHA-256 digests and minted solely through `handOut` (`apps/server/src/ai/launches.ts`).
- **Strict request checks and fenced cutoffs.** `/api/v1/ai/<provider>/` serves only allow-listed model routes. Requests must carry a live placeholder in `Authorization: Bearer` or `x-api-key` plus its matching `x-chopin-launch` header. Placeholders in dropped headers (by value or name) fail with `400` rather than being stripped and forwarded. After reading the body and any Copilot renewal, the proxy rechecks the launch, machine, document, and credential together, re-reading if any cutoff (launch end, machine revocation, document archive, or credential change) committed meanwhile.
- **Writer-lease fencing and send-time deadlines.** Storage counts each cutoff in memory as it commits under the single-writer lease, and each cutoff writes in a fenced transaction. A process sends nothing once its lease is released, lost, or past its deadline, or once handover abandons the request (proxy requests receive the cut's abandon signal, like `/mcp`). The transport checks both the launch deadline and any Copilot token deadline on the clock reading at send time.
- **Upstream forwarding and response scrubbing.** Requests swap placeholders for real credentials in the provider's one header, target only the provider's fixed origin, and never follow redirects with credentials. Responses return only allow-listed headers (`Cache-Control: no-store` enforced) and scrub real credentials from headers and streamed body chunks. Emitted output and Chopin-added headers are rechecked so an answer never emits a credential or loses `no-store`. Machine revocation ends its launches' placeholders; archiving deletes them permanently (`channels.archive_generation` prevents launches prepared across an archive from storing or publishing anything even if restored).
- **GitHub Copilot tokens and checks (`apps/server/src/ai/copilot.ts`).** Copilot uses the person's GitHub user token directly against `https://api.githubcopilot.com` (`Authorization: Bearer`, `Copilot-Integration-Id: copilot-developer-cli`), never hitting GitHub's rate-limited API. The token is scrubbed from responses and never logged. A renewed Copilot token is sent only if it came from the credential the request was admitted with and that credential is still connected. One `GET /models` answers both access and model list: `200` is access (dropping any body echoing the token), `403` `"not authorized to use this Copilot feature"` is `none`, `401` is unauthenticated, and anything else is a transient failure (never `none`).
- **Copilot caching and settlement.** Answers cache for 30 minutes (renewed 1 minute early) in `copilot_answers`, keyed by SHA-256 of token and account. Sooner rechecks happen only for manual `/ai-accounts` checks, connecting a token, launch rebuilds, lapsed sends, or proxied `401`/`403` once 1 minute old. Transient errors honor `Retry-After` or reset (up to 1 hour, else 1 minute, or 5 minutes on `401`), keeping the last confirmed access (`#standing`, up to 1 day) unless Copilot confirmed `none` or `401`. Conflicting answers crossing in flight settle neither until a later check answers; rate limits are not answers.
- **Copilot grant issuance and model preview.** A launch receives a Copilot placeholder only when the held answer says access (through the person's sign-in unless they connected a token instead), never asking before each launch, and never for an unusable provider. Grants publish only while credentials and Copilot status remain unchanged and unexpired on one clock reading; unresolved churn fails with a retryable error, never an empty grant list. Stored Copilot model lists are read only server-side for the composer preview (`ai/account-models.ts`, Atomic runtime with no network and stand-ins) and are never returned or logged.
- **Subscriptions (`ai/subscriptions.ts`) and API keys.** ChatGPT and Claude OAuth store tokens only if that sign-in is still the user's latest with no intervening disconnect. Refreshes run single-flight per connection without overwriting newer pairs; refused access tokens mark the stored pair due for renewal, and permanent refresh refusals mark `rejectedAt` only on the matching stored pair. Expired or refused access tokens are never sent (`sign-in-ended`), and Claude requests inject Atomic's Claude Code headers and leading system block. OpenAI/Anthropic keys save only after provider validation (`422` on auth refusal, `502` if unreachable, keeping existing keys intact) and stop issuing once `rejectedAt` or undecryptable; Copilot tokens save when accepted or confirmed `none` (`422` on `401`, `502` if unreachable).
- **Catalog proxy, usage, and launch lifecycles.** The `models.dev` catalog proxy requires a live launch's placeholder and launch credential under the writer lease, rejecting placeholders or undecodable fields in queries or other headers. Every proxied request writes a pending `ai_usage` row under the writer lease before dispatch (refusing if storage fails), completes it once with token counts, and marks crash-orphaned rows `unknown`; `GET /api/ai/usage` exposes only a user's own totals. `handOut` never substitutes a machine owner's setup for a user with no usable provider (`AiLaunchRefused` → Planner `no-ai-account`; `/api/connector/ai-launch` returns `409 no-ai-account` with `NO_AI_ACCOUNT_RUN` or unchecked-Copilot copy, `409 launch-ended` if doc/machine ended, `503` on churn, `404` when disabled, leaving runs with only `--env`). Launches record owners (`run:<id>`, `session:<id>`, migration 046) checked via `ownerLive`. The classifier (`DECISIONS_MODEL`), spike judge, and transcription run on the deployment's own keys, never a person's.
- **Per-turn payers (`turn-launches`).** On `ai-credentials` clients, each turn runs on the AI accounts of whoever caused it (`Chat.payer`, `turnPayer` in `chat/service.ts`: sender, Build starter, commenter, Decision saver, reactor, editor, or work starter), whoever's machine runs it. Before a turn caused by another person, Chopin sends their launch in `ai` and immediately ends every launch of the previous person (`launchStep` in `apps/server/src/ai/payer.ts`). A turn nobody caused runs no model (`NoPayerError`), a model the payer's accounts do not offer is refused in their name, and another person's message waits in line rather than steering the running turn. Per-turn launches apply only to clients offering `turn-launches` (`#ownOnly` in `link.ts` refuses other people's turns on older clients, `#ownSetup` does the same without `ai-credentials`; `plannerRunsPerPerson` is `AgentLink.perPerson`). Grants then carry `payer` (`personId`, an HMAC like `accountId`), and `/mcp` calls carry the session's launch in `x-chopin-launch` (`sessionLaunch`, `mcpCaller`); a Planner call naming no live launch runs as nobody (`HostedCaller.launch.unpaid`). `DocumentTarget.cause` is only what its commit states (`publish`/`publishStaged` `cause`, with a Planner turn's room fixed via `DocumentRoom.turn`), never guessed; a null cause sets `payerId: null` and runs on nobody's accounts.
- **Catalog launches and account IDs.** Only the link's catalog launch (`ai-catalog`, read-only `link:<id>`, `catalogOnly`, returning `catalog-only` on inference) belongs to the account that attached. A catalog launch that withheld Copilot because Copilot could not be asked retries after 1 minute, doubling up to 16 minutes, handing the client nothing new until the answer changes. Any account change invalidates the link's catalog (`AgentLink.catalog`) until reported via a fresh launch (`catalog-launches`, echoing `catalogLaunch`). With `account-ids`, grants carry an HMAC `account` digest (`accountId` in `ai/credentials.ts`, derived from `SESSION_ENCRYPTION_KEY`, stable across renewals/restarts, rotating on replace/remove except returning to GitHub sign-in for Copilot) stored on placeholders (migration 056): stale catalog launches return `account-changed` and trigger one refresh (`onStaleCatalog`).
- **Launch revocation and change propagation.** A key refused as invalid, or a Copilot seat confirmed lost or regained, updates the person's running lasting launches just like connecting or removing a key; a launch's final check compares `rejectedAt` and confirms every stored grant still exists. A change arriving while a session starts is sent once after `started`. Launch endings take effect immediately in memory (`#ending`); an end that storage refuses is retried. Renewed same-person session launches keep `REPLACED_LAUNCH_GRACE_MS` (2 min, `apps/server/src/harness/remote/link.ts`) and end at once if their session ends. Shutdown freezes launches (`freezeAi`), and unowned launches sweep via `AiCredentials.retire`. Runners probe `GET /api/v1/ai/launch` to distinguish ended launches from upstream `401`s. See [Hosted agent](docs/hosted-agent.md#handing-launches-to-runners).

### Machine and repository databases

- **Per-machine database (`MACHINE_STORE_URL`).** Pairing and connecting provision one `chopin:machine-store`-marked role and database per machine ID (`apps/server/src/machine-store/`). The admin owns the database, the role gets `CONNECT` on it alone plus its `atomic` schema, and `has_database_privilege` plus live connection tests confirm no other connectable DB lets it in (a warning-only `REVOKE` refuses the login). Sweeps recheck all active logins and disable any that gained reach to another DB, recording failure before `NOLOGIN` so the sweep never leaves a `ready` record whose login is off; the next connect provisions it again. `MACHINE_STORE_OPEN_DATABASES` exempts managed-service system DBs only (never `postgres`, `template1`, admin/machine DBs, or DBs exposing captured statements holding password verifiers).
- **Per-machine role safety and revocation.** Existing roles or databases that do not match the managed template (other roles as members, or missing `chopin:machine-store` comment) are refused and never repaired. Passwords (`machine_databases`, encrypted, sent to PostgreSQL only as SCRAM verifiers) change only while the role holds nothing but `CONNECT` without grant option on its database, keeping the old password until PostgreSQL accepts the new one and refusing while a prior outcome is unknown. Turning a login off or dropping it touches only a marked role and a marked database the admin owns. A login is never handed to a revoked machine, checked in the per-machine queue that revoking waits on. Revoking/unpairing disables the login before returning (`503` on failure so retry finishes it). The connector writes logins only into private agent dirs for Chopin AI runs (`apps/connector/src/machine-store.ts`), never `~/.atomic`. Failures never block pairing (standalone `chopin pair` reports `problem` via `POST /api/connector/machine-store`).
- **Per-repository database and launch logins.** On the same server, each repository gets one `NOLOGIN` role, database, and `atomic` schema on first use (`apps/server/src/machine-store/repositories.ts`). Each launch (Planner, run, or spare) requests its own login role with its launch credential, connecting only to that repository's DB and acting as its role (`SET role`) so Atomic can migrate its schema. Renewals return the same role/password with a non-decreasing `VALID UNTIL`; logins end on `/repository-store/end`, Planner withdrawal, machine revocation, or sweep (which also drops expired or unrecorded login roles). Every login change takes an advisory lock, and asks racing a drop roll back. `LaunchStore` (`apps/connector/src/machine-store.ts`) writes each login only to that launch's Atomic dir and renews halfway through its lifetime.

### Planner isolation and harnesses

- **Process-bound ownership.** The first eligible Planner or model-backed research request supplies the document's GitHub App token and Copilot entitlement. Server-authored turns nobody typed (re-linking decisions after a build, stopped-build handoffs, settling a prototype) never claim an owner and wait for an attached Planner under `HARNESS=remote`. Storage holds only token-free owner references.
- **`copilot-sdk` (repository-fixed).** No shell, checkout, host filesystem, skills, plugins, or arbitrary GitHub access.
- **`HARNESS=atomic` (unsandboxed server-user runtime).** Runs every Planner session, local or hosted, as an Atomic session as the server process's user. Planner turns allow `FULL_PLANNER_TOOLS` (read/find/search/web/ask/codemode + `tell_chat_planner` in threads + operator `chopin.plannerTools`) and block `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`—including via `codemode` or project settings (`apps/server/src/harness/atomic/adapter.ts`). However, operator extensions (`HARNESS_EXTENSIONS`, `ATOMIC_CODING_AGENT_DIR`), operator MCP servers, and verified checkout `.atomic/settings.json` packages (`projectTrusted: true`) still execute with the server process's own authority. Working directory is either a checkout verified via `invoke_planner` (kept in memory) or an empty per-channel directory. Summary and research workers always stay isolated. There is no flag for this; the harness is the choice.
- **`HARNESS=remote` (external model, server authority).** Turns run on a client attached to `/api/v1/agent` with push access while host tools, Decisions, and room writes stay on the server. The attached client sees what a turn sees and steers its document writes. Attaching makes the account's live browser login the document's Planner owner (one client per document; paired machines attach via document-scoped `chopin_p_` credentials and cookie-less owner logins), and nothing else claims ownership. Unattached `@chopin` / `invoke_planner` calls fail with connection-specific messages; queued messages wait. `steer-turn` delivers mid-turn messages as `steer` frames; otherwise messages queue.
- **Remote session lifetime and renewal.** Chopin keeps no workflow runs and draws no run cards. A session outlives its turn only while it waits on a question it asked or on an answer its client has not acknowledged (whether the turn finished or failed), so a failing reply never withdraws open Decisions. Routine GitHub token renewals rebind active or retained sessions (`ownerSignal`, `rebindRetained` in `chat/service.ts`) without aborting turns or withdrawing questions. Only signing out, an unrenewable credential, or a Planner reset closes the link.
- **Remote drops and restart holds.** Unexpected drops on `resumable-sessions` links keep sessions with open questions or unacknowledged answers indefinitely (no timer). `PLANNER_ATTACH_GRACE_MS` leases ownership only after a clean `detach` or a drop with no kept questions or answers. Holds end only on Stop, sign-out/expiry, Planner reset, unpair/revoke, owner switching machines, archive, or a non-resuming attach by the same account. Graceful shutdown posts no Chat line and persists active holds in `planner_link_holds` (sessions, open questions, owed answers, AI launch IDs, handed-over turns). The next process grants `HANDOVER_PLANNER_WINDOW_MS` from when it rebuilds the hold (ignoring rows >1 h old). That window is single-use and rewritten before exposure so a follow-on crash shows disconnected. Inside the window, browser-login `resume` waits for the cookie rather than refusing (after the window, `unavailable` with `retry`). Without a `resume`, the hold turns disconnected when the window ends. Crashes keep only previously dropped holds. Same-account reconnects before dead-socket detection take over via their first `resume`. See [Hosted agent](docs/hosted-agent.md#remote-planner).

### Automatic local work and shared machines

- **Automatic work requires pairing consent.** `LIVE_BUILD` rebuilds and `LIVE_SPIKES` prototypes run only on connections whose owner opted in during pairing, for their own repositories; manual Build and Run do not require it. Triggers come only from persisted writer edits or writer-started work, and document text in agent prompts is treated as data. `LIVE_SPIKES` runs only editor-changed passages on a push-blocking throwaway workspace under hourly caps and a 20-minute limit. See [Living documents](docs/implementation-lifecycle.md#living-documents-live_build) and [Prototype spikes](docs/local-experiments.md#prototype-spikes-live_spikes).
- **Shared machines run teammates' work as the owner.** Sharing lets teammates with push access run Planners, builds, and investigations in repositories the owner can push to (checked via the machine's token). Agents push as the App's bot crediting the requester (`user` vs `machineOwner`, [GitHub App identity](docs/github-app-identity.md)); only the queued connection may claim/report. Automatic server-initiated work never leaves the builder's own machines.
- **Placement, caching, and favorites.** Planner placement derives solely from stored choices (creator's, else an editor's eligible machine), never process memory, and ineligible choices never interrupt an attached Planner. Per-machine/repo checks cache 10 min on pass / 1 min on refusal (deduplicated); the Machines page uses two cached pushable-repo lists (viewer 1 min, owner 10 min / 1 min fail) rather than per-repo checks (only explicit checkouts check individually). A favorite may be a teammate's shared machine (preferred by Automatic/Default machine and pressed rebuilds), serialized per machine alongside unsharing/revoking. Machines list newest paired first; unsharing clears teammates' choices/favorites and falls back to Default machine only for documents that machine ran, was asked to run, was placing, or has active users.

### NVX microVMs

- **Mandatory single seam.** Every agent process (ACP runs, cold/spare Planners, agent checks, image builds) runs in its own [NVX](https://github.com/microsoft/nvx) microVM through `Sandbox.spawn` (`apps/connector/src/sandbox.ts`); `vmSpec` (`apps/connector/src/nvx.ts`) solely determines guest mounts and config. There is no process sandbox or fallback. Unsupported hosts (non-Linux/Windows x86_64 or missing `/dev/kvm`/`/dev/mshv` access) are refused by `chopin pair` and `chopin connect` before pairing or spending a key; already-paired hosts report `/api/connector/capability` (`machines.vm_problem`). The server requires protocol 8 + `chopin-connector-sandbox: nvx` (`microvmsOnly` in `experiments/routes.ts`) before handing out connections or credentials. Never spawn agents outside the seam; unit tests use `testing/host-sandbox.ts` and `testing/chopin-on-host.ts` (never bundled into `chopin`).
- **Images, mounts, and guest clones.** Each recipe builds one EROFS image in a microVM on its own sparse disk (Node, pinned git packages, pinned C toolchain, pinned agent or `--install` commands that fail fast, matching uid/gid). Guests receive only read-only repo `.git` (and read-only checkout for Planners), read-only token folder, writable private agent state (on Chopin AI accounts), read-only MCP bridge, and `--sandbox-write` folders—never home, host credentials, other launches, or personal agent logins. Shares never nest, and guests clone into their own filesystem before starting (`PREPARE`: `git clone --shared` into RAM for runs; `--reference --dissociate` onto a persistent sparse 32 GiB `<slot>.disk` for Planners). What an agent keeps, it pushes; runs leave no worktree, the host never runs Git in agent-written trees, host Git commands go through `apps/connector/src/git-host.ts`, and host writes never follow guest symlinks (`realDirectory`, `writeOwn`).
- **Disk lifecycle, networking, and reliability.** Planner disks drop when Chopin's `/api/connector/planner/kept` (scoped to `<slot>.server`) reports archived/deleted, when `channels.planner_reset_at` advances past `<slot>.reset`, after 30 days unused, or on unpair/revoke—never while `<disk>.held` exists. Commits never pushed are deleted with the disk. Guests egress solely through the connector's allow-list proxy (`--network-egress=deny --host-loopback=deny --network-proxy`), with launch env in a `0600` file holding only launch stand-ins. Process groups and `<base>/nvx/launches` clean up orphans; `sweepRunFolders` cleans stale temp folders. OpenVMM `io_uring` failures retry up to 3 times only before `STARTED_LINE`; `/dev/kvm` permission errors report to `/api/connector/capability` and stop until fixed. `stateDirectory` resolves symlinks, `inGuest` maps host paths, and older-connector refusals never name releases before `NVX_RELEASE`.
- **Resource pool and Windows status.** `resourcePool` (`apps/connector/src/resources.ts`) sizes each VM on admission (memory limit minus 1 GiB host overhead), queues up to 10 min for room, and never stops running agents when limits lower. On Linux, the pool is one cgroup v2 under `chopin`'s own delegated `systemd` user service—never another unit's cgroup, even another delegated one. On Windows, a Job object enforces the CPU limit only. The run MCP bridge runs inside the guest on the image's Node; Windows (WHP) is designed but not yet verified end to end. See [Agents in NVX microVMs](docs/nvx-sandbox.md) and [Sandbox](docs/chopin-cli.md#sandbox).

## Conversation and Planner addressing

### Addressing and solo Chat

- `packages/protocol/address.ts` translates `@chopin` into `Chat.Send.to = "planner"`; ordinary messages use `to = "room"`. Users address Chopin via typed `@chopin`, the `@` menu, the sparkle button, or Command+J (`apps/web/src/chat/ask-chopin.ts`); the wire message carries the words verbatim.
- When a writer is alone in the document (`alone` in `apps/server/src/chat/initiative.ts`: no other writer has it open, spoke in the last 2 minutes, or is typing), room messages route straight to the Planner with no wait or classifier check, and the placeholder reads _Message chopin_.
- The wire `to` field is authoritative on the server; never describe `@chopin` as a server authorization boundary (a custom write-authorized client can send `to = "planner"` without a mention).

### Steering and the durable message queue

- **Always sendable:** Sending to the Planner while it works is never dropped. If idle with an empty queue, it starts immediately. If a turn runs with an empty queue and a steerable harness (`atomic`, or `remote` with `steer-turn`), it posts, acknowledges immediately, and steers via `PlannerSession.steer` (`@handle: text` at the next step). On a remote Planner running per-person launches, only the running turn's own person can steer it; anyone else's message waits in line. Otherwise (non-steerable harness, stopping/finishing turn, background job, server-owned turn, or non-empty queue), it posts, acknowledges immediately, and joins `Chat.queue` (`apps/server/src/chat/message-queue.ts`).
- **Priority and races:** Human messages run FIFO ahead of `orchestrate instruct` (`place`), ahead of Chopin's own turns (`chat.waiting`: background jobs, server instructions, saved Decision turns). Each runs as its sender's `activeRequest` (an MCP caller's or orchestrated request is read as written; never interrupted by orchestrated instructions, #1028; carrying only its sender's rights, #1027). A steer racing with turn end falls back into the queue at its send position while `givingCount`/`lining` hold later items. A steer handed to a machine whose answer is lost or refused is never re-sent (at-most-once): its entry shows `unconfirmed` (_"chopin may not have read this."_ with **Send again**); `invoke_planner` reports `unknown`. Steering and queuing check `chat:send` write access before `Chat.send`. Waiting human messages preempt background jobs (`preemptJob`: active writes finish, unstarted jobs return to pending with attempts unspent, max 3 consecutive preemptions per job kind/target).
- **Storage (`chat_queue`, migration 059):** Transcript entries carry only queue placement (`queued: { rev, position }`). Private turn context (sender, login session, focus, orchestrating doc, repo) lives in `chat_queue` (`ChatQueueStore`), written under the writer lease before the entry marks queued and deleted after the entry records start or let-go (`staleRows` retries failed deletes so orphan rows never start work). `Chat.restore` rebuilds main and thread queues separately (thread copies in Chat queue only in their thread); `Chat.resume` starts them on open, remote attach (`plannerAttachments.onChange`), and startup (`chatQueue.channels`, `resumeWaitingChats` in `main.ts`).
- **Queue holds, edits, and limits:** Away machines (or ones not yet back in their handover window) and stopping processes (`holdStarts`, answering nothing so browsers retry on the successor) hold the line without dropping items. Only archiving (`letGoQueued`, silent on delete) or lost write access (`Room.writes`, `chat/sender-access.ts`) lets queued messages go with a Chat notice. Transient access-check errors hold only that sender's messages (`queued.held`, 30 s doubling to 10 min, dropped after 24 h; any writer can remove them) without blocking others. Archiving during a racing steer triggers `lineClosed`. Queued work keeps the room loaded (`queueHold`). Senders can edit (`chat:edit-queued`, plain text, keeping files and updating the entry's delivery record to match the new words) or cancel (`chat:cancel-queued`) until start. Unattached/away (`planner-not-attached`), `no-ai-account`, >50 waiting (`queue-full`), and busy-turn refusals for comment notes / `invoke_planner as: "system"` / task drafts fail before saving. `planner_deferred_turns` is retired on startup (`deferredTurns.retire`, table kept, no migration).

### Outbox delivery and refusals

- Messages leave the composer immediately while keeping it live. The browser outbox (`apps/web/src/chat/delivery.ts`) displays _Sending_ until the matching request ID arrives, then _Queued_ / _2nd in line_ (`queuedLabel`, layout-only, never a glyph) while waiting, then _Started_ with timestamp. The outbox sends one message at a time per connection once transcript history has arrived, and only to a server that acknowledges sends.
- When `planner-not-attached`, `queue-full`, `planner-busy`, `planner-starting`, or `no-ai-account` refuses a send and no newer draft exists, text, mentions, references, and staged files return to the composer beside a private row (`chat/quiet-note.tsx` with **How to fix** or AI accounts link; **Stop** for `planner-busy`, **Send** for `planner-starting`). If a newer draft exists or another final error occurred, the outbox item shows _"Couldn't send"_ with **Try again** and **Delete** (suppressed while offline bar shows). `temporarily-unavailable` retries automatically with the same request ID; duplicate commits return the first answer and start at most one turn.

### Chronology and transcript replay

- Chat and threads order by `ts`, then server `seq` (`appendEntries` in `apps/server/src/chat/chronology.ts`). `transcriptSeq` and `last_seq` advance monotonically and save in storage so clock-skewed restarts never reuse sequences. Thread entries mirrored into Chat stamp once across both, `chat:history` carries `seq` without minting one, and `takeOut` advances past Retry removals.
- The browser (`transcript-state.ts`) places entries by `(ts, seq)` and merges additive fields (`text`, images, `reactionsSeq`, whole tool calls by fixed `order` and growing `rev`). It buffers out-of-order `chat:delta`, tool, and reaction frames, ignores stale histories, drops entries absent from a covering history, and tracks Retry removals so any replay order converges (`transcript-replay.test.ts`). Local-only items join by time after same-second server entries in `group()` without shifting server turn offsets.

### Retries, child focus, and turn execution

- **Retries (`chat:retry`):** Sender-only while the failed turn is latest. `retryTarget` (`apps/server/src/chat/retry.ts`) removes the failure notice and attempt entries (`chat:removed`) and replays cleanly, giving the turn again first what the room said and what threads told it that the failed attempt took (`givenBackscroll`, the notes' `given`). A turn whose prompt never reached its model (on a remote Planner, before its client sent any frame of it) gives them back for the next turn instead. Atomic branches back to its prior leaf, and `retry-turn` remote clients drop failed state for `message`. Refused retries keep the banner and Retry button (`refusedRetryView` in `apps/web/src/chat/failure.ts`).
- **Instructions and child focus:** `instruction()` strips the mention before model input; recent room messages enter bounded backscroll. `implementation:draft` rechecks write access, posts a system notice, and keeps one live draft per document. MCP `invoke_planner` posts as the caller under the existing owner (claiming unowned channels only with a live browser login); `as: "system"` is limited to creator/owner at 10/hour via `instruct()`. `Chat.Send.focus` resolves against storage as context only (never authorization); child comments to Chopin and child `invoke_planner` calls run on the root's Chat with that child in focus and answer in the child's thread.
- **Stream execution:** Under `copilot-sdk` the Planner is a custom agent, not a general coding agent; under `atomic` it is a full Atomic session. All harnesses stream through `HarnessAgent.stream()` (`@ai-sdk/harness`), staying active until stream completion. Interrupted turns are never replayed automatically unless handled by the restart recovery rules below because they may have made durable writes.

## Questions, comments, and anchors

- **Fenced persistence:** Question submission claims the shared draft with `claimSubmit()`, stages document, record, and question maps under the room lock, commits, publishes, and invokes `Store.stage()`'s finalizer (failed commits release the claim and keep the draft). Planner asks and cancellations follow the same commit-before-publish ordering.
- **Options:** A decision's definition is frozen except appended options (`question:option` while open: max 10 options, no case-insensitive duplicates; updates sidecar, open entry, and `Option` projection together under the plan queue, then broadcasts `question:option-added`, idempotent on client `key`). Shared drafts need no rewrite; new free-text `custom` answers are not offered (existing ones still render).
- **Anchors and comments:** Anchors pair Yjs relative positions with block digests; ambiguous matches orphan rather than guess. Rebase against the old document before server-authored edits (scoped decision-prose jobs do this; `edit_plan` still reconciles first as a known gap). Browser comments submit bounded quote locators resolved server-side (custom wire bounds are not yet exhaustively enforced). `comment:resolve` and `comment:reopen` persist before broadcasting (reopening clears the resolution tombstone); resolved threads leave `comment:sync`/`plan:anchors` unless a Planner turn recorded a result. Accepted/dismissed threads are legacy read-only states.
- **Relationship states:** Preserve all four deliberate states: `pending`, `linked`, `deliberately empty` (Planner reviewed and linked nothing), and `orphaned` (target lost).

## Planner-created documents

- **`create_document`:** Opens a top-level document per workstream on any harness, allowed only on human-initiated turns (Chat/thread message, or browser Decision Save within `SAVER_TTL_MS` = 1 h in memory via `answerInstruction` in `apps/server/src/questions/answer-turns.ts`). Batched Saves act for the earliest still-standing human saver; background jobs, MCP/`orchestrate` answers, and post-restart Saves are refused. Queued typed messages never expire (rechecking `Room.writes` on start; waits >1 day show _waited since …_).
- **Creation transaction:** Reuses `createDocument` (`apps/server/src/mcp/hosted.ts`), inheriting repository, base branch, and `CreateChannel.modelChoice` with source-scoped idempotency and no per-turn cap. Retries compare against the recorded base and post the linked Chat line only if the first call could not save it. The document persists before notifying sidebar, Chat (`Entry.document`), or posting optional first instructions.
- **`orchestrate` (`apps/server/src/agent/orchestrate.ts`, `orchestrate-index.ts`):** Available as Planner host tool (same permissions as `create_document`) and `/mcp` tool, reaching only unarchived same-repo top-level documents with matching `ChannelRecord.createdFrom` (migration 054; cleared when parent deletes). Separate from nested children (`parentChannelId`, `UnknownChild` in `chat/children.ts`):
  - `open`: up to 20 docs at once (forbidden on launch MCP tokens).
  - `list`: link, Planner state (`working`, `idle`, `stopped`), open Decisions count, build state.
  - `read`: paged read-only view (`offset`, `limit`, `column`) under archive hold.
  - `decisions`: filtered snapshots and counts (`readDecisions` in `apps/server/src/questions/read-decisions.ts`).
  - `answer`: atomic `answerDecision` (`service-submit.ts` + `mcp/decisions.ts`) with Planner handoff parity.
  - `instruct`: never steers into a running turn. It interrupts non-human turns (`interrupted: true`) and queues behind human turns, decision-delivery turns, or earlier same-doc instructions in `chat.queue` (humans jump ahead; Chopin turns stop max 3× in a row). `INTERRUPT_MS` leaves an unended stop as `pending: true` (`interrupt-pending`); instructions mark turns `Chat.Orchestrated`, survive closes/restarts, and drop only on archive.
  - `build`: uses shared `startPlanBuild` (`apps/server/src/tasks/start-build.ts`).
  - `index`: updates `## Documents created from this one` (auto-refreshed by `open`/`list`/`answer`/`build` only when changed).
- **Limits:** Pre-054 documents lack `createdFrom`; `list`, `decisions`, `instruct`, `build`, and `index` cover up to 200 created documents. See [Creating documents](docs/hosted-agent.md#creating-documents) and [Orchestrating created documents](docs/local-agent-mcp.md#orchestrating-created-documents-with-orchestrate).

## Research requests and child documents

- **Offers vs. requests:** Under `CONVERSATION_PLAN=on`, decision and research classifiers run independently. A research offer keeps its original source and execution identity when moved in Chat; human brief edits are CRDT patches, and Start seals the brief and persists delivery intent before publication (see [Research offers from Chat](docs/conversation-research.md)).
- **`/research` lifecycle:** Starts one parent-scoped durable request from the exact brief as an inline card (not a channel—no URL, sidebar row, Chat, or Decisions). Failure, cancellation, and retry keep request identity; observational reads must never restart terminal work.
- **Child publication:** Reconciliation validates the report and atomically creates an initialized child channel plus request link (idempotent, commit before ready card or sidebar row). Children have Document and Decisions but no Chat (reached via root Chat + child tools + `focus`). Startup clears legacy child chats unless still cited by decision records (kept and logged, never served). V1 has no child research, Background Work, builds, or grandchildren. Retain `research_workspaces`, turns, messages, and legacy chat refs as staging internals only.

## Implementation graphs

- **Scope:** Graph tools remain technically callable in any channel after readiness checks, but child documents expose no Build UI. The ordinary MCP read path exposes graphs for MCP-created documents. Browser plans approve and dispatch graphs through the paired ACP connector; the Planner cannot approve, lock, or start a graph (see [Running builds on a paired machine](docs/implementation-lifecycle.md#running-builds-on-a-paired-machine)).
- **Draft/ready gate:** Plans marked draft or edited after ready block every build via `planningReadiness` (`apps/server/src/tasks/plan-graphs.ts`, state types in `plan-state.ts`), rechecked inside the locked commit step of `queueBuild` and `queueRebuild` (`apps/server/src/tasks/builds.ts`)—put any new build gate there, never only in pre-commit callers. A plan never marked builds as before. Conversely, `applyPlanState` refuses `draft` (`building`) while any build or rebuild is queued, starting, or running (see [Draft or ready to build](docs/implementation-lifecycle.md#draft-or-ready-to-build)).
- **Open decisions and model choice:** Open or reopened decisions never block builds (`unapprovedDecisions` in `read_implementation` and `read_rebuild` passes to the agent to document in PRs). Building never answers or closes a decision; open decisions remain answerable once the active build releases its lock. Builds inherit the document's Chat `modelChoice` and apply it via ACP `session/set_config_option` (`apps/connector/src/build-model.ts`), falling back to the agent default when unsupported.
- **Approval and rebuilds:** Clicking **Build plan** approves and starts the drafted graph. Rebuilds append completed graph versions without separate review (approved by **Build**/**Retry** manually, or by the initial Build plan press under `LIVE_BUILD`).
- **Machine build queue (`Connections` in `apps/server/src/experiments/connections.ts`):** Concurrency follows `chopin-connector-builds` (default 1); excess builds queue FIFO on the machine (not one connection; `connectionId` updates on reconnect). Allocate slots only via `take` or `hold`, never directly; lowering concurrency puts unclaimed builds back at the head of the line without stopping claimed ones. Every admission to a machine runs under its one lock (`Connections.admitting`). That covers a build taking its place, a claim (checking slots and work last, right before committing), a new connector build count, a connection opening (returning its builds first, each rechecked under its document lock), and a disconnection (ending builds waiting for it). Restarts block starts (`recovering`) until `channels.building()` restores FIFO order; release slots via `release(document, machineId)` under the document lock.
- **Claiming and counters:** `start_implementation` atomically locks `(planRevision, graphVersion, graphRevision)`. Transitions persist before publication, and active builds lock plan/decision mutations. Run claims are logical (any admitted writer with `runId` can report)—do not treat the claimant as an exclusive security principal. Keep graph counters separate from Yjs epoch, document sequence, plan revision, and storage revision (see [Experimental implementation lifecycle](docs/implementation-lifecycle.md)).

## Editor invariants

### Tables

- The first row is always the header row (no independent header flag).
- Import normalizes merged cells into the supported rectangular subset; export stays valid even if Lexical exposes a span. Limit: 100 rows × 20 columns.
- Empty cell paragraphs render as visible placeholders so new cells are immediately editable.
- Row/column rails use viewport-fixed overlays outside the clipped editor container (pointer-transparent except controls). Moves through merged spans may normalize to a valid no-op.

### Code and diff blocks

- Named languages highlight directly on Lexical's canonical code node via CSS Custom Highlights (`packages/editor/src/widgets/code-paint-plugin.tsx`), never writing highlighted DOM into Lexical or mounting a second editor. Diff previews are derived non-editable React views beside the node.
- Unnamed fences are plain text (never guess language). Invalid `patch` falls back to plain code until repaired.
- Enter in a code block inserts a line break; Escape, Mod+Enter, and end arrows exit (`packages/editor/src/widgets/code-keys.tsx`); paste inserts raw text. Enter on a diff preview requires a Lexical selection in the canonical node.
- Wrap lines uses the bare word `wrap` in the fence info string (`codeWraps` / `withCodeWrap` in dialect; untouched if absent). Full width is channel metadata (`channels.full_width` via `PATCH /api/channels/:id` and `session:channel`), outside Yjs history.

### Change marks and presence

- Broadcast Planner change marks only after the Yjs update creating their nodes. Attach added/moved marks to live blocks and removed marks to surviving gaps (no empty tombstones).
- Planner cursors and change marks are separate (cursors point after the final changed block even offscreen). Marks are ephemeral broadcast decoration (max 50 unseen per client until visible, cleared, or epoch change).
- Refresh Awareness with `setLocalState` (not only field mutation) when a user's visible profile changes after connect.

### Related prose

Hover highlights all related blocks; click scrolls to the first and pins briefly. Only one pin may exist, and clearing must remove its exact highlight object. Merge ranges from all mounted editors before updating shared CSS Highlight entries.

## Failure traps

### Collaboration

- Every Lexical node in the dialect must register in server collaboration; missing nodes throw silently inside Lexical listeners. Extend `registry.test.ts` with round-trip coverage when adding nodes.
- Lexical may report listener errors without throwing from transactions—capture editor errors explicitly.
- Open the document on provider connection, not only editor mount, so late initial connections request state.
- Keep draft edits queued until acknowledged; replay unacknowledged updates on reconnect/rebuild only if the epoch matches.
- **Restart quietness:** Shutdown closes sockets with `1012` (`OpenSockets.stopForRestart()`) before `server.stop(true)` (`1001`). Route `/ws` and `/ws/sidebar` 4xx refusals through `refused()` (`x-chopin-refusal: 1`) so proxy 4xx responses are not mistaken for app refusals. `1012` rejects waiting requests with `WireLost` (`restarting: true`); only idempotent callers (like `chat:send`) retry quietly. For `RESTART_QUIET_MS` after a `1012`, `Wire` raises no `onOutage`; the offline bar then waits `OFFLINE_BAR_GRACE` more. The Planner's machine is never drawn in Chat. Every new surface that reports a lost connection must honor both `RESTART_QUIET_MS` and `useConnectionNotice(lost, wire.restarting)`, and controls that depend on connection state (`readsConnected`, `quietRestart`) must not change because of a restart (`e2e/handover.e2e.ts`).
- **Fixed shutdown cut (`apps/server/src/handover/cut.ts`):** Before SIGTERM's cut, the server keeps serving and starts no new Planner turn. At the cut, keep this exact order: readiness off for the full unready window while serving → stop listener → finish in-flight requests → stop and commit edits → persist link holds → release writer lease → send `session:restarting` and close sockets. Never answer after lease release, refuse routed work before release, move steps across listener stop or lease release, or make readiness query PostgreSQL.
- **Turn handover at the cut:** Remote `turn-handover` turns finish active writes (never stopped half way), drop subsequent frames unanswered, and write the checkpoint into `planner_link_holds` before lease release (`Chat.handTurnOver`, `RemoteSession.handOver`). If the checkpoint write fails, the process ends the turn itself and aborts the client. The next process takes the turn out of the hold row before showing the hold, holds Chat busy (`Chat.restore`), answers the client's `resume` only then, and applies frames after the cursor once. A turn the client resumed before this process's harness took it is handed on as it came (`Chat.taking`, `RemoteSession.handOnAdopted`).
- **Link shutdown and non-handed turns:** Once `PlannerAttachments.shutdown` starts (which `freeze` also runs first), links stop periodic access checks, and any check already under way only fails—never refusing the client—so the next process decides. Any non-handed turn is cut; a cut human message re-queues once (`requeueCut`: retry if read-only `READ_TOOLS`, Atomic session continuation if writes ran, else Retry). `Chat.restore` records that a restart interrupted any reply it ends part way. `Chat.close` drains admitted sends; sends hitting a stopping closed Chat (`holdStarts`) return nothing (never "chat is closed") so the browser retries on the successor.
- Room open/close share the document lifecycle lock (open waits for close; eviction removes the room only after shutdown and persistence finish).
- Sidecar restoration currently drops an invalid optional implementation graph fail-open—do not generalize that to other durable fields.

### Harness and Planner

- `translate()` (`apps/server/src/chat/service.ts`) projects `HarnessAgent.stream()` `TextStreamPart`s; any `tool-call` outside the active tool set aborts the turn and logs a boundary failure.
- Render permission/approval denials from `tool-output-denied` / `tool-approval-request` stream parts rather than guessed top-level fields.
- Copilot SDK raw-event checks (`apps/server/src/harness/copilot-sdk/adapter.ts`) are adapter-internal, not guaranteed across every `HARNESS`.
- Wrap every real `HARNESS` in `harnesses.ts` with `withModelOutput` (`toModelOutput` only runs at turn end in `HarnessAgent`) so `read_plan`, `read_child`, and `orchestrate read` paginate at `READ_BYTES` with `next:` (Atomic's MCP adapter silently truncates text over 20 KiB).
- Remote GitHub MCP tool counts (`apps/server/src/harness/github-tools.ts`) vary—diagnose by required names and denied capabilities, not counts.
- `HARNESS_AUTH` modes falling back to host logins (e.g. `auto`) are refused at startup unless bound to loopback.
- `AGENT=off` disables hosted Planner turns but keeps `/mcp` enabled and leaves some Planner labels in the UI.
- Always invoke persistence success callbacks after durable commits so transcript state is not dropped.
- Remote clients may stream host tool input under the model's ID and call it under another (`#streamed` in `apps/server/src/harness/remote/link.ts` reconciles them). Stops let active `edit_plan`/`edit_child` writes settle (`editSignal` in `apps/server/src/agent/document-ops.ts`), and `cutOff` explains unfinished calls.

### Browser and editor

- Keep one React owner per derived code/diff preview node to avoid mount/cleanup races.
- During pane drag (`apps/web/src/pane-drag-skip.ts`), far blocks get `data-drag-skip` (`content-visibility: auto` while `data-pane-dragging` is set); never read geometry inside far blocks on resize steps, never mark near blocks (breaks scroll anchoring), and keep `trace: "off"` on long-document drag E2E tests.
- Access `localStorage` and `sessionStorage` solely via `@chopin/editor/browser-storage` (`safeLocalStorage`, `safeSessionStorage`), enforced by `scripts/check-storage.ts` in `bun run ci` (except `index.html`'s guarded theme script). Blocked site data throws from the getter, a full store throws from writes, and a damaged store throws from every call; a refused write holds silently for the page. Keep `patches/lib0@<version>.patch` in sync when upgrading `lib0` so Bun does not drop the patch silently.
- Keep native `<select>` option values globally unique (including empty sentinels).
- Include both MDXEditor's and Lexical's selected-cell classes when styling tables.
- Use explicit CSS `transform` on fixed overlays when composing two axes (Tailwind transform utilities can overwrite each other).
- Test geometry and scroll behavior in Playwright, not synthetic DOMs. Guard rapid route transitions with stable request IDs and discard stale responses.

### Deployment and tests

- `compose.local.yaml` publishes app and PostgreSQL ports on all host interfaces—development-only, never a public deployment config.
- Coolify preview variables that must stay late-bound use bare `${NAME}` (not `${NAME:-default}`).
- Overlapping deploys require active `/api/health/ready` checks and request holding (`deploy/overlap` is a local reference, not production). Wait for proxy DNS discovery of the new Compose slot before stopping the old one (`scripts/overlap.ts`). Run `scripts/deploy-under-load.ts` manually or via the `deploy under load` workflow, never in `bun test`; switch on strict invisibility only after it passes on the built image.
- The Docker image assumes internal port `8787`; changing `PORT` alone breaks health checks and routing.
- Bun wrappers can outlive failed children; dev/E2E supervisors kill process groups explicitly, and production managers should run the server directly with restart-on-exit.
- Stop local listeners on ports `8788`, `8789`, `8792`, and `8797` before running `bun run e2e` (Playwright reuses responding servers without preflighting those ports).
- Playwright accessible-name matchers are substring-based; pass `exact: true` for overlapping labels (`Plan` vs `Plan comment`). On macOS, Playwright editor shortcuts use `Meta` instead of `Control`.

## Testing strategy

Use the narrowest layer that exercises the behavior:

- **Unit and domain tests (`bun test`):** parsing, serialization, graph transitions, permissions, documents, questions, comments, and pure editor logic. `bun test` has no DOM—do not add `happy-dom` or `jsdom` for layout, selection, scroll, `IntersectionObserver`, CSS Highlights, or browser event ordering; extract pure state machines for unit tests and use `*.e2e.ts` for browser adapters.
- **Provider contract tests (`bun run test:postgres`):** shared storage suite against memory and real PostgreSQL, including process lifecycle and fencing.
- **Browser and system integration (`bun run e2e`, `bun run design:behavior`):** OAuth/session flows, repo authorization, HTTP routes, WebSockets, persistence, reconnection, navigation, layout, selection geometry, scrolling, and visual editor behavior. The E2E fake GitHub mocks network responses only—auth, sessions, storage, and UI are production code. Prefer role and accessible-name selectors over classes, generated Lexical keys, or geometry-derived selectors (unless geometry is under test).

## Coding conventions

- TypeScript uses tabs, double quotes, semicolons, and a 100-column target.
- Prefer `let` for local bindings, including values that are not reassigned.
- Keep changes in one function until a helper has a clear reusable boundary.
- Add comments only for non-obvious constraints or failure modes.
- Update protocol declarations before or with both client and server behavior.
- Keep storage mutations idempotent and persistence-before-publication.
- Do not add compatibility paths without a concrete persisted-data or external consumer requirement.
- Terminology: **Planner** (hosted agent), **coding agent** (external MCP client), **GitHub App for Chopin** (deployment identity), **room** (live server representation only), **document** (authored product artifact; use **plan** only for planning workflows, literal UI labels, or implementation names like `plan:*`, `read_plan`, `planRevision`).

Run `bun run fix` after code edits and inspect its changes. For documentation, run `bun run ci` and validate relative links with exact casing.

## Diagnostics

When a disposable Planner session starts, diagnostics report available tool names and GitHub MCP tools (counts vary with SDK and remote MCP versions). A healthy `copilot-sdk` boundary includes Chopin's document tools, `create_document`, `orchestrate`, child document tools, repository tools, and allowed PR tools, while excluding ambient capabilities (`bash`, host filesystem, URL fetch, host Git, issues, unrestricted search). Under `HARNESS=atomic`, Planner turns allow `FULL_PLANNER_TOOLS` (read/find/search/web/ask/codemode + `tell_chat_planner` in threads + operator `chopin.plannerTools`) and block `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`, while summary and research workers stay strictly isolated. Treat a missing required tool or an unexpected ambient tool as a security or configuration failure even when total counts look plausible.

## Environment-specific guides

- [exe.dev remote development](docs/exe-dev.md)
- [PR preview testing](docs/preview-testing.md)
- [Local coding-agent MCP](docs/local-agent-mcp.md)
