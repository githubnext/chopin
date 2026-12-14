# Hosted agent (Planner)

This guide explains how the hosted AI collaborator of Chopin (the **Planner**) works. It tells how the Planner selects a harness, chooses models, and isolates tools. It also tells how the proxy handles AI credentials, and how model calls are billed to each payer. It is for contributors who work on Planner orchestration or AI credentials, and for operators who choose a harness. For the wire protocol that `HARNESS=remote` uses, see [Agent connection](agent-connection.md). For the environment variables of operators, see [Self-hosting](self-hosting.md).

The `HARNESS` environment variable selects where the Planner runs (`@ai-sdk/harness`). The following table compares the three supported harnesses:

| `HARNESS`     | Where it runs                                                            | Isolation and access                                                                                                                           |
| ------------- | ------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | In the Chopin server, with `@github/copilot-sdk` (default)               | Read-only GitHub and repository tools, and the document tools of Chopin. No shell and no host files.                                           |
| `remote`      | On the hosted runner pool, or on an external client over `/api/v1/agent` | Runs in isolated pool VMs. Chopin keeps the documents, the Decisions, and the AI proxy keys.                                                   |
| `atomic`      | In the Chopin server, with the Atomic `0.12.10` headless SDK             | **Host access as the server user:** reads host files, and loads extensions and MCP servers as the server user (`bash`/`edit`/`write` blocked). |

> [!WARNING]
> **`HARNESS=atomic` runs each Planner session as the user of the server process, with no OS sandbox.** Direct write tools stay blocked on Planner turns. But local file reads, operator extensions, Model Context Protocol (MCP) servers, and verified checkout packages use the authority of the server user. See [Choose and trust a harness](self-hosting.md#choose-and-trust-a-harness).

<a id="choosing-the-model-and-reasoning-level"></a>

## Choose the model and reasoning level

Writers choose the model and the reasoning level of the Planner in the Chat composer. Chopin saves each selection for each document in `planner_model_choices`, synchronizes it live, and applies it to builds (see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs) and [Chat](chat.md)).

The following table shows how each harness supplies and applies model choices:

