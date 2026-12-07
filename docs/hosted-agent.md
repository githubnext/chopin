# Hosted agent (Planner)

This guide explains how Chopin's hosted AI collaborator (the **Planner**) selects a harness, chooses models, isolates tools, proxies AI credentials, and bills model calls per payer. It is for contributors working on Planner orchestration or AI credentials and operators choosing a harness. For the wire protocol used by `HARNESS=remote`, see [Agent connection](agent-connection.md); for operator environment variables, see [Self-hosting](self-hosting.md).

The `HARNESS` environment variable selects where the Planner runs (`@ai-sdk/harness`). The following table compares the three supported harnesses:

| `HARNESS`     | Where it runs                                                           | Isolation and access                                                                                                                   |
| ------------- | ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server using `@github/copilot-sdk` (default)          | Read-only GitHub and repository tools plus Chopin document tools; no shell or host files.                                              |
| `remote`      | On the hosted runner pool, or an external client over `/api/v1/agent`   | Runs in isolated pool VMs; Chopin keeps documents, Decisions, and AI proxy keys.                                                       |
| `atomic`      | Inside the Chopin server using the Atomic `0.11.0-alpha.2` headless SDK | **Server-user host access:** reads host files and loads extensions and MCP servers as the server user (`bash`/`edit`/`write` blocked). |

