# Hosted agent (Planner)

The **Planner** is Chopin's AI collaborator: it reads the repository, edits documents, and opens Decision cards.

`HARNESS` selects where the Planner runs (`@ai-sdk/harness`):

| `HARNESS`     | Where it runs                                                          | Isolation and access                                                                                                      |
| ------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)           | Read-only GitHub/repo tools + Chopin doc tools; no shell or host files                                                    |
| `remote`      | On the hosted runner pool (or an external client over `/api/v1/agent`) | Runs in isolated pool VMs; Chopin keeps docs, Decisions, and AI proxy keys                                                |
| `atomic`      | Inside the Chopin server via Atomic `0.10.31` headless SDK             | **Server-user host access:** reads host files and loads extensions/MCP as the server user (`bash`/`edit`/`write` blocked) |

> [!WARNING]
> **`HARNESS=atomic` runs every Planner session as the server process's user with no OS sandbox.** Direct write tools stay blocked on Planner turns, while local file reads, operator extensions, MCP servers, and verified checkout packages use the server user's authority. See [Self-hosting](self-hosting.md#choose-and-trust-a-harness).

## Choosing the model and reasoning level

Writers pick the Planner's model and reasoning level in the Chat composer (saved per document in `planner_model_choices`, synced live, and applied to builds; see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs) and [Chat](chat.md)).

| Harness       | Catalog source (`chat:model`)                                                                               | How choices apply                                                                                    |
| ------------- | ----------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Each person's Copilot `GET /models` (cached 1 min; empty if signed out)                                     | Chosen from the payer's list (else their default); passed as `model` + `reasoningEffort`.            |
| `remote`      | Live [capability catalog](agent-connection.md#capability-catalog) from the attached runner (`MODEL` if set) | Sent on `turn` (`thinkingLevel` with `capability-catalog`; on `start`/`fork` with `session-choice`). |
| `atomic`      | Atomic runtime models with valid `HARNESS_AUTH` credentials (`provider/model`)                              | Set per turn (`MODEL` default).                                                                      |

- **Validation & instant preview:** Choices validate against the live catalog (child docs inherit their root). While a remote Planner starts, Chopin previews each user's account models from `models.dev` + Copilot (`ai/account-models.ts`) or `planner_catalogs`. Account changes invalidate prior catalogs until the client reports a fresh `catalogLaunch` ([When the person's accounts change](agent-connection.md#when-the-persons-accounts-change)).
- **Slash commands:** `chat:model` carries `commands` offered in Chat's `/` menu (`atomic` prompts/skills cached 30 s; `remote` client-reported commands; none for `copilot-sdk`). A command opens the message verbatim as `/<name> <args>`.

## Ownership, coaching, and runtime isolation

The first eligible writer whose message triggers title maintenance, a Planner turn, or model-backed research becomes that document's Planner owner for the server process (`copilot-sdk`/`atomic` hold the GitHub token for repo tools; under `remote`, only attaching a client claims ownership). Ownership clears on sign-out, expiry, restart (except remote handover holds), or reset.

- **Coaching:** The Planner drafts provisional prose and opens inline cards with `open_decisions` (up to 10 per batch). A post-reply classifier check triggers one automatic continuation if the Planner asked open questions in Chat prose. Saving anchored cards queues scoped prose updates and batches nearby Saves into one turn ([What happens when you save a decision](decisions.md#what-happens-when-you-save-a-decision)).
- **Title maintenance:** Updates blank or auto-generated titles after Chat messages without overwriting human-set titles.
- **MCP `invoke_planner`:** Posts under the caller (or `as: "system"`, max 10/hr, creator/owner only) with `idempotencyKey` deduplication ([Hand an instruction to the Planner](local-agent-mcp.md#hand-an-instruction-to-the-planner)).
- **Permission rechecks:** Before every Chopin host tool or repo GitHub tool runs, Chopin rechecks admission, session validity, credential revision, ownership generation, write role, and App installation.
- **`copilot-sdk` isolation:** No shell, checkout, host files, skills, or GitHub write access. Exposes only document/question/child/task-graph tools, `create_document`/`orchestrate` (human turns only), bounded repo-read tools, read-only PR MCP tools, and `reply_comment`. Runs in `mode: "empty"` (`useLoggedInUser: false`) on each turn's payer GitHub token; child CLI inherits only proxy and CA env vars.

## Full Atomic Planner

Under `HARNESS=atomic`, Planner sessions run Atomic `0.10.31` in-process as the server user (`HARNESS_AUTH=auto` on loopback only, or `ai-gateway` anywhere; see [Self-hosting](self-hosting.md#choose-and-trust-a-harness)):

- **Tools:** Chopin host tools + `read`, `find`, `search`, Atomic web tools, `ask_user_question`, `codemode`, `tell_chat_planner` (threads only; passes concise decision summaries to the main Chat Planner, max 20 unread), and read-only `chopin.plannerTools`. Blocks `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`.
- **Working dir & extensions:** Uses a verified `checkout` from `invoke_planner` or private `$XDG_STATE_HOME/chopin/planner/<doc-id>` (`0700`), loading `ATOMIC_CODING_AGENT_DIR`, `HARNESS_EXTENSIONS`, and checkout `.atomic/settings.json` (`projectTrusted: true`). Background workers stay isolated and load none of these.
- **Host input:** `ask_user_question` and dialogs render as shared Decision cards with no timeout.

## Remote Planner

Under `HARNESS=remote`, a pool runner (or external client) connects over `/api/v1/agent` (`chopin.agent.v1`; full wire spec in [Agent connection](agent-connection.md)):

- **Auth & ownership:** Connects with a GitHub bearer token (requiring live browser sign-in + write access) or a pool runner's `chopin_p_` credential (held by the requester's live sign-in; refused with `requester-sign-in-required` if signed out; see [Guest launches](github-app-identity.md#guest-launches)). One client holds a document at a time; permissions recheck before every turn and every 5 minutes.
- **Drops & handover:** Clean detaches hold ownership for `PLANNER_ATTACH_GRACE_MS` (2 min); unexpected drops on `resumable-sessions` hold open questions indefinitely. During zero-downtime deploys, active links and `turn-handover` turns persist in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (10 s; [Agent connection](agent-connection.md#resuming-after-a-dropped-link), [Deploys nobody can see](zero-downtime-deploys.md#a-remote-planner-and-its-machine)).
- **Status UI:** Healthy attached Planners show no banner. Waiting in line (`"Waiting for a machine, Nth in line"`), pool status (`"Connecting to the pool"` / `"Can't connect to the pool"`), and repeated failures appear in Chat status with classified failure kind and exit code. `POST /api/connector/planner/failure` also sends up to 5 scrubbed `stderr` `lines` (sandbox launcher lines first, matching `chopin status`) when Chopin accepts them (`takesLines`). Unattached `@chopin`/`invoke_planner` waits up to 30 s while a runner starts, then returns `planner-not-attached` without queueing.
- **Background jobs:** Run as `isolated` sessions (no client tools or Decisions) on the attached runner.

## AI credentials

Users connect AI accounts once on `/ai-accounts`: `github-copilot` (GitHub sign-in or token), `chatgpt` / `claude` (PKCE OAuth subscriptions), or `openai` / `anthropic` API keys. Credentials store AES-256-GCM encrypted in `ai_credentials` under `SESSION_ENCRYPTION_KEY`, and Chopin proxies every model call so raw keys never leave the server.

```text
GET    /api/ai/credentials
PUT    /api/ai/credentials/:provider              {"kind":"api-key","secret":"…"} or {"kind":"github-sign-in"}
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:subscription             returns {"url":"…"}
POST   /api/ai/sign-ins/:subscription/finish      {"input":"…"}
DELETE /api/ai/credentials/:provider
GET    /api/ai/usage                              7-day per-provider/model usage summary
```

- **API keys:** Validated against `/models` before saving (401/403 → `422`, unreachable → `502`, never overwriting an existing valid key). Later 401s set `rejectedAt` until reconnected.
- **Subscriptions:** Refresh automatically under the writer lease before expiry (3 min margin ChatGPT, 5 min Claude) or on 401; permanent refusals set `rejectedAt`. Claude stand-ins use `chopin_ai_sk-ant-oat01-` + 30 base64url chars.
- **GitHub Copilot:** Calls `https://api.githubcopilot.com/models` directly with the user's GitHub token (`Copilot-Integration-Id: copilot-developer-cli`), cached 30 min in `copilot_answers` (transient errors keep last confirmed access up to 1 day).

### Credential proxy and usage

`/api/v1/ai/<provider>/…` proxies only allow-listed model routes:

| Provider         | Base URL                            | Key variable           | Upstream                        | Allowed routes                                                                                                                                            |
| ---------------- | ----------------------------------- | ---------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-copilot` | `<origin>/api/v1/ai/github-copilot` | `COPILOT_GITHUB_TOKEN` | `https://api.githubcopilot.com` | `GET /models`, `POST /models/<id>/policy`, `/chat/completions`, `/responses`, `/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/systemone` |
| `openai`         | `<origin>/api/v1/ai/openai/v1`      | `OPENAI_API_KEY`       | `https://api.openai.com`        | `GET /v1/models[/<id>]`, `GET`/`POST /v1/responses[/…]`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`                                 |
| `anthropic`      | `<origin>/api/v1/ai/anthropic`      | `ANTHROPIC_API_KEY`    | `https://api.anthropic.com`     | `GET /v1/models[/<id>]`, `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/complete`                                                                 |

- **Dual binding & cutoffs:** Every request requires both a live placeholder (`chopin_ai_…`) and matching `x-chopin-launch` secret (`chopin_launch_…`, kept outside the sandbox). Before upstream dispatch, the proxy rechecks launch deadline, machine revocation, `archive_generation`, credential revision, and `chopin:writer` ([Writer lease](self-hosting.md#writer-lease)).
- **Scrubbing, catalog & usage:** No credential-bearing redirects; undecodable encodings fail `502 upstream-encoding`; any echoed secret in headers or streams redacts/aborts. `GET /api/v1/ai/models.dev/api.json` serves a 10-min cached catalog to live launches. `ai_usage` records `pending` before dispatch (`503 unrecorded` on DB failure) and purges ended rows after 90 days.
- **Refusal statuses (`{ "error": { "type": "chopin_proxy", "code", "message" } }`):** `400` (`dropped-header`/`dropped-query`/`unreadable-query`), `401` (`no-placeholder`/`no-launch`/`unknown-placeholder`/`other-provider`/`other-launch`/`launch-ended`), `403` (`not-connected`/`sign-in-unavailable`/`no-copilot-access`/`sign-in-ended`/`catalog-only`), `404` (`route`/`not-found`), `405` (`method`), `409` (`credential-changed`, retryable), `410` (`account-changed`), `413` (`too-large`), `499` (`cancelled`), `502` (`copilot-unavailable`/`renew-unavailable`/`upstream`/`upstream-encoding`/`upstream-headers`), `503` (`restarting`/`busy`/`unrecorded`, retryable).

### Handing launches to runners

`handOut` (`apps/server/src/ai/launches.ts`) creates scoped launches storing only SHA-256 digests in `ai_placeholders` (failing with `no-ai-account` if the payer has no usable provider):

- **Planner sessions (`ai-credentials`):** 12-hour launches on `start`/`fork` and replaced via `ai` frames before another person's turn (ending the prior person's launch immediately), on account changes, 30 min before expiry, or on `resume` (2-min grace for same-person renewals).
- **Catalog launches (`ai-catalog`):** 12-hour read-only launches for listing models (`403 catalog-only` on inference).
- **Builds and investigations:** Pool runners request 5-hour launches for the requester via `POST /api/connector/ai-launch` (renewed automatically for long builds) and end them via `POST /api/connector/ai-launch/end`. Runners probe `GET /api/v1/ai/launch` (`live`/`ended`). Unowned launches sweep every 5 min after 2 min grace.

### Whose account each model call runs on

Every model call runs on the AI accounts of the person who caused it—never on another person's:

| Call                                                                                                | Payer's AI accounts                                                        |
| --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Chat message, Retry, **Build plan**, comment to Chopin, `invoke_planner`, reaction, automatic reply | The sender / requester                                                     |
| Saved Decision answers turn                                                                         | Whoever saved the first answer (or MCP/orchestrate caller)                 |
| Turn after a build or investigation; plan-edit readiness review                                     | Whoever started the run or made the edit                                   |
| `orchestrate` `open`/`instruct`/`build` in created documents                                        | Requester of the orchestrating turn                                        |
| Build or investigation on a pool VM                                                                 | Starter (`/api/connector/ai-launch`)                                       |
| Research evidence & answer                                                                          | Whoever asked (public web search uses their GitHub sign-in)                |
| Planner `/mcp` call (`build_plan`, `invoke_planner`, …)                                             | Session's live launch in `x-chopin-launch` (`turn-required` if absent)     |
| Document description / History summaries                                                            | Editor/requester who caused the revision / first person who opened History |
| `DECISIONS_MODEL` classifier, dictation                                                             | Server keys (`OPENAI_API_KEY`, `JEV_API_KEY`), never a user's              |

Only the running turn's payer can steer it; others wait in line. Each member sees their own models in the composer; if the document's chosen model is unavailable on their accounts, their turn runs their own default and notes it in Chat. Pool Planners require `ai-credentials` + `turn-launches` (`unsupported-version` otherwise). Under `HARNESS=copilot-sdk`, each turn and worker runs on the payer's GitHub token (waiting while signed out). Under `HARNESS=atomic`, turns run on `HARNESS_AUTH`.

## Reading a large document

`read_plan`, `read_child`, `orchestrate read`, and MCP `read_document` paginate text output at **16,000 UTF-8 bytes** with a heading outline, block digests, and a `next:` call (`offset`, `limit`, `column`) so agents read large documents verbatim without truncation.

## Messages while the Planner works

Idle Planners start immediately; steerable active turns (`atomic`, or `remote` with `steer-turn`) accept mid-turn messages from the turn's own payer; all other messages queue in `chat_queue` (up to 50, human messages ahead of `orchestrate instruct` ahead of background jobs; editable/removable until started). Legacy `planner_deferred_turns` rows retire at startup ([Storage](storage.md#a-live-database-from-an-earlier-release)).

- **Provider waits:** Planner turns wait at most 60 seconds on a provider `Retry-After` (builds/investigations wait up to 10 minutes; [Building from a plan](implementation-lifecycle.md#when-a-model-provider-asks-to-wait)). Longer waits fail immediately with a fixed Chopin reason and `retryAt` on each reader's clock (disabling **Retry** until then); raw upstream text stays in server logs masked.
- **Stop Planner & files:** Clicking **Stop** gives in-flight `edit_plan` writes 5 s to finish and withdraws open questions. Chat files (`POST /api/channels/:channelId/attachments`) validate magic bytes (`PNG`/`JPEG`/`WebP`/`GIF` and UTF-8 text; images pass to the Planner only when `inputTypes` includes `"image"` — [Images and files in a turn](agent-connection.md#images-and-files-in-a-turn)). See [Chat](chat.md) for dictation and attachments.

## Creating documents

- **Creating and orchestrating (`create_document` / `orchestrate`):** Allowed only on human-initiated turns (Chat, `invoke_planner`, or browser Save within 1 h), creating separate top-level documents in the same repository (`createdFrom`, up to 200 per umbrella; see [Orchestrating created documents](local-agent-mcp.md#orchestrating-created-documents-with-orchestrate)).

### Layouts, build status, and background jobs

- **Visual fences & `<Columns>`:** Supports `seecode`, `mermaid`, `wireframe`, and borderless two-column `<Columns>` blocks containing two ULID-keyed `<Column>` blocks (standard Markdown/images only; no nested `<Columns>`, `Tabs`, `Callout`, or record-owned components).
- **Captioned figures (`<Figure>`):** A `<Figure>` holds one image alone on its line (or a sized `<Image />`, or one fence) and then `<Caption>…</Caption>` on its own line as its last paragraph. The caption is inline Markdown and never empty; neither element takes an `id`. A figure sits at the top level or in a `Callout`, `Column` or `Tab`, never in a list, quote, table or footnote. The editor shows it as `<figure>` and `<figcaption>`; a figure whose caption is cleared is saved as what it captioned.
- **Folded callouts (`fold`):** A `<Callout>`'s `fold` is how many of its leading blocks stay in view while it is closed, each reader opening the rest for themselves: `fold="0"` shows only its title, and `fold="1"` to `fold="3"` keep that many blocks. Without `fold` a callout never folds; any other value is refused. A caret moving into a closed callout opens it. In the editor, the block menu's Fold choices set it (Title only, or the title and 1 to 3 blocks), and Unfold removes it.
- **Disclosures (`<Details>`):** A `<Details summary="…">` shows its one-line plain-text `summary` (at most 200 characters) over blocks each reader opens for themselves; open or closed is a view preference, never the document. It takes no `id`, sits at the top level or in a `Callout`, `Column` or `Tab` (never in another `Details`), and holds anything a `Callout` holds except a `Callout`, figures included. A caret moving into its blocks opens it.
- **Task graphs & plan sources:** The Planner drafts task graphs and marks `set_plan_state` ([Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)); remote backends commit spec/proof files and call MCP `record_plan_source` ([Plan sources](agent-connection.md#plan-sources)).
- **Background jobs:** Run in fresh isolated workers outside the Planner session ([Background jobs and workers](background-jobs.md)).

## Main implementation points

- Harnesses & AI proxy: `apps/server/src/harness/`, `apps/server/src/ai/`
- Planner tools & orchestration: `apps/server/src/agent/{planner.ts,tools.ts,repository.ts,new-documents.ts,orchestrate.ts}`
- Chat, auth & jobs: `apps/server/src/chat/service.ts`, `apps/server/src/auth/session.ts`, `apps/server/src/jobs/`
