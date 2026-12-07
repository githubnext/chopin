# Agent connection

This wire reference is for engineers building or maintaining a remote Planner backend that connects to Chopin under `HARNESS=remote` (`/api/v1/agent`, subprotocol `chopin.agent.v1`). The remote client runs the AI model while Chopin owns the document, Decisions, permissions, and host tools. For server-side Planner behavior, see [Remote Planner](hosted-agent.md#remote-planner); for operator settings, see [The remote Planner](self-hosting.md#the-remote-planner). `@chopin/agent-link` (`packages/agent-link`) provides authoritative schemas and a zero-dependency client (`@chopin/agent-link/client`).

To connect a remote Planner backend, implement these four lifecycle stages:

1. **Connect and complete the handshake:** Open a WebSocket to `/api/v1/agent` with `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer TOKEN`, and optional `Chopin-Agent-Features`. Send `attach` and wait for `attached`.
2. **Advertise capabilities:** Send `capabilities` (optionally after `ai-catalog` when using Chopin AI accounts).
3. **Run sessions and turns:** Handle `start` and `fork`, `turn`, `steer`, `abort`, streaming `part` frames, `host-tool-call`, `input-request`, and `turn-end`.
4. **Survive drops, deploys, and crashes:** Use `resumable-sessions`, `restart-notice`, `turn-handover`, and `turn-reattach` with `resume`.

## Endpoint, auth, features, and pings

Connect to `wss://ORIGIN/api/v1/agent` (where `ORIGIN` is Chopin's hostname; `ws:` is allowed on loopback development only, and the endpoint returns `404` unless `AGENT=on` and `HARNESS=remote`).

Every connection follows these transport rules:

- **Upgrade headers:** Send `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer TOKEN`, and optional `Chopin-Agent-Features`. Omit `Origin` or match the server's exact origin. `TOKEN` is one of these:
  - a token Chopin issued for `ORIGIN/api/v1/agent` (`chopin_at_…`), from a browser sign-in or the device grant (see [The agent link and the device grant](authentication.md#the-agent-link-and-the-device-grant));
  - a pool runner's 15-minute `chopin_p_` credential. One that has expired or isn't valid any more gets `401` with the body "This Planner credential has expired or isn't valid any more. Read CHOPIN_PLANNER_TOKEN_FILE again and connect with the credential in it." (except in [local mode](authentication.md#local-device-flow-sign-in), `WWW-Authenticate` also carries it, with `error="invalid_token"`), so read the file again before the next attempt;
  - a person's GitHub token, until the server sets `GITHUB_BEARER=deny`.
- **Pre-upgrade HTTP statuses:** `404` (`HARNESS` isn't `remote`, or `AGENT` isn't `on`), `426` (missing `chopin.agent.v1`), `403` (foreign `Origin`, or denied admission), `401` (no token, or an invalid, expired, revoked or refused one, or one issued for another resource, such as `/mcp`; its `WWW-Authenticate` names the agent link's resource metadata), or `503` (a transient GitHub error, or, with `Retry-After`, PostgreSQL not answering while Chopin checked a `chopin_at_` token; keep the token and connect again).
- **Versions:** Wire version is `chopin.agent.v1` (`version: 1` in `attach`). Breaking changes use `chopin.agent.v2`.
- **Pings:** The server sends a WebSocket ping every 15 seconds (`AGENT_CONNECTION_PING_MS`); any client frame proves liveness. Silence for 120 seconds (`AGENT_CONNECTION_TIMEOUT_MS`) closes with code `1001`; the absolute silence cap is 15 minutes (`AGENT_CONNECTION_MAX_SILENCE_MS`).

### Features (`Chopin-Agent-Features`)

The server ignores unknown feature names and lists negotiated features in `attached.features` (omitted if the header isn't sent). The following table lists every supported feature name:

| Feature                    | Enables                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `decision-option-previews` | Option `preview` Markdown and the `upload_plan_image` host tool.                                                                        |
| `resumable-sessions`       | [Resumes](#resume-after-a-dropped-link) of sessions and open Decisions after unexpected drops.                                          |
| `restart-notice`           | [`restarting`](#when-the-server-is-restarting) frame before `1012` restart close.                                                       |
| `capability-catalog`       | [`capabilities`](#capability-catalog) report (models, levels, commands) and per-turn choices.                                           |
| `attachments`              | Structured [`attachments`](#images-and-files-in-a-turn) on `turn`.                                                                      |
| `session-forks`            | `fork` frame branching Chat threads from an existing session or turn.                                                                   |
| `steer-turn`               | `steer` frame for mid-turn messages from the turn's payer.                                                                              |
| `steer-unsent`             | With `steer-turn`: `unsent: true` on a `control-result` refusing a `steer` whose turn has ended, so Chopin runs the message on its own. |
| `retry-turn`               | `message` and `retry: true` on `turn` for clean retries.                                                                                |
| `session-choice`           | With `capability-catalog`: `model` and `thinkingLevel` on `start` and `fork`.                                                           |
| `ai-credentials`           | Per-session [AI launches](#models-through-chopin) on `start`, `fork`, and `ai`.                                                         |
| `ai-catalog`               | With `ai-credentials`: read-only `ai-catalog` launch on attach.                                                                         |
| `catalog-launches`         | With `ai-catalog`: `catalogLaunch` IDs correlating catalog grants and `capabilities`.                                                   |
| `account-ids`              | With `ai-credentials`: opaque per-connection `account` IDs on grants.                                                                   |
| `turn-handover`            | With `resumable-sessions`: `seq`-numbered frames and [live turn handover](#a-turn-across-a-restart).                                    |
| `turn-reattach`            | With `turn-handover`: [armed turns](#a-turn-when-the-server-stops-without-warning) that outlive a server that stops without warning.    |
| `turn-launches`            | With `ai-credentials`: per-turn `payer` launches for each turn's own person (required on pool runners).                                 |
| `portable-idle`            | [`flushed`](#idle-planners-and-saved-turns) after each turn so saved idle Planners can move between pool VMs.                           |

## Frames and handshake

Every frame is a single UTF-8 JSON text message of at most **2 MiB** (binary frames, unknown fields, or oversize frames close with `1008` or `1009`; extra keys inside `capabilities.catalog` are ignored). Field limits: IDs and names 1–128 characters, short fields at most 128 characters, notes, messages, and labels at most 4,000 characters, and prompts, deltas, and inputs at most 2 MiB.

Send `attach` as the first client frame and wait for `attached` or `refused`:

```text
→ { "type": "attach", "version": 1, "document": "DOCUMENT_ID_OR_URL", "checkout?": { "origin?": "", "branch?": "", "head?": "" } }
← { "type": "attached", "version": 1, "document": { "id": "", "title": "", "repository": "owner/name", "url?": "" }, "features?": [], "payer?": "" }
← { "type": "refused", "code": "REFUSAL_CODE", "message": "", "retry?": true }
```

In this handshake:

- `DOCUMENT_ID_OR_URL` is the document UUID or Chopin document URL.
- `REFUSAL_CODE` is Chopin's machine-readable refusal reason.

Attaching requires write access and live Chopin sign-in; permissions recheck before each `start` or `turn` and every 5 minutes. One client holds a document at a time (`planner-attached`, close code `4409` otherwise, except same-account `resumable-sessions` takeover through `resume`). Clean `detach` holds ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes); unexpected drops with open questions hold indefinitely. While unattached, `@chopin` and `invoke_planner` wait up to 20 seconds if a pool runner is starting. After that, a Chat message waits in line for the Planner, and so does an `invoke_planner` instruction sent with a token Chopin issued, by someone signed in to Chopin in a browser (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)); any other request fails with `planner-not-attached` and keeps nothing (inside a deploy handover window, requests wait for `resume`).

## Server and client frames

The server sends the following JSON frames (`?` denotes an optional field):

```text
{ "type": "start", "session": "", "mode": "planner" | "isolated", "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "fork", "session": "", "mode": "planner", "from": { "session": "", "turn?": "" }, "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "ai", "session": "", "ai": { "launch?": "", "expiresAt?": 0, "payer?": "", "providers": [], "withheld": [] } }
{ "type": "ai-catalog", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] }, "catalogLaunch?": "" }
{ "type": "turn", "session": "", "turn": "", "prompt": "", "instructions?": "", "model?": "", "thinkingLevel?": "", "attachments?": [], "message?": "", "retry?": true, "reattachWithinMs?": 0, "tools": [], "responseFormat?": {} }
{ "type": "abort", "session": "", "turn": "" }
{ "type": "turn-handover", "session": "", "turn": "", "after": 0, "withinMs": 0 }
{ "type": "turn-applied", "session": "", "turn": "", "after": 1 }
{ "type": "steer", "request": "", "session": "", "turn": "", "prompt": "" }
{ "type": "host-tool-result", "session": "", "turn": "", "toolCallId": "", "output": json, "isError?": true }
{ "type": "input-result", "request": "", "status": "answered" | "cancelled" | "expired" | "failed", "value?": json, "message?": "" }
{ "type": "destroy", "session": "" }
{ "type": "restarting", "reconnectWithinMs": 0 }
{ "type": "error", "code": "malformed-message" | "protocol" | "message-too-large", "message": "" }
```

The client sends the following JSON frames:

```text
{ "type": "started", "session": "" }
{ "type": "start-failed", "session": "", "message": "", "code?": "session-held" }
{ "type": "tools", "session": "", "turn": "", "names": [], "seq?": 1 }
{ "type": "part", "session": "", "turn": "", "part": {}, "seq?": 2 }
{ "type": "host-tool-call", "session": "", "turn": "", "toolCallId": "", "toolName": "", "input": "{}", "seq?": 3 }
{ "type": "turn-end", "session": "", "turn": "", "status": "finished" | "failed" | "aborted", "message?": "", "seq?": 4 }
{ "type": "input-request", "request": "", "session": "", "block?": { "index": 0, "digest": "sha256:HEX64" }, "input": {} }
{ "type": "input-cancel", "request": "" }
{ "type": "input-received", "request": "" }
{ "type": "control-result", "request": "", "ok": true, "message?": "", "unsent?": true }
{ "type": "capabilities", "catalog": {}, "catalogLaunch?": "" }
{ "type": "ai-catalog" }
{ "type": "resume", "sessions": [{ "session": "", "requests": [""] }], "turns?": [{ "session": "", "turn": "" }] }
{ "type": "detach" }
{ "type": "flushed", "session": "", "turn": "", "flushed": true, "snapshot?": "" | null, "generation?": 1, "attestation?": {} }
{ "type": "flushed", "session": "", "turn": "", "flushed": false, "omitted?": [{ "reason": "", "path?": "", "bytes?": 0, "commits?": 0 }] }
```

In `input-request`, `HEX64` is a 64-character lowercase hexadecimal SHA-256 block digest.

Each frame group enforces these timing and protocol constraints:

- **`start` and `fork`:** Answer `started` or `start-failed` within 10 seconds (30 seconds with `portable-idle`, which restores saved snapshots first). `code: "session-held"` (with `portable-idle`) retries up to three times every 30 seconds while another VM releases its Atomic session lock. `isolated` sessions allow zero client tools and zero questions.
- **`turn`, `abort`, and `steer`:** Chopin counts a turn received when the client sends any frame for it. Answer `abort` with `turn-end` within 10 seconds and fail pending host calls locally. Answer `steer` with `control-result` within 10 seconds (at-most-once delivery; only the turn's payer can steer). With `steer-unsent`, when the turn the `steer` names is no longer running, answer `ok: false` with `unsent: true`: nothing of the message reached the turn, and Chopin then runs it as a turn of its own. Don't set `unsent` when your turn had the message, even if it failed to take it: Chopin then shows the message as possibly unread and never sends it again.
- **`seq` (`turn-handover`):** Strictly increasing integers starting at `1` per turn on `tools`, `part`, `host-tool-call`, and `turn-end`.
- **Legacy workflow fields:** `runs`, `run-stage-deltas`, `workflowRunId`, `workflowStageId`, and `rootRunId` are rejected as `malformed-message`.

<a id="moving-an-idle-planner"></a>

### Idle Planners and saved turns

With `portable-idle`, the client sends `flushed` after each turn's `turn-end`, including `isolated` background job turns (a later `flushed` for the same turn replaces an earlier one):

- **`flushed: true`:** The client has saved the turn's files and closed the session. For a launch with an image grant, `snapshot` names the committed manifest, `generation` is its number, and `attestation` carries the helper's signed `checkpoint`. Chopin checks the helper key, document, chain, generation, base, and turn, and records a new generation only for a turn it gave this lease. It reads the manifest that `snapshot` names from the snapshot store and keeps the SHA-256 of its bytes. A missing or invalid attestation, or a manifest Chopin can't read or match, leaves the files unsaved. A late valid checkpoint advances the record but doesn't mark a later turn saved. A launch without an image grant reports saves without an attestation.
- **`flushed: false`:** The latest capture omitted items (`omitted`, up to 32 entries with a short reason, relative `path`, `bytes`, or `commits`).

Chopin keeps the `omitted` of the Planner's own latest `flushed: false` with its runner, in storage, until a later `flushed` replaces it or a new turn begins. If the runner closes or lets the Planner go before it saved, the Chat notice names what was dropped and why:

- **Files:** Up to five repository-relative paths, shown as inline code and cut to 200 characters, then how many more. A path with a control or format character, a line or paragraph separator, a backtick, a leading `/` or `\` (a root, or on Windows a network share), a drive letter, or a `..` segment isn't shown but is counted.
- **Commits and stash:** `unpushed` with `commits` reads as "2 commits not pushed", and `stash` reads as "a stash".
- **Why:** The first reason that names no file and isn't the work itself (`changed`, `untracked`, `unpushed`, or `stash`) maps to a fixed sentence, such as `snapshots-off` to "Saving was off on this machine." A reason Chopin doesn't know reads "Chopin couldn't confirm they were saved." Chopin never shows the machine's own words.

For example, with seven changed files, two unpushed commits and saving off: "This session let its machine go after 4 hours idle. Files it hadn't saved there were dropped: `src/a.ts`, `src/b.ts`, `src/c.ts`, `notes.md`, `README.md` and 2 more, plus 2 commits not pushed. Saving was off on this machine."

A Planner that stays idle (no running turn and no open question) for 5 minutes yields its VM room when waiting work needs it and its latest Planner turn and all background job turns report `flushed: true`. A build or investigation of the Planner's own document doesn't wait the 5 minutes: after the Planner is idle with those turns saved, it yields its room at once. Chopin closes the link with `access-revoked`, ends credentials and tokens, and returns `yielded` on the connector poll, whose stop reason names the work that took the room, such as "MACHINE runs this document's build in the room its Planner had, so the Planner stopped once it had saved its work.", where `MACHINE` is the runner's label. A Planner whose latest turn reported `flushed: false` keeps its room until a later turn saves, so its document's build waits (see [Running builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)). Clients without `portable-idle` yield only after 4 hours idle to work no other VM can take, warning Chat that unsaved files were dropped. For the separate idle runner release timeout, see **Runner lifecycle** in [Hosted runner pool and `chopin` CLI](chopin-cli.md#the-pool).

### Capability catalog

With `capability-catalog`, send `capabilities` after `attached` or `resume` and whenever the catalog changes (`{ "catalog": {} }` clears it):

```text
{ "type": "capabilities", "catalog": {
    "models?": { "available": [{ "id": "", "name": "", "provider?": { "id": "", "name?": "" }, "description?": "", "thinkingLevels?": [""], "inputTypes?": [""] }], "default?": { "id": "", "thinkingLevel?": "" } },
    "commands?": [{ "name": "", "description?": "", "kind": "" }]
}, "catalogLaunch?": "" }
```

Strings pass verbatim. Include `"image"` in `inputTypes` for vision models. Initial turns wait up to 10 seconds for the first report.

### Images and files in a turn

With `attachments`, turns carry `PNG`, `JPEG`, `WebP`, and `GIF` images (only for models listing `"image"`) and UTF-8 text files (`mediaType: "text/plain"`), up to 20 files and **1 MiB** total raw bytes (`name` is an untrusted display label of at most 255 characters). Clients without `attachments` receive text inline and a note for omitted images.

With `retry-turn`, failed turns carry `"message": "ENTRY_ID"` (where `ENTRY_ID` is the Chat message entry ID) and retries add `"retry": true`. Discard failed-turn memory for that `message` ID before running the retry.

### Models through Chopin

With `ai-credentials` and `turn-launches` (required on pool runners), Chopin sends 12-hour per-payer grants on `start`, `fork`, and `ai` (see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)):

- Call each provider's `baseUrl` with `placeholder` in its authentication header and `launch` in `x-chopin-launch` (never exposed to sandboxed tools).
- Per session, apply every earlier `start`, `fork`, or `ai` grant before running `turn`; stop any lingering work if `payer` changes or `providers` empties. Same-payer renewals keep a 2-minute grace window.
- Honor explicit `turn.model` verbatim, and attach `x-chopin-launch` to every `/mcp` call made in a session's turn, the client's own calls included (such as an image it uploads for the turn). A call without a live launch only reads: every tool that changes a document or starts work answers `turn-required`.
- Probe `GET /api/v1/ai/launch` (`live` or `ended`) to distinguish ended launches from upstream `401` responses (see [Credential proxy and usage](hosted-agent.md#credential-proxy-and-usage)).

#### When the person's accounts change

With `ai-catalog`, send `{ "type": "ai-catalog" }` after `attached` or `resumed` to request a read-only 12-hour catalog launch (`403 catalog-only` on inference; `410 account-changed` after a provider swap). Any account change invalidates prior catalogs until the client echoes the new `catalogLaunch` (`catalog-launches`) in `capabilities`. With `account-ids`, matching `(provider, account)` sets may publish a cached list immediately under the new `catalogLaunch` while refreshing.

### Stream parts, errors, tool images, and large reads

Streaming turn output and tool payloads follow these formats:

- **`part.part`:** Standard AI SDK `HarnessV1StreamPart` (`stream-start`, `text-*`, `reasoning-*`, `tool-input-*`, `tool-call`, `tool-result`, `finish-step`, `finish`, `error`). Client `tool-call` and `tool-result` frames require declared client tools (`"providerExecuted": true`).
- **Structured errors:** Failed client `tool-result` frames (`isError: true`) may return `{ "error": { "code", "kind?", "message" } }`. Chopin masks tokens and URLs; never include raw secrets.
- **Tool images:** Successful client `tool-result` frames may return `content` image blocks (`PNG`, `JPEG`, `WebP`, `GIF`, `AVIF`, `BMP`, or `ICO`; never SVG or HTML). `@chopin/agent-link/client` downscales images to stay under the 2 MiB frame cap.
- **Large document reads:** `read_plan`, `read_child`, and `orchestrate read` return paginated Markdown capped at 16,000 UTF-8 bytes (see [Reading a large document](hosted-agent.md#reading-a-large-document)).

## Questions

`input-request` (`questionnaire`, `confirm`, `select`, `input`, or `editor`; up to 16 open per link, 1–16 questions, up to 32 options, `preview` up to 16,000 characters, optional `block: { index, digest }`) opens shared Decision cards with no timeout. With `decision-option-previews`, options render Markdown `preview` blocks—including document images uploaded through `upload_plan_image` at `/images/SHA256.EXT` (where `SHA256` is the image digest and `EXT` is its file extension; uploads up to 16 MiB resize under 1 MiB, alt text up to 200 characters). With `resumable-sessions`, acknowledge every `input-result` (`answered`, `cancelled`, `expired`, or `failed`) with `input-received`.

## Closing, resumes, and handover

The following table lists the WebSocket close codes Chopin sends:

| Close code                                 | Preceded by                              | Meaning                                                                                 |
| ------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `1000` / `1001`                            | `detach` / none                          | Clean detach / ping timeout                                                             |
| `1008` / `1009`                            | `error`                                  | Malformed or protocol violation / frame larger than 2 MiB                               |
| `1011` / `1012`                            | `refused` (`unavailable`) / `restarting` | Transient error / server restarting                                                     |
| `4401` / `4403` / `4404` / `4409` / `4426` | `refused`                                | Auth / forbidden or revoked / missing or archived / already attached / version mismatch |

<a id="resuming-after-a-dropped-link"></a>

### Resume after a dropped link

With `resumable-sessions`, reconnect with the same account, send `attach`, and send `resume` as the **first message** after `attached`, listing held `sessions` and pending `requests`. The server replies `resumed` and replays unacknowledged `input-result` frames; destroy any local sessions absent from `resumed`.

#### When the server is restarting

With `restart-notice`, the server sends `restarting` (`reconnectWithinMs`) before closing with `1012`. Reconnect immediately and retry `resume` every 250 ms on `retry: true` until `reconnectWithinMs` elapses. Active holds survive graceful restarts in `planner_link_holds` for `HANDOVER_PLANNER_WINDOW_MS` (10 seconds); pool `chopin_p_` credentials re-authenticate immediately. Rotating a paired machine's token closes Planner logins made under the replaced token. Delayed cleanup leaves credentials and active logins made under a later token in place.

### A turn across a restart

With `turn-handover` and `resumable-sessions`, the outgoing server finishes in-flight write tools, sends `turn-handover` (`after` and `withinMs`), and saves state. The client keeps the turn running across `1012`, queues frames with `seq > after`, and lists the turn in `resume.turns`. The new server replies `resumed` with `{ session, turn, after }`, replays write results, and resumes streaming. If the outgoing server had taken the turn back after a crash (see the next section), a write from before the crash that you haven't sent again yet isn't replayed: the new server answers it when you send its call again, and never runs it a second time.

### A turn when the server stops without warning

A server that is killed sends no `turn-handover`, so without `turn-reattach` its running turn ends with the link. With `turn-reattach`, Chopin arms each Planner turn it can take back, which is a turn in the document's Chat and not one in a comment thread: the `turn` frame carries `reattachWithinMs` (120000, which is 2 minutes). Before Chopin sends an armed turn, it saves what the next server process needs to take the turn back. It also saves each write host call's start before it runs the call, and the call's result before it answers. When a save fails, Chopin sends `abort` for the turn and leaves that call unanswered.

To keep an armed turn alive across a server that stops without warning, follow these rules:

- **Keep its frames:** Keep every numbered frame of the armed turn, its `turn-end` too, and still send each one as it comes. A `turn-applied` frame says the server saved the turn through frame `after`, so you can drop the frames up to it. Chopin takes an armed turn back from its first frame, so it sends `turn-applied` only after the turn has ended, Chopin has saved its reply, and Chopin keeps nothing more of it: `after` is the turn's last frame, and you can forget the turn.
- **Keep it running:** When the link closes with no `turn-handover`, keep the turn running, keep its host calls open, and hold back the frames it makes after the close.
- **Resume it:** Reconnect, and list the turn in `resume.turns`. Retry `resume` every 250 ms until `reattachWithinMs` passes. The server replies `resumed` with `{ session, turn, after }`. Send every kept frame after `after` again, in order, then go on sending live frames.
- **End it:** Abort the turn when no `resumed` lists it within `reattachWithinMs`.
- **Cap it:** Stop keeping frames when they pass your memory limit (32 MiB in the reference client). The turn is then no longer armed, and it ends with its link as it would without the feature.

Arming covers a server that stops, not a link that drops while the server runs on. Then the server ends the turn as it would without `turn-reattach`: its `resumed` doesn't list the turn, so you abort it.

The next server process writes the reply again from the frames you send. It answers each write host call the turn made before as that call came out, and never runs it again. If the old process was killed before it saved how a write came out, the call's result is an error that says it isn't known whether the write applied. Read host calls run again. If no client takes the turn back in time, Chopin ends it in Chat and says why it stopped, however little of the reply it saved, with Retry when the turn answered a person's message. A turn that had ended, whose reply Chopin saved before it stopped, isn't taken back: `resumed` doesn't list it.

## Planner backend commands

Pool VMs start `--planner-command "CMD"` (where `CMD` is the Planner command line, split by POSIX quoting without shell expansion) per document and supply a 15-minute `chopin_p_` credential minted through `POST /api/connector/planner` (requiring the requester's live sign-in plus `ai-credentials` and `turn-launches`; see [Guest launches](github-app-identity.md#guest-launches)).

The connector renews the credential 5 minutes before it expires, naming the document by its ID as the launch did. `chopin` `0.0.68` and earlier name it by its address instead; Chopin accepts an address only for a document whose Planner it told that machine to run, so a document Chopin took from the machine or runs elsewhere isn't found. A refused renewal stops the Planner, and the connector log records Chopin's refusal reason.

Each Planner launch receives operator `--env` values plus the following environment variables:

| Variable                                                                              | Value                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHOPIN_URL` / `CHOPIN_DOCUMENT`                                                      | Server origin and assigned document locator.                                                                                                                                                                                                                                                                                                                                                                                      |
| `CHOPIN_PLANNER_TOKEN_FILE`                                                           | Mode-`0600` file for the Planner link credential. For launches declaring `relay-credentials`, holds a per-launch JSON stand-in (`{"url":"http://host.chopin.internal:PORT/KEY/planner","token":"chopin_relay_planner_…"}`) while the connector holds and renews `chopin_p_` in memory (`CHOPIN_PLANNER_TOKEN` is omitted). Non-declaring launches also receive `CHOPIN_PLANNER_TOKEN` and the raw `chopin_p_` token in this file. |
| `CHOPIN_CHECKOUT` / `CHOPIN_WORKTREE`                                                 | Read-only clone source and writable persistent clone inside the sandbox.                                                                                                                                                                                                                                                                                                                                                          |
| `CHOPIN_GITHUB_TOKEN` / `CHOPIN_GITHUB_TOKEN_EXPIRES_AT` / `CHOPIN_GITHUB_TOKEN_FILE` | 1-hour GitHub App token and mode-`0600` file refreshed 25 minutes early; omitted when `CHOPIN_GITHUB_TOOLS=1`.                                                                                                                                                                                                                                                                                                                    |
| `CHOPIN_GITHUB_TOOLS`                                                                 | Set to `1` when proxy pushes are active, `github-tools` and `relay-git` are declared, and the server advertises `githubTools`; unset otherwise.                                                                                                                                                                                                                                                                                   |
| `CHOPIN_MCP_TOKEN_FILE`                                                               | Mode-`0600` scoped `/mcp` credential file renewed with the Planner credential. For launches declaring `relay-credentials`, holds a per-launch JSON stand-in (`{"url":"http://host.chopin.internal:PORT/KEY/mcp","token":"chopin_relay_mcp_…"}`) while the connector holds the real `/mcp` token in memory; non-declaring launches receive the raw token.                                                                          |

The backend connects to `/api/v1/agent` (advertising `ai-credentials` and `turn-launches` when `CHOPIN_AI=chopin`), works inside `CHOPIN_WORKTREE`, closes sessions cleanly on a final `refused`, and keeps nothing critical solely in memory (stopping sends no grace signal on Linux and gives 5 seconds on Windows). When a document is archived or deleted, the connector removes its Planner slot, including the disk, tokens, and agent state.

### Using stand-in credential files

When a launch declares `relay-credentials` (`--planner-uses relay-credentials` for a Planner, or `_meta["chopin/uses"]` for an ACP agent), `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_PLANNER_TOKEN_FILE` each contain a single-line JSON object instead of a raw Chopin token:

```json
{ "url": "http://HOST:PORT/KEY/mcp", "token": "chopin_relay_mcp_…" }
```

Replace `HOST` with the host the sandbox uses to reach the connector (`host.chopin.internal` inside an MXC or Windows sandbox, or `127.0.0.1` on loopback), `PORT` with the launch relay port, and `KEY` with the per-launch 256-bit path key. `CHOPIN_PLANNER_TOKEN_FILE` uses the `/planner` path suffix and the `chopin_relay_planner_` prefix.

To connect with stand-in files:

1. Parse the JSON object from `CHOPIN_MCP_TOKEN_FILE` or `CHOPIN_PLANNER_TOKEN_FILE`. If the file starts with a plain token (non-declaring connector), send that token to `CHOPIN_URL` as before.
2. For `/mcp` tool calls, send HTTP `POST`, `GET`, or `DELETE` requests to `url` with `Authorization: Bearer <token>` (and `x-chopin-launch` on `turn-launches` clients). Never send a `chopin_relay_` stand-in directly to `CHOPIN_URL`.
3. For the Planner link, convert `url`'s `http:` scheme to `ws:` and open a WebSocket with subprotocol `chopin.agent.v1`, header `Chopin-Agent-Features` (see [Features (`Chopin-Agent-Features`)](#features-chopin-agent-features)), and header `Authorization: Bearer <token>`.
4. Keep the stand-in's `url` and `token` stable for the life of the launch while the connector renews the real credentials in memory behind them. On disk, the connector may rewrite `CHOPIN_MCP_TOKEN_FILE` with the same stand-in on renewal and removes it if the MCP token expires without renewal or the run ends; `CHOPIN_PLANNER_TOKEN_FILE` stays across transient expiry while the connector can still renew and is removed on a permanent refusal, guest-kind change, or launch stop. Re-read the file before reconnecting so a Planner woken from a memory snapshot picks up the new relay's `url` and `token`.
5. Handle relay refusals distinctly from Chopin refusals: `401` (`{"code":"invalid-token"}`) means the stand-in is missing, mismatched, or the launch's real token expired; `404` (`{"code":"no-launch"}`) means the launch ended or the connector restarted and invalidated all prior stand-ins.

### When a Planner moves to another machine

When an idle Planner yields (see [Idle Planners and saved turns](#idle-planners-and-saved-turns)), Chopin closes its link (`access-revoked`) and gives the backend up to 30 seconds to close sessions. The connector removes that workspace, its tokens, and its local state. On the next pool VM, the backend reopens its session. With [snapshot images](self-hosting.md#planner-snapshot-store-snapshot_store_url), the connector restores the saved files from the snapshot store using the generation in Chopin's signed record.

A move doesn't carry the following local state:

- Git stashes, reflog, staged-versus-unstaged distinctions, and other local branches.
- Git-ignored files, build outputs, files larger than 5 MiB, and Atomic-denied secret files (`.env*` and keys).
- Untracked nested repositories and submodule changes (commit and push submodules before going idle).
- `/tmp`, non-Atomic agent sessions, and in-memory thread fork history.

### Plan sources

Backends that commit plan source files in `CHOPIN_WORKTREE` push the branch and call Model Context Protocol (MCP) `record_plan_source` (`id`, `revision`, `branch`, and 40-character `commit` SHA) using `CHOPIN_MCP_TOKEN_FILE`, from within the turn and with its launch in `x-chopin-launch` on `turn-launches` clients. Chopin verifies the commit on GitHub, keeps the newest 20 revisions, and starts builds at or after `revision` from that commit. Mark readiness with `set_plan_state` (see [Mark the plan draft or ready](mcp-tools.md#mark-the-plan-draft-or-ready-with-set_plan_state)).
