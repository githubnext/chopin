# Agent connection

Wire reference for engineers building or maintaining a remote Planner backend connecting to Chopin under `HARNESS=remote` (`/api/v1/agent`, subprotocol `chopin.agent.v1`). The remote client runs the AI model while Chopin owns the document, Decisions, permissions, and host tools.

1. **Connect & handshake:** Open WebSocket to `/api/v1/agent` with `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer <token>`, and optional `Chopin-Agent-Features`. Send `attach` and wait for `attached`.
2. **Advertise capabilities:** Send `capabilities` (optionally after `ai-catalog` when using Chopin AI accounts).
3. **Run sessions and turns:** Handle `start`/`fork`, `turn`, `steer`, `abort`, streaming `part` frames, `host-tool-call`, `input-request`, and `turn-end`.
4. **Survive drops and deploys:** Use `resumable-sessions`, `restart-notice`, and `turn-handover` with `resume`.

For server behavior see [Hosted agent](hosted-agent.md#remote-planner); for operator settings see [Self-hosting](self-hosting.md#the-remote-planner). `@chopin/agent-link` (`packages/agent-link`) provides authoritative schemas and a zero-dependency client (`@chopin/agent-link/client`).

## Endpoint, auth, features, and pings

Connect to `wss://<origin>/api/v1/agent` (`ws:` on loopback dev only; returns `404` unless `AGENT=on` and `HARNESS=remote`).

- **Upgrade headers:** `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer <token>` (GitHub bearer token or pool runner's 15-min `chopin_p_` credential), optional `Chopin-Agent-Features`. Omit `Origin` or match the server's exact origin.
- **Pre-upgrade HTTP statuses:** `404` (not remote/agent off), `426` (missing `chopin.agent.v1`), `403` (foreign `Origin` or denied admission), `401` (invalid/revoked token), `503` (transient GitHub error).
- **Versions:** Wire version is `chopin.agent.v1` (`version: 1` in `attach`). Breaking changes will use `chopin.agent.v2`.
- **Pings:** Server sends WebSocket ping every 15 s (`AGENT_CONNECTION_PING_MS`); any client frame proves liveness. No frame for 120 s (`AGENT_CONNECTION_TIMEOUT_MS`) closes `1001`; absolute silence cap 15 min (`AGENT_CONNECTION_MAX_SILENCE_MS`).

### Features (`Chopin-Agent-Features`)

Unknown names are ignored; `attached.features` lists negotiated ones (omitted if header absent):

| Feature                    | Enables                                                                                                 |
| -------------------------- | ------------------------------------------------------------------------------------------------------- |
| `decision-option-previews` | Option `preview` Markdown and `upload_plan_image` host tool.                                            |
| `resumable-sessions`       | [Resuming](#resuming-after-a-dropped-link) sessions and open Decisions after unexpected drops.          |
| `restart-notice`           | [`restarting`](#when-the-server-is-restarting) frame before `1012` restart close.                       |
| `capability-catalog`       | [`capabilities`](#capability-catalog) report (models, levels, commands) and per-turn choices.           |
| `attachments`              | Structured [`attachments`](#images-and-files-in-a-turn) on `turn`.                                      |
| `session-forks`            | `fork` frame branching Chat threads from an existing session/turn.                                      |
| `steer-turn`               | `steer` frame for mid-turn messages from the turn's payer.                                              |
| `retry-turn`               | `message` and `retry: true` on `turn` for clean retries.                                                |
| `session-choice`           | With `capability-catalog`: `model` and `thinkingLevel` on `start`/`fork`.                               |
| `ai-credentials`           | Per-session [AI launches](#models-through-chopin) on `start`, `fork`, and `ai`.                         |
| `ai-catalog`               | With `ai-credentials`: read-only `ai-catalog` launch on attach.                                         |
| `catalog-launches`         | With `ai-catalog`: `catalogLaunch` IDs correlating catalog grants and `capabilities`.                   |
| `account-ids`              | With `ai-credentials`: opaque per-connection `account` IDs on grants.                                   |
| `turn-handover`            | With `resumable-sessions`: `seq`-numbered frames and [live turn handover](#a-turn-across-a-restart).    |
| `turn-launches`            | With `ai-credentials`: per-turn `payer` launches for each turn's own person (required on pool runners). |
| `portable-idle`            | [`flushed`](#moving-an-idle-planner) after each turn so saved idle Planners can move between pool VMs.  |

## Frames and handshake

Every frame is single UTF-8 JSON ≤ **2 MiB** (`1008`/`1009` on binary, unknown fields, or oversize; extra keys inside `capabilities.catalog` are ignored). Limits: IDs/names 1–128 chars; short fields ≤128; notes/messages/labels ≤4,000; prompt/delta/input ≤2 MiB.

First client frame must be `attach`; wait for `attached` or `refused`:

```text
→ { "type": "attach", "version": 1, "document": "<id or URL>", "checkout?": { "origin?": "", "branch?": "", "head?": "" } }
← { "type": "attached", "version": 1, "document": { "id": "", "title": "", "repository": "owner/name", "url?": "" }, "features?": [], "payer?": "" }
← { "type": "refused", "code": "<code>", "message": "", "retry?": true }
```

Attaching requires write access and live Chopin sign-in (permissions recheck before each `start`/`turn` and every 5 min). One client holds a document at a time (`planner-attached` `4409` otherwise, except same-account `resumable-sessions` takeover via `resume`). Clean `detach` holds ownership for `PLANNER_ATTACH_GRACE_MS` (2 min); unexpected drops with open questions hold indefinitely. While unattached, `@chopin` and `invoke_planner` wait up to 30 s if a pool runner is starting, then fail `planner-not-attached` without queueing (inside a deploy handover window, requests wait for `resume`).

## Server to client & client to server

**Server frames:**

```text
{ "type": "start", "session": "", "mode": "planner" | "isolated", "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "fork", "session": "", "mode": "planner", "from": { "session": "", "turn?": "" }, "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "ai", "session": "", "ai": { "launch?": "", "expiresAt?": 0, "payer?": "", "providers": [], "withheld": [] } }
{ "type": "ai-catalog", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] }, "catalogLaunch?": "" }
{ "type": "turn", "session": "", "turn": "", "prompt": "", "instructions?": "", "model?": "", "thinkingLevel?": "", "attachments?": [], "message?": "", "retry?": true, "tools": [], "responseFormat?": {} }
{ "type": "abort", "session": "", "turn": "" }
{ "type": "turn-handover", "session": "", "turn": "", "after": 0, "withinMs": 0 }
{ "type": "steer", "request": "", "session": "", "turn": "", "prompt": "" }
{ "type": "host-tool-result", "session": "", "turn": "", "toolCallId": "", "output": json, "isError?": true }
{ "type": "input-result", "request": "", "status": "answered" | "cancelled" | "expired" | "failed", "value?": json, "message?": "" }
{ "type": "destroy", "session": "" }
{ "type": "restarting", "reconnectWithinMs": 0 }
{ "type": "error", "code": "malformed-message" | "protocol" | "message-too-large", "message": "" }
```

**Client frames:**

```text
{ "type": "started", "session": "" }
{ "type": "start-failed", "session": "", "message": "", "code?": "session-held" }
{ "type": "tools", "session": "", "turn": "", "names": [], "seq?": 1 }
{ "type": "part", "session": "", "turn": "", "part": {}, "seq?": 2 }
{ "type": "host-tool-call", "session": "", "turn": "", "toolCallId": "", "toolName": "", "input": "{}", "seq?": 3 }
{ "type": "turn-end", "session": "", "turn": "", "status": "finished" | "failed" | "aborted", "message?": "", "seq?": 4 }
{ "type": "input-request", "request": "", "session": "", "block?": { "index": 0, "digest": "sha256:<64 hex>" }, "input": {} }
{ "type": "input-cancel", "request": "" }
{ "type": "input-received", "request": "" }
{ "type": "control-result", "request": "", "ok": true, "message?": "" }
{ "type": "capabilities", "catalog": {}, "catalogLaunch?": "" }
{ "type": "ai-catalog" }
{ "type": "resume", "sessions": [{ "session": "", "requests": [""] }], "turns?": [{ "session": "", "turn": "" }] }
{ "type": "detach" }
{ "type": "flushed", "session": "", "turn": "", "flushed": true, "snapshot?": "" | null }
{ "type": "flushed", "session": "", "turn": "", "flushed": false, "omitted?": [{ "reason": "", "path?": "", "bytes?": 0, "commits?": 0 }] }
```

- **`start` / `fork`:** Answer `started` or `start-failed` within 10 s (30 s with `portable-idle`, which restores saved snapshots first). `code: "session-held"` (with `portable-idle`) retries up to 3× every 30 s while another VM releases its Atomic session lock. `isolated` sessions allow zero client tools and zero questions.
- **`turn`, `abort`, `steer`:** Chopin counts a turn received once the client sends any frame of it. Answer `abort` with `turn-end` within 10 s and fail pending host calls locally. Answer `steer` with `control-result` within 10 s (at-most-once delivery; only the turn's payer can steer).
- **`seq` (`turn-handover`):** Strictly increasing integers starting at `1` per turn on `tools`, `part`, `host-tool-call`, and `turn-end`.
- **Legacy workflow fields:** `runs`, `run-stage-deltas`, and `workflowRunId`/`workflowStageId`/`rootRunId` are rejected as `malformed-message`.

### Moving an idle Planner

With `portable-idle`, the client sends `flushed` after each turn's `turn-end` (including `isolated` background job turns; a later `flushed` for the same turn replaces an earlier one):

- **`flushed: true`:** Worktree snapshot (`snapshot`, or `null` before any) is committed to the repository session store and the Atomic session is closed.
- **`flushed: false`:** Latest capture omitted items (`omitted`, max 32 entries with short reason, relative `path`, `bytes`, or `commits`).

A Planner idle (no running turn, no open question) for 5 minutes yields its VM room when its latest Planner turn and all background job turns are `flushed: true` (Chopin closes the link with `access-revoked`, ends credentials/tokens, and sends `yielded` on the connector poll). Clients without `portable-idle` yield only after 4 hours idle to work no other VM can take, warning Chat that unsaved files were dropped.

### Capability catalog

With `capability-catalog`, send `capabilities` after `attached`/`resume` and on changes (`{ "catalog": {} }` clears it):

```text
{ "type": "capabilities", "catalog": {
    "models?": { "available": [{ "id": "", "name": "", "provider?": { "id": "", "name?": "" }, "description?": "", "thinkingLevels?": [""], "inputTypes?": [""] }], "default?": { "id": "", "thinkingLevel?": "" } },
    "commands?": [{ "name": "", "description?": "", "kind": "" }]
}, "catalogLaunch?": "" }
```

Strings pass verbatim. Include `"image"` in `inputTypes` for vision models. Initial turns wait up to 10 s for the first report.

### Images and files in a turn

With `attachments`, turns carry `PNG`/`JPEG`/`WebP`/`GIF` images (only for models listing `"image"`) and UTF-8 text files (`mediaType: "text/plain"`), up to 20 files / **1 MiB** total raw bytes (`name` is an untrusted display label, ≤255 chars). Clients without `attachments` get text inline and a note for omitted images.

With `retry-turn`, failed turns carry `"message": "<entryId>"` and Retries add `"retry": true`; discard failed-turn memory for that `message` ID before running the retry.

### Models through Chopin

With `ai-credentials` + `turn-launches` (required on pool runners), Chopin sends 12-hour per-payer grants on `start`/`fork`/`ai` (see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)):

- Call each provider's `baseUrl` with `placeholder` in its auth header and `launch` in `x-chopin-launch` (never exposed to sandboxed tools).
- Per session, apply every earlier `start`/`fork`/`ai` before running `turn`; stop any lingering work if `payer` changes or `providers` empties. Same-payer renewals keep a 2-minute grace window.
- Honor explicit `turn.model` verbatim; attach `x-chopin-launch` to every `/mcp` call during a session (`turn-required` otherwise).
- Probe `GET /api/v1/ai/launch` (`live` | `ended`) to distinguish ended launches from upstream 401s ([Credential proxy and usage](hosted-agent.md#credential-proxy-and-usage)).

#### When the person's accounts change

With `ai-catalog`, send `{ "type": "ai-catalog" }` after `attached`/`resumed` for a read-only 12-hour catalog launch (`403 catalog-only` on inference, `410 account-changed` after provider swap). Any account change invalidates prior catalogs until the client echoes the new `catalogLaunch` (`catalog-launches`) in `capabilities`. With `account-ids`, matching `(provider, account)` sets may publish a cached list immediately under the new `catalogLaunch` while refreshing.

### Stream parts, errors, tool images, and large reads

- **`part.part`:** Standard AI SDK `HarnessV1StreamPart` (`stream-start`, `text-*`, `reasoning-*`, `tool-input-*`, `tool-call`, `tool-result`, `finish-step`, `finish`, `error`). Client `tool-call`/`tool-result` require declared client tools (`"providerExecuted": true`).
- **Structured errors:** Failed client `tool-result` (`isError: true`) may use `{ "error": { "code", "kind?", "message" } }` (tokens/URLs are masked by Chopin; never include raw secrets).
- **Tool images:** Successful client `tool-result` may return `content` image blocks (`PNG`/`JPEG`/`WebP`/`GIF`/`AVIF`/`BMP`/`ICO`, never SVG/HTML); `@chopin/agent-link/client` downscales images to stay under the 2 MiB frame cap.
- **Large document reads:** `read_plan`, `read_child`, and `orchestrate read` return paginated Markdown capped at 16,000 bytes ([Reading a large document](hosted-agent.md#reading-a-large-document)).

## Questions

`input-request` (`questionnaire`, `confirm`, `select`, `input`, `editor`; max 16 open per link, 1–16 questions, ≤32 options, `preview` ≤16,000 chars, optional `block: { index, digest }`) opens shared Decision cards with no timeout. With `decision-option-previews`, options render Markdown `preview` blocks (including document images `![alt](/images/<sha256>.<ext>)` uploaded via `upload_plan_image`, ≤16 MiB resized under 1 MiB, alt ≤200 chars). With `resumable-sessions`, acknowledge every `input-result` (`answered`/`cancelled`/`expired`/`failed`) with `input-received`.

## Closing, resumes, and handover

| Close                                      | Preceded by                              | Meaning                                                                                 |
| ------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `1000` / `1001`                            | `detach` / —                             | Clean detach / ping timeout                                                             |
| `1008` / `1009`                            | `error`                                  | Malformed/protocol violation / >2 MiB frame                                             |
| `1011` / `1012`                            | `refused` (`unavailable`) / `restarting` | Transient error / server restarting                                                     |
| `4401` / `4403` / `4404` / `4409` / `4426` | `refused`                                | Auth / forbidden or revoked / missing or archived / already attached / version mismatch |

### Resuming after a dropped link

With `resumable-sessions`, reconnect with the same account, send `attach`, then send `resume` as the **first message** after `attached` listing held `sessions` and pending `requests`. The server replies `resumed` and replays unacknowledged `input-result`s (destroy sessions absent from `resumed`).

#### When the server is restarting

With `restart-notice`, the server sends `restarting` (`reconnectWithinMs`) before `1012`. Reconnect immediately and retry `resume` every 250 ms on `retry: true` until `reconnectWithinMs` elapses. Active holds survive graceful restarts in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (10 s); pool `chopin_p_` credentials re-authenticate immediately.

### A turn across a restart

With `turn-handover` + `resumable-sessions`: the old server finishes in-flight write tools, sends `turn-handover` (`after`, `withinMs`), and saves state; the client keeps the turn running across `1012`, queues frames with `seq > after`, and lists the turn in `resume.turns`; the new server replies `resumed` with `{ session, turn, after }`, replays write results, and resumes streaming.

## Planner backend commands

Pool VMs start `--planner-command "<cmd>"` (split by POSIX quoting without shell expansion) per document and supply a 15-minute `chopin_p_` credential minted via `POST /api/connector/planner` (requiring requester live sign-in plus `ai-credentials` and `turn-launches`; see [Guest launches](github-app-identity.md#guest-launches)).

The connector renews the credential 5 minutes before it expires, naming the document by its id, as the launch did. chopin 0.0.68 and earlier name it by its address instead; Chopin takes an address only for a document whose Planner it told that machine to run, so one Chopin took from the machine, or runs elsewhere, isn't found. A refused renewal stops the Planner, and the connector's log says what Chopin refused it with.

Each Planner launch receives operator `--env` values plus:

| Variable                                             | Value                                                                                                   |
| ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `CHOPIN_URL` / `CHOPIN_DOCUMENT`                     | Server origin and assigned document locator.                                                            |
| `CHOPIN_PLANNER_TOKEN` / `CHOPIN_PLANNER_TOKEN_FILE` | Initial 15-min `chopin_p_` token and mode-`0600` file refreshed 5 min early (re-read before reconnect). |
| `CHOPIN_CHECKOUT` / `CHOPIN_WORKTREE`                | Read-only clone source and writable persistent clone inside the sandbox.                                |
| `CHOPIN_GITHUB_TOKEN` / `_EXPIRES_AT` / `_FILE`      | 1-hour GitHub App token and mode-`0600` file refreshed 25 min early.                                    |
| `CHOPIN_MCP_TOKEN_FILE`                              | Mode-`0600` scoped `/mcp` token renewed with the Planner credential.                                    |

The backend connects to `/api/v1/agent` (`CHOPIN_AI=chopin` → advertise `ai-credentials` + `turn-launches`), works inside `CHOPIN_WORKTREE`, closes sessions cleanly on final `refused`, and keeps nothing critical solely in memory (stopping gives no signal on Linux and 5 s on Windows). On archive or delete, `chopin` runs `--planner-command` once for up to 2 min with `CHOPIN_FORGOTTEN_DOCUMENT=<id>` and no credentials so external state can clean up.

### When a Planner moves to another machine

When an idle Planner yields ([Moving an idle Planner](#moving-an-idle-planner)), Chopin closes its link (`access-revoked`), gives the backend up to 30 s to close sessions, removes its workspace/tokens/state (marking `leaving` until gone), and starts the next turn on another pool VM from its Atomic sessions and [worktree snapshots](https://docs.bastani.ai/worktree-snapshots) in the repository database.

**What a move does not carry:** Git stashes, reflog, staged-vs-unstaged distinctions, other local branches, git-ignored files/build outputs, files >5 MiB, Atomic-denied secret files (`.env*`, keys), untracked nested repos, submodule changes (commit and push submodules before going idle), `/tmp`, non-Atomic agent sessions, and in-memory thread fork history.

### Plan sources

Backends committing spec or proof files in `CHOPIN_WORKTREE` push the branch and call MCP `record_plan_source` (`id`, `revision`, `branch`, 40-char `commit` SHA) using `CHOPIN_MCP_TOKEN_FILE`. Chopin verifies the commit on GitHub, keeps the newest 20 revisions, and starts builds at or after `revision` from that commit. Mark readiness with `set_plan_state` ([Marking the plan draft or ready](local-agent-mcp.md#marking-the-plan-draft-or-ready-with-set_plan_state)).
