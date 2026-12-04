# Agent connection

This wire reference is for engineers building a remote Planner client or backend that connects to Chopin under `HARNESS=remote`. When enabled, an external client connects over WebSocket at `/api/v1/agent` and runs the AI model, while Chopin owns the document, Decisions, permissions, and server-side tools.

**Lifecycle at a glance:**

1. **Connect & handshake:** Open a WebSocket to `/api/v1/agent` with subprotocol `chopin.agent.v1`, a GitHub bearer token (or a paired machine's `chopin_p_` Planner credential), and optional `Chopin-Agent-Features`. Send `attach` naming the document and wait for `attached`.
2. **Advertise capabilities:** Send `capabilities` listing models, reasoning levels, and slash commands (optionally requesting `ai-catalog` grants first if using Chopin's AI accounts).
3. **Run sessions and turns:** Chopin sends `start` (or `fork` for threads) followed by `turn` (and `steer` for mid-turn messages). The client streams `part` frames back, calls Chopin tools via `host-tool-call`, opens Decision cards via `input-request`, and ends each turn with `turn-end`.
4. **Survive drops and restarts:** Clients negotiating `resumable-sessions`, `restart-notice`, and `turn-handover` reconnect with `resume` so sessions, open Decisions, and in-flight turns survive network drops and server deploys.

For server behavior see [Hosted agent](hosted-agent.md#remote-planner); for operator settings see [Self-hosting](self-hosting.md#the-remote-planner). `@chopin/agent-link` (`packages/agent-link`) provides the authoritative schemas and a zero-dependency client (`@chopin/agent-link/client`) tested in Bun and Node.js.

## Endpoint and authentication

Connect to `wss://<chopin origin>/api/v1/agent` (`ws:` on loopback dev servers only). The route returns `404` unless `AGENT=on` and `HARNESS=remote`.

Required upgrade headers:

- `Sec-WebSocket-Protocol`: must offer `chopin.agent.v1` (server replies `chopin.agent.v1`).
- `Authorization: Bearer <token>`: either a GitHub bearer token (as used by `/mcp`) or a paired machine's Planner credential (`chopin_p_` + 43 base64url chars, scoped to one document and acting as the machine owner).
- Optional `Chopin-Agent-Features`: comma-separated optional [features](#features).
- Do not send a foreign `Origin` header (omit it, or match the server's exact origin).

HTTP refusal statuses checked before upgrade:

| Status | Meaning                                                                                                 |
| ------ | ------------------------------------------------------------------------------------------------------- |
| 404    | Server is not running `HARNESS=remote` with `AGENT=on`.                                                 |
| 426    | Missing `chopin.agent.v1` subprotocol (body: `{ "code": "subprotocol-required", "supported": [...] }`). |
| 403    | Foreign `Origin`, or account failed instance admission.                                                 |
| 401    | Missing/invalid bearer, rejected GitHub token, expired/unknown Planner credential, or revoked machine.  |
| 503    | GitHub unavailable or rate-limiting; retry later.                                                       |

### Versions

The subprotocol name is the wire version (`chopin.agent.v1`, matching `version: 1` in `attach`). Breaking changes will introduce `chopin.agent.v2`.

### Features

Request additive capabilities via `Chopin-Agent-Features`. Unknown names are ignored; when the header is present, `attached.features` lists the negotiated subset (omitted if the header was absent).

| Feature                    | What it enables                                                                                                                                         |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decision-option-previews` | Framed Markdown option [`preview`](#option-previews) and the `upload_plan_image` host tool.                                                             |
| `resumable-sessions`       | [Resuming](#resuming-after-a-dropped-link) sessions and open Decisions after an unexpected drop.                                                        |
| `restart-notice`           | [`restarting`](#when-the-server-is-restarting) frame before a `1012` server restart close.                                                              |
| `capability-catalog`       | Client [`capabilities`](#capability-catalog) report (models, levels, commands) and per-turn choices.                                                    |
| `attachments`              | Structured [`attachments`](#images-and-files-in-a-turn) on `turn` for Chat images and text files.                                                       |
| `session-forks`            | [`fork`](#server-to-client) frame to branch Chat thread sessions from an existing session/turn.                                                         |
| `steer-turn`               | [`steer`](#server-to-client) frame for mid-turn messages from the turn's own person.                                                                    |
| `retry-turn`               | `message` and `retry: true` on `turn` for [clean retries](#retrying-a-failed-turn).                                                                     |
| `session-choice`           | With `capability-catalog`, `model` and `thinkingLevel` on `start` and `fork`.                                                                           |
| `ai-credentials`           | Per-session [AI launches](#models-through-chopin) on `start`, `fork`, and `ai` frames.                                                                  |
| `ai-catalog`               | With `ai-credentials`, read-only [`ai-catalog`](#listing-models-before-a-session) launch on attach.                                                     |
| `catalog-launches`         | With `ai-catalog`, `catalogLaunch` IDs correlating `ai-catalog` grants and `capabilities` reports.                                                      |
| `account-ids`              | With `ai-credentials`, opaque per-connection `account` IDs on provider grants.                                                                          |
| `turn-handover`            | With `resumable-sessions`, `seq`-numbered turn frames and [live turn handover](#a-turn-across-a-restart).                                               |
| `turn-launches`            | With `ai-credentials`, per-turn [`payer` launches](#one-session-many-people) for each turn's own person; without it only the link's person's turns run. |
| `portable-idle`            | [`flushed`](#moving-an-idle-planner) after each turn, so an idle Planner whose last turn is saved may move to another machine.                          |

### Pings

The server sends RFC 6455 WebSocket ping frames every **15 seconds** (`AGENT_CONNECTION_PING_MS`). Any client frame proves liveness.

- **Idle timeout (120 s, `AGENT_CONNECTION_TIMEOUT_MS`):** No incoming frame closes the socket with `1001` (`unresponsive`).
- **Absolute silence cap (15 min, `AGENT_CONNECTION_MAX_SILENCE_MS`):** Pings pause while outbound queues drain, but zero client frames for 15 minutes closes the link anyway.

## Frames

Every message is a single UTF-8 JSON text frame of at most **2 MiB** (2,097,152 bytes). Binary frames and unknown fields are rejected (`error` + close `1008`/`1009`), except extra keys inside a [capability catalog](#capability-catalog), which are ignored. `?` marks optional fields.

Shared character limits:

| Kind  | Fields                                                                                                       | Limit      |
| ----- | ------------------------------------------------------------------------------------------------------------ | ---------- |
| id    | `session`, `turn`, `request`, `toolCallId`, part `id`, `document.id`                                         | 1–128      |
| name  | tool names, `toolName`, `names` entries, `responseFormat.name`                                               | 1–128      |
| short | question `header`, `finishReason.raw`                                                                        | up to 128  |
| note  | `message`, titles, `error`, question text, option `label`/`description`, `choices`, `placeholder`, `initial` | up to 4000 |
| text  | `prompt`, `instructions`, `delta`, `input`, catalog model/level strings                                      | 2 MiB cap  |

## Handshake

The client's first message must be `attach`; wait for `attached` or `refused` before sending anything else.

```text
→ { "type": "attach", "version": 1, "document": "<id or URL>", "checkout?": { "origin?": "", "branch?": "", "head?": "" } }
← { "type": "attached", "version": 1, "document": { "id": "", "title": "", "repository": "owner/name", "url?": "" }, "features?": [] }
← { "type": "refused", "code": "<code>", "message": "", "retry?": true }
```

`document` is a UUID or Chopin URL (up to 2,048 chars). `checkout` is informational (`origin` <= 2,048, `branch` <= 256, `head` <= 128). After `refused`, the server closes the connection.

### Ownership

Attaching requires write (`push` or `admin`) access to the document's repository, plus either an active Chopin browser sign-in (for GitHub bearer tokens) or the machine's GitHub authorization (for `chopin_p_` credentials). Only one client holds a document at a time:

- **Duplicate attach & stale-link takeover:** While attached, another `attach` gets `planner-attached` (`4409`). Exception: if the **same account** reconnects with `resumable-sessions` before the server notices a dead socket, `attach` succeeds tentatively and a `resume` naming a held session replaces the dead link; any other first message gets `refused` (`planner-attached`).
- **Grace period vs. kept work:** A clean `detach` (or a drop with no open questions) holds ownership for `PLANNER_ATTACH_GRACE_MS` (default 2 minutes). An unexpected drop on a `resumable-sessions` link with open questions or unacknowledged answers keeps ownership with **no deadline** until the client resumes or ownership is explicitly ended.
- **Periodic rechecks:** Admission, write access, sign-in validity, and archive state recheck before every `start`/`turn` and every 5 minutes (paused during server restart handover).

| Refusal code           | Close | Meaning                                                                  |
| ---------------------- | ----- | ------------------------------------------------------------------------ |
| `unsupported-version`  | 4426  | Unsupported protocol `version`.                                          |
| `repository-forbidden` | 4403  | Caller lacks push/admin access (or credential targets another document). |
| `sign-in-required`     | 4401  | No live Chopin browser sign-in, or sign-in ended/expired.                |
| `planner-attached`     | 4409  | Another client holds the document (`message` names its login).           |
| `document-unavailable` | 4404  | Document missing or being deleted.                                       |
| `document-archived`    | 4404  | Document is archived.                                                    |
| `access-revoked`       | 4403  | Access lost, machine disconnected/reassigned, or Planner reset.          |
| `unavailable`          | 1011  | Transient server/GitHub failure; `retry: true` means keep state & retry. |

### Without an attached Planner

When no client is attached (including during grace periods or disconnected holds), `@chopin` and MCP `invoke_planner` fail with `planner-not-attached` without queuing messages. Inside a deploy's handover window they wait for the client to resume instead, and fail only if the window runs out first. If a pool machine is starting the Planner, requests wait up to 30 seconds before returning `"Still connecting to the pool. Try again in a moment."` Repeated startup failures report only the classified failure kind and how the backend ended (exit code or signal), never its raw output line, which stays in the machine's log.

## Server to client

```text
{ "type": "start", "session": "", "mode": "planner" | "isolated", "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "fork", "session": "", "mode": "planner", "from": { "session": "", "turn?": "" }, "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "ai", "session": "", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] } }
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

- **`start` / `fork`:** Open a session (`planner` or `isolated` for background jobs, which allow zero client tools and zero questions). Answer with `started` or `start-failed` within **10 seconds**, or **30 seconds** with `portable-idle`, whose client restores the Planner's saved files first (a failed `fork` falls back to `start` with transcript bootstrap). A `portable-idle` client that doesn't answer in time fails only that turn, saying "The machine couldn't restore this Planner's saved files in time. Chopin tries again with the next message."; nothing counts it against the machine. With `session-choice`, `model`/`thinkingLevel` seed the new session; every `turn` still carries its own choice (omitted = client default).
- **`turn`:** Carries `prompt`, `instructions`, host `tools` (up to 256, `description` <= 64,000 chars), optional `model`/`thinkingLevel`/`attachments`/`message`/`retry`, and optional `responseFormat` (`text` or `json` with schema). When a user invokes a reported slash command in Chat, `turn.prompt` begins verbatim with `/<name> <args>` (or `/<name>`). Chopin counts a turn as received once the client sends any frame of it (`part`, `tools`, `host-tool-call`, or `turn-end`); if the link drops before that, what the prompt carried (room messages and thread notes) goes to the next turn instead.
- **`abort`:** Stops a turn; answer with `turn-end` within **10 seconds**. After `abort`, the server sends no `host-tool-result` for pending calls, so the client must settle any in-flight host calls locally as failed. Still-open questions asked during that turn are withdrawn (`input-result` status `cancelled`).
- **`steer`** (`steer-turn`): Delivers a mid-turn human message (`@handle: text`) to read before the next model step. On a per-person Planner, only the running turn's own person can steer it; anyone else's message waits in line for its own turn. Answer with `control-result` within **10 seconds**: `ok: true` once the turn took it, or `ok: false` (with `message`) when it did not (for example, the turn already ended or the client cannot deliver it). Chopin delivers a message at most once: if `control-result` is `ok: false` or lost, Chopin never re-sends it and Chat notes it may not have been read with **Send again**. Only if the turn ended before `steer` could be handed over does the message wait in Chat's queue for its own turn.
- **`host-tool-result`:** Returns JSON `output` (or `"isError": true` with `{ "error": "..." }` / `{ "type": "execution-denied", "reason?": "" }`).
- **`destroy`:** Ends the session (clients with `session-forks` may still keep history for later forks).

## Client to server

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

- **`start-failed` with `code: "session-held"`:** The session is still open on another machine (its Atomic open-session marker hasn't cleared), so the client did not start it from memory. Only a `portable-idle` client says it; from any other, Chopin takes it as any refusal. Chopin doesn't count it against the machine: it starts the session again every 30 seconds, up to three times (90 seconds, past the marker's 60), then fails it with the client's words. The Planner counts as busy meanwhile, so its machine's room isn't given away, and the wait ends as soon as the link closes. Answer at once rather than wait for the marker inside `start`: each answer still has its time.
- **`tools`:** Declares client-executed tool names (up to 256; cannot collide with host tool names; must be empty in `isolated` sessions) before emitting client `tool-call` parts.
- **`host-tool-call`:** Calls a server tool with JSON string `input`. Each `toolCallId` is single-use per turn.
- **`turn-end`:** Required once per turn. Stops any still-running host tools and withdraws their uncompleted Decisions.
- **`input-request` / `input-cancel` / `input-received`:** Open, cancel, and acknowledge Decision requests. `request` IDs must be unique (last 1,024 remembered; reuse closes with `protocol`). With `resumable-sessions`, acknowledge every `input-result` with `input-received` so the server can release the held answer.
- **`seq`** (`turn-handover`): Required strictly increasing integer starting at `1` per turn on `tools`, `part`, `host-tool-call`, and `turn-end`. Duplicates are ignored; gaps fail the turn.
- **`detach`:** Cleanly closes with `1000` and ends all kept state (starting the grace period).

Frames for ended turns/sessions are ignored (except `host-tool-call`, which receives an error result). Chopin keeps no workflow-run state: legacy workflow-run messages and fields (`runs`, `run-stage-deltas`, `stop`/`resume` for runs, and `workflowRunId`, `workflowStageId`, `rootRunId` on `input-request`) are refused as `malformed-message`. Clients report long-lived local work in their replies.

### Moving an idle Planner

With `portable-idle`, the client sends `flushed` after each turn's `turn-end` (background jobs' turns too), possibly after the session's `destroy`. A later `flushed` for the same turn replaces an earlier one, as when a client says `flushed: false` (`background-work`) at once while the turn's background work still runs, then its final word once that work has stopped:

- **`flushed: true`:** the turn's worktree snapshot (`snapshot`, Atomic's id of the session's latest capture; `null` before any) is committed to the repository's session store, and the session's Atomic session is closed.
- **`flushed: false`:** the latest capture left something out (`omitted`, at most 32 entries: Atomic's short reason, such as `over-file-cap` or `submodule-changes`, or `uncaptured` / `not-stored`; a repository-relative `path`; its `bytes`; or how many `commits`). Nothing secret is reported.

A Planner turn counts as unsaved from when Chopin sends it until its own `flushed: true`: one aborted, destroyed or cut off before it ended stays unsaved. Only the Planner's own turns say whether it may move. The client's next link, after a restart or a reconnect, still counts `flushed` for the Planner turn it ran last: a turn it took back with `resume`, or, on a pool machine, the turn Chopin recorded as begun last there. A `flushed` for any older turn changes nothing. A background job's (`isolated`) files count as unsaved from when Chopin sends its turn until the job's own `flushed: true` for that turn; nothing else makes them saved, not the job's end, the Planner's word on its own turn, a new Planner turn or a restart. Until then the Planner counts as unsaved too.

A Planner that has been idle (no turn running, no question open) for 5 minutes gives its machine's room to work waiting in the line only when its client offers the feature and the Planner turn it ran last, as above, was `flushed: true`. Chopin closes its link first (`refused` with `access-revoked`), then ends its copy on the machine (credentials, repository login, GitHub App tokens), and only then lets another machine take it. The machine's Planner poll is told in `yielded` (see [Planner backend commands](#planner-backend-commands)). The next turn starts a new session on whichever machine takes it, as every turn does, with the conversation in its instructions; the client there restores the worktree from the document's latest capture before it answers `started`, within the 30 seconds a `start` allows it. A link with no Planner turn of its own yet, or a latest turn that wasn't saved, never moves this way.

A Planner whose client doesn't offer the feature can't say whether its turns are saved. It gives its room only after 4 hours idle (`NONPORTABLE_YIELD_MS`), and only to work that no other connected machine can take now (otherwise the scaler adds one). What it hadn't saved there is dropped with its slot, and its document's Chat says: "This Planner's machine was needed for other work after 4 hours idle; files it hadn't saved there were dropped."

What the machine does as the Planner leaves, and what a move carries and doesn't, is in [When a Planner moves to another machine](#when-a-planner-moves-to-another-machine).

If a machine stops abruptly after a turn its client said wasn't saved, Chopin says in the document's Chat: "The last turn's file changes were on a machine that stopped before they were saved; its messages are kept."

### Capability catalog

With `capability-catalog`, send `capabilities` after `attached` (or `resume`) and whenever the offer changes. Each report replaces the previous one; `{ "catalog": {} }` clears it.

```text
{ "type": "capabilities", "catalog": {
    "models?": {
      "available": [{
        "id": "", "name": "",
        "provider?": { "id": "", "name?": "" },
        "description?": "",
        "thinkingLevels?": [""],
        "inputTypes?": [""]
      }],
      "default?": { "id": "", "thinkingLevel?": "" }
    },
    "commands?": [{ "name": "", "description?": "", "kind": "" }]
}, "catalogLaunch?": "" }
```

- **Opaque verbatim strings:** Chopin displays and echoes `id`, `thinkingLevels`, and command names verbatim without normalizing case or spelling (empty IDs/levels are skipped safely; unknown extra fields are ignored).
- **`inputTypes`:** Include `"image"` on models that accept images; models omitting it are treated as text-only.
- **`models.default`:** Shown as the document's active default until overridden (or replaced by server `MODEL`).
- **Startup wait:** First sessions/turns wait up to **10 seconds** for the initial `capabilities` report before resolving a saved document choice.

### Images and files in a turn

With `attachments`, turns carry Chat images (`PNG`/`JPEG`/`WebP`/`GIF`, only when the chosen model lists `"image"` in `inputTypes`) and UTF-8 text files (`mediaType: "text/plain"`):

```text
"attachments": [{ "id": "", "name": "", "kind": "image" | "file", "mediaType": "", "size": 0, "data": "<base64>" }]
```

Up to 20 files, capped at **1 MiB** total raw bytes so frames stay within 2 MiB. `name` is an untrusted display label (<= 255 chars), never a filesystem path. Clients without `attachments` receive text files inline as `<file name="...">...</file>` and a plain note naming any omitted images.

### Retrying a failed turn

With `retry-turn`, human-initiated turns carry `"message": "<entryId>"`, and a Retry adds `"retry": true`. Its `prompt` repeats the original message along with the room messages that the failed attempt received (followed by newer messages), except where a fresh session's `instructions` already include them so the model reads each once. Clients keeping session memory must discard state added by failed turns for that `message` ID before running the retry.

### Models through Chopin

With `ai-credentials`, Chopin runs each turn's models on the AI accounts of the person who caused that turn, whoever attached the link (see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)). Only the link's catalog launch belongs to the account that attached. A session holds one 12-hour launch at a time, sent in `start`/`fork` and replaced by an `ai` frame before another person's turn, on account changes, 30 minutes before expiry, or on `resume`:

```json
{
	"launch": "chopin_launch_…",
	"expiresAt": 1700000000000,
	"payer": "<opaque id when turn-launches negotiated>",
	"providers": [
		{
			"provider": "openai",
			"baseUrl": "https://chopin.example/api/v1/ai/openai/v1",
			"placeholder": "chopin_ai_…",
			"keyVariable": "OPENAI_API_KEY",
			"account": "<opaque id when account-ids negotiated>"
		}
	],
	"withheld": [{ "provider": "github-copilot", "reason": "no-copilot-access" }]
}
```

- Send model requests to `baseUrl` with `placeholder` in the provider's auth header (`Authorization: Bearer` or `x-api-key`) and `launch` in `x-chopin-launch` (kept inside the client process, never exposed to sandboxed tools).
- No session is started (`start`/`fork`) and no `turn` is sent when the payer has no usable AI account or when nobody caused the turn.
- Before a turn caused by another person (requires `turn-launches`), Chopin sends their grants in `ai` before `turn`; the previous person's launch (and any launch still in renewal grace) has already ended (`launch-ended`). If the new payer has no usable account, no `turn` is sent and an `ai` with empty `providers` clears the session's grant.
- For same-person renewals or account changes, switch to new `ai` grants immediately; replaced launches stay valid for a **2-minute grace period** (`REPLACED_LAUNCH_GRACE_MS`) for in-flight requests. An empty `providers` list means no account is usable now.
- Probe `GET /api/v1/ai/launch` with `x-chopin-launch` (`{ "state": "live" | "ended" }`) to distinguish an ended launch from a provider error. Proxy refusals return JSON `{ "error": { "type": "chopin_proxy", "code": "<code>", "message": "..." } }` (such as `launch-ended` or `unknown-placeholder`; see [Credential proxy and usage](hosted-agent.md#credential-proxy-and-usage)).
- With `account-ids`, each grant includes an opaque `account` ID: for one person, two grants with the same `provider` and `account` identify the same connection (stable across renewals and restarts, rotating when the user replaces or removes that provider connection).

Clients that do not offer `ai-credentials` use their own model setup and serve only their own person's turns.

#### One session, many people

A paired machine's Planner serves every member of a document, so one session runs turns of several people in a row, each on the accounts of whoever caused it. Offering `turn-launches` beside `ai-credentials` commits the client to:

- **Apply grants before running turns:** Per session, run a `turn` only after applying every earlier `start`, `fork`, and `ai` frame for that session (switching grants, writing provider config, and settling model refreshes). Another session's `ai` never blocks it.
- **Isolate catalog from session grants:** Route each session's requests only through that session's grants. Only `ai-catalog` grants determine what accounts the client remembers and reports in `capabilities`, so one person's turn never alters the composer's model list.
- **Track `payer` and stop stale work:** Each session grant names its person in `payer` (1–64 chars of `A–Z a–z 0–9 _ -`, opaque and deployment-stable; omitted on empty grants). `attached` also names the link's own person in `payer`. Work started by a turn that outlives a `payer` change (or empty grant)—such as a lingering tool or sub-agent—must send no further model or `/mcp` requests; a renewal for the same `payer` keeps it going.
- **Honor explicit `turn.model`:** Any `turn` for someone other than the link owner specifies `model` outright (the document's choice if their accounts offer it, else their default or first model, with `thinkingLevel` only when that model offers it). Run that exact model on the session's grants without consulting the link owner's catalog. Chat notes which model ran when it differs from the document choice; if Chopin cannot read their models in time and no document model is set, no `turn` is sent and Chat asks them to retry. Background workers specify `model` the same way (`MODEL` or `HISTORY_MODEL` if offered, retrying if unreadable; the link owner's worker uses the client catalog and omits `model` when unknown). Only the link owner's `turn` may omit `model`, running the session default and reporting `provider/id` in `stream-start`.
- **Identify `/mcp` calls with `x-chopin-launch`:** Include the session's launch in `x-chopin-launch` on every `/mcp` call made during a session's work, and stop once the payer changes. Calls with a live session launch act as that launch's person. Unnamed calls (such as a separate sub-agent holding only the Planner MCP token) act as nobody: reads succeed, edits credit nobody and trigger no model work, and tools starting models or builds (`build_plan`, `invoke_planner`, `answer_decision`, `orchestrate` `build`/`instruct`/`answer`) return `turn-required`.

A link without `turn-launches` (with or without `ai-credentials`) serves only its link owner's turns. Turns caused by anyone else fail naming the owner's Planner as needing an update; unattributed turns run no model; other users cannot steer the owner's turn; and `/mcp` calls act as the link owner.

#### Listing models before a session

With `ai-catalog`, send `{ "type": "ai-catalog" }` after `attached` (or `resumed`) to receive a read-only 12-hour catalog launch (`{ "type": "ai-catalog", "ai": ..., "catalogLaunch?": "" }`). The proxy permits only provider model-list `GET` routes and `models.dev` on catalog launches (`403 catalog-only` on inference, `410 account-changed` if the user swapped that provider connection). Catalog launches end when the link closes.

#### When the person's accounts change

Any credential change immediately invalidates the link's previous model catalog until the client reports again from a new `ai-catalog`:

- **With `catalog-launches`:** Every `ai-catalog` carries a fresh `catalogLaunch` ID; echo it back in `capabilities.catalogLaunch` after listing models through those grants. Late reports naming older launches are ignored.
- **Without `catalog-launches`:** After a user's AI accounts change, the client cannot correlate a refreshed list to the new accounts, and Chopin refuses model picks with `"The machine needs an update to switch AI accounts, so this choice wasn't saved."`
- **With `account-ids` + `catalog-launches`:** A client may immediately publish a cached list under the new `catalogLaunch` only if every provider carries `account` and matches the exact `(provider, account)` set of the cached list, then refresh from the new launch.

### Stream parts

`part.part` carries standard AI SDK `HarnessV1StreamPart` objects:

```text
{ "type": "stream-start", "modelId?": "" }
{ "type": "text-start" | "text-end" | "reasoning-start" | "reasoning-end", "id": "" }
{ "type": "text-delta" | "reasoning-delta", "id": "", "delta": "" }
{ "type": "tool-input-start", "id": "", "toolName": "", "providerExecuted?": true, "dynamic?": true, "title?": "" }
{ "type": "tool-input-delta", "id": "", "delta": "" }
{ "type": "tool-input-end", "id": "" }
{ "type": "tool-call", "toolCallId": "", "toolName": "", "input": "{}", "providerExecuted": true, "dynamic?": true }
{ "type": "tool-result", "toolCallId": "", "toolName": "", "result": json, "isError?": true, "preliminary?": true, "dynamic?": true }
{ "type": "finish-step", "finishReason": { "unified": "stop", "raw?": "" }, "usage": { "inputTokens": { "total?": 0, "noCache?": 0, "cacheRead?": 0, "cacheWrite?": 0 }, "outputTokens": { "total?": 0, "text?": 0, "reasoning?": 0 }, "contextWindow?": 0 } }
{ "type": "finish", "finishReason": { "unified": "stop", "raw?": "" }, "totalUsage": { "inputTokens": { "total?": 0, "noCache?": 0, "cacheRead?": 0, "cacheWrite?": 0 }, "outputTokens": { "total?": 0, "text?": 0, "reasoning?": 0 }, "contextWindow?": 0 } }
{ "type": "error", "error": "" }
```

- Client `tool-call` and `tool-result` parts apply only to declared client tools (`"providerExecuted": true`, unique `toolCallId`). Every `tool-result` must follow an earlier `tool-call` with the same `toolCallId`.
- If a client streams a host tool's input (`tool-input-start`) under the model's ID and sends `host-tool-call` under its own ID, the server pairs a call whose `toolCallId` has no matching input with the oldest uncalled streamed input for that same `toolName`.
- `finishReason.unified` is one of `stop`, `length`, `content-filter`, `tool-calls`, `error`, `other`.

### Structured tool errors

A final failed client `tool-result` (`"isError": true`) may use the `toolErrorSchema` envelope so Chat displays a clean label and plain message instead of raw JSON:

```json
{
	"error": {
		"code": "no-repository-credential",
		"kind": "NoRepositoryCredential",
		"message": "Human-readable details (1–4000 chars)"
	}
}
```

`code` and optional `kind` are ASCII identifiers (1–128 chars: `[A-Za-z0-9][A-Za-z0-9._-]*`). Before storing or displaying in Chat, Chopin broadly masks token patterns, proxy assignments, and URL userinfo credentials (`https://user:pass@host` → `https://[redacted]@host`, including percent/escape/entity encodings); never place raw secrets in error messages.

### Images a tool made

A final successful client `tool-result` may return MCP/Atomic content blocks carrying base64 raster images (`PNG`, `JPEG`, `WebP`, `GIF`, `AVIF`, `BMP`, `ICO`; never SVG or HTML):

```json
{
	"content": [
		{ "type": "text", "text": "..." },
		{ "type": "image", "data": "<base64>", "mimeType": "image/png", "alt": "...", "caption": "..." }
	]
}
```

- Chopin validates image bytes, stores them under the document's access-controlled `/images/<sha256>.<ext>` route (resizing images over `MAX_STORED_IMAGE_BYTES`, default 10 MiB, down to fit), and renders them as generated images in Chat. Unhostable blocks record a plain `Image couldn't be shown: …` entry in `refusedImages`.
- Because WebSocket frames cap at 2 MiB, `@chopin/agent-link/client` automatically downscales oversized tool images with `Bun.Image` before sending (or sends `{ "data": "", "tooLarge": <bytes> }` if undecodable) so the link is not closed with `1009`.

### Reading a large document

`read_plan`, `read_child`, and `orchestrate read` return verbatim paginated Markdown capped at **16,000 UTF-8 bytes** (not raw JSON) in `host-tool-result.output`, with `offset`, `limit`, `column`, and `next:` lines. Clients reading the revision should parse `revision: <n>` from the header. See [Reading a large document](hosted-agent.md#reading-a-large-document).

## Questions

`input-request` turns client prompts into shared Decision cards with no timeout:

```text
{ "method": "questionnaire", "params": { "questions": [{ "question": "", "header": "", "options": [{ "label": "", "description": "", "preview?": "" }], "multiSelect?": true }] } }
{ "method": "confirm", "title": "", "message": "" }
{ "method": "select", "title": "", "choices": [] }
{ "method": "input", "title": "", "placeholder?": "" }
{ "method": "editor", "title": "", "initial?": "" }
```

Limits: at most **16** open `input-request`s per link (a 17th receives `input-result` with `status: "failed"`), 1–16 questions per card, up to 32 options/choices, and `preview` up to 16,000 chars. Optional `block: { index, digest }` anchors cards directly after that document block (otherwise appended at the end).

`input-result` statuses:

| `status`    | `questionnaire` `value`                                 | `confirm` | `select`         | `input` / `editor` | `message` |
| ----------- | ------------------------------------------------------- | --------- | ---------------- | ------------------ | --------- |
| `answered`  | `{ "answers": [all questions], "cancelled": false }`    | boolean   | choice or `null` | text               | absent    |
| `cancelled` | `{ "answers": [answered only], "cancelled": true }`     | `false`   | `null`           | `null`             | absent    |
| `expired`   | `{ "answers": [], "cancelled": true }` (legacy servers) | `false`   | `null`           | `null`             | absent    |
| `failed`    | absent                                                  | absent    | absent           | absent             | why       |

Each questionnaire answer item carries `questionIndex`, `question`, and `kind`: `"option"` (`answer`, optional `preview`), `"multi"` (`selected`, `answer: null`), `"custom"` (free text on single-select without previews), or `"chat"` (free text on multi-select or preview cards).

Only explicit withdrawal (Stop, member cancel, document archive/delete, or `input-cancel`) removes open cards. Link drops detach waiters and keep cards open in the document so human Saves still trigger a Planner turn.

### Option previews

With `decision-option-previews`, an option's `preview` Markdown renders framed under its label and description (Mermaid diagrams, compact tables, short code snippets, or document-uploaded images `![alt](/images/<sha256>.<ext>)`).

The feature also exposes the `upload_plan_image` host tool (`{ data, mimeType, alt }` up to 16 MiB decoded, resized under 1 MiB, `alt` required <= 200 chars), returning `{ path, markdown }` and displaying the image in Chat.

### Card text

Question text and option descriptions render as Markdown. The first line of `question` is the bold heading (inline Markdown only); lines after the first line break form the body (paragraphs, lists, quotes, code, `mermaid` fences, and same-document `/images/…` uploads; raw HTML is never rendered).

## Closing

| Close | Preceded by                                              | Meaning                                   |
| ----- | -------------------------------------------------------- | ----------------------------------------- |
| 1000  | `detach`                                                 | Clean client detach.                      |
| 1001  | —                                                        | Ping/idle timeout.                        |
| 1008  | `error` (`malformed-message` or `protocol`)              | Schema or state-machine violation.        |
| 1009  | `error` (`message-too-large`)                            | Frame exceeded 2 MiB.                     |
| 1011  | `refused` (`unavailable`, `retry: true`)                 | Transient server error.                   |
| 1012  | `restarting` (with `restart-notice`)                     | Server restarting.                        |
| 4401  | `refused` (`sign-in-required`)                           | Missing or ended browser sign-in.         |
| 4403  | `refused` (`repository-forbidden` / `access-revoked`)    | Access denied, revoked, or Planner reset. |
| 4404  | `refused` (`document-unavailable` / `document-archived`) | Document missing, deleting, or archived.  |
| 4409  | `refused` (`planner-attached`)                           | Another client holds the document.        |
| 4426  | `refused` (`unsupported-version`)                        | Version mismatch.                         |

Clients detecting an unparseable server frame should close with `4400` (`malformed-message`).

### Resuming after a dropped link

With `resumable-sessions`, unexpected drops (not `detach` or definitive `refused`) keep every session holding an open question or unacknowledged `input-result` with no timeout:

1. Reconnect with the same account and `resumable-sessions`, send `attach`, and send `resume` as the **first message** after `attached`, listing held `sessions` and pending `requests`.
2. The server answers `resumed` with the surviving sessions/requests and replays any unacknowledged `input-result`s; acknowledge each with `input-received`.
3. Omitted sessions/requests detach their waiters cleanly (leaving open cards in the document); sessions absent from `resumed` have ended and must be destroyed locally.
4. Retry the same `resume` on `refused` with `retry: true` (or HTTP `503`); treat any non-retry `refused` or `error` as final.

Only `detach`, definitive `refused`/`error`, sign-out, machine revocation/reassignment, Planner reset, archive/delete, Stop withdrawing the last question, or attaching without `resume` ends a hold.

#### When the server is restarting

With `restart-notice`, the server sends `restarting` (`reconnectWithinMs`) before closing with `1012`. Reconnect immediately (do not wait out backoff) and retry `resume` every **250 ms** on `retry: true` until `reconnectWithinMs` elapses, then fall back to normal backoff.

#### After a server restart

At shutdown (and on kept drops), Chopin persists active holds in `planner_link_holds`. The next process restores them and grants `HANDOVER_PLANNER_WINDOW_MS` (default 10 s) counted from lease acquisition:

- During the window, the document still shows the machine attached, and browser-login `resume` calls wait for the owner's cookie to restore before answering.
- Paired machine backends re-authenticate immediately using their persisted `planner_credentials` hash.
- Open questions and unacknowledged answers resume seamlessly; if the client never resumes, answered decisions deliver once as an ordinary Planner turn when a Planner attaches.
- Under `AUTH_MODE=local`, holds stay in memory only and end on restart.
- After an ungraceful server crash (unlike a graceful restart), active live links are not written to `planner_link_holds`, so their in-flight work is lost and interrupted replies end with a notice and **Retry**. Holds already saved for links that had dropped earlier survive the crash as disconnected holds.

### A turn across a restart

With `turn-handover` (alongside `resumable-sessions`), turns still running when `HANDOVER_TURN_WAIT_MS` expires survive a deploy:

1. **Old server:** Lets in-progress write host tools finish, sends `turn-handover` (`after` = last applied `seq`, `withinMs`), persists the turn checkpoint in `planner_link_holds`, and releases the writer lease. A `turn-handover` covers only the close that follows it; a later close without a fresh `turn-handover` ends the turn.
2. **Client:** Keeps the turn running across the `1012` close, queues frames with `seq > after` and open host calls, and lists the turn in `resume.turns` on reconnect. `withinMs` runs from the close: if it expires first, abort the turn locally (and if `resumed` still lists it, send only `turn-end` with `status: "aborted"` and `seq: after + 1`).
3. **New server:** Claims the turn atomically, answers `resumed` with `turns: [{ session, turn, after }]`, replays write `host-tool-result`s (and re-runs uncertain reads), and accepts every queued frame after `after` before resuming live streaming. For any turn the client named in `resume` that `resumed` omits, abort it locally and send nothing.

## Planner backend commands

Pool machines run `--planner-command "<cmd>"` per document Chopin places on them and hand it a `chopin_p_` credential; the backend attaches over `/api/v1/agent` like any client. Chopin issues a credential only for a document it placed on the machine, named by its id, for whoever's request placed it there; a person's own machine gets none:

```sh
chopin connect --planner https://chopin.example/octo-org/score/plan \
  --planner-command "my-planner --flag" --agent copilot
```

`--planner` may repeat (or omit it to serve documents assigned to this machine in Chopin). `--planner-command` splits using POSIX quoting rules without shell expansion, or can be supplied as a JSON array in `CHOPIN_PLANNER_COMMAND`. Stdout and stderr stream line by line to the connector log with credentials and `--env` values redacted.

The connector's Planner poll (`wait_for_work` with `planners`, and `leaving`: withdrawn documents whose launch here isn't gone yet) is answered with the documents to run. Two lists are sent even when the documents to run are unchanged, until they've been delivered once: `stopped` (why Chopin stopped asking for each document it no longer lists) and `yielded` (documents whose idle Planner [moved](#moving-an-idle-planner) to free the machine's room). A yielded backend still running gets time to exit by itself, then the connector stops it and removes its slot.

### Environment

Each Planner launch (Linux MXC sandbox or Windows isolation session) receives the connector's `--env` values plus:

| Variable                         | Value                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `CHOPIN_URL`                     | Server origin.                                                                          |
| `CHOPIN_DOCUMENT`                | Document locator passed via `--planner` or assigned by Chopin.                          |
| `CHOPIN_PLANNER_TOKEN`           | Initial 15-minute `chopin_p_` credential.                                               |
| `CHOPIN_PLANNER_TOKEN_FILE`      | Mode `0600` file refreshed 5 minutes before expiry (read before every reconnect).       |
| `CHOPIN_CHECKOUT`                | Read-only host checkout/clone root (mounted on Linux, projected via ProjFS on Windows). |
| `CHOPIN_WORKTREE`                | Writable persistent clone inside the isolated session (`/work/<repo>` on Linux).        |
| `CHOPIN_GITHUB_TOKEN`            | Initial 1-hour GitHub App token for the repository.                                     |
| `CHOPIN_GITHUB_TOKEN_EXPIRES_AT` | Token expiry (ISO 8601).                                                                |
| `CHOPIN_GITHUB_TOKEN_FILE`       | Mode `0600` file refreshed 25 minutes before expiry (read before each Git use).         |
| `CHOPIN_MCP_TOKEN_FILE`          | Mode `0600` scoped `/mcp` token renewed alongside the Planner credential.               |

Work, commit, and push inside `CHOPIN_WORKTREE`; `CHOPIN_CHECKOUT` is strictly read-only.

### Forgotten-document cleanup

When a document is archived or deleted (never on reset, 30-day expiry, or unpair), `chopin` runs `--planner-command` once for up to 2 minutes before deleting its disk. The cleanup run receives `CHOPIN_FORGOTTEN_DOCUMENT=<id>`, `CHOPIN_URL`, `CHOPIN_AI=chopin`, and the slot's agent state directory—with no credentials, checkout, or disk mounted—so the backend can prune external state.

### Credential

The connector mints a 15-minute `chopin_p_` token via `POST /api/connector/planner` (`Authorization: Bearer <machine token>`, `{ "document": "<id or URL>" }`), stored by SHA-256 digest in `planner_credentials` so restarts accept unexpired tokens immediately.

- A machine's own Planner connects under its owner's GitHub authorization for the machine.
- A guest Planner on someone else's machine or a pool machine (carrying `guest: true`) connects under the requester's own live Chopin sign-in, never the owner's. While the requester is signed out, Chopin refuses with `409 requester-sign-in-required`; once Chopin stops running that Planner on the machine, it refuses with `409 run-unknown`. Its attach is refused with `unsupported-version` unless the client negotiates `ai-credentials` and `turn-launches` (see [Guest launches](github-app-identity.md#guest-launches)).

### What the backend must do

1. Read `CHOPIN_URL`, `CHOPIN_DOCUMENT`, and `CHOPIN_PLANNER_TOKEN` (never log tokens) and work inside `CHOPIN_WORKTREE`.
2. When `CHOPIN_AI=chopin`, advertise `ai-credentials` and route model calls through the session's `ai` grants with `x-chopin-launch`.
3. Connect to `/api/v1/agent` (`chopin.agent.v1`) and `attach` to `CHOPIN_DOCUMENT`.
4. Negotiate `resumable-sessions` (recommended), re-read `CHOPIN_PLANNER_TOKEN_FILE` before reconnecting or after `401`, retry `503` / `retry: true`, and exit cleanly on `detach`, final `refused`, or deleted token file. On a final `refused`, close your sessions before exiting: Chopin ends the link that way when it [moves the Planner to another machine](#when-a-planner-moves-to-another-machine).
5. Keep nothing you need only in memory or on the disk when the machine stops you. The machine's stop gives a backend no signal to act on: on Linux it ends the MXC sandbox at once, and on Windows it ends the backend's session after 5 seconds.

The connector supervises crashed backends with exponential backoff (1 s to 5 min, resetting after 1 min uptime).

### When a Planner moves to another machine

Chopin can move an idle Planner (no running turn, no open question) to another machine, where its next turn runs, when its client says its last turn is saved ([Moving an idle Planner](#moving-an-idle-planner)). The move works like this:

1. **On the old machine:** Chopin ends the Planner's link with a final `refused` and stops asking the machine to run it. The backend gets up to 30 seconds (`YIELD_CLOSE_MS`) to close its sessions and exit by itself. Then the machine stops it and removes its disk, its tokens and its agents' state, whether it is the machine owner's Planner or a teammate's.
2. **Until it's gone:** the machine's Planner poll names the document as `leaving`. It stops once nothing of the launch is left there. A document Chopin places on the same machine again meanwhile starts once its last launch has gone.
3. **On the new machine:** the Planner starts on a fresh disk and goes on from its Atomic sessions in its repository's database. Those sessions include the [worktree snapshot](https://docs.bastani.ai/worktree-snapshots) Atomic saves at the end of each turn that changes files: uncommitted edits, untracked files, and commits not yet pushed.

A Planner's clone takes GitHub's branches as its source last fetched them, never the person's local branches. That way, a commit that exists only on the machine is in the snapshot.

**What a move doesn't carry.** Anything outside the session and its snapshot stays behind and is gone with the disk:

- **Git state beyond the working tree:** stashes, the reflog, what was staged rather than just changed, and local branches other than the checked-out one, with any commits only they have.
- **Files the snapshot leaves out:** git-ignored files (build output, dependencies and caches, which `.atomic/blueprint.yaml` can rebuild), files over 5 MiB, secrets on Atomic's deny list (`.env*`, keys and the like), untracked nested repositories, and work in submodules. Commit and push submodule work before a Planner goes idle.
- **Anything outside the working tree:** `/tmp`, subagents' artifact folders, and the state of agents other than Atomic (Copilot's, Claude's and Codex's own sessions).
- **What the backend keeps in memory,** such as earlier sessions it could fork a thread from. Chopin starts such a thread with the transcript instead.
- **Branches GitHub no longer has:** a branch force-pushed away on GitHub that the person's checkout still had when the Planner's clone was made counts as pushed. Its commits aren't in the snapshot, and Atomic restores the closest state it can reach and says so.

### Plan sources

A backend that commits specification or proof files in `CHOPIN_WORKTREE` pushes the branch and calls MCP `record_plan_source` (using `CHOPIN_MCP_TOKEN_FILE`):

```json
{
	"name": "record_plan_source",
	"arguments": {
		"id": "<id or URL>",
		"revision": 12,
		"branch": "plans/<id>",
		"commit": "<40-char SHA>"
	}
}
```

Chopin verifies the commit on GitHub and keeps the newest 20 recorded revisions. Builds for revision `R` detach their workspace at the newest recorded commit at or before `R` (shown on the Build tab and returned in `read_implementation` as `planSource` and `read_implementation_graph` as `plan_source`). Backends mark plans draft or ready via MCP `set_plan_state` (see [Marking the plan draft or ready](local-agent-mcp.md#marking-the-plan-draft-or-ready-with-set_plan_state)).