| Harness       | Catalog source (`chat:model`)                                                                                           | How choices apply                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | The Copilot `GET /models` response of each user (cached 1 minute, and empty when signed out).                           | Chosen from the list of the payer (or their default), and sent as `model` and `reasoningEffort`.         |
| `remote`      | The live [capability catalog](agent-connection.md#capability-catalog) from the attached runner (`MODEL` if set).        | Sent on `turn` (`thinkingLevel` with `capability-catalog`; on `start` and `fork` with `session-choice`). |
| `atomic`      | The models of the Atomic runtime that have valid `HARNESS_AUTH` credentials (`PROVIDER/MODEL`, provider and model IDs). | Set for each turn (`MODEL` default).                                                                     |

These rules apply to the model selection and to slash commands:

- **Validation and instant preview:** Choices validate against the live catalog. Child documents use the choice of their root. While a remote Planner starts, Chopin shows a preview of the account models of each user, from `models.dev` and Copilot (`ai/account-models.ts`), or from `planner_catalogs`. A change of accounts makes earlier catalogs invalid, until the client reports a new `catalogLaunch` (see [When the person's accounts change](agent-connection.md#when-the-persons-accounts-change)).
- **Slash commands:** `chat:model` carries the `commands` that the `/` menu of Chat offers. These are the prompts and skills of `atomic` (cached 30 seconds), the commands that a `remote` client reports, and none for `copilot-sdk`. A chosen command opens the message exactly as `/COMMAND_NAME ARGS`, where `COMMAND_NAME` is the command name and `ARGS` are the arguments.

## Ownership, coaching, and runtime isolation

A message can start title maintenance, a Planner turn, or model-backed research. The first eligible writer whose message does this becomes the Planner owner of that document, for the server process. These rules apply:

- Under `copilot-sdk` and `atomic`, the ownership holds the GitHub token for repository tools.
- Under `remote`, only the attach of a client claims ownership.
- The ownership clears at a sign-out, an expiry, a restart (except remote handover holds), or a reset.

The Planner obeys these rules. An item that names a harness applies only to that harness:

- **Coaching:** The Planner writes provisional prose, and opens inline cards with `open_decisions` (up to 10 for each batch). These rules apply:
  - After a reply, a classifier checks whether the Planner asked open questions in Chat prose. If it did, the check starts one automatic continuation.
  - A save of anchored cards puts scoped prose updates in the queue. Nearby saves go into one turn (see [What happens when you save a decision](decisions.md#what-happens-when-you-save-a-decision)).
- **Title maintenance:** Updates blank or automatically generated titles after Chat messages. It does not write over titles that a person set.
- **MCP `invoke_planner`:** Posts under the caller, with deduplication by `idempotencyKey`. With `as: "system"`, only the creator or the owner can post, up to 10 each hour. See [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner).
- **Permission rechecks:** Before a Chopin host tool or a repository GitHub tool runs, Chopin checks again the admission, the session, and the credential revision. It also checks the ownership generation, the write role, and the App installation.
- **`copilot-sdk` isolation:** These rules apply:
  - It gives no shell, no checkout, no host files, no skills, and no GitHub write access.
  - It gives only these tools:
    - Document, question, child, and task-graph tools.
    - `create_document` and `orchestrate`, on human turns only.
    - Bounded repository-read tools, and read-only pull request (PR) MCP tools.
    - `reply_comment`.
  - It runs in `mode: "empty"` (`useLoggedInUser: false`), on the GitHub token of the payer of each turn.
  - The child command-line interface (CLI) gets only the environment variables of the proxy and of the certificate authority (CA).

## Full Atomic Planner

Under `HARNESS=atomic`, Planner sessions run Atomic `0.12.10` in the process, as the server user. `HARNESS_AUTH=auto` works only on loopback, and `ai-gateway` works anywhere (see [Choose and trust a harness](self-hosting.md#choose-and-trust-a-harness)). These rules apply:

- **Tools:** The Planner gets these tools:
  - The Chopin host tools.
  - `read`, `find`, `search`, the Atomic web tools, `ask_user_question`, and `codemode`.
  - `tell_chat_planner`, in threads only. It gives short decision summaries to the main Chat Planner, up to 20 unread.
  - The read-only `chopin.plannerTools`.

  It blocks `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`.
- **Working directory and extensions:** These rules apply:
  - The working directory is a verified `checkout` from `invoke_planner`, or the private `$XDG_STATE_HOME/chopin/planner/DOCUMENT_ID` (mode `0700`, where `DOCUMENT_ID` is the document UUID).
  - The session loads `ATOMIC_CODING_AGENT_DIR`, `HARNESS_EXTENSIONS`, and the checkout `.atomic/settings.json` (`projectTrusted: true`).
  - Background workers stay isolated, and load none of these.
- **Host input:** `ask_user_question` and dialogs show as shared Decision cards, with no timeout.

## Remote Planner

Under `HARNESS=remote`, a pool runner (or an external client) connects over `/api/v1/agent` (`chopin.agent.v1`). For the full wire specification, see [Agent connection](agent-connection.md). These rules apply:

- **Authentication and ownership:** These rules apply:
  - The client connects with a GitHub bearer token, which needs a live browser sign-in and write access. Or it connects with the `chopin_p_` credential of a pool runner. The live sign-in of the requester holds that credential. Chopin refuses it with `requester-sign-in-required` when the requester has none (see [Guest launches](github-app-identity.md#guest-launches)).
  - Before each turn starts, Chopin records that the turn runs on a sign-in that the browser still has.
  - A turn that runs when its person signs out of the browser finishes. Chopin refuses a new turn until they sign in again ("signed out of Chopin, so their Planner starts no new turn").
  - One client holds a document at a time. Permissions are checked again before each turn, and every 5 minutes.
- **Drops and handover:** These rules apply:
  - A clean detach holds the ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes).
  - An unexpected drop on `resumable-sessions` holds open questions with no time limit.
  - During zero-downtime deploys, active links and `turn-handover` turns stay in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (10 seconds). See [Resume after a dropped link](agent-connection.md#resume-after-a-dropped-link) and [A remote Planner and its machine](zero-downtime-deploys.md#a-remote-planner-and-its-machine).
- **Chat status:** Chat shows no banner when the Planner is attached and healthy. In other cases, Chat shows one of these messages, where `TIME` is a local time on the clock of the viewer:
  - **Waiting for a machine, 2nd in line** while in the queue.
  - **This server has no Linux machines yet** (or **Windows**) when no pool machine exists for the operating system of the document.
  - **Starting on a machine** during the startup.
  - **This session can't start** with the failure reason, and **Waiting since TIME.** or **Last tried at TIME.**, when the startup fails.
  - **This session's machine stepped away. Your work is kept until TIME.** during the grace window of a clean detach (`held`).
  - **This session's machine is offline, last seen TIME.** when its machine disconnects. When no last-seen time is known, the message is **This session's machine is offline. Your work is kept.**
- **Machine light:** A petrol light can run around the edge of the Chat composer of a person, next to those words. It also runs around the reply field of a comment, and around the card of a build that the person started there. These rules apply:
  - The light starts after the person sends chopin a message or a comment, or clicks **Build plan** or **Build**. It shows while the server reports the runner of the document as `waiting`, `starting`, or `connecting`.
  - To open, reconnect to, or edit a document never starts it.
  - The light stops when the runner is ready, the start fails, or the room loses its connection.

  For details, see _Machine light_ in [the design record of the web app](../apps/web/DESIGN.md).
- **Start failure lines:** `POST /api/connector/planner/failure` sends up to five scrubbed output lines when Chopin accepts them (`takesLines`). These are `stdout` and `stderr` lines, with the sandbox launcher lines first, as `chopin status` shows them.
- **Runner requests:** To open a document never starts a runner. These rules apply:
  - Explicit work requests one (see [Hosted runner pool](chopin-cli.md#the-pool)). Examples are a Chat message or a comment to the Planner, a saved answer to a Planner decision, and the start of a build.
  - Typing in the Chat composer while the Planner sleeps can start a wake. It does not try a failed start again. A typing request that still waits for a runner expires after 5 minutes without a message.
  - A focused open document keeps an awake runner from sleeping, but only within 30 minutes of the last real work. Focus does not renew that window, does not keep a pending wake alive, and never requests a new runner.
  - Automatic follow-ups never request a runner. They wait for the next work request (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)).
- **Waiting while a runner starts:** While a runner starts or reconnects after a restart, Chopin waits up to 20 seconds before it returns `planner-not-attached`. This fits in the MCP client timeout of 30 seconds. Three requests wait up to an hour instead:
  - A Chat message to the Planner (see [Chat](chat.md#talk-with-the-planner)).
  - An `invoke_planner` call with an MCP token that Chopin issued, from a user who is signed in to a browser. See [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner).
  - A **Build plan** click (see [Build plan while the session sleeps](implementation-lifecycle.md#build-plan-while-the-session-sleeps)).
- **Background jobs:** They run as `isolated` sessions on the attached runner, with no client tools and no Decisions. These rules apply:
  - While no machine holds the Planner, jobs stay `pending`.
  - A job whose runner disconnects before the turn starts goes back to `pending`, and does not use a retry. It runs after a machine attaches the Planner.
  - A job whose prompt already got to the machine fails, and you can try it again.

## AI credentials

Users connect AI accounts one time on `/ai-accounts`. These are the account types:

- `github-copilot`: a GitHub sign-in or a token.
- `chatgpt` or `claude`: subscriptions with Proof Key for Code Exchange (PKCE) OAuth.
- `openai` or `anthropic`: API keys.

Chopin stores the credentials in `ai_credentials`, encrypted with AES-256-GCM. These rules apply:

- With local sealing, a key derived from `SESSION_ENCRYPTION_KEY` encrypts them. The server also supports Key Vault sealing (see [Seal stored credentials under a Key Vault key](self-hosting.md#seal-stored-credentials-under-a-key-vault-key)).
- Pool runners and remote clients get only stand-ins. The proxy uses the real credential with the upstream, so raw keys never go to a runner.
- Under `HARNESS=copilot-sdk`, Chopin uses the GitHub token of the payer. Under `HARNESS=atomic`, it uses `HARNESS_AUTH`.

The following endpoints manage the AI credentials and the usage of each user:

```text
GET    /api/ai/credentials
PUT    /api/ai/credentials/:provider              {"kind":"api-key","secret":"…"} or {"kind":"github-sign-in"}
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:provider                 returns {"url":"…"}
POST   /api/ai/sign-ins/:provider/finish          {"input":"…"}
DELETE /api/ai/credentials/:provider
GET    /api/ai/usage                              7-day per-provider and per-model usage summary
```

Each credential type validates and refreshes in a different way:

- **API keys:** Chopin validates them against `/models` before it saves them. These rules apply:
  - `401` or `403` returns `422`. An upstream that is not available returns `502`. If the check fails, the existing key stays unchanged. A key that validates replaces the saved key.
  - Later `401` responses set `rejectedAt`, until the user connects again.
- **Subscriptions:** They refresh automatically under the writer lease, before their expiry or on `401`. The margin is 3 minutes for ChatGPT and 5 minutes for Claude. Permanent refusals set `rejectedAt`. Claude stand-ins use `chopin_ai_sk-ant-oat01-`, plus 30 base64url characters.
- **GitHub Copilot:** Chopin calls `https://api.githubcopilot.com/models` directly, with the GitHub token of the user (`Copilot-Integration-Id: copilot-developer-cli`). It caches the answer for 30 minutes in `copilot_answers`. Transient errors keep the last confirmed access for up to 1 day.

### Credential proxy and usage

`/api/v1/ai/PROVIDER/…` sends only allowed model routes through the proxy. The following table lists the supported `PROVIDER` values, the base URLs, the environment variables, the upstreams, and the allowed routes. `ORIGIN` is `APP_ORIGIN`, and `MODEL_ID` is a model identifier:

| Provider         | Base URL                          | Key variable           | Upstream                        | Allowed routes                                                                                                                                                |
| ---------------- | --------------------------------- | ---------------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-copilot` | `ORIGIN/api/v1/ai/github-copilot` | `COPILOT_GITHUB_TOKEN` | `https://api.githubcopilot.com` | `GET /models`, `POST /models/MODEL_ID/policy`, `/chat/completions`, `/responses`, `/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/systemone` |
| `openai`         | `ORIGIN/api/v1/ai/openai/v1`      | `OPENAI_API_KEY`       | `https://api.openai.com`        | `GET /v1/models[/MODEL_ID]`, `GET` and `POST /v1/responses[/…]`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`                             |
| `anthropic`      | `ORIGIN/api/v1/ai/anthropic`      | `ANTHROPIC_API_KEY`    | `https://api.anthropic.com`     | `GET /v1/models[/MODEL_ID]`, `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/complete`                                                                 |

Each request through the proxy gets these security and accounting checks:

- **Dual binding and cutoffs:** Each request needs both a live placeholder (`chopin_ai_…`) and a matching `x-chopin-launch` secret (`chopin_launch_…`, kept outside the sandbox). These rules apply:
  - Instead of the secret, `x-chopin-launch` can carry a `chopin_ai2_…` token exchanged for it (see [Launch tokens by token exchange](authentication.md#launch-tokens-by-token-exchange)). This token works only on the machine of the launch, under the machine token that the exchange used.
  - Before the request goes upstream, the proxy checks again the launch deadline, the machine revocation, `archive_generation`, the credential revision, and `chopin:writer` (see [Writer lease](self-hosting.md#writer-lease)).
- **Scrubbing, catalog, and usage:** These rules apply:
  - The proxy follows no redirects that carry credentials. It fails encodings that it cannot decode with `502 upstream-encoding`. It redacts or stops responses that repeat a secret in headers or streams.
  - `GET /api/v1/ai/models.dev/api.json` serves a catalog, cached for 10 minutes, to live launches.
  - `ai_usage` records `pending` before the request goes upstream (`503 unrecorded` if the database fails). It removes ended rows after 90 days.
- **Refusal statuses (`{ "error": { "type": "chopin_proxy", "code", "message" } }`):** These statuses and codes are possible:
  - `400`: `dropped-header`, `dropped-query`, `unreadable-query`.
  - `401`: `no-placeholder`, `no-launch`, `unknown-placeholder`, `other-provider`, `other-launch`, `launch-ended`.
  - `403`: `not-connected`, `sign-in-unavailable`, `no-copilot-access`, `sign-in-ended`, `catalog-only`.
  - `404`: `route`, `not-found`.
  - `405`: `method`.
  - `409`: `credential-changed` (retryable).
  - `410`: `account-changed`.
  - `413`: `too-large`.
  - `499`: `cancelled`.
  - `502`: `copilot-unavailable`, `renew-unavailable`, `upstream`, `upstream-encoding`, `upstream-headers`.
  - `503`: `restarting`, `busy`, `unrecorded`, `credential-unavailable` (retryable).

<a id="handing-launches-to-runners"></a>

### Hand launches to runners

`handOut` (`apps/server/src/ai/launches.ts`) creates scoped launches. It stores only SHA-256 digests in `ai_placeholders`. It fails with `no-ai-account` if the payer has no usable provider. These launch types exist:

- **Planner sessions (`ai-credentials`):** Launches of 12 hours on `start` and `fork`. Chopin replaces them through `ai` frames in these cases:
  - Before a turn of a different person. The launch of the earlier person ends immediately.
  - At a change of accounts, 30 minutes before the expiry, or on `resume`. Renewals for the same person have a grace of 2 minutes.
- **Catalog launches (`ai-catalog`):** Read-only launches of 12 hours, to list models. Inference gets `403 catalog-only`.
- **Builds and investigations:** These rules apply:
  - Pool runners request launches of 5 hours for the requester through `POST /api/connector/ai-launch`. Long builds renew them automatically.
  - Runners end them through `POST /api/connector/ai-launch/end`.
  - Runners probe `GET /api/v1/ai/launch` (`live` or `ended`).
  - Launches with no owner are removed every 5 minutes, after a grace period of 2 minutes.

### Whose account each model call runs on

A call that uses the AI accounts of a person uses the accounts of the person who caused it, never those of a different person. The following table shows the payer of each type of call. The rules after the table tell how `copilot-sdk` and `atomic` are different:

| Call                                                                                                | AI accounts of the payer                                                           |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| Chat message, Retry, **Build plan**, comment to Chopin, `invoke_planner`, reaction, automatic reply | The sender or the requester                                                        |
| Turn for saved Decision answers                                                                     | The person who saved the first answer (or the MCP / `orchestrate` caller)          |
| Turn after a build or investigation; readiness review after a plan edit                             | The person who started the run or made the edit                                    |
| `orchestrate` `open`, `instruct`, or `build` in created documents                                   | The requester of the orchestrating turn                                            |
| Build or investigation on a pool VM                                                                 | The starter (`POST /api/connector/ai-launch`)                                      |
| Research evidence and answer                                                                        | The person who asked (public web search uses their GitHub sign-in)                 |
| Planner `/mcp` call (`build_plan`, `invoke_planner`, and related tools)                             | The live launch of the session in `x-chopin-launch` (`turn-required` if absent)    |
| Document description and History summaries                                                          | The editor or requester who caused the revision; the first user who opened History |
| `DECISIONS_MODEL` classifier and dictation                                                          | Server keys (`OPENAI_API_KEY`, `JEV_API_KEY`), never the account of a user         |

These rules apply:

- Only the payer of the running turn can steer it. Other writers wait in the line.
- Each member sees their own models in the composer. If the chosen model of the document is not available on their accounts, their turn runs their own default, and Chat notes this.
- Pool Planners need `ai-credentials` and `turn-launches` (`unsupported-version` if not).
- Under `HARNESS=copilot-sdk`, each turn and worker runs on the GitHub token of the payer, and waits while the payer is signed out.
- Under `HARNESS=atomic`, turns run on `HARNESS_AUTH`.

<a id="reading-a-large-document"></a>

## Read a large document

`read_plan`, `read_child`, `orchestrate read`, and MCP `read_document` paginate text output at **16,000 UTF-8 bytes**. They give a heading outline, block digests, and a `next:` call (`offset`, `limit`, `column`). As a result, agents read large documents exactly, without truncation.

## Messages while the Planner works

Idle Planners start immediately. Active turns that can be steered (`atomic`, or `remote` with `steer-turn`) accept messages during the turn from the own payer of the turn. These rules apply to all other messages:

- They wait in `chat_queue`, up to 50 messages.
- Human messages come before `orchestrate instruct`, which comes before background jobs.
- They can be edited or removed until they start.

Legacy `planner_deferred_turns` rows retire at startup (see [A live database from an earlier release](storage.md#a-live-database-from-an-earlier-release)).

Provider rate limits, manual stops, and Chat attachments work as follows:

- **Provider waits:** Planner turns wait 60 seconds at most for a `Retry-After` header of a provider. Builds and investigations wait up to 10 minutes (see [When a model provider asks to wait](implementation-lifecycle.md#when-a-model-provider-asks-to-wait)). These rules apply to longer waits:
  - They fail immediately, with a fixed Chopin reason, and a `retryAt` on the clock of each reader. **Retry** is disabled until then.
  - The raw upstream text stays in the server logs, masked.
- **Stop Planner:** A click on **Stop** gives `edit_plan` writes in progress 5 seconds to finish, and withdraws open questions. These rules apply:
  - A stopped turn ends even if its session never opened or never answered. Chopin waits 2 seconds for the session to stop. Then it ends the turn without it, so that the next message in the line starts.
  - Chopin also ends that session, even if it opens only after that. As a result, it never stays open next to the session of the next turn.
- **Chat files:** Chat files (`POST /api/channels/:channelId/attachments`) validate their magic bytes (`PNG`, `JPEG`, `WebP`, `GIF`, and UTF-8 text). Images go to the Planner only when `inputTypes` includes `"image"` (see [Images and files in a turn](agent-connection.md#images-and-files-in-a-turn)). For dictation and attachments, see [Chat](chat.md).

<a id="creating-documents"></a>

## Create documents

`create_document` and `orchestrate` run only on turns that a person started: Chat, `invoke_planner`, or a Save in the browser within 1 hour. They create separate top-level documents in the same repository (`createdFrom`, up to 200 for each umbrella). See [Orchestrate created documents with `orchestrate`](mcp-tools.md#orchestrate-created-documents-with-orchestrate).

### Layouts, build status, and background jobs

Documents support these blocks. Task graphs and background jobs work as follows:

- **Visual fences and `<Columns>`:** Documents support `seecode`, `mermaid`, `wireframe`, and borderless two-column `<Columns>` blocks. A `<Columns>` block contains two `<Column>` blocks, keyed by a Universally Unique Lexicographically Sortable Identifier (ULID). They hold standard Markdown and images only: no nested `<Columns>`, `Tabs`, `Callout`, or components that records own.
- **Captioned figures (`<Figure>`):** These rules apply:
  - A `<Figure>` holds one image alone on its line, or a sized `<Image />`, or one fence. `<Caption>…</Caption>` follows it on its own line, as its last paragraph.
  - The caption is inline Markdown that is not empty. Neither element accepts an `id`.
  - A figure is at the top level, or in a `Callout`, `Column`, or `Tab`. It is never in a list, quote, table, or footnote.
  - The editor shows it as `<figure>` and `<figcaption>`. When you clear the caption, the inner element saves without the wrapper.
- **Folded callouts (`fold`):** The `fold` attribute of a `<Callout>` sets how many leading blocks stay visible while it is closed. These rules apply:
  - `fold="0"` shows only the title. `fold="1"` through `fold="3"` keep that many blocks. Each reader expands the rest locally.
  - Callouts without `fold` never fold. Each other value is refused.
  - When the caret moves into a closed callout, it opens.
  - In the editor, the **Fold** choices of the block menu set it (**Title only**, or **Title and 1 block** through **Title and 3 blocks**). **Unfold** removes it.
- **Disclosures (`<Details>`):** A `<Details summary="…">` shows a plain-text `summary` on one line (up to 200 characters) over blocks that can collapse. These rules apply:
  - Its open state stays a local view preference. It accepts no `id`.
  - It is at the top level, or in a `Callout`, `Column`, or `Tab`. It is never in a different `Details`.
  - It holds anything that a `Callout` holds, except a `Callout`. Figures are included.
  - When the caret moves into its blocks, it opens.
- **Task graphs and plan sources:** The Planner drafts task graphs, and marks `set_plan_state` (see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)). Remote backends commit plan source files, and call MCP `record_plan_source` (see [Plan sources](agent-connection.md#plan-sources)).
- **Background jobs:** They run in new isolated workers, outside the Planner session (see [Background jobs and workers](background-jobs.md)).

## Main implementation points

The primary source files of the Planner and the AI proxy are at these paths:

- Harnesses and AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Planner tools and orchestration: `apps/server/src/agent/{planner.ts,tools.ts,repository.ts,new-documents.ts,orchestrate.ts}`
- Chat, auth, and jobs: `apps/server/src/chat/service.ts`, `apps/server/src/auth/session.ts`, `apps/server/src/jobs/`
