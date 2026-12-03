# Hosted agent (Planner)

The **Planner** is Chopin's AI collaborator: it reads the repository, edits the document, and asks the team through Decision cards.

Chopin runs the Planner through `@ai-sdk/harness` using one of three configured backends (`HARNESS`):

| `HARNESS`     | Where the Planner runs                                           | Isolation and access                                                                                                                                |
| ------------- | ---------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)     | Read-only GitHub/repo tools + Chopin doc tools; no shell, checkout, or host filesystem access                                                       |
| `atomic`      | Inside the Chopin server via Atomic `0.10.28` headless SDK       | **Server-user host access:** reads host files and loads operator extensions/MCP servers as the server user (`bash`/`edit`/`write` blocked on turns) |
| `remote`      | External client or paired machine connected over `/api/v1/agent` | Client runs the model and local tools; Chopin keeps docs, Decisions, and AI proxy keys                                                              |

> [!WARNING]
> **Choosing `HARNESS=atomic` runs every Planner session as the server process's user with no sandbox.** Direct writing tools (`bash`, `edit`, `write`) are blocked on Planner turns, but local file reads, operator extensions, operator MCP servers, and verified checkout packages act with the server process's own authority—on hosted instances as well as local ones. Operators who want strict repository-only isolation should use `copilot-sdk`. See [Self-hosting](self-hosting.md#choose-and-trust-a-harness).

Although the product role supports any repository-connected technical document, the current Planner prompt and internal tool names (`read_plan`, `edit_plan`) remain planning-oriented.

## Choosing the model and reasoning level

Writers can pick the Planner's model and reasoning (thinking) level directly in the Chat composer. Choices belong to the document (saved in PostgreSQL `planner_model_choices`), sync to everyone in the room, survive reloads and server restarts, and also apply to builds of that document (see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)).

The server builds the authoritative catalog from the active harness and sends it in `chat:model` on join and on any catalog change:

| Harness       | Catalog source                                                                                                                       | How choices apply                                                                                                                                                                              |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atomic`      | Models in the Atomic runtime with valid credentials for `HARNESS_AUTH` (`provider/model`), with thinking levels and sizes.           | Set per turn on the session (`MODEL` is default; omitting a level uses the model's default, not prior turn).                                                                                   |
| `remote`      | Live [capability catalog](agent-connection.md#capability-catalog) reported by the attached client (`MODEL` if set).                  | Sent as `model` in `turn`; `thinkingLevel` is sent only when the client negotiated `capability-catalog` (and on `start`/`fork` with `session-choice`).                                         |
| `copilot-sdk` | Each person's own: Copilot's `GET /models` for their GitHub sign-in (cached 1 minute per account; none while they aren't signed in). | Named from the turn's person's own list (the choice where offered, else their default); passed as session `model` and `reasoningEffort`, falling back once to the built-in default if refused. |
| Any other     | None (model picker hidden).                                                                                                          | Not applicable.                                                                                                                                                                                |

Key rules:

- **Validation and fallbacks:** Choices are validated strictly against the live catalog (child documents inherit their root's choice). Picking a model while the catalog is unknown and no client is attached (or before an attached client reports) is refused. If a saved model or level later disappears from the catalog, Chopin runs the default, keeps the saved choice in case it returns, and posts one fallback notice in Chat. If storage cannot read the choice, Chopin runs the default and signals `chat:model-unreadable`.
- **Instant picker while a remote Planner starts:** While a remote client is still attaching or reporting, Chopin builds a temporary per-user preview list in-process (`ai/account-models.ts`, using the cached `models.dev` catalog and that user's Copilot list) or falls back to their last saved catalog (`planner_catalogs`). Actual picks still validate against the live client catalog (waiting up to 10 seconds if attached).
- **Account changes:** Connecting, replacing, or removing an AI account invalidates the link's previous catalog until the client reports again through a fresh catalog launch (`catalog-launches`; see [When the person's accounts change](agent-connection.md#when-the-persons-accounts-change)).

### Commands the Planner offers

`chat:model` also carries `commands` offered in Chat's `/` menu alongside `/research`:

- Under `atomic`: prompt templates (`prompt`) and skills (`skill`, named `skill:<name>`) discovered in the Planner's working directory (cached 30 seconds; extension commands excluded).
- Under `remote`: commands reported in the attached client's `capabilities` (cleared when the client leaves).
- Under `copilot-sdk`: none.

A command must open the message (at most one per message), goes only to the Planner, and is validated against the currently reported list. Its turn prompt starts directly with `/<name> <args>` so Atomic invokes the skill or template verbatim.

## Coaching in an invoked turn

The Planner drafts provisional prose and opens structured inline Decision cards with `open_decisions` (up to 10 independent questions per batch) rather than asking open questions in plain Chat prose.

- **Reply check:** After streaming a Planner reply, Chopin runs its decisions classifier. If the reply asks for human input in Chat prose, Chopin runs one automatic continuation to move those questions into inline cards. Cards are reused by stable key without recreating discarded or cancelled ones; if the check fails or times out, the reply stands and a warning is logged.
- **Answering anchored cards:** Saving an anchored Planner Decision queues a scoped prose update (applying only when the target passage is unchanged) and batches nearby Saves into a single Planner turn under the earliest human saver's authority (see [What happens when you save a decision](decisions.md#what-happens-when-you-save-a-decision)).
- **Blocking `ask`:** Remains available when a turn explicitly waits for an answer before continuing.

See the [coaching evaluation suite](../evals/planner-coach/README.md) for behavioral testing (its synthetic fixture decision interface is not Chopin's actual UI).

## Ownership

The first eligible writer (admitted, with repository push or admin access) whose message triggers title maintenance, a Planner turn, or model-backed research becomes that document's Planner owner for the server process:

- **`copilot-sdk`:** The owner supplies the GitHub App token for repository tools. Each turn's Copilot runs on the GitHub token of the person who caused it (see [Whose account each model call runs on](#whose-account-each-model-call-runs-on)).
- **`atomic`:** The owner supplies the GitHub token; model access comes from `HARNESS_AUTH`.
- **`remote`:** Only attaching an agent client claims ownership (the client supplies the model; the owner's GitHub session or paired machine credential supplies repository tools).

Ownership is stored by session ID and guarded by a generation counter. It clears on sign-out, expiry, server restart (except remote Planner handover holds), or an explicit reset.

**Title maintenance:** After any saved Chat message (when `AGENT=on`), an isolated heading job may refine a blank, auto-generated, or Planner-drafted title (`plannerTitle`). Once a person explicitly sets or edits the title (`titleChosen`), Chopin never overwrites it, and title jobs pause while anyone is actively editing the title field (`plan:titling`) plus a 1-minute cooldown.

**MCP `invoke_planner`:** Posts the instruction as the caller's message (or as a quiet system notice with `as: "system"`, limited to the document creator or Planner owner, max 10/hour). Keyed calls (`idempotencyKey`) prevent duplicate posts across retries; see [Hand an instruction to the Planner](local-agent-mcp.md#hand-an-instruction-to-the-planner).

## Runtime isolation

Under `copilot-sdk`, the Planner has **no shell, checkout, host filesystem, skills, plugins, or GitHub write access**. Each disposable session receives only Chopin's server-executed tools bound to the channel's repository:

- Document, question, relationship, and implementation-graph tools (`read_plan`, `edit_plan`, `anchor_plan`, `open_decisions`, `ask`, etc.).
- Child document tools (`list_children`, `read_child`, `edit_child`, `anchor_child`), strictly scoped to direct children of the root document (never separate documents created via `create_document`).
- `create_document` and `orchestrate` (offered only on person-requested turns, never background jobs; see [Creating documents](#creating-documents)).
- Bounded read-only repository file, tree, commit, and code-search tools (filtered by repository node ID) plus read-only GitHub pull request tools via GitHub's remote MCP server.
- `reply_comment` (offered only on comment-triggered turns, strictly scoped to that single comment thread; child document comments run in the root's Chat with the child in focus).

Issue and general GitHub search tools are blocked so queries cannot cross repositories. Document writes validate strictly against the MDX dialect with no server-side visual admission gate. Under `copilot-sdk`, the adapter runs the Copilot SDK in `mode: "empty"` (`useLoggedInUser: false`)—each disposable session uses only its owner's GitHub token, with no client-level service token or fallback login—and the Copilot CLI child process inherits only proxy and custom CA variables from the server environment.

Even under `HARNESS=atomic`, background summary and research workers always run in isolated, tool-stripped sessions with empty private temp directories and zero extensions, skills, or coding tools.

## Full Atomic Planner

Under `HARNESS=atomic`, every Planner session runs Atomic `0.10.28` in-process **as the server process's user** (not sandboxed). Both `HARNESS_AUTH=auto` (loopback only) and `ai-gateway` are supported (see [Self-hosting](self-hosting.md#choose-and-trust-a-harness)).

- **Tools:** Allows Chopin's host tools plus `read`, `find`, `search`, Atomic web tools, `ask_user_question`, `codemode`, `tell_chat_planner` (in Chat threads), and any read-only tools listed under `chopin.plannerTools` in the operator's Atomic `settings.json`. Blocks `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom` (even via `codemode` or project settings).
- **Resource and package loading:** The operator's Atomic directory (`ATOMIC_CODING_AGENT_DIR` or `~/.atomic/agent`), `HARNESS_EXTENSIONS`, and any verified checkout's `.atomic/settings.json` (loaded with `projectTrusted: true`) supply extensions, skills, prompt templates, and packages that run as the server process's user. Background summary and research workers stay isolated and never load them.
- **Working directory:** Uses a verified local checkout passed via MCP `invoke_planner`'s `checkout` argument, or otherwise an isolated per-document directory under `$XDG_STATE_HOME/chopin/planner/<document-id>` (mode `0700`).
- **Host input (`ask_user_question` and dialogs):** Bound via Atomic's `HostInput` and rendered as shared Decision cards with no time limit. Single-select choice cards without previews map written answers to Atomic's `custom` kind; multi-select or preview cards map them to `chat`. Aborting or clicking **Stop** withdraws still-open cards; network drops leave cards open in the document.

### What a thread decided reaches the Chat

A Chat thread's Planner session forks from the main Chat at the thread root. Under `HARNESS=atomic`, thread turns receive `tell_chat_planner` so the thread Planner can send concise decision summaries (naming the thread, decider, and any answered Decision card asked in that thread) back to the same document's main Chat Planner.

- Notes are validated (participants checked, max 20 unread per document, one note per card) and saved in `chat_session_state` without starting an automatic turn.
- The main Chat Planner's next turn receives all unread notes quoted as untrusted data (preserving them across Retries and restarts). `copilot-sdk` and `remote` Planners do not expose `tell_chat_planner`.

## Remote Planner

Under `HARNESS=remote`, an external client or paired machine connects over WebSocket to `/api/v1/agent` (`chopin.agent.v1`) and runs the AI model, while Chopin keeps the document, Decisions, room writes, and host tools.

- **Wire protocol and features:** [Agent connection](agent-connection.md) is the complete specification for handshakes, frames, capabilities, streaming parts, questions, and backend commands.
- **Authentication and ownership:** Clients connect with a GitHub bearer token (requiring an active Chopin browser sign-in with repository push access) or a paired machine's `chopin_p_` Planner credential. A machine's own Planner uses its owner's GitHub authorization for the machine; a teammate's Planner on a shared machine (a guest launch) is held by the person whose request placed it there, through their own live Chopin sign-in, never the owner's authorization, and its credential is refused with `requester-sign-in-required` while they aren't signed in (see [Teammates' work on a shared machine](github-app-identity.md#teammates-work-on-a-shared-machine)). One client holds a document at a time; permissions recheck before every turn and every 5 minutes.
- **Trust boundary:** The attached client sees the conversation, the document, and the results of repository tools executed with the Planner owner's GitHub App token (limited to the document's repository). It decides what the Planner writes during turns, and attaching also lends that client's model to the document's background summary and research jobs.
- **Drops, restarts, and handover:** Clean detaches keep ownership for `PLANNER_ATTACH_GRACE_MS` (default 2 minutes). Unexpected drops on `resumable-sessions` clients keep open questions and unacknowledged answers indefinitely until reattached or ended. During zero-downtime deploys, active links and `turn-handover` turns persist in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (default 10 seconds) so members see no disconnect (see [Agent connection](agent-connection.md#resuming-after-a-dropped-link) and [Deploys nobody can see](zero-downtime-deploys.md#a-remote-planner-and-its-machine)).
- **Status UI:** A healthy attached Planner shows no banner. Connecting, offline, and repeated startup failures appear on the document's machine button (with copyable fix steps and redacted `stderr` under **Show details**). Startup failures are reported by `chopin` 0.0.23+ (`POST /api/connector/planner/failure`) or inferred after 2 minutes (`PLANNER_PATIENCE_MS`).
- **Unattached documents:** `@chopin` and `invoke_planner` never claim ownership or queue messages when no client is attached—they wait up to 30 seconds if a paired machine is starting, then fail with `planner-not-attached` and return the draft to the composer.
- **Isolated workers:** Background jobs (descriptions, History summaries, research) run as `isolated` sessions on the attached client with no client tools and no Decisions, waiting while unattached.

## AI credentials

Users connect their AI accounts once on `/ai-accounts`: GitHub Copilot (via their existing GitHub sign-in or a separate token), ChatGPT or Claude subscriptions (via OAuth), or OpenAI and Anthropic API keys. Chopin stores credentials encrypted with AES-256-GCM under `SESSION_ENCRYPTION_KEY` (`ai_credentials`) and proxies every model request server-side so raw keys never leave Chopin.

```text
GET    /api/ai/credentials
PUT    /api/ai/credentials/:provider              {"kind":"api-key","secret":"…"} or {"kind":"github-sign-in"}
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:subscription             returns {"url":"…"}
POST   /api/ai/sign-ins/:subscription/finish      {"input":"…"}
DELETE /api/ai/credentials/:provider
GET    /api/ai/usage                              7-day per-provider/model request and token summary
```

Providers: `github-copilot`, `openai`, `anthropic`, `chatgpt`, and `claude`.

- **API keys:** Keys must be 8 to 4,096 printable ASCII characters with no spaces and are verified against the provider's `/models` endpoint before saving (stored with last-4 `suffix` and `lastUsedAt`). A provider auth refusal (401/403) returns `422`, and an unreachable provider returns `502`; neither overwrites an already-connected key. A later 401 (`invalid_api_key` / `authentication_error`) marks `rejectedAt` and stops issuing grants until reconnected. Stored credentials that cannot be decrypted (for example after `SESSION_ENCRYPTION_KEY` changes) are listed with `unusable: true` until reconnected.
- **Subscriptions (`chatgpt`, `claude`):** Connect via PKCE OAuth (pasting the redirect URL or copy-code back into Chopin). Access tokens refresh automatically under the single-writer lease before expiry (3 min margin for ChatGPT, 5 min for Claude) or on a 401; permanent refresh refusals (`invalid_grant`, etc.) mark `rejectedAt`. Proxied Claude subscription requests inject the required Claude CLI headers and system block, and Claude stand-ins use the format `chopin_ai_sk-ant-oat01-` plus 30 base64url characters so agents recognize them as OAuth tokens; ChatGPT routes to `https://api.openai.com`.
- **GitHub Copilot:** Sent with the person's GitHub user token (`Authorization: Bearer`, `Copilot-Integration-Id: copilot-developer-cli`) directly to `https://api.githubcopilot.com` (never hitting GitHub's rate-limited API). A single `GET /models` check determines both access (`access`, `none`, or `unknown` on transient errors) and the account's model list, cached for 30 minutes in `copilot_answers` (keyed by token/account SHA-256). Transient check errors fall back to the last confirmed access for up to a day rather than revoking access.
- **No AI account:** Under `HARNESS=remote`, sending to the Planner without any usable provider fails before saving with `no-ai-account`, returns the draft to the composer, and links to `/ai-accounts`.

