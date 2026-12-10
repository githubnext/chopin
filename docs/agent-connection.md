# Agent connection

This wire reference is for engineers who build or maintain a remote Planner backend that connects to Chopin under `HARNESS=remote` (`/api/v1/agent`, subprotocol `chopin.agent.v1`). The remote client runs the AI model. Chopin owns the document, the Decisions, the permissions, and the host tools. For the behavior of the Planner on the server, see [Remote Planner](hosted-agent.md#remote-planner). For the settings of operators, see [The remote Planner](self-hosting.md#the-remote-planner). `@chopin/agent-link` (`packages/agent-link`) supplies the authoritative schemas, and a client with no dependencies (`@chopin/agent-link/client`).

To connect a remote Planner backend, implement these four lifecycle stages:

1. **Connect and complete the handshake:** Open a WebSocket to `/api/v1/agent` with `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer TOKEN`, and an optional `Chopin-Agent-Features`. Send `attach`, and wait for `attached`.
2. **Advertise capabilities:** Send `capabilities`. When you use the AI accounts of Chopin, you can send it after `ai-catalog`.
3. **Run sessions and turns:** Handle `start` and `fork`, `turn`, `steer`, `abort`, streaming `part` frames, `host-tool-call`, `input-request`, and `turn-end`.
4. **Continue across drops, deploys, and crashes:** Use `resumable-sessions`, `restart-notice`, `turn-handover`, and `turn-reattach` with `resume`.

## Endpoint, auth, features, and pings

Connect to `wss://ORIGIN/api/v1/agent`, where `ORIGIN` is the host name of Chopin. `ws:` is allowed only on loopback for development. The endpoint returns `404` unless `AGENT=on` and `HARNESS=remote`.

Each connection obeys these transport rules:

- **Upgrade headers:** Send `Sec-WebSocket-Protocol: chopin.agent.v1`, `Authorization: Bearer TOKEN`, and an optional `Chopin-Agent-Features`. Omit `Origin`, or match the exact origin of the server. `TOKEN` is one of these:
  - A token that Chopin issued for `ORIGIN/api/v1/agent` (`chopin_at_…`), from a browser sign-in or the device grant (see [The agent link and the device grant](authentication.md#the-agent-link-and-the-device-grant)).
  - The 15-minute `chopin_p_` credential of a pool runner. If it expired or is no longer valid, it gets `401` with the body "This Planner credential has expired or isn't valid any more. Read CHOPIN_PLANNER_TOKEN_FILE again and connect with the credential in it." Except in [local mode](authentication.md#local-device-flow-sign-in), `WWW-Authenticate` also carries it, with `error="invalid_token"`. As a result, read the file again before the next try.
  - The GitHub token of a person, until the server sets `GITHUB_BEARER=deny`.
- **HTTP statuses before the upgrade:** These statuses are possible:
  - `404`: `HARNESS` is not `remote`, or `AGENT` is not `on`.
  - `426`: `chopin.agent.v1` is missing.
  - `403`: a foreign `Origin`, or a refused admission.
  - `401`: no token, or a token that is not valid, expired, revoked, or refused. It can also be a token issued for a different resource, such as `/mcp`. Its `WWW-Authenticate` names the resource metadata of the agent link.
  - `503`: a transient GitHub error. With `Retry-After`, PostgreSQL did not answer while Chopin checked a `chopin_at_` token. Keep the token, and connect again.
- **Versions:** The wire version is `chopin.agent.v1` (`version: 1` in `attach`). Breaking changes use `chopin.agent.v2`.
- **Pings:** The server sends a WebSocket ping every 15 seconds (`AGENT_CONNECTION_PING_MS`). Any client frame proves that the client is alive. Silence for 120 seconds (`AGENT_CONNECTION_TIMEOUT_MS`) closes with code `1001`. The absolute silence cap is 15 minutes (`AGENT_CONNECTION_MAX_SILENCE_MS`).

### Features (`Chopin-Agent-Features`)

The server ignores unknown feature names. It lists the negotiated features in `attached.features`, which it omits if the header is not sent. The following table lists each supported feature name:

| Feature                    | Enables                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decision-option-previews` | Option `preview` Markdown and the `upload_plan_image` host tool.                                                                                  |
| `resumable-sessions`       | [Resumes](#resume-after-a-dropped-link) of sessions and open Decisions after unexpected drops.                                                    |
| `restart-notice`           | The [`restarting`](#when-the-server-is-restarting) frame before a `1012` restart close.                                                           |
| `capability-catalog`       | The [`capabilities`](#capability-catalog) report (models, levels, commands), and choices for each turn.                                           |
| `attachments`              | Structured [`attachments`](#images-and-files-in-a-turn) on `turn`.                                                                                |
| `session-forks`            | The `fork` frame, which branches Chat threads from an existing session or turn.                                                                   |
| `steer-turn`               | The `steer` frame for messages during a turn from the payer of the turn.                                                                          |
| `steer-unsent`             | With `steer-turn`: `unsent: true` on a `control-result` that refuses a `steer` whose turn ended. Chopin then runs the message as a separate turn. |
| `retry-turn`               | `message` and `retry: true` on `turn`, for clean retries.                                                                                         |
| `session-choice`           | With `capability-catalog`: `model` and `thinkingLevel` on `start` and `fork`.                                                                     |
| `ai-credentials`           | [AI launches](#models-through-chopin) for each session on `start`, `fork`, and `ai`.                                                              |
| `ai-catalog`               | With `ai-credentials`: a read-only `ai-catalog` launch at the attach.                                                                             |
| `catalog-launches`         | With `ai-catalog`: `catalogLaunch` IDs that correlate catalog grants and `capabilities`.                                                          |
| `account-ids`              | With `ai-credentials`: opaque `account` IDs on grants, for each connection.                                                                       |
| `turn-handover`            | With `resumable-sessions`: frames numbered with `seq`, and [live turn handover](#a-turn-across-a-restart).                                        |
| `turn-reattach`            | With `turn-handover`: [armed turns](#a-turn-when-the-server-stops-without-warning) that continue after a server that stops without warning.       |
| `turn-launches`            | With `ai-credentials`: `payer` launches for the own person of each turn (necessary on pool runners).                                              |
| `portable-idle`            | [`flushed`](#idle-planners-and-saved-turns) after each turn, so that saved idle Planners can move between pool VMs.                               |

## Frames and handshake

Each frame is a single UTF-8 JSON text message of **2 MiB** at most. These rules apply:

- Binary frames, unknown fields, and frames that are too large close with `1008` or `1009`. Extra keys in `capabilities.catalog` are ignored.
- IDs and names have 1–128 characters. Short fields have 128 characters at most.
- Notes, messages, and labels have 4,000 characters at most. Prompts, deltas, and inputs have 2 MiB at most.

Send `attach` as the first client frame, and wait for `attached` or `refused`:

```text
→ { "type": "attach", "version": 1, "document": "DOCUMENT_ID_OR_URL", "checkout?": { "origin?": "", "branch?": "", "head?": "" } }
← { "type": "attached", "version": 1, "document": { "id": "", "title": "", "repository": "owner/name", "url?": "" }, "features?": [], "payer?": "" }
← { "type": "refused", "code": "REFUSAL_CODE", "message": "", "retry?": true }
```

In this handshake:

- `DOCUMENT_ID_OR_URL` is the document UUID, or the Chopin document URL.
- `REFUSAL_CODE` is the machine-readable refusal reason of Chopin.

These rules apply to an attach:

- It needs write access and a live Chopin sign-in. Permissions are checked again before each `start` or `turn`, and every 5 minutes.
- One client holds a document at a time. If not, the attach gets `planner-attached`, with close code `4409`. The exception is a `resumable-sessions` takeover by the same account through `resume`.
- A clean `detach` holds the ownership for `PLANNER_ATTACH_GRACE_MS` (2 minutes). Unexpected drops with open questions hold with no time limit.

While no client is attached, `@chopin` and `invoke_planner` wait up to 20 seconds if a pool runner starts. After that, these rules apply:

- A Chat message waits in the line for the Planner.
- An `invoke_planner` instruction also waits, if two conditions are true. Chopin issued its token, and its sender is signed in to Chopin in a browser. See [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner).
- Each other request fails with `planner-not-attached`, and Chopin keeps nothing.
- In the handover window of a deploy, requests wait for `resume`.

## Server and client frames

The server sends the following JSON frames (`?` shows an optional field):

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

In `input-request`, `HEX64` is a SHA-256 block digest of 64 lowercase hexadecimal characters.

Each group of frames enforces these timing and protocol constraints:

- **`start` and `fork`:** Answer `started` or `start-failed` within 10 seconds. With `portable-idle`, which restores saved snapshots first, the limit is 30 seconds. These rules apply:
  - `code: "session-held"` (with `portable-idle`) tries again up to three times, every 30 seconds, while a different VM releases its Atomic session lock.
  - `isolated` sessions allow zero client tools and zero questions.
- **`turn`, `abort`, and `steer`:** Chopin counts a turn as received when the client sends any frame for it. These rules apply:
  - Answer `abort` with `turn-end` within 10 seconds, and fail pending host calls locally.
  - Answer `steer` with `control-result` within 10 seconds. The delivery is at most once, and only the payer of the turn can steer.
  - With `steer-unsent`, when the turn that the `steer` names no longer runs, answer `ok: false` with `unsent: true`. Nothing of the message got to the turn, and Chopin then runs it as a separate turn.
  - Do not set `unsent` when your turn had the message, even if it failed to accept it. Chopin then shows the message as possibly not read, and never sends it again.
- **`seq` (`turn-handover`):** Strictly increasing integers, starting at `1` for each turn, on `tools`, `part`, `host-tool-call`, and `turn-end`.
- **Legacy workflow fields:** `runs`, `run-stage-deltas`, `workflowRunId`, `workflowStageId`, and `rootRunId` are refused as `malformed-message`.

<a id="moving-an-idle-planner"></a>

### Idle Planners and saved turns

With `portable-idle`, the client sends `flushed` after the `turn-end` of each turn, including `isolated` background job turns. A later `flushed` for the same turn replaces an earlier one:

- **`flushed: true`:** The client saved the files of the turn, and closed the session. These rules apply:
  - For a launch with an image grant, `snapshot` names the committed manifest, `generation` is its number, and `attestation` carries the signed `checkpoint` of the helper.
  - Chopin checks the helper key, the document, the chain, the generation, the base, and the turn. It records a new generation only for a turn that it gave this lease. It stores the SHA-256 of the manifest from the snapshot store.
  - A missing or invalid attestation, or a manifest that cannot be read or does not match, leaves the files unsaved.
  - A late valid checkpoint moves the record forward, but does not mark a later turn as saved.
  - Launches without an image grant report saves without an attestation.
- **`flushed: false`:** The latest capture omitted items (`omitted`, up to 32 entries with a short reason, a relative `path`, `bytes`, or `commits`).

Chopin keeps the `omitted` of the own latest `flushed: false` of the Planner with its runner, in storage. It keeps it until a later `flushed` replaces it, or a new turn starts. Chopin does not release a runner while its Planner has unsaved files. Idle time, the 12-hour limit, and a change of needs do not stop that Planner. The files go only when the VM stops, or when the Planner does not connect again after a server restart. Then the Chat notice names what was dropped, and why:

- **Files:** Up to five paths relative to the repository, shown as inline code and cut to 200 characters, and then how many more. Chopin counts some paths, but does not show them. These paths have one of these items:
  - A control or format character, or a line or paragraph separator.
  - A backtick.
  - A leading `/` or `\` (a root, or on Windows a network share), or a drive letter.
  - A `..` segment.
- **Commits and stash:** `unpushed` with `commits` shows as "2 commits not pushed", and `stash` shows as "a stash".
- **Why:** The first reason that names no file, and that is not the work itself (`changed`, `untracked`, `unpushed`, or `stash`), maps to a fixed sentence. Chopin never shows the own words of the machine. For example:
  - `snapshots-off` shows as "Saving was off on this machine."
  - A reason that Chopin does not know shows as "Chopin couldn't confirm they were saved."

For example, with seven changed files, two unpushed commits and saving off: "Files it hadn't saved there were dropped: `src/a.ts`, `src/b.ts`, `src/c.ts`, `notes.md`, `README.md` and 2 more, plus 2 commits not pushed. Saving was off on this machine."

An idle Planner has no running turn and no open question. It gives its VM room after 5 minutes when two conditions are true. Work that waits needs the room. Its latest Planner turn and all background job turns report `flushed: true`. These rules apply:

- A build or an investigation of the same document does not wait the 5 minutes. It claims the room immediately after those turns save.
- Chopin closes the link with `access-revoked`, ends credentials and tokens, and returns `yielded` on the connector poll. `MACHINE` is the runner label in this example: "MACHINE runs this document's build in the room its Planner had, so the Planner stopped once it had saved its work."

A Planner whose latest turn reported `flushed: false` keeps its room until a later turn saves. The build of its document then waits (see [Run builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)). Clients without `portable-idle` never give their room, because Chopin cannot know that their files are saved. For the separate idle runner release timeout, see **Runner lifecycle** in [Hosted runner pool and `chopin` CLI](chopin-cli.md#the-pool).

### Capability catalog

With `capability-catalog`, send `capabilities` after `attached` or `resume`, and each time the catalog changes. `{ "catalog": {} }` clears it:

```text
{ "type": "capabilities", "catalog": {
    "models?": { "available": [{ "id": "", "name": "", "provider?": { "id": "", "name?": "" }, "description?": "", "thinkingLevels?": [""], "inputTypes?": [""] }], "default?": { "id": "", "thinkingLevel?": "" } },
    "commands?": [{ "name": "", "description?": "", "kind": "" }]
}, "catalogLaunch?": "" }
```

Strings stay without changes. For vision models, include `"image"` in `inputTypes`. First turns wait up to 10 seconds for the first report.

### Images and files in a turn

With `attachments`, turns carry images and text files. These rules apply:

- Images are `PNG`, `JPEG`, `WebP`, and `GIF`, only for models that list `"image"`.
- Text files are UTF-8 (`mediaType: "text/plain"`).
- A turn carries up to 20 files, and **1 MiB** of raw bytes in total.
- `name` is a display label that is not trusted, of 255 characters at most.
- Clients without `attachments` get text inline, and a note for omitted images.

With `retry-turn`, failed turns carry `"message": "ENTRY_ID"`, where `ENTRY_ID` is the entry ID of the Chat message. Retries add `"retry": true`. Before you run the retry, discard the memory of the failed turn for that `message` ID.

### Models through Chopin

With `ai-credentials` and `turn-launches`, Chopin sends 12-hour grants for each payer on `start`, `fork`, and `ai`. Pool runners need both features. See [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on). These rules apply:

- Call the `baseUrl` of each provider with `placeholder` in its authentication header, and `launch` in `x-chopin-launch`. Never show `launch` to sandboxed tools.
- For each session, apply each earlier `start`, `fork`, or `ai` grant before you run `turn`. Stop all remaining work if `payer` changes or `providers` becomes empty. Renewals for the same payer keep a grace window of 2 minutes.
- Use an explicit `turn.model` exactly as it is.
- Attach `x-chopin-launch` to each `/mcp` call made in a turn of a session. This includes the own calls of the client, for example an image that it uploads for the turn. A call without a live launch can only read. Without a live launch, each tool that changes a document or starts work answers `turn-required`.
- To tell ended launches from upstream `401` responses, probe `GET /api/v1/ai/launch` (`live` or `ended`). See [Credential proxy and usage](hosted-agent.md#credential-proxy-and-usage).

<a id="when-the-persons-accounts-change"></a>

#### When the accounts of the person change

With `ai-catalog`, send `{ "type": "ai-catalog" }` after `attached` or `resumed`, to request a read-only 12-hour catalog launch. These rules apply:

- Inference on a catalog-only launch gets `403 catalog-only`, also after the account changes.
- A model-list request on an old grant gets `410 account-changed` when the connected account no longer matches that grant. The provider name does not have to change.
- Any change of accounts makes earlier catalogs not valid, until the client repeats the new `catalogLaunch` (`catalog-launches`) in `capabilities`.
- With `account-ids`, matching `(provider, account)` sets can publish a cached list immediately under the new `catalogLaunch`, while the list refreshes.

### Stream parts, errors, tool images, and large reads

Streaming turn output and tool payloads use these formats:

- **`part.part`:** The standard AI SDK `HarnessV1StreamPart` (`stream-start`, `text-*`, `reasoning-*`, `tool-input-*`, `tool-call`, `tool-result`, `finish-step`, `finish`, `error`). Client `tool-call` and `tool-result` frames need declared client tools (`"providerExecuted": true`).
- **Structured errors:** Failed client `tool-result` frames (`isError: true`) can return `{ "error": { "code", "kind?", "message" } }`. Chopin masks tokens and URLs. Never include raw secrets.
- **Tool images:** Client `tool-result` frames that succeed can return `content` image blocks: `PNG`, `JPEG`, `WebP`, `GIF`, `AVIF`, `BMP`, or `ICO`, never SVG or HTML. `@chopin/agent-link/client` makes images smaller, so that they stay below the frame cap of 2 MiB.
- **Large document reads:** `read_plan`, `read_child`, and `orchestrate read` return paginated Markdown, capped at 16,000 UTF-8 bytes (see [Reading a large document](hosted-agent.md#reading-a-large-document)).

## Questions

`input-request` opens shared Decision cards, with no timeout. These rules apply:

- The kinds are `questionnaire`, `confirm`, `select`, `input`, and `editor`.
- A link has up to 16 open requests. A request has 1–16 questions, and up to 32 options. A `preview` has up to 16,000 characters. An optional `block: { index, digest }` anchors the request.
- With `decision-option-previews`, options show Markdown `preview` blocks. These can include document images uploaded through `upload_plan_image` at `/images/SHA256.EXT`, where `SHA256` is the image digest and `EXT` is its file extension. Uploads of up to 16 MiB are resized below 1 MiB. Alt text has up to 200 characters.
- With `resumable-sessions`, acknowledge each `input-result` (`answered`, `cancelled`, `expired`, or `failed`) with `input-received`.

<a id="closing-resumes-and-handover"></a>

## Close codes, resumes, and handover

The following table lists the WebSocket close codes that Chopin sends:

| Close code                                 | Preceded by                              | Meaning                                                                                 |
| ------------------------------------------ | ---------------------------------------- | --------------------------------------------------------------------------------------- |
| `1000` / `1001`                            | `detach` / none                          | Clean detach / ping timeout                                                             |
| `1008` / `1009`                            | `error`                                  | Malformed message or protocol violation / frame larger than 2 MiB                       |
| `1011` / `1012`                            | `refused` (`unavailable`) / `restarting` | Transient error / server restarts                                                       |
| `4401` / `4403` / `4404` / `4409` / `4426` | `refused`                                | Auth / forbidden or revoked / missing or archived / already attached / version mismatch |

<a id="resuming-after-a-dropped-link"></a>

### Resume after a dropped link

With `resumable-sessions`, do these steps:

1. Reconnect with the same account, and send `attach`.
2. Send `resume` as the **first message** after `attached`. List the held `sessions` and the pending `requests`.
3. The server replies `resumed`, and sends again the `input-result` frames that were not acknowledged. Destroy each local session that is absent from `resumed`.

#### When the server is restarting

With `restart-notice`, the server sends `restarting` (`reconnectWithinMs`) before it closes with `1012`. These rules apply:

- Reconnect immediately. Try `resume` again every 250 ms on `retry: true`, until `reconnectWithinMs` passes.
- Active holds stay across graceful restarts in `planner_link_holds`, for `HANDOVER_PLANNER_WINDOW_MS` (10 seconds).
- Pool `chopin_p_` credentials authenticate again immediately.
- A rotation of the token of a paired machine closes the Planner logins made under the replaced token. Delayed cleanup does not touch credentials and active logins made under a later token.

### A turn across a restart

With `turn-handover` and `resumable-sessions`, these steps occur:

1. The outgoing server finishes the write tools in progress, sends `turn-handover` (`after` and `withinMs`), and saves the state.
2. The client keeps the turn running across `1012`. It keeps the frames with `seq > after` in a queue, and lists the turn in `resume.turns`.
3. The new server replies `resumed` with `{ session, turn, after }`, sends the write results again, and continues the stream.

The outgoing server can have taken the turn back after a crash (see the next section). Then a write from before the crash that you did not send again yet is not sent again. The new server answers it when you send its call again, and never runs it a second time.

### A turn when the server stops without warning

A server that is killed sends no `turn-handover`. As a result, without `turn-reattach`, its running turn ends with the link. These rules apply with `turn-reattach`:

- Chopin arms each Planner turn that it can take back: a turn in the Chat of the document, not one in a comment thread. The `turn` frame carries `reattachWithinMs` (120000, which is 2 minutes).
- Before Chopin sends an armed turn, it saves what the next server process needs to take the turn back.
- It also saves the start of each write host call before it runs the call, and the result of the call before it answers.
- When a save fails, Chopin sends `abort` for the turn, and does not answer that call.

To keep an armed turn alive across a server that stops without warning, obey these rules:

- **Keep its frames:** Keep each numbered frame of the armed turn, and also its `turn-end`. Still send each one when it comes. These rules apply:
  - A `turn-applied` frame tells that the server saved the turn through frame `after`. You can then drop the frames up to it.
  - Chopin takes an armed turn back from its first frame. As a result, it sends `turn-applied` only after the turn ended, Chopin saved its reply, and Chopin keeps nothing more of it. `after` is then the last frame of the turn, and you can forget the turn.
- **Keep it running:** When the link closes with no `turn-handover`, keep the turn running, and keep its host calls open. Hold back the frames that it makes after the close.
- **Resume it:** Reconnect, and list the turn in `resume.turns`. Try `resume` again every 250 ms until `reattachWithinMs` passes. The server replies `resumed` with `{ session, turn, after }`. Send again each kept frame after `after`, in sequence. Then continue to send live frames.
- **End it:** Abort the turn when no `resumed` lists it within `reattachWithinMs`.
- **Cap it:** The total bytes of the kept frames can become larger than your memory limit (32 MiB in the reference client). Then discard the replay buffer, and disarm the turn. Continue to send live frames while the link is connected. The turn then ends with its link, as it would without the feature.

Arming covers a server that stops. It does not cover a link that drops while the server continues to run. In that case, the server ends the turn as it would without `turn-reattach`. Its `resumed` does not list the turn, so you abort it.

The next server process writes the reply again from the frames that you send. These rules apply:

- It answers each earlier write host call with its saved outcome, and does not run it again. If the old process stopped before it saved the outcome, it returns an error that tells that the outcome is not known.
- Read host calls run again.

If no client takes the turn back in time, Chopin ends it in Chat, and tells why it stopped. It does this even if it saved only a small part of the reply. It offers **Retry** when the turn answered the message of a person. Chopin does not take back a turn whose reply it saved before it stopped. `resumed` does not list such a turn.

## Planner backend commands

Pool VMs start `--planner-command "CMD"` for each document. `CMD` is the command line of the Planner, split by POSIX quoting, without shell expansion. They supply a 15-minute `chopin_p_` credential, made through `POST /api/connector/planner`. This needs the live sign-in of the requester, and `ai-credentials` and `turn-launches` (see [Guest launches](github-app-identity.md#guest-launches)).

The connector renews the credential 5 minutes before it expires. It names the document by its ID, as the launch did. These rules apply:

- `chopin` `0.0.68` and earlier name it by its address. Chopin accepts an address only for a document whose Planner it told that machine to run. As a result, Chopin does not find a document that it took from the machine, or that runs in a different place.
- A refused renewal stops the Planner. The connector log records the refusal reason of Chopin.

Each Planner launch gets the `--env` values of the operator, and the following environment variables:

| Variable                                                                              | Value                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHOPIN_URL` / `CHOPIN_DOCUMENT`                                                      | The origin of the server, and the locator of the assigned document.                                                                                                                                                                                                                                                                                                                                                                                        |
| `CHOPIN_PLANNER_TOKEN_FILE`                                                           | A file with mode `0600` for the Planner link credential. For launches that declare `relay-credentials`, it holds a JSON stand-in for each launch (`{"url":"http://host.chopin.internal:PORT/KEY/planner","token":"chopin_relay_planner_…"}`), while the connector holds and renews `chopin_p_` in memory (`CHOPIN_PLANNER_TOKEN` is omitted). Launches that do not declare it also get `CHOPIN_PLANNER_TOKEN`, and the raw `chopin_p_` token in this file. |
| `CHOPIN_CHECKOUT` / `CHOPIN_WORKTREE`                                                 | The read-only clone source, and the writable persistent clone in the sandbox.                                                                                                                                                                                                                                                                                                                                                                              |
| `CHOPIN_GITHUB_TOKEN` / `CHOPIN_GITHUB_TOKEN_EXPIRES_AT` / `CHOPIN_GITHUB_TOKEN_FILE` | A 1-hour GitHub App token, and a file with mode `0600` that refreshes 25 minutes early. Omitted when `CHOPIN_GITHUB_TOOLS=1`.                                                                                                                                                                                                                                                                                                                              |
| `CHOPIN_GITHUB_TOOLS`                                                                 | Set to `1` when proxy pushes are active, `github-tools` and `relay-git` are declared, and the server advertises `githubTools`. Unset in other cases.                                                                                                                                                                                                                                                                                                       |
| `CHOPIN_MCP_TOKEN_FILE`                                                               | A file with mode `0600` with the scoped `/mcp` credential, renewed with the Planner credential. For launches that declare `relay-credentials`, it holds a JSON stand-in for each launch (`{"url":"http://host.chopin.internal:PORT/KEY/mcp","token":"chopin_relay_mcp_…"}`), while the connector holds the real `/mcp` token in memory. Launches that do not declare it get the raw token.                                                                 |

These rules apply to the backend:

- It connects to `/api/v1/agent`. It advertises `ai-credentials` and `turn-launches` when `CHOPIN_AI=chopin`.
- It works in `CHOPIN_WORKTREE`, and closes sessions cleanly on a final `refused`.
- It keeps nothing critical only in memory. A stop sends no grace signal on Linux, and gives 5 seconds on Windows.
- When a document is archived or deleted, the connector removes its Planner slot, including the disk, the tokens, and the agent state.

### Use stand-in credential files

A launch can declare `relay-credentials`: `--planner-uses relay-credentials` for a Planner, or `_meta["chopin/uses"]` for an ACP agent. Then `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_PLANNER_TOKEN_FILE` each contain a JSON object on one line, not a raw Chopin token:

```json
{ "url": "http://HOST:PORT/KEY/mcp", "token": "chopin_relay_mcp_…" }
```

Replace the following:

- `HOST`: The host that the sandbox uses to get to the connector. This is `host.chopin.internal` in an MXC or Windows sandbox, or `127.0.0.1` on loopback.
- `PORT`: The launch relay port.
- `KEY`: The 256-bit path key of the launch.

`CHOPIN_PLANNER_TOKEN_FILE` uses the path suffix `/planner` and the prefix `chopin_relay_planner_`.

To connect with stand-in files, do these steps:

1. Read `CHOPIN_MCP_TOKEN_FILE` or `CHOPIN_PLANNER_TOKEN_FILE`. Then do one of these steps:
   - If the file starts with a plain token, send that token to `CHOPIN_URL` as before. Do not parse it, and do not do the relay steps that follow. A file starts with a plain token when the launch does not declare `relay-credentials`, or when the connector does not support it. A connector that supports it still gives raw token files to a launch that does not declare it.
   - If the file holds the JSON form, parse the JSON object, and continue with the next steps.
2. For `/mcp` tool calls, send HTTP `POST`, `GET`, or `DELETE` requests to `url`, with `Authorization: Bearer RELAY_TOKEN`. `RELAY_TOKEN` is the parsed `token` field. On `turn-launches` clients, also send `x-chopin-launch`. Never send a `chopin_relay_` stand-in directly to `CHOPIN_URL`.
3. For the Planner link, change the `http:` scheme of `url` to `ws:`. Open a WebSocket with the subprotocol `chopin.agent.v1`, the header `Chopin-Agent-Features` (see [Features (`Chopin-Agent-Features`)](#features-chopin-agent-features)), and the header `Authorization: Bearer RELAY_TOKEN`.
4. Keep the `url` and the `token` of the stand-in stable for the life of the launch. The connector renews the real credentials in memory behind them. These rules apply on the disk:
   - At a renewal, the connector can write `CHOPIN_MCP_TOKEN_FILE` again with the same stand-in. It removes the file if the MCP token expires without a renewal, or if the run ends.
   - `CHOPIN_PLANNER_TOKEN_FILE` stays across a transient expiry while the connector can still renew. The connector removes it at a permanent refusal, a change of guest kind, or a stop of the launch.
   - Read the file again before you reconnect. As a result, a Planner that wakes from a memory snapshot gets the `url` and the `token` of the new relay.
5. Handle relay refusals separately from Chopin refusals:
   - `401` (`{"code":"invalid-token"}`): The stand-in is missing or does not match, or the real token of the launch expired.
   - `404` (`{"code":"no-launch"}`): The launch ended, or the connector restarted and made all earlier stand-ins not valid.

### When a Planner moves to another machine

When an idle Planner gives its room (see [Idle Planners and saved turns](#idle-planners-and-saved-turns)), these steps occur:

1. Chopin closes its link (`access-revoked`), and gives the backend up to 30 seconds to close sessions.
2. The connector removes that workspace, its tokens, and its local state.
3. On the next pool VM, the backend opens its session again. With [snapshot images](self-hosting.md#planner-snapshot-store-snapshot_store_url), the connector restores the saved files from the snapshot store. It uses the generation in the signed record of Chopin.

A move does not carry this local state:

- Git stashes, the reflog, the difference between staged and unstaged changes, and other local branches.
- Files that Git ignores, build outputs, files larger than 5 MiB, and secret files that Atomic denies (`.env*` and keys).
- Untracked nested repositories, and submodule changes. Commit and push submodules before the Planner becomes idle.
- `/tmp`, agent sessions other than Atomic, and the fork history of threads in memory.

### Plan sources

Backends that commit plan source files in `CHOPIN_WORKTREE` push the branch. Then they call Model Context Protocol (MCP) `record_plan_source` (`id`, `revision`, `branch`, and a 40-character `commit` SHA). They use `CHOPIN_MCP_TOKEN_FILE`, from within the turn. On `turn-launches` clients, they send the launch of the turn in `x-chopin-launch`. These rules apply:

- Chopin verifies the commit on GitHub, and keeps the newest 20 revisions.
- Builds at or after `revision` start from that commit.
- To mark readiness, use `set_plan_state` (see [Mark the plan draft or ready](mcp-tools.md#mark-the-plan-draft-or-ready-with-set_plan_state)).