> [!WARNING]
> **`HARNESS=atomic` runs every Planner session as the server process's user with no OS sandbox.** Direct write tools stay blocked on Planner turns, while local file reads, operator extensions, Model Context Protocol (MCP) servers, and verified checkout packages use the server user's authority. See [Choose and trust a harness](self-hosting.md#choose-and-trust-a-harness).

## Choosing the model and reasoning level

Writers pick the Planner's model and reasoning level in the Chat composer. Chopin saves each selection per document in `planner_model_choices`, syncs it live, and applies it to builds (see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs) and [Chat](chat.md)).

The following table shows how each harness supplies and applies model choices:

| Harness       | Catalog source (`chat:model`)                                                                                | How choices apply                                                                                        |
| ------------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Each user's Copilot `GET /models` response (cached 1 minute; empty when signed out).                         | Chosen from the payer's list (or their default); passed as `model` and `reasoningEffort`.                |
| `remote`      | Live [capability catalog](agent-connection.md#capability-catalog) from the attached runner (`MODEL` if set). | Sent on `turn` (`thinkingLevel` with `capability-catalog`; on `start` and `fork` with `session-choice`). |
| `atomic`      | Atomic runtime models with valid `HARNESS_AUTH` credentials (`PROVIDER/MODEL`, provider and model IDs).      | Set per turn (`MODEL` default).                                                                          |

Model selection and slash commands follow these rules:

- **Validation and instant preview:** Choices validate against the live catalog (child documents inherit their root). While a remote Planner starts, Chopin previews each user's account models from `models.dev` plus Copilot (`ai/account-models.ts`) or `planner_catalogs`. Account changes invalidate prior catalogs until the client reports a fresh `catalogLaunch` (see [When the person's accounts change](agent-connection.md#when-the-persons-accounts-change)).
- **Slash commands:** `chat:model` carries `commands` offered in Chat's `/` menu (`atomic` prompts and skills cached 30 seconds; `remote` client-reported commands; none for `copilot-sdk`). Choosing a command opens the message verbatim as `/COMMAND_NAME ARGS` (where `COMMAND_NAME` is the command name and `ARGS` are any arguments).

## Ownership, coaching, and runtime isolation

The first eligible writer whose message triggers title maintenance, a Planner turn, or model-backed research becomes that document's Planner owner for the server process. Under `copilot-sdk` and `atomic`, ownership holds the GitHub token for repository tools; under `remote`, only attaching a client claims ownership. Ownership clears on sign-out, expiry, restart (except remote handover holds), or reset.

The Planner follows these rules; an item that names a harness applies only to it:

- **Coaching:** The Planner drafts provisional prose and opens inline cards with `open_decisions` (up to 10 per batch). A post-reply classifier check triggers one automatic continuation if the Planner asked open questions in Chat prose. Saving anchored cards queues scoped prose updates and batches nearby saves into one turn (see [What happens when you save a decision](decisions.md#what-happens-when-you-save-a-decision)).
- **Title maintenance:** Updates blank or auto-generated titles after Chat messages without overwriting human-set titles.
- **MCP `invoke_planner`:** Posts under the caller (or `as: "system"`, up to 10 per hour, creator or owner only) with `idempotencyKey` deduplication (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)).
- **Permission rechecks:** Before every Chopin host tool or repository GitHub tool runs, Chopin rechecks admission, session validity, credential revision, ownership generation, write role, and App installation.
- **`copilot-sdk` isolation:** Grants no shell, checkout, host files, skills, or GitHub write access. Exposes only document, question, child, and task-graph tools, `create_document` and `orchestrate` (human turns only), bounded repository-read tools, read-only pull request (PR) MCP tools, and `reply_comment`. Runs in `mode: "empty"` (`useLoggedInUser: false`) on each turn's payer GitHub token; the child command-line interface (CLI) inherits only proxy and certificate authority (CA) environment variables.

## Full Atomic Planner

Under `HARNESS=atomic`, Planner sessions run Atomic `0.11.0-alpha.2` in-process as the server user (`HARNESS_AUTH=auto` on loopback only, or `ai-gateway` anywhere; see [Choose and trust a harness](self-hosting.md#choose-and-trust-a-harness)):

- **Tools:** Chopin host tools plus `read`, `find`, `search`, Atomic web tools, `ask_user_question`, `codemode`, `tell_chat_planner` (threads only; passes concise decision summaries to the main Chat Planner, up to 20 unread), and read-only `chopin.plannerTools`. Blocks `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`.
- **Working directory and extensions:** Uses a verified `checkout` from `invoke_planner` or private `$XDG_STATE_HOME/chopin/planner/DOCUMENT_ID` (mode `0700`, where `DOCUMENT_ID` is the document UUID), loading `ATOMIC_CODING_AGENT_DIR`, `HARNESS_EXTENSIONS`, and checkout `.atomic/settings.json` (`projectTrusted: true`). Background workers stay isolated and load none of these.
- **Host input:** `ask_user_question` and dialogs render as shared Decision cards with no timeout.

## Remote Planner

Under `HARNESS=remote`, a pool runner (or external client) connects over `/api/v1/agent` (`chopin.agent.v1`; full wire specification in [Agent connection](agent-connection.md)):

- **Authentication and ownership:** Connects with a GitHub bearer token (requiring live browser sign-in and write access) or a pool runner's `chopin_p_` credential (held by the requester's live sign-in, and refused with `requester-sign-in-required` when they have none; see [Guest launches](github-app-identity.md#guest-launches)). Before each turn starts, Chopin records that the turn runs on a sign-in the browser still has. A turn running when its person signs out of the browser finishes. A new turn is refused until they sign in again ("signed out of Chopin, so their Planner starts no new turn"). One client holds a document at a time; permissions recheck before every turn and every 5 minutes.
- **Drops and handover:** Clean detaches hold ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes); unexpected drops on `resumable-sessions` hold open questions indefinitely. During zero-downtime deploys, active links and `turn-handover` turns persist in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (10 seconds; see [Resume after a dropped link](agent-connection.md#resume-after-a-dropped-link) and [A remote Planner and its machine](zero-downtime-deploys.md#a-remote-planner-and-its-machine)).
- **Chat status:** Chat shows no banner when the Planner is attached and healthy. Otherwise, Chat shows one of these messages (where `TIME` is a local time on the viewer's clock):
  - **Waiting for a machine, 2nd in line** while queued, or **This server has no Linux machines yet** (or **Windows**) when no pool machine exists for the document's operating system.
  - **Starting on a machine** during startup.
  - **This session can't start** with the failure reason and either **Waiting since TIME.** or **Last tried at TIME.** when startup fails.
  - **This session's machine stepped away. Your work is kept until TIME.** during a clean detach grace window (`held`).
  - **This session's machine is offline, last seen TIME.** (or **This session's machine is offline. Your work is kept.** when no last-seen time is known) when its machine disconnects.
- **Machine light:** After a person sends chopin a message or a comment, or clicks **Build plan** or **Build**, and while the server reports the document's runner as `waiting`, `starting`, or `connecting`, a petrol light runs around the edge of that person's Chat composer beside those words, around the comment's reply field, and around the card of a build they started there. Opening, reconnecting to, or editing a document never starts it. The light stops when the runner is ready, the start fails, or the room loses its connection; for details, see _Machine light_ in [the web app's design record](../apps/web/DESIGN.md).
- **Start failure lines:** `POST /api/connector/planner/failure` sends up to five scrubbed output lines (`stdout` and `stderr`, sandbox launcher lines first, matching `chopin status`) when Chopin accepts them (`takesLines`).
- **Runner requests:** Opening a document doesn't start a runner. Explicit work (such as sending a message or comment to the Planner, saving an answer to a Planner decision, starting a build, or typing in Chat's composer while the Planner sleeps; see [Hosted runner pool](chopin-cli.md#the-pool) for the full list) requests a runner. If a runner is starting, or its Planner is coming back after a restart, Chopin waits for it at most 20 seconds from the request, well within the 30 seconds an MCP client commonly gives a call. If no Planner attaches by then, Chopin returns `planner-not-attached`, saying the session is still starting or reconnecting to its machine, so send it again in a moment. A Chat message to the Planner that arrives while its runner is still being found or started is an exception: it waits in line for it, for up to an hour (see [A message while the session's machine starts](chat.md#talk-with-the-planner)). So is an `invoke_planner` instruction sent with a token Chopin issued to the MCP client by someone signed in to Chopin in a browser (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)), and a **Build plan** click: Chopin keeps it until the Planner runs, for up to an hour (see [Build plan while the session sleeps](implementation-lifecycle.md#build-plan-while-the-session-sleeps)). Automatic follow-ups don't request a runner. A document in view with its window focused keeps its runner awake but never requests one. When the Planner is asleep, an automatic instruction can wait for a later work request; see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner).
- **Background jobs:** Run as `isolated` sessions (no client tools or Decisions) on the attached runner. While no machine has the document's Planner, a job waits in `pending` and doesn't start. A job whose runner's machine turns out to be away, or not yet connected, when its turn starts returns to `pending` without spending a retry attempt. It runs again only once a machine attaches the Planner. A job whose prompt reached the machine before the machine left fails, and can be retried.

## AI credentials

Users connect AI accounts once on `/ai-accounts`: `github-copilot` (GitHub sign-in or token), `chatgpt` or `claude` (Proof Key for Code Exchange (PKCE) OAuth subscriptions), or `openai` or `anthropic` API keys. Credentials store AES-256-GCM encrypted in `ai_credentials` under `SESSION_ENCRYPTION_KEY`, and Chopin proxies every model call so raw keys never leave the server.

The following endpoints manage per-user AI credentials and usage:

```text
GET    /api/ai/credentials
PUT    /api/ai/credentials/:provider              {"kind":"api-key","secret":"…"} or {"kind":"github-sign-in"}
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:provider                 returns {"url":"…"}
POST   /api/ai/sign-ins/:provider/finish          {"input":"…"}
DELETE /api/ai/credentials/:provider
GET    /api/ai/usage                              7-day per-provider and per-model usage summary
```

Each credential type validates and refreshes differently:

- **API keys:** Validated against `/models` before saving (`401` or `403` returns `422`, unreachable upstream returns `502`, never overwriting an existing valid key). Later `401` responses set `rejectedAt` until the user reconnects.
- **Subscriptions:** Refresh automatically under the writer lease before expiry (3-minute margin for ChatGPT, 5-minute margin for Claude) or on `401`; permanent refusals set `rejectedAt`. Claude stand-ins use `chopin_ai_sk-ant-oat01-` plus 30 base64url characters.
- **GitHub Copilot:** Calls `https://api.githubcopilot.com/models` directly with the user's GitHub token (`Copilot-Integration-Id: copilot-developer-cli`), cached for 30 minutes in `copilot_answers`. Transient errors keep the last confirmed access for up to 1 day.

### Credential proxy and usage

`/api/v1/ai/PROVIDER/…` proxies only allow-listed model routes. The following table lists the supported `PROVIDER` values, base URLs, environment variables, upstreams, and allowed routes (where `ORIGIN` is `APP_ORIGIN` and `MODEL_ID` is a model identifier):

| Provider         | Base URL                          | Key variable           | Upstream                        | Allowed routes                                                                                                                                                |
| ---------------- | --------------------------------- | ---------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-copilot` | `ORIGIN/api/v1/ai/github-copilot` | `COPILOT_GITHUB_TOKEN` | `https://api.githubcopilot.com` | `GET /models`, `POST /models/MODEL_ID/policy`, `/chat/completions`, `/responses`, `/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/systemone` |
| `openai`         | `ORIGIN/api/v1/ai/openai/v1`      | `OPENAI_API_KEY`       | `https://api.openai.com`        | `GET /v1/models[/MODEL_ID]`, `GET` and `POST /v1/responses[/…]`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`                             |
| `anthropic`      | `ORIGIN/api/v1/ai/anthropic`      | `ANTHROPIC_API_KEY`    | `https://api.anthropic.com`     | `GET /v1/models[/MODEL_ID]`, `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/complete`                                                                 |

Every proxied request enforces these security and accounting checks:

- **Dual binding and cutoffs:** Every request requires both a live placeholder (`chopin_ai_…`) and a matching `x-chopin-launch` secret (`chopin_launch_…`, kept outside the sandbox). In place of the secret, `x-chopin-launch` may carry a `chopin_ai2_…` token exchanged for it (see [Launch tokens by token exchange](authentication.md#launch-tokens-by-token-exchange)), which works only on the launch's machine under the machine token it was exchanged with. Before upstream dispatch, the proxy rechecks launch deadline, machine revocation, `archive_generation`, credential revision, and `chopin:writer` (see [Writer lease](self-hosting.md#writer-lease)).
- **Scrubbing, catalog, and usage:** The proxy follows no credential-bearing redirects, fails undecodable encodings with `502 upstream-encoding`, and redacts or stops responses that echo a secret in headers or streams. `GET /api/v1/ai/models.dev/api.json` serves a 10-minute cached catalog to live launches. `ai_usage` records `pending` before dispatch (`503 unrecorded` on database failure) and purges ended rows after 90 days.
- **Refusal statuses (`{ "error": { "type": "chopin_proxy", "code", "message" } }`):** `400` (`dropped-header`, `dropped-query`, `unreadable-query`), `401` (`no-placeholder`, `no-launch`, `unknown-placeholder`, `other-provider`, `other-launch`, `launch-ended`), `403` (`not-connected`, `sign-in-unavailable`, `no-copilot-access`, `sign-in-ended`, `catalog-only`), `404` (`route`, `not-found`), `405` (`method`), `409` (`credential-changed`, retryable), `410` (`account-changed`), `413` (`too-large`), `499` (`cancelled`), `502` (`copilot-unavailable`, `renew-unavailable`, `upstream`, `upstream-encoding`, `upstream-headers`), `503` (`restarting`, `busy`, `unrecorded`, `credential-unavailable`, retryable).

### Handing launches to runners

`handOut` (`apps/server/src/ai/launches.ts`) creates scoped launches storing only SHA-256 digests in `ai_placeholders`, failing with `no-ai-account` if the payer has no usable provider:

- **Planner sessions (`ai-credentials`):** 12-hour launches on `start` and `fork`, replaced through `ai` frames before another person's turn (ending the prior person's launch immediately), on account changes, 30 minutes before expiry, or on `resume` (2-minute grace for same-person renewals).
- **Catalog launches (`ai-catalog`):** 12-hour read-only launches for listing models (`403 catalog-only` on inference).
- **Builds and investigations:** Pool runners request 5-hour launches for the requester through `POST /api/connector/ai-launch` (renewed automatically for long builds) and end them through `POST /api/connector/ai-launch/end`. Runners probe `GET /api/v1/ai/launch` (`live` or `ended`). Unowned launches sweep every 5 minutes after a 2-minute grace period.

### Whose account each model call runs on

Every model call runs on the AI accounts of the person who caused it, never on another person's account. The following table maps each call type to its payer:

| Call                                                                                                | Payer's AI accounts                                                        |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Chat message, Retry, **Build plan**, comment to Chopin, `invoke_planner`, reaction, automatic reply | The sender or requester                                                    |
| Saved Decision answers turn                                                                         | Whoever saved the first answer (or MCP / `orchestrate` caller)             |
| Turn after a build or investigation; plan-edit readiness review                                     | Whoever started the run or made the edit                                   |
| `orchestrate` `open`, `instruct`, or `build` in created documents                                   | Requester of the orchestrating turn                                        |
| Build or investigation on a pool VM                                                                 | Starter (`POST /api/connector/ai-launch`)                                  |
| Research evidence and answer                                                                        | Whoever asked (public web search uses their GitHub sign-in)                |
| Planner `/mcp` call (`build_plan`, `invoke_planner`, and related tools)                             | Session's live launch in `x-chopin-launch` (`turn-required` if absent)     |
| Document description and History summaries                                                          | Editor or requester who caused the revision; first user who opened History |
| `DECISIONS_MODEL` classifier and dictation                                                          | Server keys (`OPENAI_API_KEY`, `JEV_API_KEY`), never a user's account      |

Only the running turn's payer can steer it; other writers wait in line. Each member sees their own models in the composer; if the document's chosen model is unavailable on their accounts, their turn runs their own default and notes it in Chat. Pool Planners require `ai-credentials` and `turn-launches` (`unsupported-version` otherwise). Under `HARNESS=copilot-sdk`, each turn and worker runs on the payer's GitHub token (waiting while signed out). Under `HARNESS=atomic`, turns run on `HARNESS_AUTH`.

## Reading a large document

`read_plan`, `read_child`, `orchestrate read`, and MCP `read_document` paginate text output at **16,000 UTF-8 bytes** with a heading outline, block digests, and a `next:` call (`offset`, `limit`, `column`) so agents read large documents verbatim without truncation.

## Messages while the Planner works

Idle Planners start immediately. Steerable active turns (`atomic`, or `remote` with `steer-turn`) accept mid-turn messages from the turn's own payer. All other messages queue in `chat_queue` (up to 50 messages, ordering human messages ahead of `orchestrate instruct` ahead of background jobs, editable or removable until started). Legacy `planner_deferred_turns` rows retire at startup (see [A live database from an earlier release](storage.md#a-live-database-from-an-earlier-release)).

Provider rate limits, manual stops, and Chat attachments behave as follows:

- **Provider waits:** Planner turns wait at most 60 seconds on a provider `Retry-After` header (builds and investigations wait up to 10 minutes; see [When a model provider asks to wait](implementation-lifecycle.md#when-a-model-provider-asks-to-wait)). Longer waits fail immediately with a fixed Chopin reason and `retryAt` on each reader's clock (disabling **Retry** until then); raw upstream text stays in server logs masked.
- **Stop Planner and files:** Clicking **Stop** gives in-flight `edit_plan` writes 5 seconds to finish and withdraws open questions. A stopped turn ends even if its session never opened or never answered: Chopin waits 2 seconds for the session to stop, then ends the turn without it, so the next message in line starts. That session is ended too, even one that opens only afterwards, so it is never left open beside the next turn's. Chat files (`POST /api/channels/:channelId/attachments`) validate magic bytes (`PNG`, `JPEG`, `WebP`, `GIF`, and UTF-8 text; images pass to the Planner only when `inputTypes` includes `"image"`; see [Images and files in a turn](agent-connection.md#images-and-files-in-a-turn)). See [Chat](chat.md) for dictation and attachments.

## Creating documents

`create_document` and `orchestrate` run only on human-initiated turns (Chat, `invoke_planner`, or browser Save within 1 hour), creating separate top-level documents in the same repository (`createdFrom`, up to 200 per umbrella; see [Orchestrate created documents with `orchestrate`](mcp-tools.md#orchestrate-created-documents-with-orchestrate)).

### Layouts, build status, and background jobs

Documents support these blocks, and task graphs and background jobs work as follows:

- **Visual fences and `<Columns>`:** Supports `seecode`, `mermaid`, `wireframe`, and borderless two-column `<Columns>` blocks containing two Universally Unique Lexicographically Sortable Identifier (ULID)-keyed `<Column>` blocks (standard Markdown and images only; no nested `<Columns>`, `Tabs`, `Callout`, or record-owned components).
- **Captioned figures (`<Figure>`):** A `<Figure>` holds one image alone on its line (or a sized `<Image />`, or one fence) followed by `<Caption>…</Caption>` on its own line as its last paragraph. The caption is non-empty inline Markdown, and neither element takes an `id`. A figure sits at the top level or in a `Callout`, `Column`, or `Tab`, never in a list, quote, table, or footnote. The editor renders it as `<figure>` and `<figcaption>`; clearing the caption saves the inner element unwrapped.
- **Folded callouts (`fold`):** A `<Callout>`'s `fold` attribute sets how many leading blocks remain visible while closed (`fold="0"` shows only the title; `fold="1"` through `fold="3"` keep that many blocks). Each reader expands the rest locally. Callouts without `fold` never fold; any other value is refused. Moving the caret into a closed callout opens it. In the editor, the block menu's **Fold** choices set it (**Title only**, or **Title and 1 block** through **Title and 3 blocks**), and **Unfold** removes it.
- **Disclosures (`<Details>`):** A `<Details summary="…">` shows a one-line plain-text `summary` (up to 200 characters) over collapsible blocks whose open state stays a local view preference. It takes no `id`, sits at the top level or in a `Callout`, `Column`, or `Tab` (never in another `Details`), and holds anything a `Callout` holds except a `Callout` (figures included). Moving the caret into its blocks opens it.
- **Task graphs and plan sources:** The Planner drafts task graphs and marks `set_plan_state` (see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)); remote backends commit plan source files and call MCP `record_plan_source` (see [Plan sources](agent-connection.md#plan-sources)).
- **Background jobs:** Run in fresh isolated workers outside the Planner session (see [Background jobs and workers](background-jobs.md)).

## Main implementation points

The primary Planner and AI proxy source files live at these paths:

- Harnesses and AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Planner tools and orchestration: `apps/server/src/agent/{planner.ts,tools.ts,repository.ts,new-documents.ts,orchestrate.ts}`
- Chat, auth, and jobs: `apps/server/src/chat/service.ts`, `apps/server/src/auth/session.ts`, `apps/server/src/jobs/`