### Credential proxy and usage

`/api/v1/ai/<provider>/…` proxies only allow-listed model routes (blocking non-model endpoints such as Copilot MCP):

| Provider         | Base URL                            | Key variable           | Upstream origin                 | Credential header | Allowed routes                                                                                                                                            |
| ---------------- | ----------------------------------- | ---------------------- | ------------------------------- | ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-copilot` | `<origin>/api/v1/ai/github-copilot` | `COPILOT_GITHUB_TOKEN` | `https://api.githubcopilot.com` | `Authorization`   | `GET /models`, `POST /models/<id>/policy`, `/chat/completions`, `/responses`, `/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/systemone` |
| `openai`         | `<origin>/api/v1/ai/openai/v1`      | `OPENAI_API_KEY`       | `https://api.openai.com`        | `Authorization`   | `GET /v1/models[/<id>]`, `GET`/`POST /v1/responses[/…]`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`                                 |
| `anthropic`      | `<origin>/api/v1/ai/anthropic`      | `ANTHROPIC_API_KEY`    | `https://api.anthropic.com`     | `x-api-key`       | `GET /v1/models[/<id>]`, `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/complete`                                                                 |

Security guarantees on every proxied request:

- **Dual credential binding:** Requires both a live provider placeholder (`chopin_ai_…` in `Authorization: Bearer` or `x-api-key`) and its matching launch secret (`chopin_launch_…` in `x-chopin-launch`, kept outside the agent sandbox by the runner). Placeholders found in dropped headers (`Cookie`, `Referer`, `Forwarded`, etc.) fail with `400 dropped-header`.
- **Fenced cutoff enforcement:** Immediately before dispatching upstream, the proxy rechecks the launch deadline, machine revocation, document archive state (`archive_generation`, bumped whenever a document is archived), credential revision (bumped on every account change), and single-writer database lease (see [Writer lease](self-hosting.md#writer-lease)). Cutoffs take effect immediately in memory; requests already in flight upstream finish normally.
- **Response scrubbing:** Redirects are never followed with credentials. Only allow-listed response headers return (with `Cache-Control: no-store`), undecodable encodings fail closed (`502 upstream-encoding`), and any echoed real credential in headers or streamed body chunks is redacted or aborted (`502 upstream-headers` if a Chopin-added header would contain it).
- **Model catalog proxy:** `GET /api/v1/ai/models.dev/api.json` (`ATOMIC_MODEL_CATALOG_URL=<origin>/api/v1/ai/models.dev`) serves a 10-minute cached copy of `models.dev` (with `ETag`) exclusively to live launches.
- **Usage accounting (`ai_usage`):** Every proxied request records `pending` before dispatch (refusing with `503 unrecorded` if storage fails) and updates once on completion (`ok`, `error`, `unsent`, or `unknown` after crash recovery) with provider token counts, retained for 90 days and summarized per user at `GET /api/ai/usage`.

Proxy refusals return JSON `{ "error": { "type": "chopin_proxy", "code": "<code>", "message": "..." } }`:

| Status | Codes                                                                                                  | Retryable | Meaning                                                                                             |
| ------ | ------------------------------------------------------------------------------------------------------ | --------- | --------------------------------------------------------------------------------------------------- |
| `400`  | `dropped-header`, `dropped-query`, `unreadable-query`                                                  | No        | Placeholder found in a dropped header or catalog query string, or undecodable catalog query params. |
| `401`  | `no-placeholder`, `no-launch`, `unknown-placeholder`, `other-provider`, `other-launch`, `launch-ended` | No        | Missing, mismatched, unknown, or ended launch/placeholder credentials.                              |
| `403`  | `not-connected`, `sign-in-unavailable`, `no-copilot-access`, `sign-in-ended`, `catalog-only`           | No        | Provider disconnected, sign-in invalid, no Copilot seat, or catalog-only launch used for inference. |
| `404`  | `route`, `not-found`                                                                                   | No        | Non-allowlisted provider path or unknown catalog/launch route.                                      |
| `405`  | `method`                                                                                               | No        | Unsupported HTTP method on the catalog (`GET`/`HEAD` only) or launch-status (`GET` only) route.     |
| `409`  | `credential-changed`                                                                                   | Yes       | User changed this provider credential while the request was admitted.                               |
| `410`  | `account-changed`                                                                                      | No        | Catalog launch's provider connection was replaced; request a new one.                               |
| `413`  | `too-large`                                                                                            | No        | Request body exceeded the proxy's size limit.                                                       |
| `499`  | `cancelled`                                                                                            | No        | Client disconnected or shutdown handover cancelled before dispatch.                                 |
| `502`  | `copilot-unavailable`, `renew-unavailable`, `upstream`, `upstream-encoding`, `upstream-headers`        | Transient | Upstream provider/renewal unreachable, undecodable, or unsafe headers.                              |
| `503`  | `restarting`, `busy`, `unrecorded`                                                                     | Yes       | Server restarting, concurrent credential churn, or usage DB write failed.                           |

### Handing launches to runners

`handOut` (`apps/server/src/ai/launches.ts`) creates scoped launches storing only SHA-256 digests in `ai_placeholders`. If a user has no usable provider, `handOut` throws `no-ai-account` and never substitutes the machine owner's personal keys.

- **Planner sessions (`ai-credentials`):** 12-hour launches prepared for the person who caused each turn (whoever's machine runs it; see [Whose account each model call runs on](#whose-account-each-model-call-runs-on)). `start` and `fork` carry the opening turn's launch in `ai`. Before any later turn caused by a different person, Chopin sends that person's launch in an `ai` frame and immediately ends every prior launch for the previous person—including any launch kept in its renewal grace window (`launchStep` in `apps/server/src/ai/payer.ts`)—while same-person turns keep their launch. If the payer has no usable provider, no launch is sent, the turn fails with `no-ai-account` naming the payer (with an AI accounts link), and the client receives an empty `providers` list. A turn whose model (or client default) is not offered by the payer's accounts is refused the same way (`grantsModel` in `apps/server/src/ai/payer.ts`; `offersModel` in `apps/server/src/ai/account-models.ts`, letting the provider decide if the model list is not ready within 2 seconds). A turn nobody caused runs no model. Account changes, 30-minute renewals, and resumes also send updated `ai` frames (same-person renewed launches keep a 2-minute `REPLACED_LAUNCH_GRACE_MS` window; session teardown or document archive ends them immediately). Persisted restart holds record `aiLaunchId` and `aiUserId` so the successor replaces the launch for the same person on resume (holds written by an earlier release name no person, so their launch ends and the next turn gets its payer's). With `account-ids`, each provider includes an opaque `account` digest identifying that connection.
- **Link catalog launches (`ai-catalog`):** 12-hour read-only launches for the account that attached, allowing a freshly attached remote client to list models before opening a session (`403 catalog-only` on any inference call; `410 account-changed` if the user replaces the connection).
- **Builds, investigations, and prototypes:** Paired machines request 5-hour launches for the run's requester (on their own machine or a teammate's) via `POST /api/connector/ai-launch` (renewed automatically for long builds) and end them via `POST /api/connector/ai-launch/end`. `ai-launch` refuses with `409` (`no-ai-account` or `launch-ended` if the document or machine ended), `503` (`unavailable` if accounts keep changing), or `404` (if AI credentials or durable machines are disabled). Runners can probe `GET /api/v1/ai/launch` (`live` | `ended`) to distinguish ended launches from upstream 401s. A run's launch ends with its run; a rebuild's ends as its `report_rebuild` lands, so `chopin` asks once whether it landed (`renew_implementation_build` answers `state: "stopped"`) before treating the end as a failure.
- **Sweep:** Unowned launches (from crashed runners or lost leases) are swept every 5 minutes after a 2-minute grace window.

### Whose account each model call runs on

A model call runs on the AI accounts of the person who caused it—on whoever's machine it runs—and never on another person's. A shared machine running Planners and builds for repository members lends none of its owner's accounts and never lends one member's accounts to another.

| Call                                                                     | Whose AI accounts                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Planner turn a message starts, or its Retry                            | The sender's                                                                                                                                                                                                                                      |
| A turn a Build plan, a comment sent to Chopin or `invoke_planner` starts | Whoever pressed it, sent it or called it                                                                                                                                                                                                          |
| A turn handing saved Decision answers over                               | Whoever saved the first of them; an agent's answer, through `/mcp` or `orchestrate`, its caller's                                                                                                                                                 |
| A reply to a reaction, or Chopin joining in after a message              | The person who reacted, or who wrote the message                                                                                                                                                                                                  |
| A background job (heading, cards, prose, a decision's follow-up)         | Whoever's message, Save or Retry set it off; a follow-up, whoever answered its decision                                                                                                                                                           |
| A turn after a build, an investigation or a spike                        | Whoever started the build, the latest investigation or the spike                                                                                                                                                                                  |
| A review of a plan changed after it was ready, or of build readiness     | Whoever made the edit                                                                                                                                                                                                                             |
| `orchestrate` `open`, `instruct` and `build` in the documents it made    | The person whose request the orchestrating turn carries                                                                                                                                                                                           |
| A build, an investigation or a prototype on a machine                    | Whoever started it (`/api/connector/ai-launch`)                                                                                                                                                                                                   |
| A research turn's evidence and answer                                    | Whoever asked the research turn; its public web search (Copilot's AI research agent), their own GitHub sign-in, and none while they aren't signed in                                                                                              |
| A Planner's own `/mcp` call (`build_plan`, `invoke_planner`, …)          | The person whose turn made it, named by its session's live launch in `x-chopin-launch`; a call no live launch names starts no model or build (`turn-required`)                                                                                    |
| A document's description                                                 | Whoever caused the revision it describes: its editor, its MCP author, whoever answered the Decision it records, or whoever caused the turn that wrote it, kept with the job (`payerId`); nobody, and no description, for a revision nobody caused |
| History's summaries                                                      | Whoever opened History and asked for them first, kept with the job; a summary written is every reader's, and nobody pays to write it again                                                                                                        |
| A research brief                                                         | Nobody asks for one: on a remote Planner whose launches are each person's it runs no model                                                                                                                                                        |
| The decisions classifier (`DECISIONS_MODEL`), the spike judge, dictation | The deployment's own keys (`OPENAI_API_KEY`, `JEV_API_KEY`), never a person's                                                                                                                                                                     |

Key per-person rules:

- **Steering and composer lists:** Only the running turn's own person can steer it in Chat or a thread; anyone else's message waits in line for its own turn on their accounts. Each member's composer lists the models of their own AI accounts (only the machine's owner sees the machine's list), while the document's model choice is shared. If a payer's accounts do not offer the chosen model or level, their turn runs their own default (at its default level) and Chat notes which model ran and why.
- **Clients without per-turn launches:** A machine whose Planner client predates `turn-launches`—or takes no launches and runs its own model setup (such as a Planner bridge started without `ai-credentials`)—serves only its own person's turns. Anyone else's turn is refused in their name, saying the machine needs an update. Such a client never holds a teammate's Planner on a shared machine at all: its attach is refused (`unsupported-version`), so none of that Planner's turns can run on the machine's own setup.
- **Pre-turn checks and refusals:** Before opening a session or consuming room context, Chopin checks that the turn can run (refusing non-owners first on owner-only machines), then picks the turn's model from the payer's list. If that list cannot be read and the document names no model, Chopin tells someone with no AI account to add one (with a link), tells someone whose account check failed that the check could not finish, and asks anyone else to retry shortly.
- **Failed turns and Retries:** A turn that fails before its prompt reaches its model (on a remote Planner, before the client sends any frame of the turn) returns its room messages and thread notes to the next turn. A Retry receives the failed attempt's room context and thread notes first again so nothing is lost or read twice.
- **Background workers and unattributed work:** Descriptions, History summaries, and research name their model from the payer's accounts (using `MODEL` or `HISTORY_MODEL` only when offered; the machine owner's workers use the machine's catalog—which stops counting the moment their accounts change—and omit `model` while unknown so the machine runs its default). Research records the model that ran. Revisions or turns nobody caused run no model—old descriptions stay untouched, unattributed background jobs wait and log once, and Chat reports `"chopin answers on the AI account of whoever asked, and nobody asked for this, so it ran no model."`
- **History panel, logging, and other harnesses:** Opening History with no AI account shows a quiet note explaining that summaries use your AI account and linking to `/ai-accounts` (`version-summaries` returns `unavailable` with reason `no-ai-account`). Server logs record payer switches (`[agent] Planner session … runs its models on the AI accounts of @<login> (<id>), launch …`) and usage rows link to launches without logging credentials. Under `HARNESS=atomic`, turns run on the operator's `HARNESS_AUTH`.
- **Copilot SDK:** Under `HARNESS=copilot-sdk` the same people pay, on their own GitHub Copilot: each turn's session gets the GitHub token of whoever caused it (`Chat.payerToken`), never the Planner owner's, which still reads the repository for tools. A person not signed in here gets no model run and is asked to sign in again. Each member's composer lists their own Copilot models, and each turn names its model from that list, reading it once: if the list can't be read just then, the turn runs on their own token and Copilot falls back to its default rather than refusing them. Background workers do the same and wait while their person is signed out. History asks Copilot whether the viewer can use it at most once per token every 30 minutes (`heldCopilotRefusals`).

## Permission checks

Before every Chopin host tool or repository GitHub MCP tool runs, Chopin rechecks instance admission, owner session validity, ownership generation, credential revision/expiry, repository push/admin access, and GitHub App installation access. Refusals happen before execution and appear explicitly in Chat.

These checks do **not** mediate the `atomic` Planner's own Atomic tools, operator extensions, or operator-configured MCP servers; those act with the server process's own authority.

Under `copilot-sdk` and `atomic`, sessions are bound to one credential revision and abort cleanly before an 8-hour token refresh so the next turn opens fresh. Under `remote`, routine credential renewals rebind live sessions seamlessly.

## Files in Chat

Messages can attach images (PNG, JPEG, WebP, GIF) and plain UTF-8 text files (never HTML or SVG), validated strictly by file bytes rather than filename or declared MIME type.

- **Upload and limits:** `POST /api/channels/:channelId/attachments` requires write access and matching origin. Defaults: `CHAT_ATTACHMENT_MAX_BYTES=1 MiB`, `CHAT_ATTACHMENT_MAX_COUNT=5`, `CHAT_ATTACHMENT_MAX_TOTAL_BYTES=4 MiB` (capped at 1 MiB total under `HARNESS=remote`). Unsent uploads belong only to the uploader (`DELETE` removes them) and expire after 1 day.
- **Serving (`GET /api/channels/:channelId/attachments/:id`):** Requires read access to the document (and a sent message). Serves images inline and text files as downloads with `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none'; sandbox`.
- **Passing to the Planner:** Text files always reach the Planner. Images are sent only when the active model's catalog entry lists `image` in `inputTypes`; otherwise sending an image to the Planner is refused (it can still be posted to the room). See [Images and files in a turn](agent-connection.md#images-and-files-in-a-turn).

## Dictating a message

The composer's **Dictate** button (`Alt+Shift+M` / `⌥⇧M`) records audio only while active and stops automatically on second press, Escape, send, tab hide, or navigation.

- **Server transcription (`TRANSCRIPTION_MODEL` set, e.g. `openai/gpt-transcribe`):** Streams recorded audio (up to `TRANSCRIPTION_MAX_BYTES`, default 5 MiB) to `POST /api/channels/:channelId/transcriptions` and writes `{ "delta" }` / `{ "text" }` chunks directly into the draft at the user's caret.
- **On-device fallback (`TRANSCRIPTION_MODEL=off`):** Uses the browser's `SpeechRecognition` API only when the browser confirms local on-device processing (`processLocally`), hiding the button otherwise so audio is never silently sent to a third-party speech service.

## Chat context

- **Backscroll and bootstrap:** New turns receive immediate backscroll since the last turn (up to 40 entries / 8,000 characters; one oversized message is never split). Recreated Copilot sessions bootstrap from up to 100 entries / 50,000 characters. Participant GitHub handles are always preserved.
- **Document reads and `current_plan`:** The Planner reads documents through `read_plan` (including `document`, canonical `url`, `earlier urls`, and `revision`). Answered `ask` and `open_decisions` calls include an optional `current_plan` snapshot (within a 50 ms budget; omitting `source`/`blocks` above 8,000 bytes with `source_omitted`).
- **Typed mentions (`#` and `@`):** `#` references same-repo documents, document headings (`anchor`), Decisions (`decisionId`), repository files (`path`), and research cards (`workspaceId`), served via `GET /api/channels/:channelId/mentions`. `@` lists readable repository collaborators via `GET /api/channels/:channelId/people`. All references are validated server-side when sent and passed as typed metadata rather than executable URLs.

### Reading a large document

To prevent agent harnesses from truncating large tool outputs (for example Atomic's 20 KiB MCP limit), `read_plan`, `read_child`, `orchestrate read`, and MCP `read_document` format model-facing output (`withModelOutput`) as verbatim paginated Markdown capped at **16,000 UTF-8 bytes** (`READ_BYTES`):

```text
document: <id>
url: /documents/<owner>/<repository>/<slug>
revision: 7
size: 168421 characters, 5566 lines, 2214 blocks
lines: 1-120 of 5566
next: read_plan {"offset":121}
...
Outline (line, heading):
L1 # Quarterly field notes
...
Blocks starting on lines 1-120 (index type lines digest):
0 heading L1-1 sha256:...

--- source lines 1-120 of 5566 ---
# Quarterly field notes
...
```

- Documents fitting within 16,000 bytes return whole (`lines: all N`). Larger documents return a heading outline (up to 2,500 bytes), trimmed decision/comment/brief lists, block digests, and the first slice with an exact `next:` call.
- Supports 1-based `offset`, `limit` (clamped to the byte budget), and 1-based Unicode code-point `column` for very long single lines. Following `next:` yields every character verbatim with zero gaps or overlap.

## Messages while the Planner works

People can keep sending messages to the Planner while a turn is running:

1. **Idle Planner:** Starts a turn immediately.
2. **Active steerable turn (nothing queued):** Under `atomic` or a `remote` client with `steer-turn`, the message delivers into the running turn before its next model step as `@handle: text`. On a remote Planner running each person's turns on their own accounts, only the turn's own person can steer it (`ownTurn` in `apps/server/src/chat/service.ts`); anyone else's message waits in line. If steering races with turn end, the message falls back into the queue; if delivery was unconfirmed, Chat marks _"chopin may not have read this."_ with **Send again** (never double-delivering).
3. **Queued in line:** Under `copilot-sdk`, non-steerable remote clients, finishing turns, or when messages already wait, the message enters a durable queue (`chat_queue`, up to 50 messages; further messages return `queue-full`).

**Queue priority and persistence:**

- Human messages run first (FIFO), ahead of `orchestrate instruct` messages, ahead of background jobs and server-authored turns. Active background jobs yield to waiting human messages (up to 3 times per job).
- Queued messages survive server restarts and Chat closes. Senders can **Edit** or **Remove from queue** until their turn starts. Write access is rechecked before starting each queued turn (archiving or losing write access drops the message with a Chat explanation; transient GitHub errors hold only that sender's messages).
- Comment notes to Chopin, `invoke_planner` with `as: "system"`, and Build task drafts require a free turn and return `planner-busy` while a turn runs or messages wait.
- Offline/unattached or `no-ai-account` refusals save nothing and return the draft (with references and files) to the composer.

Legacy `planner_deferred_turns` rows from older releases are retired automatically at startup (see [Storage](storage.md#a-live-database-from-an-earlier-release)).

## When the model's provider asks to wait

A Planner turn has someone waiting for it, so it never waits on a model provider for more than Atomic's 60 seconds.

When the provider asks for a longer wait (a `429` or `503` with `Retry-After`), the turn fails at once, and its failure banner says:

- why it failed, in Chopin's words: for example, "The AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna).";
- when to try again, on the reader's own clock ("Try again at 3:45 PM"). It comes from the failure's `retryAt`.

**Retry** stays off until then, in Chat and in a thread, and the server refuses `chat:retry` until then too.

A reply that fails in any other way is told the same way. The provider's own words can echo a key or other credentials, so Chat never shows or keeps them. The banner, the transcript's line and the stored entry carry only a reason from the same fixed set builds use, and so do a background job's failure and the Decision card that shows it ("Couldn't write this up. …") (see [Implementation lifecycle](implementation-lifecycle.md#when-a-model-provider-asks-to-wait)). Under `HARNESS=atomic`, the reason also gives the provider's HTTP status and the Planner's own provider and model. The words stay in the server's own log, with the credentials it recognizes masked.

A Planner on a person's machine (`HARNESS=remote`) can't say when a wait ends. Its client sends Chopin only the words of a failure. So its banner gives a reason from those words, with no status, model or reset time, and **Retry** is offered at once. If the provider's wait hasn't ended, that Retry fails again the same way.

Builds, investigations and prototypes wait longer (see [Implementation lifecycle](implementation-lifecycle.md#when-a-model-provider-asks-to-wait)).

## Session lifecycle

Harness sessions are disposable unless they hold an open question or an unacknowledged answer:

- **Credential renewal:** Rebindable harnesses (`remote`) adopt renewed GitHub tokens without interrupting turns or retained sessions. Logout, permanent revocation, or Planner reset ends the session.
- **Stop Planner:** Stops a running turn (or, when idle, withdraws open questions on a retained session). Any `edit_plan` / `edit_child` write already in progress gets up to 5 seconds (`EDIT_SETTLE_MS`) to finish cleanly; calls started after Stop are rejected, and unfinished calls show their exact cutoff state in Chat.
- **Atomic session isolation:** Chopin stops unsolicited self-started Atomic turns and stores transcript history in PostgreSQL rather than Atomic's local session store (though invalid `ATOMIC_STORAGE` env vars still fail session creation).
- **`AGENT=off`:** Disables Planner turns and background jobs (avoiding Copilot CLI startup) while leaving `/mcp` enabled.

## Creating documents

When a request spans multiple workstreams, the Planner can create separate top-level documents in the same repository via `create_document` (`idempotencyKey`, `title`, `brief`, `document`, optional `instruction`):

- **Authorization:** Allowed only on turns initiated by a human (a Chat message, thread reply, `invoke_planner` message, or a browser Decision Save within 1 hour). Chopin rechecks that person's live browser write access—never authorizing creation with the Planner owner's token, a background job, or an agent-submitted Decision answer.
- **Behavior:** Inherits the creating document's base commit and model/thinking-level choice, records `createdFrom` (migration 054), announces a link in Chat, and posts any optional `instruction` to the new document's Chat as the creator. Retries with the same `idempotencyKey` are idempotent.

### Working with created documents

`orchestrate` (`apps/server/src/agent/orchestrate.ts`) lets a Planner or `/mcp` caller manage direct, unarchived, same-repository top-level documents created from the current document (`createdFrom`, up to 200 documents; `open` up to 20 per call):

- **`open`**, **`list`**, **`read`** (paged like `read_plan`), **`decisions`**, **`answer`**, **`instruct`** (interrupts non-human turns, queues behind human turns/earlier instructions), **`build`** (uses the shared `build_plan` path), and **`index`** (maintains `## Documents created from this one`).
- Paired-machine Planner MCP tokens can reach their document, direct children, and direct same-repo `createdFrom` documents (non-transitive, cannot call `open` / `create_document`); run tokens reach only their own document.

See [Orchestrating created documents with `orchestrate`](local-agent-mcp.md#orchestrating-created-documents-with-orchestrate) for complete parameters and refusal codes.

## Background jobs

Background jobs are durable PostgreSQL requests running in fresh, isolated model sessions—never inside the Planner's live Chat session. Public web search (`research-evidence@1`) sees only the exact submitted brief with zero document context; private workers (`research-answer@1`, `document-summary@1`, `version-summary@1`, `research-brief@1`) have zero web or repository tools. Jobs with `credential: "active-planner"` use the channel's existing owner without claiming ownership. See [Background jobs and workers](background-jobs.md).

## Diagrams, wireframes, and layouts

Documents support three visual fence languages alongside Markdown tables, uploaded images, and two-column layouts:

- **`seecode`**: JSON specifications for SeeCode diagrams and charts.
- **`mermaid`**: Mermaid diagrams and charts (`pie`, `xychart-beta`, etc.).
- **`wireframe`**: Indented outlines for low-fidelity UI mockups (`lines`, `image`, `grid`, `w=`, `flush`).

`edit_plan` and MCP `update_document` reject edits that introduce invalid `seecode` or `wireframe` fences while preserving pre-existing malformed fences untouched during unrelated edits.

### Two-column layouts (`<Columns>`)

Authors (via `/columns`) and the Planner can arrange ordinary Markdown blocks and images side by side in a borderless two-column section (`packages/dialect/src/dialect.ts`). A top-level `<Columns>` block must contain exactly two `<Column>` children, each with a unique ULID `id`. Columns hold standard Markdown blocks (a paragraph directly beneath an image gets compact caption styling) and cannot nest layouts, other block components (`Tabs`, `Callout`), or record-owned components (`Decision`, `Questionnaire`, `Research`, `Investigation`, `Experiment`):

```mdx
<Columns id="01K0N4W3B7P27CBAEC7A8C8WEA">
<Column id="01K0N4W3B7P27CBAEC7A8C8WEB">

![Document outline](https://example.com/outline.png)

Caption or prose in the left column.

</Column>
<Column id="01K0N4W3B7P27CBAEC7A8C8WEC">

![Spatial layout](https://example.com/layout.png)

Caption or prose in the right column.

</Column>
</Columns>
```

## Implementation graph status

The Planner drafts and updates task graphs with `read_implementation_graph` and `edit_implementation_graph`, and marks plan readiness with `set_plan_state` (`draft` or `ready`; see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)). Only a person (via **Build plan** in the header) or a write-authorized `/mcp` caller approves and starts builds; child documents do not expose implementation builds.

Remote Planner backends that commit specification or proof files in their worktree record them via MCP `record_plan_source` so builds check out that exact commit (see [Plan sources](agent-connection.md#plan-sources)).

## Main implementation points

- Harness selection and adapters: `apps/server/src/harness/` (`harnesses.ts`, `agents.ts`, `session.ts`, `github-tools.ts`, `copilot-sdk/adapter.ts`, `atomic/adapter.ts`, `remote/`)
- Planner tools and prompts: `apps/server/src/agent/` (`planner.ts`, `tools.ts`, `repository.ts`, `new-documents.ts`, `orchestrate.ts`)
- AI credentials and proxy: `apps/server/src/ai/` (`credentials.ts`, `launches.ts`, `proxy.ts`, `copilot.ts`, `subscriptions.ts`, `account-models.ts`)
- Chat, auth, and jobs: `apps/server/src/chat/service.ts`, `apps/server/src/auth/session.ts`, `apps/server/src/jobs/`
