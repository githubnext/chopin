# Agent connection

When Chopin runs with `HARNESS=remote`, the AI model for a document's Planner does not run on the Chopin server. Instead, an external client (such as an agent on a user's laptop or a paired compute machine) connects to Chopin over a WebSocket at `/api/v1/agent` and acts as the document's Planner. Chopin keeps the document, Decisions, permissions, and server-side tools; the connected client runs the model.

**Lifecycle at a glance:**

1. **Connect & handshake:** Open a WebSocket to `/api/v1/agent` with subprotocol `chopin.agent.v1`, a GitHub bearer token (or a paired machine's `chopin_p_` Planner credential), and optional `Chopin-Agent-Features`. Send `attach` naming the document and wait for `attached`.
2. **Advertise capabilities:** Send `capabilities` listing your available models, reasoning levels, and slash commands (optionally requesting `ai-catalog` grants first if using Chopin's AI accounts).
3. **Run sessions and turns:** Chopin sends `start` (or `fork` for threads) followed by `turn` (and `steer` for mid-turn messages). The client streams `part` frames back, calls Chopin's document/repo tools via `host-tool-call`, opens Decision cards via `input-request`, and finishes each turn with `done`.
4. **Survive drops and restarts:** Clients advertising `resumable-sessions` (and `restart-notice`) reconnect with `resume` so open Decisions and sessions survive network drops and server deploys.

This page is the full wire reference for implementing a client. For server-side behavior see [Hosted agent](hosted-agent.md#remote-planner); for deployment flags see [Self-hosting](self-hosting.md#the-remote-planner).

`@chopin/agent-link` (`packages/agent-link`) contains the authoritative schemas and a zero-dependency client (`@chopin/agent-link/client`) built on JSON and standard `WebSocket`, tested in both Bun and Node.js.

## Endpoint and authentication

Open a WebSocket to `wss://<chopin origin>/api/v1/agent` (`ws:` only for a
loopback development server). It shares the application's origin and port with
`/ws` and `/mcp`, behind the same TLS-terminating proxy. The route exists only
when the server runs with `AGENT` on and `HARNESS=remote`. Otherwise every
request to it, upgrade or not, gets HTTP 404 before anything else is checked.

The upgrade request needs two headers:

- `Sec-WebSocket-Protocol` must offer `chopin.agent.v1`, the
  [subprotocol](https://www.rfc-editor.org/rfc/rfc6455#section-1.9) this page
  describes. It may offer others too. The server always answers with
  `chopin.agent.v1`.
- `Authorization: Bearer <GitHub token>`, the same bearer
  [local agent MCP](local-agent-mcp.md) uses.

It may also send `Chopin-Agent-Features`, naming optional [features](#features)
it wants.

```http
GET /api/v1/agent HTTP/1.1
Host: chopin.example
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Version: 13
Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==
Sec-WebSocket-Protocol: chopin.agent.v1
Authorization: Bearer <token>

HTTP/1.1 101 Switching Protocols
Upgrade: websocket
Connection: Upgrade
Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=
Sec-WebSocket-Protocol: chopin.agent.v1
```

Bun's and Node.js's built-in `WebSocket` take both as options:
`new WebSocket(url, { protocols: ["chopin.agent.v1"], headers })` (checked on
Node.js 24). Browsers cannot send the bearer. A client should not send an
`Origin` header. If it does, it must be the server's own origin.

The bearer may instead be a paired machine's Planner credential (see
[Planner backend commands](#planner-backend-commands)): `chopin_p_` followed by
43 base64url characters. It attaches only the document it was issued for, and
the account it attaches as is the machine's owner.

The server checks the request before upgrading and refuses over HTTP, so
nothing opens. It checks in this order:

| Status | Meaning                                                                                                                        |
| ------ | ------------------------------------------------------------------------------------------------------------------------------ |
| 404    | The server does not run `HARNESS=remote` with `AGENT` on                                                                       |
| 426    | The request does not offer `chopin.agent.v1`                                                                                   |
| 403    | A foreign `Origin`                                                                                                             |
| 401    | Missing or malformed bearer, GitHub rejected the token, or an unknown or expired Planner credential, or its machine is revoked |
| 403    | The account fails instance admission                                                                                           |
| 503    | GitHub is unavailable or rate limiting; retry later                                                                            |
| 500    | Any other admission failure                                                                                                    |

A 426 has a JSON body naming the subprotocols the server speaks:

```json
{ "code": "subprotocol-required", "supported": ["chopin.agent.v1"] }
```

### Versions

The subprotocol is the version. A breaking change to the messages gets a new
subprotocol, `chopin.agent.v2`, instead of changing `chopin.agent.v1`, and a
server lists every subprotocol it speaks in `supported`. A client offers the
ones it speaks.

The `version` in [`attach`](#handshake) is the same number: `1` for
`chopin.agent.v1`.

### Features

An additive change a client must know the server accepts is an optional
feature instead of a new version. The client names the features it wants,
comma-separated, in the upgrade request's `Chopin-Agent-Features` header:

```http
Chopin-Agent-Features: decision-option-previews, resumable-sessions
```

The server ignores names it does not know. When the request has the header,
`attached` carries `features`: the requested features this server supports,
possibly none. Without the header `attached` has no `features`, so a client
that validates `attached` strictly and never asks never sees the field. A server
from before features ignores the header and answers without `features`; a
client must then use none of them.

| Feature                    | What it allows                                                                                                                                                                |
| -------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decision-option-previews` | An option's [`preview`](#option-previews) as its own visual, and the `upload_plan_image` host tool                                                                            |
| `resumable-sessions`       | [Resuming](#resuming-after-a-dropped-link) the sessions and questions of a link that dropped unexpectedly                                                                     |
| `restart-notice`           | A [`restarting`](#server-to-client) message before the server closes the link with 1012, and the [client rule](#when-the-server-is-restarting) that follows it                |
| `capability-catalog`       | A [`capabilities`](#capability-catalog) report of the models, thinking levels and commands the client offers, and a person's choice of model and thinking level in the `turn` |
| `attachments`              | The images and text files a person sent with a message, in the `turn`'s [`attachments`](#images-and-files-in-a-turn)                                                          |
| `session-forks`            | A [`fork`](#server-to-client) message to branch a thread's Planner session from an earlier session and turn, multiplexed over the same connection                             |
| `steer-turn`               | A [`steer`](#server-to-client) message: a person's message for the turn the client is running, read at its next step                                                          |
| `retry-turn`               | A `turn`'s `message`, the Chat message it answers, and `retry` when it [runs a failed message again](#retrying-a-failed-turn)                                                 |
| `session-choice`           | With `capability-catalog`, the document's chosen `model` and `thinkingLevel` in [`start` and `fork`](#server-to-client), so a session the client makes opens on them          |
| `ai-credentials`           | An [AI launch](#models-through-chopin) in `start` and `fork`, and an `ai` message whenever it changes: stand-ins for the person's own AI accounts, reached through Chopin     |
| `ai-catalog`               | With `ai-credentials`, a [catalog launch](#listing-models-before-a-session) for the link, asked for with `ai-catalog`, that lists the account's models and runs none          |
| `catalog-launches`         | With `ai-catalog`, each `ai-catalog`'s `catalogLaunch`, and a `capabilities` report naming the one it was [listed through](#when-the-persons-accounts-change)                 |
| `account-ids`              | With `ai-credentials`, each granted provider's [`account`](#models-through-chopin): which of the person's connections of it the grant stands for                              |
| `turn-handover`            | With `resumable-sessions`, numbered turn frames (`seq`), and a running turn [handed to the next process](#a-turn-across-a-restart) when the server restarts                   |
| `turn-launches`            | With `ai-credentials`, a session's grants for [each turn's own person](#one-session-many-people), naming them in `payer`; without it only the link's person's turns run       |

### Pings

To detect silent network drops, the server sends a standard WebSocket ping frame (RFC 6455) every **15 seconds** (configurable via `AGENT_CONNECTION_PING_MS`). Standard WebSocket clients (Bun, Node.js, `ws`) answer with a pong automatically; pings are control frames, not JSON messages. Any incoming frame from the client counts as proof of life.

Timeout rules (configurable via `AGENT_CONNECTION_TIMEOUT_MS` and `AGENT_CONNECTION_MAX_SILENCE_MS`):

- **120-second idle timeout:** If the server hears nothing from the client for 120 seconds, it treats the link as dropped, closes it with code `1001` (`unresponsive`), and hands off to the normal drop rules in [Closing](#closing) and [Resuming after a dropped link](#resuming-after-a-dropped-link).
- **15-minute absolute silence cap:** While outbound frames are queued for a slow client, the server pauses pings (so they are not dropped behind a full queue) and extends the idle timer as the queue drains. Even if a proxy drains the queue, a client that sends zero frames (not even a pong) for **15 minutes** is closed. With a 16 MiB server send queue, any client reading at ~19 KiB/s or faster drains the queue and answers a ping inside 15 minutes.
- **Upload speed for large frames:** Pongs wait behind any frame currently uploading, and the server only sees a frame once it finishes arriving. Sending a max-size 2 MiB frame within the 120-second timeout requires at least ~17 to 20 KiB/s upload throughput; raise `AGENT_CONNECTION_TIMEOUT_MS` for slower links.

## Frames

Every message is one JSON object in one text frame, with a string `type`. A
frame may hold at most **2 MiB** (2,097,152 bytes) of UTF-8. Objects are strict:
a field this page does not list is refused, except inside a
[capability catalog](#capability-catalog), which is read as written. Binary frames are refused.

Shared limits, in characters unless stated:

| Kind  | Fields                                                                                                                                                                     | Limit      |
| ----- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| id    | `session`, `turn`, `request`, `toolCallId`, part `id`, `document.id` in `attached`                                                                                         | 1 to 128   |
| name  | tool names, `toolName`, `names` entries, `responseFormat.name`                                                                                                             | 1 to 128   |
| short | question `header`, `finishReason.raw`                                                                                                                                      | up to 128  |
| note  | `message`, every `title`, `error`, `responseFormat.description`, question text, option `label` and `description`, `choices` entries, `placeholder`, `initial`              | up to 4000 |
| text  | `prompt`, `instructions`, `delta`, `input`, and the model and level fields of the [capability catalog](#capability-catalog): `modelId`, `turn.model`, `turn.thinkingLevel` | the frame  |

Other fields state their own limits where they appear.

`?` marks an optional field. `json` is any JSON value.

## Handshake

The client's first message must be `attach`, and it must send nothing else
until the server answers with `attached` or `refused`.

```text
{ "type": "attach", "version": 1, "document": "<document id or URL>", "checkout?": { "origin?": "", "branch?": "", "head?": "" } }
```

- `version` is the protocol version the client speaks; this page is version `1`.
- `document` is a document id or its Chopin URL, at most 2048 characters.
- `checkout` describes the client's working tree: `origin` (up to 2048), `branch`
  (up to 256), `head` (up to 128). It is informational; the server does not
  verify it.

The server answers:

```text
{ "type": "attached", "version": 1, "document": { "id": "", "title": "", "repository": "owner/name", "url?": "" }, "features?": [] }
{ "type": "refused", "code": "<refusal code>", "message": "" }
```

`attached.document.repository` is `owner/name`, at most 257 characters, and
`url` at most 2048. `features`, present only when the client
[asked for features](#features), lists at most 16 names, each an ASCII letter or
digit then up to 127 letters, digits, `.`, `_` or `-`. After `refused` the server closes the connection.

### Ownership

Attaching makes the client the document's Planner and its account the
document's Planner owner. `attach` succeeds when all of these hold:

- The bearer's GitHub account has push or administration access to the
  document's repository. Pull access alone is refused with
  `repository-forbidden`.
- The same account is signed in to Chopin in a browser, on this server, since
  the server last started. Chopin's repository tools run with that sign-in's
  GitHub App token, never with the connection's bearer. Without one, `attach` is
  refused with `sign-in-required`; sign in at the server's origin and attach
  again.
- That sign-in also passes instance admission and has push or administration
  access to the repository.
- No other client holds the document's Planner (see below).

A client attached with a machine's Planner credential passes the same checks
with the machine's own GitHub authorization instead of a browser sign-in, so it
is never refused with `sign-in-required` and signing out of a browser does not
release it. Its credential must name the document it attaches; any other is
refused with `repository-forbidden`.

These are the checks every Planner owner passes. A document has one Planner at a
time. While a client is attached, any other `attach` for that document is
refused with `planner-attached`, and the `message` names the holder's GitHub login:

```text
octocat is connected to this document. A document has one agent connected at a time.
```

One exception serves a client that left a connection that died unnoticed. A client
that notices its network failed before Chopin does reconnects at once, while Chopin
still counts its old link as attached (up to the 120-second timeout in
[Pings](#pings), longer behind a buffering proxy). If both links belong to the same
account and offered `resumable-sessions`, Chopin answers the new `attach` with
`attached` but treats the new link as unconfirmed until its first message. A `resume`
naming a session the old link holds shows the client is the same one returning and
its old connection is gone: Chopin closes the old link as the unexpected drop it is,
keeps its work, and gives it to the new link, which then resumes as usual. Any other
first message, a `resume` naming nothing the old link holds, or another account, gets
`refused` with `planner-attached` after `attached`, and the old link is untouched. That
refusal is a decision, not a reason to retry. A document archived or deleted while the new
link waited for its first message is refused `document-archived`.
A browser-bearer client and a paired machine's backend never take each other's links.

When the connection closes by `detach`, or a socket drops with no
open question for the server to keep, its account keeps
the ownership for a grace period, 2 minutes unless the operator sets
`PLANNER_ATTACH_GRACE_MS`. During it the same account can attach again and keeps
the ownership; another account is refused with `planner-attached`, and the
`message` says until when the holder keeps it:

```text
octocat disconnected from this document and keeps it until 2026-10-10T19:42:00.000Z unless they connect again. A document has one agent connected at a time.
```

When the grace period ends the ownership is released and any eligible account
can attach. The grace period is a lease on the ownership of a connection that is
no longer there, not a timeout on active work: it is 2 minutes by default and at
most one hour (`PLANNER_ATTACH_GRACE_MS` accepts 0 to 3600000), and it never runs
while a connection is attached.

A link that offered `resumable-sessions` and dropped unexpectedly while it held an
open question, or an answer its client had not acknowledged, runs no grace period at all. Its
account keeps the ownership, as the document's **disconnected** Planner, for as long
as its work is kept: until its client [resumes](#resuming-after-a-dropped-link) or something
explicit ends it (see [What still ends it for good](#resuming-after-a-dropped-link)).
Another account is refused with `planner-attached` and a `message` that says the
holder's connection dropped and its work is kept until it reconnects:

```text
octocat is connected to this document, and its connection dropped. Its work is kept until it reconnects. A document has one agent connected at a time.
```

A server restart releases every attachment and ownership at once; reattach after
it. What a disconnected link kept does not survive that: see
[After a server restart](#after-a-server-restart).

The server checks the account's admission and push or administration access
again before every `start` and every `turn`, and every 5 minutes while the connection
is attached. Once either is lost, or the document is archived or deleted, it
sends `refused` with `access-revoked` and closes the connection with 4403; the turn
that triggered the check fails. A GitHub outage during a periodic check leaves
the connection open. A process that is restarting checks nothing more from the moment it begins
to stop, and refuses no connection with `access-revoked` even for a check that was already under
way: it hands each attachment to the next process, which checks it again when the client resumes.

The ownership also ends, without a grace period, when the browser sign-in it
rests on ends or the document's Planner is reset. The server then sends
`refused` and closes an attached connection at once, and any eligible account,
including the same one, can attach again immediately:

| Cause                                                                                                                                                                                                                                  | Refusal code       | Close code |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------- |
| The owner's browser sign-in signs out or expires                                                                                                                                                                                       | `sign-in-required` | 4401       |
| The machine whose credential attached it is disconnected, or GitHub refuses its authorization                                                                                                                                          | `access-revoked`   | 4403       |
| Chopin started it on a machine and moved it to another, or stopped it: a new machine choice or favorite, the document unused for 30 minutes (a Planner replying or waiting on a question is using it), or the machine lost push access | `access-revoked`   | 4403       |
| A repository writer resets the document's Planner                                                                                                                                                                                      | `access-revoked`   | 4403       |
| The stored ownership no longer names this attachment's sign-in                                                                                                                                                                         | `access-revoked`   | 4403       |

The same checks before every `start` and `turn`, and the periodic one, also
find an expired sign-in or a released ownership that nothing reported; an
expired sign-in is reported as `sign-in-required` even when the stored
ownership already reads as released. An `@chopin` message or `invoke_planner`
call makes the same check first, so a connection it finds stale is closed this way and
the request is refused as [without an attached Planner](#without-an-attached-planner).
An `attach` that is still in progress when one of these causes lands, including
a reattach within the grace period, is refused with the same code and close code
instead of attaching; a fresh attach whose sign-in ends while the server checks
it is refused with `sign-in-required` (4401). The `message` says what happened:

```text
The Chopin browser sign-in that connected octocat to this document ended, so the connection was released. Sign in to Chopin at https://chopin.example in a browser as octocat, then connect again.
A repository writer reset this document's connection, so octocat is no longer connected. Connect again to resume.
This document's connection was released, so octocat is no longer connected. Connect again to resume.
```

| Refusal code           | Close code | Meaning                                                                |
| ---------------------- | ---------- | ---------------------------------------------------------------------- |
| `unsupported-version`  | 4426       | The server speaks another `version`                                    |
| `repository-forbidden` | 4403       | The account cannot push to or administer the document's repository     |
| `sign-in-required`     | 4401       | The account has no live Chopin browser sign-in, or it ended            |
| `planner-attached`     | 4409       | Another client holds the document's Planner; `message` names its login |
| `document-unavailable` | 4404       | No document matches, or it is being deleted                            |
| `document-archived`    | 4404       | The document is archived                                               |
| `access-revoked`       | 4403       | Access or the Planner ownership was lost after attaching (see above)   |
| `unavailable`          | 1011       | The server could not check the document or the account; `retry` is set |

Every code is a decision about this account or document, final for a client that is
resuming, except `unavailable`: Chopin could not decide, so the refusal carries
`"retry": true`, and such a client keeps what it holds and tries again with the same
`resume` on its own backoff. No retry is promised to succeed. An HTTP 503 at the upgrade
(GitHub unavailable or rate limiting) is the same kind of refusal. A refusal without
`retry`, and an `error`, ends what the client held.

### Without an attached Planner

On a server running `HARNESS=remote`, an `@chopin` message in the browser and
an MCP `invoke_planner` call for a document with no attached client are refused with
`planner-not-attached`, and nothing is kept for when a client attaches: no message is ever
held for a Planner (see [messages while the Planner works](hosted-agent.md#messages-while-the-planner-works)).
A document whose Planner is within its grace period, or disconnected with its work kept
(the message then says the machine is offline), counts as
unattached, and so
does one whose attached connection the request finds stale: its owner's browser
sign-in has ended or the stored ownership no longer names it. The request closes
that connection before it is refused.

When a paired machine is starting the document's Planner, the request first
waits up to 30 seconds for it to attach, and is refused only if it has not:

```text
Still connecting to @<login>'s machine. Try again in a moment.
```

Once the machine's backend has exited before attaching more than once in a row,
the refusal says why, from what its connector reported or, for a connector that cannot
say or a machine that has not answered in two minutes, from what Chopin saw itself (see
[Hosted agent](hosted-agent.md#remote-planner)), and still only names the login:

```text
Can't connect to @<login>'s machine: <reason>. Try again once that is fixed.
```

How often it was tried is never said: it connects, or it can't, and why.

If no machine is starting one, the message says how to get one, in plain words:
a machine is needed. Where Chopin runs Planners on paired machines:

```text
Connect a machine to get a reply. Choose one with the machine button, or run `chopin connect` on a machine that can reply.
```

Elsewhere it names the document URL:

```text
Connect a machine to get a reply. Connect an agent client to <document URL> over the agent connection from a session in a checkout of <owner/name>.
```

A document whose Planner is disconnected, or stepped away within its grace period, is refused
with the machine named by its owner's login, never by its own name. It says what happened to the message and what to do,
and nothing of keeping it, since nothing is kept for a machine that is away (the machine's own
work, its open questions and the answers it has not received, is kept, and the document says so where it shows the machine):

```text
@<login>'s machine is offline, so this message wasn't sent. Send it again when it's back.
```

Inside a deploy's hand-over window before the client has resumed, it says:

```text
Still connecting to @<login>'s machine, so this message wasn't sent. Send it again in a moment.
```

[Local agent MCP](local-agent-mcp.md#hand-an-instruction-to-the-planner) shows
how `invoke_planner` returns it. Once a client is attached, both arrive as
`turn`s on its connection.

## Server to client

```text
{ "type": "start", "session": "", "mode": "planner", "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "fork", "session": "", "mode": "planner", "from": { "session": "", "turn?": "" }, "model?": "", "thinkingLevel?": "", "ai?": {} }
{ "type": "ai", "session": "", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] } }
{ "type": "ai-catalog", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] }, "catalogLaunch?": "" }
{ "type": "turn", "session": "", "turn": "", "prompt": "", "instructions?": "", "model?": "", "thinkingLevel?": "", "attachments?": [{ "id": "", "name": "", "kind": "image", "mediaType": "", "size": 0, "data": "" }], "message?": "", "retry?": true, "tools": [], "responseFormat?": {} }
{ "type": "abort", "session": "", "turn": "" }
{ "type": "turn-handover", "session": "", "turn": "", "after": 0, "withinMs": 0 }
{ "type": "steer", "request": "", "session": "", "turn": "", "prompt": "" }
{ "type": "host-tool-result", "session": "", "turn": "", "toolCallId": "", "output": json, "isError?": true }
{ "type": "input-result", "request": "", "status": "answered", "value?": json, "message?": "" }
{ "type": "destroy", "session": "" }
{ "type": "restarting", "reconnectWithinMs": 0 }
{ "type": "error", "code": "malformed-message", "message": "" }
```

- `start` opens a Planner session. `mode` is `planner` for a Planner turn
  session or `isolated` for a background job's session, which may offer no
  tools of its own and gets no Decisions. Answer within **10 seconds**. A
  session refused with `start-failed` or not answered in time gets `destroy`,
  and any question asked for it meanwhile is withdrawn and answered
  `cancelled`.
- `model` and `thinkingLevel` on `start` and `fork` are sent only to a client
  that offered both `capability-catalog` and `session-choice`: the document's
  chosen model and level when the session opens, checked against the catalog
  the client last reported, as it spelled them, and the same `model` and
  `thinkingLevel` the session's first `turn` carries. Where nobody chose a
  model, `model` is the operator's `MODEL` when it is set, as in `turn`. A
  session that opens before a client that offered `capability-catalog` has sent
  `capabilities`, such as the first after it attaches or resumes, waits for the
  report, up to **10 seconds**, before `start` or `fork` is sent. They only
  open the session: make it on them, so whatever it does before its first
  turn, and any session the client makes again for the document on its own
  (after its process restarts, say), starts on them. A field present is what
  to run; a field absent means neither the document nor the operator names
  one, or the catalog no longer offers it: use the client's own default. They
  never outlast a turn. Every `turn` carries what it runs by the same rule, and
  a turn's absent `model` or `thinkingLevel` means the client's own default for
  it, even where `start` or `fork` named one: that is how a person choosing
  Default, or clearing the level, reaches a session Chopin keeps, as no new
  `start` is sent for it. Run each turn on its own fields alone.
- `ai` on `start` and `fork`, and the `ai` message, are sent only to a client that
  offered `ai-credentials`: see [Models through Chopin](#models-through-chopin).
- `ai-catalog`, with `ai-catalog`, carries the link's catalog grants once the client asked for
  them: see [Listing models before a session](#listing-models-before-a-session).
- `fork`, with `session-forks`, opens a thread's Planner session branched from
  `from.session` (and `from.turn` when named), preserving the conversation,
  tool results, compaction state and session memory up to that point. Answer
  with `started` or `start-failed` within **10 seconds**, exactly as for
  `start`. Once started, turns, host tools, questions, runs and `destroy`
  multiplex over the connection by `session`. A client that did not offer
  `session-forks` never receives `fork`; when a client answers `fork` with
  `start-failed` (such as when the source session is no longer held), Chopin
  falls back to `start` with the transcript up to the thread's root message.
- `turn` runs one turn. `tools` lists at most 256 of Chopin's host tools as
  `{ "name": "", "description?": "", "inputSchema?": {json schema} }`;
  `description` may be 64,000 characters. `instructions` is the Planner's
  system prompt for the turn. `model` is set when the operator configured
  `MODEL`, or, with `capability-catalog`, when a person chose a model from the
  [catalog](#capability-catalog) the client reported, which then replaces it.
  `thinkingLevel` is sent only with `capability-catalog`, and only when a person chose one.
  `attachments` is sent only with `attachments`, and only when the message that began the turn
  carried images or files (see [Images and files in a turn](#images-and-files-in-a-turn)).
  `message` and `retry` are sent only with `retry-turn` (see
  [Retrying a failed turn](#retrying-a-failed-turn)).
  Chopin counts a turn as received once the client sends a frame of it (`part`, `tools`,
  `host-tool-call` or `turn-end`). If the link drops before that, Chopin gives what the turn's
  prompt carried (what the room said, what threads told the Planner) to the next turn instead.
  `responseFormat` is `{ "type": "text" }` or
  `{ "type": "json", "schema?": {}, "name?": "", "description?": "" }`; for
  `json`, the turn's text must be that JSON.
- `abort` stops the turn. Answer with `turn-end`; after **10 seconds** the
  server ends the turn anyway. The server sends no `host-tool-result` for the
  turn's calls after `abort`, so settle any call still waiting as failed. A
  question the turn asked while it ran ends with it:
  the server withdraws its Decision and answers its `input-request` with
  `input-result` status `cancelled`, as a full Atomic Planner's Stop does, so a
  client whose question is still waiting can end the turn. One the turn asks
  after `abort`, before its `turn-end`, is answered `cancelled` at once, with its
  method's `cancelled` value (see [Questions](#questions)), and opens no
  Decision.
- `turn-handover`, with `turn-handover`, says the server is restarting and hands the running turn
  to the next process instead of aborting it; see [A turn across a restart](#a-turn-across-a-restart).
- `steer`, with `steer-turn`, gives the turn that is running a message a person sent to Chopin
  while it works, when no message waits in line before it: `prompt` is the message as the model
  should read it (the sender's handle first, `@bo: ...`), to be read at the turn's next step, after
  the tool calls of the step it is in and before its next call to the model, as an ordinary user
  message in the same turn. Answer with `control-result` within **10 seconds**: `ok: true` once the
  turn has taken it, `ok: false` with a `message` when it has not, because the turn has ended or
  the client has no way to hand it on. Chopin gives a message once: one whose answer is lost, or
  is `ok: false`, may have been read, so it is never given or started again, and Chat says it may
  not have been read, with Send again for its sender. A message Chopin could not hand over at all
  (the turn ended first) waits in Chopin's line, where it was sent, and starts a turn of its own,
  with the message as its `prompt`, once the turns ahead of it end. A client that did not offer the
  feature never receives one: a message sent while it works waits in that line the same way, and so does one sent once its turn is being stopped or
  finishing (after `abort`, or after its `turn-end` while Chopin finishes recording it). The line
  is saved with the document's Chat, so a client that reconnects, or a server that restarts, finds
  it waiting; see [Messages while the Planner works](hosted-agent.md#messages-while-the-planner-works).
- `host-tool-result` answers a `host-tool-call`. `output` is the tool's result
  as JSON. A failed call has `"isError": true` and `output`
  `{ "error": "<message>" }`; that includes a tool that threw, invalid input, a
  name outside the turn's `tools`, a call for a turn or session that has ended,
  and a result too large for one frame. A call Chopin's permission policy
  refuses has `output` `{ "type": "execution-denied", "reason?": "" }`.
- `input-result` answers an `input-request` (see [Questions](#questions)). With
  `resumable-sessions`, the client acknowledges every `input-result` it receives with
  `input-received` (see below).
- `destroy` ends the session; abandon its turn, its waiting host calls, and its
  questions. A client offering `session-forks` may retain the finished session's
  conversation history so a later `fork` naming `from.session` can branch from
  it, or answer `start-failed` once it has evicted it.
- `restarting`, with `restart-notice`, precedes a close with 1012 when the server is
  restarting. `reconnectWithinMs` is how long, in milliseconds, a new process is expected to
  take to take over; see [When the server is restarting](#when-the-server-is-restarting). A
  client that did not offer the feature never receives it.
- `error` precedes a close for a protocol violation (see [Closing](#closing)).

## Client to server

```text
{ "type": "started", "session": "" }
{ "type": "start-failed", "session": "", "message": "" }
{ "type": "tools", "session": "", "turn": "", "names": [], "seq?": 1 }
{ "type": "part", "session": "", "turn": "", "part": {}, "seq?": 2 }
{ "type": "host-tool-call", "session": "", "turn": "", "toolCallId": "", "toolName": "", "input": "{}", "seq?": 3 }
{ "type": "turn-end", "session": "", "turn": "", "status": "finished", "message?": "", "seq?": 4 }
{ "type": "input-request", "request": "", "session": "", "block?": { "index": 0, "digest": "sha256:<64 hex>" }, "input": {} }
{ "type": "input-cancel", "request": "" }
{ "type": "control-result", "request": "", "ok": true, "message?": "" }
{ "type": "detach" }
{ "type": "resume", "sessions": [{ "session": "", "requests": [""] }], "turns?": [{ "session": "", "turn": "" }] }
{ "type": "input-received", "request": "" }
{ "type": "capabilities", "catalog": {}, "catalogLaunch?": "" }
{ "type": "ai-catalog" }
```

`ai-catalog` belongs to the `ai-catalog` feature and is defined in
[Listing models before a session](#listing-models-before-a-session).
`resume` and `input-received` belong to the `resumable-sessions` feature and are defined in
[Resuming after a dropped link](#resuming-after-a-dropped-link) and below. `capabilities` belongs to
`capability-catalog` and is defined in [Capability catalog](#capability-catalog).

- `started` or `start-failed` answers `start`. Cut `message` here, in
  `turn-end`, `control-result`, and an `error` part to 4000 characters: a longer
  one is a malformed message and closes the connection.
- `tools` declares, before calling any of them, the client's own tools this turn
  may call (at most 256). A name may not repeat a host tool's name. An isolated
  session must declare none.
- `part` streams the turn (see [Stream parts](#stream-parts)).
- `host-tool-call` runs one of the turn's host tools in the server; `input` is
  its arguments as a JSON string. A `toolCallId` may be used once per turn,
  whether by a `host-tool-call` or a `tool-call` part, including after its call
  has finished or was answered with an error result; reusing one fails the turn
  without running the tool again. A name outside the turn's `tools` is answered
  with an error result.
- `turn-end` ends the turn: `finished`, `failed` (with `message` as the error
  shown), or `aborted`. Every turn needs exactly one. A host tool still running
  in the server when the turn ends is stopped, and a Decision it opened is
  withdrawn.
- `input-received`, with `resumable-sessions`, is `{ "type": "input-received", "request": "" }`:
  the client has the `input-result` for `request` and settled its question. Send it on
  receiving every `input-result`, including a repeated one for a question already settled,
  and nothing else is needed for it to be idempotent: a client ignores an `input-result`
  for a request it already settled, but still acknowledges it. Until it arrives, the server
  keeps the result, and the session that waits to deliver it, because a result written into
  a socket that died unnoticed reaches nobody. If the link drops first, the server keeps
  the result for the client's return and sends it again after `resumed` when `resume`
  still names the request; a request `resume` no longer names was settled, so the result is
  let go. Nothing but the acknowledgement releases it: no timer does, and neither does
  anything else the client sends or answers meanwhile, since such a frame can have crossed
  the result on the wire. A client with the feature that never acknowledges breaks it, and
  its session simply stays retained while the link is attached, as any session waiting on
  its client does, and moves to the outbox when the link closes.
  A client without the feature never sends it, and one that sends it anyway is a
  `protocol` violation.
- `input-request` and `input-cancel` ask and withdraw questions. A `request` id
  may not repeat on the connection, even after its question has its `input-result`.
  The server remembers every open id and the last 1,024 ids it received; a
  remembered id sent again is a `protocol` violation that closes the connection. Use
  fresh ids, such as UUIDs.
- `control-result` answers a `steer`, with `steer-turn`.
- `detach` closes the connection with code 1000. The account keeps the document's
  Planner for the grace period in [Ownership](#ownership). It ends everything the
  link held, even with `resumable-sessions`: only a link that drops without it keeps
  anything.
- `resume`, with `resumable-sessions`, is the first message after `attached`: the
  sessions the client still holds from a dropped link (see
  [Resuming](#resuming-after-a-dropped-link)). With `turn-handover`, `turns` names the turns it
  still runs from a `turn-handover`.
- `seq`, with `turn-handover`, numbers each `tools`, `part`, `host-tool-call` and `turn-end` of a
  turn: 1 for its first and one more for each after it, in the order the client sends them. On a
  link that offered the feature every one of those frames carries it, and on one that did not none
  does; either mistake is a `protocol` violation. A frame whose `seq` the server already applied is
  dropped, and one that skips a number fails the turn.

Messages for a session or turn that has ended are ignored, except a
`host-tool-call`, which gets an error result (`The turn has ended.` or
`The session has ended.`).

Chopin keeps no workflow runs of a client's: there is no message that reports one. An earlier
version of this connection had a `runs` report, the `run-stage-deltas` feature, `stop` and `resume`
for a session's runs, and `workflowRunId`, `workflowStageId` and `rootRunId` on `input-request`. A
server of this version refuses each of those fields and messages as `malformed-message`, and lists
no `run-stage-deltas` in `attached.features`, so a client that still sends them must stop first. A
client's own work that outlives its turn is its own to report in its replies.

### Capability catalog

With `capability-catalog`, a client sends one `capabilities` message telling Chopin which models, reasoning levels, and slash commands it supports so users can pick them in the Chat composer.

Design rules for catalogs:

- **Opaque strings, no arbitrary limits:** Chopin displays and echoes back model IDs, reasoning levels, and command names verbatim without parsing or normalizing spelling or casing (only the 2 MiB frame size bounds the catalog). Unknown extra fields are ignored rather than rejected, and only wrong JSON value types trigger a `malformed-message` error.
- **Empty IDs are skipped safely:** A model with an empty `id` (or an empty string in `thinkingLevels`, or a default with empty `id`) is skipped and logged rather than closing the link, so turns never receive an empty model or level.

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

- **When.** Send it right after `attached`, and after the `resume` of a resumable link, which stays
  the first message. Send it again whenever the client's offer changes, for example after the
  person signs in to another provider. Each report replaces the earlier one whole: a field left out
  is no longer offered, and `{ "catalog": {} }` withdraws everything. A client that offered the
  feature and does not report offers no choice, the same as a client from before the feature. Sending
  `capabilities` without having offered the feature is a `protocol` violation, and a catalog whose fields have the
  wrong type (listed below), a `malformed-message` one. The catalog is held with the link, not stored: after a
  server restart a resumed client sends it again. A client that lists its models through
  [catalog launches](#listing-models-before-a-session) reports them through one of the person's
  accounts as they are now: see [When the person's accounts change](#when-the-persons-accounts-change).
- **`models.available`** lists the models in the order to show them within a provider, as many as the
  frame holds (Atomic's own list runs past 1,700).
  `id` is the exact string the client wants back as a turn's `model`; Chopin never parses, bounds
  or normalizes it, and skips an entry whose `id` is empty. `name` is what a person reads. `provider` groups models in the picker: `id`
  groups, `name` (default: `id`) labels the group, and a model with no `provider` is listed without a
  group. `description` is one line of text. Chopin shows names and descriptions as text, never as
  Markdown. A model listed twice stays listed twice, in the order given; a choice of its `id` is
  the first entry's.
- **`thinkingLevels`** are the levels of reasoning this model supports, as strings in the order to
  show them. Atomic's are `off`, `minimal`, `low`, `medium`, `high`, `xhigh` and `max`; other clients
  may define their own, spelled as they like. Chopin shows
  every level exactly as written, Atomic's own included (`xhigh`, not Extra high), its case
  unchanged, so that `xhigh` and `extra high`, `ß-fast` and `SS-fast`, and `high` and `High` are
  each two levels a person can tell apart, and the turn carries the string they saw. The composer lists only the model's levels, a level named `Default` among them, with the one that will run checked. A model with none or an empty list has no reasoning control, and the composer
  hides it. An empty string is not a level: it is dropped. Chopin sends back only a level the model
  listed.
- **`inputTypes`** is what the model reads: `text`, and `image` where it reads images, as strings
  the client defines (Atomic's own `input` list is sent as it is). Chopin sends a turn an image only
  when the model the turn names (or the default model, when it names none) lists `image` here, and
  the composer offers a person an image for a Planner message only then. A model with no
  `inputTypes`, an empty list, or no catalog at all reads as text only, so a client from before the
  field is never sent an image. A text file does not depend on it.
- **`models.default`** is what the client runs when a turn names no model or no level. Its `id`
  should be one of `available`; the composer shows that model, and its `thinkingLevel` where the
  model lists it, as the document's current ones until somebody chooses others. A person's pick
  records a model and a level together where the catalog says which level runs, so a client should
  report the `thinkingLevel` its default model runs at. An operator's `MODEL` takes its place when it is set. A default with an
  empty `id` is ignored, and an empty `thinkingLevel` is dropped from it.
- **`commands`** is reserved for the commands a client offers, such as skills and
  prompt templates: `name`, `description` and `kind`, a string the client defines
  (`skill`, `prompt` or any other). Chopin keeps them with the catalog, as written (order, spelling,
  repeated entries and a missing `description` included), and tells the room's composers what the
  attached client holds in the `commands` of `chat:model`. They are the attached client's alone:
  nothing a client reported is offered once it has left, and another machine's are never sent to
  this document. Send them only when they are real: a client that has none omits the field, and
  its composer then offers Chopin's own commands only. A person's message that runs one reaches
  the client as the `prompt` of an ordinary `turn`: `/name args`, whatever its kind, as the
  client reported the name. Chopin checks the name and kind against the last report when the
  message is sent and refuses an unknown one.

A person's choice reaches the client in every turn, whoever or whatever started it, a background
job's (in an `isolated` session) included: `model` is the chosen model's `id`, and
`thinkingLevel` one of that model's levels (or the default model's, when no model was chosen),
each exactly as the client spelled it. Neither is ever empty: an empty model `id` or level is
skipped when the catalog is read (above), so no one can choose it, and a `model` that is absent
means no model was chosen (an operator's empty `MODEL` reads the same way).
Chopin checks both against the last catalog the client reported when it accepts the choice and
again when the turn starts. A model the catalog no longer lists, or a level its model no longer
lists, is not sent: the turn runs with the client's default, and the document's Chat says so. A
turn that starts before a client that offered the feature has sent `capabilities`, such as the
first after it attaches or resumes, waits for the report, up to **10 seconds**, before it checks
the choice, so a client that reports promptly runs the choice from its first turn. The
catalog name is saved with the choice so that notice can name it even after it disappears. The
browser's `chat:model` state includes an optional `modelName` for that saved name; older choices
without a name use the current catalog's name if known, otherwise the id. Older browsers can ignore
this optional field. A client must still treat an unknown `model` as an error, because its catalog can have changed
since the report. Without a catalog (an older client, or one that reported none) the composer
offers no choice and `thinkingLevel` is never sent. The composer says a chosen model is no longer
available until the document's Chat records that fallback on a turn; it does not repeat the record.

The two fields are independent of the protocol version: nothing here changes an existing message
for a client that did not offer the feature, so the subprotocol stays `chopin.agent.v1`.

### Images and files in a turn

A person can send images and text files with a message to the Planner (see [Files in Chat](hosted-agent.md#files-in-chat)). With `attachments`, the turn that answers it carries them:

```text
"attachments": [{
  "id": "", "name": "", "kind": "image", "mediaType": "", "size": 0, "data": ""
}]
```

- **`kind`** is `image` for a PNG, JPEG, WebP or GIF, and `file` for a text file. Chopin decides it
  from the file's bytes before it keeps one, never from its name. **`mediaType`** is the type it
  was kept under: one of `image/png`, `image/jpeg`, `image/webp` or `image/gif`, or `text/plain`
  for every text file whatever it was called, and never HTML or SVG. **`name`** is the file's name
  as a person sees it (at most 255 characters, with no folder and no control characters); it is a
  label, not a path, and a client must not use it to name a file on disk without cleaning it
  again. **`size`** is the length in bytes, and **`data`** the same bytes as base64.
- **Order and bounds.** The files are in the order the person sent them, at most 20, and
  together at most 1,048,576 bytes before base64, so they always fit inside the frame's
  2 MiB with a prompt and the tools. A deployment's own caps are never higher under
  `HARNESS=remote` (`CHAT_ATTACHMENT_MAX_BYTES` and `CHAT_ATTACHMENT_MAX_TOTAL_BYTES`). `id` is new for
  each turn and says nothing outside it.
- **Images only where the model reads them.** An image is in `attachments` only when the model the
  turn names, or the default model when it names none, lists `image` in its catalog `inputTypes`.
  Text files are always sent. `prompt` is the message's own text as it always was.
- **A client that did not offer the feature.** It is never sent the field, so its `turn` is
  exactly what it was: the message's text files are written into `prompt`, each as
  `<file name="notes.md">`, the file's text, `</file>`, and an image it cannot be given is said in a
  line of words in `prompt` (so the model can tell the person it could not see it), not dropped
  without a word. A client from before the feature, and one that validates `turn` strictly, are
  unaffected.
- **Sensitive data.** The bytes are what a person chose to share with the room; Chopin sends them
  only to the client attached to that document, in the turn that answers the message, and keeps
  no copy in the link. A client should treat them as it treats the prompt.

The field is optional and additive: nothing here changes an existing message for a client that
did not offer the feature, so the subprotocol stays `chopin.agent.v1`.

### Retrying a failed turn

A reply can fail part way: the model's provider is down, a request times out, the client loses
its model. Chat then shows the failure under the message, and the person who sent it can press
**Retry**. Retry is not a new message. Chat keeps the one message, takes the failed attempt out
of the transcript (its partial reply, its tool rows and the failure line) for everyone, and runs
the same message's turn again. The model must read that message once and nothing of the attempt
that failed.

With `retry-turn`, every `turn` that a person's Chat message began names it:

```text
{ "type": "turn", "session": "s2", "turn": "t2", "prompt": "@ana: Hey there!", "message": "0f8c…", "tools": [] }
{ "type": "turn", "session": "s3", "turn": "t3", "prompt": "@ana: Hey there!", "message": "0f8c…", "retry": true, "tools": [] }
```

- **`message`** is the id of the Chat message the turn answers, the same id the room sees. It is
  absent from a turn no person's message began (a background job, a decision follow-up, an
  instruction Chopin wrote). When Chopin asks the same session to repair a reply that asked for
  input in Chat, that second `turn` carries the same `message`, without `retry`.
- **`retry: true`** says this turn runs `message` again after an earlier turn for it failed. Its
  `prompt` is the message as it was first given, with what the room said that the earlier prompt
  carried first again (then anything said since), and its `attachments` the same files. Where a
  fresh session's `instructions` already carry those room messages, the prompt leaves them out,
  so the model reads each once. Before
  running it, the client drops from whatever it keeps across sessions or turns everything the
  earlier turns for `message` added: their prompt, the model's partial reply and reasoning, their
  tool calls and results, and the error. It then runs the prompt as that message's only turn. A
  client that keeps nothing beyond its session has nothing to drop.
- **What Chopin already does.** A failed turn's session is destroyed, so a retry normally runs in
  a fresh `start` session. Its `instructions` carry the conversation so far without the message
  (which is the prompt) and without anything of the failed attempt, which is no longer in the
  transcript. A client that does not offer the feature therefore still gets a clean context for an
  ordinary retry; only a client that keeps its own memory beyond Chopin's sessions, or a session
  Chopin kept because it waits on an open question, needs `message` and `retry` to
  drop the attempt itself.
- A thread forked later from the retried message branches from the retried turn, never the failed
  one: Chopin forgets the fork point the failed attempt recorded.

Nothing here changes an existing message for a client that did not offer the feature, so the
subprotocol stays `chopin.agent.v1`.

### Models through Chopin

People connect their AI accounts in Chopin once (see
[AI credentials](hosted-agent.md#ai-credentials)). A client that offers
`ai-credentials` runs each turn's models on the accounts of the person who caused that
turn, without a key or sign-in of its own, whoever attached the link: one machine may run
the turns of every member of a repository, each on their own accounts (see
[Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
Only the link's catalog launch is for the account that attached, which for a paired
machine's [Planner credential](#credential) is the machine's owner. A session holds one
launch at a time, prepared before its `start` or `fork` and carried in `ai`, and replaced
by an `ai` message before a turn another person caused:

```json
{
	"launch": "chopin_launch_…",
	"expiresAt": 1700000000000,
	"providers": [
		{
			"provider": "openai",
			"baseUrl": "https://chopin.example/api/v1/ai/openai/v1",
			"placeholder": "chopin_ai_…",
			"keyVariable": "OPENAI_API_KEY"
		}
	],
	"withheld": [{ "provider": "github-copilot", "reason": "no-copilot-access" }]
}
```

- Each of `providers` is a provider the session may call: send its requests to
  `baseUrl` with `placeholder` as the key, where the provider takes it
  (`Authorization: Bearer`, or `x-api-key` for Anthropic). `keyVariable` is the
  environment variable that provider's clients read their key from, for an agent
  that takes its key from there. `withheld` names each provider the person
  connected that the launch was not given, and why.
- `launch` is the launch's own credential. The client adds it, in
  `x-chopin-launch`, to every request to Chopin's credential proxy, and keeps it
  in its own process: it is never in the environment, files or arguments of the
  agent's tools, so a stand-in copied out of them reaches nothing. `launch` and
  `expiresAt`, the launch's deadline in milliseconds since the epoch (12 hours
  after it began), are present exactly when `providers` is not empty.
- With `account-ids` too, each of `providers` also carries `account`, in `start`, `fork`, `ai`
  and `ai-catalog` alike (never in `withheld`): an opaque id of the person's connection of that
  provider, 1 to 43 characters of `A`–`Z`, `a`–`z`, `0`–`9`, `_` and `-` (Chopin sends 22). It
  is no credential, and none can be recovered from it. For one person, two
  providers with the same `provider` and `account` are the same connection: the id stays the same
  across launches, renewals, links, machines, a subscription's token refreshes, and restarts and
  redeploys of the same Chopin (one that keeps its `SESSION_ENCRYPTION_KEY`), and is new once the
  person connects, replaces (even with the same key) or removes that provider. GitHub Copilot
  through the person's GitHub sign-in is one account, so it keeps its id when they go back to it
  from a token they connected instead. Without the feature no grant carries `account`.
- What `account` names is what each grant reaches. A catalog launch (`ai-catalog`) only ever
  lists the models of the connections its grant names: once the person's connection of a
  provider is another (replaced, or removed and connected again, or a token connected over their
  GitHub sign-in or removed from it), its requests for that provider are refused with
  `account-changed` (410), feature or not, and the link's next `ai-catalog`, sent as their
  accounts change, lists the connection they have now. The first such refusal of the launch a
  link holds hands it that `ai-catalog` too, once for that launch, should the link not have
  heard of the change. A catalog launch handed before grants named their accounts names none,
  and lists the connection the person has when each request is sent. A session's launch reaches
  the person's accounts as they are when each request is sent: a key they replace is used at
  once, before the `ai` message that names it arrives.
- A session whose person has no AI account Chopin can use (no Copilot seat and no
  key) is never started: Chopin sends no `start` or `fork` for it, and the turn that
  needed it says why, as a message from such a person is refused. A `start` or `fork`
  always carries at least one provider. Nor is a session started, or a `turn` sent, for a
  turn nobody caused.
- Before a turn whose person isn't the one the session's launch is for, Chopin sends that
  person's grants in `ai` and only then the `turn`, and the earlier person's launch, and any
  launch of theirs still in its grace, has already ended: a request sent on it is refused
  `launch-ended`, never served. A client that applies `ai` as it arrives, before the `turn`
  behind it, never sends one turn's request on another person's launch. Where that person has
  no AI account Chopin can use, no `turn` is sent, and an `ai` with an empty `providers` says
  the session holds no grant now. This needs `turn-launches` (see
  [One session, many people](#one-session-many-people)); on a link without it, only the link's
  own person's turns run.
- An `ai` message replaces the session's grants whole: when what a launch for the
  person may be given changes (they connect, replace or remove a provider, a provider
  refuses one of their keys as invalid, or GitHub confirms their Copilot seat lost or
  back), half an hour before the launch's deadline, and after a
  [resume](#resuming-after-a-dropped-link), because the launch a session held may have
  ended with its link or with the server's process. A change while the session starts
  is sent once the client answers `started`, as the accounts are then. Switch to the
  new grants right away. The replaced launch stays live for a two-minute grace period
  (`REPLACED_LAUNCH_GRACE_MS`) before ending, so requests the client already sent on
  it or is still streaming are not refused as ended; if the session ends first, both
  launches end at once. An empty `providers` says the session has no grant now.
- A launch ends with its session (`destroy`, or a link that closes for good), and
  when its machine is revoked or its document archived; Chopin's proxy then answers
  `launch-ended`, or `unknown-placeholder` once its placeholders are gone (401, `{
  "error": { "type": "chopin_proxy", "code": … } }`). To tell an ended launch from a
  stand-in sent wrong, ask `GET /api/v1/ai/launch` with `x-chopin-launch`, which
  answers `{ "state": "live" }` or `{ "state": "ended" }` (see
  [Handing launches to runners](hosted-agent.md#handing-launches-to-runners)). A
  session a server restart keeps for a resume keeps its launch: the next server
  replaces it when the client resumes, or ends it with the session. A launch that
  Chopin could not prepare (the person's accounts kept changing) fails the session's
  start with the reason, which can be tried again.

A client that does not offer the feature is sent none of this and uses its own
models, as before, and serves only its own person's turns (see
[One session, many people](#one-session-many-people)).

#### One session, many people

A machine's Planner serves every member of the document, so one session runs turns of several
people in a row, each on the AI accounts of whoever caused it. With `turn-launches`, beside
`ai-credentials`, the client promises:

- Per session, a `turn` runs only once every `start`, `fork` and `ai` of that session that
  arrived before it is applied: the grant taken, the models it names written, and the model-list
  refresh it set off settled. Another session's `ai` never holds it up.
- A session's grants route that session's requests alone. The link's catalog grants
  (`ai-catalog`) alone say which accounts the client remembers and what it reports in
  `capabilities`, so one person's turn never changes the models the document's composer shows.
- Each session grant names its person in `payer`: 1 to 64 characters of `A`–`Z`, `a`–`z`, `0`–`9`,
  `_` and `-`, the same for that person in every grant of a deployment, and no credential. A
  grant that is nobody's (an empty one sent when a person's launch is refused) names none.
  `attached` names the link's own person the same way, in its own `payer`, before any session:
  a session whose grants name that id is that person's, whatever accounts they hold. Work
  a turn began that is still running once the session's grants name another person, or none (a
  turn Chopin gave up on whose tool still runs, a sub-agent it left running), sends nothing more:
  no model request, and no `/mcp` call. A renewal for the same person keeps it going.
- A `turn` for anyone but the link's own person names its `model` outright: the document's
  choice where that person's own accounts offer it, else their accounts' default, else their first
  model, as Chopin lists their models, and `thinkingLevel` only where their accounts offer it for
  that model. The client runs exactly that model on the session's own grants, whatever its own
  lists (the link's person's) hold, and never picks one from them in its place. Chat says which
  model a turn runs, and why, where it isn't the document's choice. Where Chopin can't list that
  person's models in time and the document names none, no `turn` is sent: Chat tells them to try
  again. A background worker's turn (a description, History's summaries, research) names its
  model the same way, from the operator's `MODEL` or `HISTORY_MODEL` where that person's accounts
  offer it; where their models can't be listed, the work fails and is tried again later, and no
  `turn` is sent. The link's own person's worker names its model from the client's own catalog by
  the same rule, so an operator model the client doesn't offer is never sent, and names none while
  that catalog isn't known. Only the link's own person's `turn` may name no `model` (nothing
  chosen), and it runs the default of its own session's grants; its `stream-start` names the model
  that ran as `provider/id`.
- Every request to Chopin's `/mcp` made in a session's work carries that session's launch in
  `x-chopin-launch`, and work that outlived its turn sends none (see above). A Planner's `/mcp`
  call is made as the person whose live launch it names, on the same machine and document, and
  as nobody otherwise, such as a sub-agent in a process of its own that holds only the Planner's
  MCP token: such a call may read, and its edits are credited to nobody and set off no work on
  anyone's accounts, but the tools that start a model or a build (`build_plan`, `invoke_planner`,
  `answer_decision`, and `orchestrate` `build`, `instruct` and `answer`) answer `turn-required`.

A link without `turn-launches` serves only its own person's turns, whether it offers
`ai-credentials` or not: with them it runs every session on its person's launch, as an earlier
client did, and without them on the machine's own model setup, which is that person's keys or
sign-in (a Planner bridge that runs the machine's own models is such a link). A turn anyone else
caused is refused in their name, saying the machine's Planner needs an update to run their turn on
their own account, and never runs on the link's person's accounts; a turn nobody caused runs no
model, and no one else's message reaches its person's running turn. Its Planner's `/mcp` calls,
which name no launch, are its own person's, as all its work is.

#### Listing models before a session

A session's launch arrives only with its `start` or `fork`, so a client that lists its models
from its launches would offer none in the document's composer until a turn has run. With
`ai-catalog` too, the client asks for the link's catalog grants once it is attached (after
`resumed` on a link that resumes), and Chopin answers with them:

```text
{ "type": "ai-catalog" }
{ "type": "ai-catalog", "ai": { "launch?": "", "expiresAt?": 0, "providers": [], "withheld": [] }, "catalogLaunch?": "" }
```

- They are a launch for the same account a session's would be, on the same machine and
  document, in the same shape, with the person's providers as a session would be given them.
  Use them only to read each provider's model list and the model catalog, so the
  [capability catalog](#capability-catalog) reports that account's models as soon as the link
  attaches. The proxy serves such a launch each provider's model list (`GET` of `/models` for
  GitHub Copilot, `/v1/models` and `/v1/models/<id>` for the others) and the model catalog, and
  refuses every other request on it, a model call included, with `catalog-only` (403) before it
  reads any credential. It lists only the connections it was handed for: a provider the person
  has since replaced, removed and connected again, or moved between a token and their GitHub
  sign-in is refused with `account-changed` (410), and the first such refusal of the launch the
  link holds hands it the next `ai-catalog` if no change already has. Run each turn on its own
  session's launch.
- A later `ai-catalog` replaces them whole, whenever a session's launch would be replaced: the
  person connects, replaces or removes a provider, a provider refuses one of their keys as
  invalid, GitHub confirms their Copilot seat lost or back, and half an hour before the
  deadline. The earlier launch ends once the new one is sent. An empty `providers` says the
  account has nothing to list now: report no models of it.
- They end with the link, however it closes, a drop whose sessions Chopin keeps included, and
  with every cutoff that ends a session's launch (see
  [Handing launches to runners](hosted-agent.md#handing-launches-to-runners)). A new link asks
  again.
- Asking without having offered the feature is a `protocol` violation; asking again on the same
  link changes nothing. A Chopin that hands out no launches answers nothing. Like every launch,
  the client keeps the launch credential in its own process and adds it to each request in
  `x-chopin-launch`.

#### When the person's accounts change

What a client lists through a catalog launch is the models of the accounts that launch was
prepared for. The moment the person connects, replaces or removes a provider (or a key is
refused, or GitHub confirms their Copilot seat lost or back), what the client reported no longer
counts as what it offers: the composer shows the models of the person's new accounts, as Chopin
lists them itself, marked as from their accounts, and a pick waits for the client's report (as on
attach) and is refused if none comes. Its commands stay. The report that counts again is one made
through a catalog launch of the accounts as they are now:

- With `catalog-launches` too, every `ai-catalog` carries `catalogLaunch`, an opaque id that is
  no credential, new with each one, renewals and one with no providers included. Name in
  `capabilities` the `catalogLaunch` whose grants its models were listed through, read with
  them, never a list saved or read under another (except as `account-ids` allows, below); on
  each new `catalogLaunch`, list the models again through it and report them naming it, even when
  they are the same, since the client can't tell a renewal from a change. A report counts only
  while the launch it names was handed since the person's accounts last changed: one naming an
  earlier launch, one that arrives late among them, and one naming none, the report sent on
  attach included, change nothing. `catalogLaunch` without the feature is a `protocol` violation.
- Without it, a report counts for the latest catalog launch handed when it arrives, never one
  that arrives before the first is handed or between a change and the launch handed for it. A
  report through the old launch that arrives after the new one was handed can't be told apart,
  so such a client needs `catalog-launches` to switch accounts reliably: until it reports again,
  the composer says _The machine needs an update to switch AI accounts._, a pick is refused in
  those words, and nothing waits for it.
- With `account-ids` and `catalog-launches` both, a client may keep each list it read with the
  `provider` and `account` pairs of the grant it read it through, across links and its own
  restarts, to show the person's models the moment a new `ai-catalog` arrives. It may report a
  list read under an earlier launch, naming the new `catalogLaunch`, only when every provider of
  the new grant carries `account` and the list was read for exactly the same set of `provider`
  and `account` pairs, none more and none fewer. It must still list the models through the new
  launch and report what it reads, naming that launch, since an account's models can change
  while the account stays. For a grant with any provider lacking `account`, or with a different
  set, report nothing until that read, as without the feature. A list read through a catalog
  launch is always of the connections its grant names, since that launch is refused any other
  (`account-changed`). Chopin counts such a report as any naming a launch handed since the
  person's accounts last changed, so a list kept from an account they have since replaced or
  removed is never what the client offers.

### Stream parts

`part.part` is one of these AI SDK `HarnessV1StreamPart`s, without metadata
fields:

```text
{ "type": "stream-start", "modelId?": "" }
{ "type": "text-start", "id": "" }
{ "type": "text-delta", "id": "", "delta": "" }
{ "type": "text-end", "id": "" }
{ "type": "reasoning-start", "id": "" }
{ "type": "reasoning-delta", "id": "", "delta": "" }
{ "type": "reasoning-end", "id": "" }
{ "type": "tool-input-start", "id": "", "toolName": "", "providerExecuted?": true, "dynamic?": true, "title?": "" }
{ "type": "tool-input-delta", "id": "", "delta": "" }
{ "type": "tool-input-end", "id": "" }
{ "type": "tool-call", "toolCallId": "", "toolName": "", "input": "{}", "providerExecuted": true, "dynamic?": true }
{ "type": "tool-result", "toolCallId": "", "toolName": "", "result": json, "isError?": true, "preliminary?": true, "dynamic?": true }
{ "type": "finish-step", "finishReason": { "unified": "stop", "raw?": "" }, "usage": {} }
{ "type": "finish", "finishReason": { "unified": "stop", "raw?": "" }, "totalUsage": {} }
{ "type": "error", "error": "" }
```

- `tool-call` and `tool-result` parts are for the client's own declared tools
  only, and `tool-call` must say `"providerExecuted": true`. A `tool-result`
  must follow its own `tool-call`. Anything else fails the turn as a tool
  boundary failure, and a `tool-call` reusing a `toolCallId` fails it as a
  repeated call. Host tools are called with `host-tool-call`; the server
  emits their call and result parts itself.
- `tool-input-start` may name a host tool (its input streams before the
  `host-tool-call`) or a declared own tool. A `host-tool-call` whose
  `toolCallId` names no streamed input takes the oldest streamed input of the
  same tool not yet called, so Chat shows one call however the client names
  its calls; its `host-tool-result` still carries the call's own `toolCallId`.
- A failed own tool's `tool-result` may carry a
  [structured tool error](#structured-tool-errors) as its `result`.
- A successful own tool's `tool-result` may carry the
  [images it made](#images-a-tool-made) as content blocks in its `result`.
- `finishReason.unified` is one of `stop`, `length`, `content-filter`,
  `tool-calls`, `error`, `other`. `usage` and `totalUsage` are
  `{ "inputTokens": { "total?", "noCache?", "cacheRead?", "cacheWrite?" }, "outputTokens": { "total?", "text?", "reasoning?" } }`
  with non-negative integers.
- `error` fails the turn with that text.

### Structured tool errors

An own tool that fails may say why in a form Chat can show. Send its
`tool-result` with `"isError": true` and, as `result`, this envelope or its
JSON text:

```text
{ "error": { "code": "", "kind?": "", "message": "" } }
```

- `code` is a stable machine identifier, such as
  `no-repository-credential`.
- `kind` is an optional display name, such as `NoRepositoryCredential`.
- `message` is human-readable text of 1 to 4000 characters.

`code` and `kind` are plain identifiers of 1 to 128 characters: an ASCII
letter or digit, then ASCII letters, digits, `.`, `_` or `-`. They cannot hold
spaces, quotes, `:` or `=`.

The envelope has exactly these fields. `@chopin/agent-link` exports it as
`toolErrorSchema` and `ToolError`. It is a convention, not a new wire shape:
`result` remains any JSON, and an envelope that does not match is shown as an
ordinary result. Chopin recognises the envelope only on a failed, final
result; a successful or `preliminary` result that contains `error` is
shown as it is.

Work details then shows the call as **Failed** with `kind`, or `code` when
there is no `kind`, and `message` as plain text instead of the JSON. Chopin
masks credential assignments, including every proxy setting such as
`http_proxy` or `HTTPS_PROXY`, token shapes such as `ghp_…` and Slack `xox…-`
tokens, and URL credentials before it stores or shows them. The URL rule is
deliberately broad, so it masks too much rather than too little. After any
`://`, whatever comes before it, and after a protocol-relative `//` that starts
the text or follows whitespace, a quote, `(`, `<`, `=`, `[`, a comma or a colon
(so not a `//` inside a path), it finds the last at-sign within 8,192
characters and masks everything between them, user name included:
`https://alice:hunter2@host` shows as `https://[redacted]@host`. It reads the
colon, slashes and at-sign in any spelling a URL parser or a later decoding
step would accept: JSON, JavaScript (`\u{40}`, `%u0040`), Python and C
(`\U00000040`, `\x40`, `\100`) escapes behind any run of backslashes,
percent-encoding at any depth (`%40`, `%2540`, …), and HTML entities with or
without their semicolon. As URL parsers do, it reads a backslash as a slash and
lets tabs and line breaks come before each slash, as in
`https:\\alice:hunter2@host`. Only that
window bounds the scan: spaces, quotes, slashes, line breaks and later schemes
do not end it, so a password holding `://` is masked whole, and text that
merely contains a later `@`, even another URL, can be masked too. Only a short
plain user name with no password, such as `git` in `ssh://git@github.com`,
stays visible. It masks `message` as plain text, even when it holds JSON. It
shows `code` and `kind` as written, and does not recognise an envelope whose
`code` or `kind` the masking would change; that envelope is shown as an
ordinary result. The masking is not exhaustive; keep credentials out of the
envelope. Known limits: it does not recognise a fullwidth at-sign (`＠`), a
separator split by zero-width or soft-hyphen characters, which no URL parser
accepts, a tab or line break written as an escape or entity rather than as
the character itself, a Python named escape such as `\N{COMMERCIAL AT}`, or
percent-encoding of an escape's own characters, such as `%25%34%30` for `%40`.

This masking applies only to what Chat stores and shows. It does not change
what crosses the connection: `host-tool-result.output` reaches the client exactly as
the host tool returned it (except the two reading tools; see
[Reading a large document](#reading-a-large-document)), and a failed host call
keeps its `{ "error": "<message>" }` output.

### Images a tool made

An own tool that made images, such as an image generator, shows them in Chat by
sending, as its final successful `result`, an object whose `content` array holds
`image` blocks beside any `text` blocks, the shape MCP and Atomic tool results
already have:

```text
{ "content": [
  { "type": "text", "text": "" },
  { "type": "image", "data": "<base64>", "mimeType": "image/png", "alt?": "", "caption?": "" }
] }
```

- `data` is the image's bytes in standard base64, with or without its `=` padding;
  `mimeType` is their type:
  `image/png`, `image/jpeg`, `image/webp`, `image/gif`, `image/avif`, `image/bmp`
  or `image/x-icon`. The usual other names, such as `image/jpg`, `image/apng`,
  `image/x-ms-bmp` and `image/vnd.microsoft.icon`, are read as the type their
  bytes are.
- `alt` says what the image shows, in words, and `caption` is a line shown with it.
  Both are optional and kept as given, an empty string included. Chat shows its
  own words for an image without `alt`.
- Extra keys in a block, and an `alt` or `caption` that is not a string, are
  ignored. The JSON text of the same object is read the same way.

Chopin stores each image block it can host, a raster image a browser draws (PNG,
JPEG, WebP, GIF, AVIF, BMP or ICO) whose bytes are of its `mimeType` and whose
size it can read, as one of the document's own images and as the type its bytes
are. The store is the one `upload_image` uses, which still takes only a PNG,
JPEG, WebP or GIF. Only after the bytes are
stored does Chat show it, labelled as generated, on the turn's message: every
image a turn makes, from any call, goes on one message, in the order they were
made, and several show as one gallery. Browsers load it from
`/images/<sha256>.<ext>`, which serves it only to people who can read the
document, with its own `Content-Type`, `X-Content-Type-Options: nosniff` and a
`sandbox` content security policy, so no SVG or HTML is ever served from it.
A block Chopin will not host, SVG and HTML among them, is not shown, and the
message does not leave it unsaid: the turn's message lists `refusedImages`, one
entry per such block in the order of the result's blocks, duplicates kept, each
with a plain sentence that starts `Image couldn't be shown:` and says why, and
`before`, how many of the message's images come before it. The reasons are that
its type is not one Chat shows, that its data is not base64, that its bytes are
not the type it names (or are another type, or are cut short), that its block
has no data or type, that it did not fit one message, that Chopin could not
store it, which gives no detail of the failure, and that it is more pixels than
Chopin can make smaller. An image is never refused for its size: one larger than
the server's `MAX_STORED_IMAGE_BYTES`, 10 MiB by default, is stored as a smaller
copy of itself, as below. Turns before that saved
`Image too large to show (N MB, limit M MB)` for such an image, which does not
start with `Image couldn't be shown:`; a saved `refusedImages` entry is valid with
either. `refusedImages` is an optional field that old browsers ignore,
saved with the message; a message may have it without `images`. The tool's row
in Work details shows the `text` blocks and how many images the result carried,
never their bytes. A `preliminary` or failed result shows no images and no
reasons.
`@chopin/agent-link` exports the block as `toolImageSchema`. Like the
[structured tool error](#structured-tool-errors), it is a convention, not a new
wire shape: `result` is still any JSON, so a client sends it to any server, and a
server that does not know it shows the result as before. A picture has no
size limit of its own: the `MAX_STORED_IMAGE_BYTES` setting (10 MiB by default, see
[Self-hosting](self-hosting.md)) bounds the decoded bytes Chopin stores for every image a
tool made, whichever harness ran the tool, and a larger one is stored as a smaller copy of
itself (at most 4096 pixels on its longest side, then narrower until it fits; a JPEG stays a
JPEG and anything else becomes a WebP, which keeps transparency), the way Slack keeps a
large photo and shows a smaller one. Chat then reads it at Slack's thumbnail widths
(`?w=360` and so on, see [Storage](storage.md)). Over this connection the whole message,
images included, stays within the 2 MiB message limit as well.

A connection refuses a message over that limit before the server reads it, so
only the client can make an image fit. The `@chopin/agent-link` client does:
when a `tool-result` part would be over the limit, it sends each image that does
not fit, largest first and the later of equals first, as a smaller copy of itself
that fits what is left of the message, made with `Bun.Image` on the client's own
machine, and the parts after it wait for it, so they arrive in order. Only where no
copy can be made (a runtime without `Bun.Image`, or bytes that do not decode) does it
send the block with `data` empty and `tooLarge` set to the bytes the image would have
taken, and Chat then says so beside the images. A block with `tooLarge` is never stored,
whatever else it holds. A client that does not do this, as before it did, has its
message refused with the generic `error` whose `code` is `message-too-large`,
which names no image, and its link closed with 1009 (see [Closing](#closing)),
and Chat shows no reason for the missing images, since the server never reads
the result; a server that does not know `tooLarge` leaves such a block out
without saying why. A result that still does not fit with its images left out
is not sent, and its `emit` throws, as it always did.

### Reading a large document

`read_plan`, `read_child` and `orchestrate` `read` host results, and MCP `read_document`'s text, are
text a model can page through, not JSON: a short header (document, `url`,
`revision`, size), the top-level blocks with their lines and digests, then the
document's own lines, verbatim. One result carries at most 16,000 UTF-8 bytes in
all, header and lists included, because a harness may keep only the head and
tail of a result over 20 KiB. They take optional `offset` (a 1-based line),
`limit` (most lines; a result stops sooner when the budget requires, and says
so) and `column` (a 1-based character in line `offset`, to continue a line too
long for one result), and name the exact call that continues in a `next:` header
line. A document over the budget returns an outline and its first part until the
client pages through it; calling each `next:` returns every character exactly
once. See [Reading a large document](hosted-agent.md#reading-a-large-document).

These are the only host results whose `host-tool-result.output` is not the tool's
own return value: the two tools return their structured view, and the server
sends the client the text its model should read, made from the same view. A client
that read the revision from that JSON must read `revision: <n>` from the header.
The `open_decisions` and `ask` results' `current_plan` stays JSON, and leaves out
`source` and `blocks` when the view is over 8,000 bytes, and says so in
`source_omitted`.

## Questions

An `input-request` carries one question call in `input`, and becomes Decisions
in the document. It has no time limit: it waits until members answer it, it is
explicitly withdrawn (the client sends `input-cancel`, a person presses Stop in
Chat, a member cancels the card, or the document is archived or deleted), or
its waiter detaches (the link drops, detaches, or ends without resuming), and
only then settles:

```text
{ "method": "questionnaire", "params": { "questions": [{ "question": "", "header": "", "options": [{ "label": "", "description": "", "preview?": "" }], "multiSelect?": true }] } }
{ "method": "confirm", "title": "", "message": "" }
{ "method": "select", "title": "", "choices": [] }
{ "method": "input", "title": "", "placeholder?": "" }
{ "method": "editor", "title": "", "initial?": "" }
```

A questionnaire has 1 to 16 questions of up to 32 options; `preview` may be
16,000 characters and is an [option's own visual](#option-previews); `select` offers up to 32 choices. The document's own limits
still apply. Text is stored verbatim and shown as Markdown; see
[Card text](#card-text).

`block` names the block of the document the question concerns, by the `index`
and `digest` the Planner's latest `read_plan` or `edit_plan` result gave it. Its
cards go directly after that block and are linked to it. When that block has
changed since, its digest now repeats, or it is itself a decision card, the
cards go at the end of the document, not linked to any passage, as they do
without `block`. A Planner running in Chopin's own process (`HARNESS=atomic`)
names the block the same way, in the options of its host input request.

`input-result` is `{ "type": "input-result", "request": "", "status": "", "value?": json, "message?": "" }`.
`status` and `value` by method:

| `status`    | `questionnaire` `value`                                          | `confirm` | `select`         | `input`, `editor` | `message` |
| ----------- | ---------------------------------------------------------------- | --------- | ---------------- | ----------------- | --------- |
| `answered`  | `{ "answers": [answer for every question], "cancelled": false }` | boolean   | choice or `null` | text              | absent    |
| `expired`   | `{ "answers": [], "cancelled": true }`                           | `false`   | `null`           | `null`            | absent    |
| `cancelled` | `{ "answers": [answered questions only], "cancelled": true }`    | `false`   | `null`           | `null`            | absent    |
| `failed`    | absent                                                           | absent    | absent           | absent            | why       |

- `answered`: members answered every question. `confirm` is `true` only for
  **Yes**. `select` is the chosen string from `choices`, or `null` when a member
  wrote an answer instead. `input` and `editor` are the text a member wrote.
- `expired`: an earlier Chopin closed the question unanswered after a fixed time.
  Chopin no longer sends it: a question waits until a member answers it or it is
  withdrawn, however long that takes. A client may still accept it from an older
  server, where the cards stayed in Decisions marked expired and no partial
  answers were returned.
- `cancelled`: a member cancelled a question, the client sent `input-cancel`,
  the question was withdrawn before it was asked, Stop ended the turn or kept
  session, the document was archived or deleted, or the session or connection
  ended. Only an explicit withdrawal (Stop, member cancel, document archive or
  delete, or `input-cancel`) cancels and removes open Decision cards from the
  document. When a link drops, detaches, is abandoned, resumes without
  naming a request, or ends a retained session without Stop, Chopin
  detaches the in-memory waiter and leaves the open Decision cards in the
  document so a later human Save hands the answer durably to the Planner as a
  turn. When a member cancelled one question of a questionnaire after others
  were answered, `answers` keeps those others; it is empty in every other case.
  The package client settles a question withdrawn before it was sent, or one
  still open when the connection closes, with a local `cancelled` result that
  has a `message` and no `value`. With `resumable-sessions`, a question still
  open when the link drops unexpectedly does not end: see
  [Resuming](#resuming-after-a-dropped-link).
- `failed`: the request could not become Decisions, for example in an isolated
  session or with 16 requests already open on the connection.

A questionnaire `answers` array lists only answered questions, in question
order; an unanswered question has no entry. Each entry is one of:

```text
{ "questionIndex": 0, "question": "", "kind": "option", "answer": "", "preview?": "" }
{ "questionIndex": 0, "question": "", "kind": "multi", "answer": null, "selected": [""] }
{ "questionIndex": 0, "question": "", "kind": "custom", "answer": "" }
{ "questionIndex": 0, "question": "", "kind": "chat", "answer": "" }
```

- `questionIndex` is the question's 0-based position and `question` its
  verbatim text.
- `option`: a single-select question answered with one offered option. `answer`
  is its label; `preview` is that option's `preview`, present only when it had
  one.
- `multi`: a `multiSelect` question answered with offered options. `selected`
  lists their labels; `answer` is `null`.
- `custom`: a member wrote the answer to a single-select question whose options
  have no `preview`. `answer` is the text, or the labels of the options members
  added, joined by a comma and a space.
- `chat`: the same written answer for a `multiSelect` question or one whose
  options have a `preview`.

### Option previews

With the `decision-option-previews` [feature](#features), an option's `preview`
is the option's own visual: Chopin keeps it as a field of its own and shows it,
framed, under the option's label and description on every card surface
(Decisions, the inline card, the phone sheet, answered cards and the decision
page). Members compare the choices by looking at them, so give every option of
a comparison a visual of the same kind.

- `preview` is one string of Markdown, at most 16,000 characters, stored
  verbatim. It may hold a Mermaid fence, a small pipe table, a code sketch, or an
  image: `![alt](/images/<sha256>.<ext>)`, the document's own upload with the
  required alternative text. Anything else, such as a remote or `data:` image,
  shows its alternative text. There is no separate image field and no cap on the
  number of images, but one picture or diagram per option reads best; the option's
  one-line `description` is its caption.
- Pictures are held to the option's column and about a third of a screen, and
  open large from a click on the picture, which never chooses the option. A
  diagram is bounded until the reader expands it. Where space is tight, as in a
  decision with criteria, an image is a small thumbnail and other content is left
  out of the row.
- The option's accessible name stays its label and description; the preview is a
  group of its own named `Preview of <label>`.
- A selected option's answer carries the option's `preview` as before.

The `upload_plan_image` host tool is offered in a turn's `tools` only to a client
that asked for the feature. It stores an image the Planner made in this
document's own images and returns the Markdown to use, in an option's `preview`,
a question's body, or the plan:

```text
input:  { "data": "<standard base64, at most 16 MiB decoded>", "mimeType": "image/png" | "image/jpeg" | "image/webp" | "image/gif", "alt": "" }
output: { "path": "/images/<sha256>.<ext>", "markdown": "![alt](/images/<sha256>.<ext>)" }
```

`alt` is required, one line of at most 200 characters. The same bytes uploaded
twice give the same path. The server never reads a path on the Planner's side:
a remote Planner encodes its own file. A call fails with the usual host tool
error for an image over 16 MiB (one over 1 MiB is stored as a smaller copy of
itself, so it fits a document's images), an unsupported type, bytes that are not the
declared type, an archived document, or a call outside a live Planner turn. The
image loads only for people who can read this document. Chat also shows the
image, with its `alt`, as a generated image on the turn's message, like the
[images a tool made](#images-a-tool-made). Work the client runs outside a turn has
none of its own, so from there use the MCP `upload_image` tool with the same bytes, or pass the
Markdown down from a Planner turn.

A server that did not list `decision-option-previews` in `attached.features`
joins `preview` onto the end of the option's `description` and offers no image
tool; a Chopin that renders card text as Markdown still draws a Mermaid fence or
the document's own image there, just not in a frame of its own.

### Card text

A question's text is Markdown, and so is an option's `description`. The first
line of `question` is the card's heading; everything after the first line break
is the body beneath it:

```json
{
	"question": "Confirm the earlier answers\n\n- Storage: PostgreSQL\n- Rollout: a small pilot",
	"header": "Confirm",
	"options": [{ "label": "Confirm all", "description": "" }]
}
```

- The heading takes inline Markdown only: code spans, emphasis and links. A
  line that only looks like a list or heading, such as `1. Ship it?`, stays
  text. Keep it short; it is the card's bold title.
- The body, and an option `description` of more than one line, take the
  Markdown Chat renders: paragraphs, lists, block quotes, code and links. A line
  break is a line break. A one-line description reads as one phrase, like the
  heading.
- A fence named `mermaid` (`` ```mermaid ``) is drawn as a diagram by the same
  renderer, theme and strict security level the document uses, held to a
  bounded height until the reader expands it. Source Mermaid cannot draw is shown
  as code.
- An image shows only when it is this document's own upload: `![alt](/images/<sha256>.<ext>)`,
  the `path` [`upload_image`](local-agent-mcp.md) returned for the same
  document. Alternative text is required. Any other image, remote, `data:` or
  uploaded to another document, shows its alternative text instead.
- Raw HTML is shown as the text it is, never rendered.

Text without a line break is a heading alone, as it always was, so a client
needs no feature check: an older Chopin shows the same text unformatted.

## Closing

| Close code | Sent after                                     | Meaning                                         |
| ---------- | ---------------------------------------------- | ----------------------------------------------- |
| 1000       | `detach`                                       | The client detached                             |
| 1001       | nothing                                        | No pong or message within the [timeout](#pings) |
| 1008       | `error` with `malformed-message` or `protocol` | Unparseable, invalid, or out-of-order message   |
| 1009       | `error` with `message-too-large`               | A frame over 2 MiB                              |
| 1011       | `refused` with `unavailable`                   | The server could not check the document         |
| 1012       | `restarting`, with `restart-notice`            | The server is restarting                        |
| 4401       | `refused`                                      | `sign-in-required`                              |
| 4403       | `refused`                                      | `repository-forbidden` or `access-revoked`      |
| 4404       | `refused`                                      | `document-unavailable` or `document-archived`   |
| 4409       | `refused`                                      | `planner-attached`                              |
| 4426       | `refused`                                      | `unsupported-version`                           |

`protocol` covers a message before `attach` is answered, a second `attach`, and
a repeated `input-request` id the server remembers. When the connection closes for
any reason, the server ends a running turn (classifying an unplanned drop as a
connection drop rather than a reply failure, even when no question was open or
the client reconnects quickly), stops the turn's host tools still running,
detaches waiters on open `input-request` Decisions so the cards stay open in the
document (only explicit withdrawal via Stop, member cancel, document archive or
delete, or `input-cancel` removes open `input-request` cards), and forgets the
connection; reattaching starts new sessions, except where
[resuming](#resuming-after-a-dropped-link) keeps them. Any answer saved while
the link was down or sent without an `input-received` acknowledgement is handed
durably to the Planner as a turn if the link later detaches or abandons without
delivering it. The account keeps the document's Planner ownership as described
in [Ownership](#ownership): for the grace period, or with no deadline while a
`resumable-sessions` link's work is kept. A server never replays an interrupted
turn.

### Resuming after a dropped link

A network that fails ends a link without a `detach`. A lost connection never ends
a client's work by itself. A client that asks for the `resumable-sessions`
[feature](#features) can come back without losing what it was doing, however long it
is away: nothing times it out, and the grace period in [Ownership](#ownership) does
not apply to it.

- **What drops.** The socket closes with no `detach` and no `refused`, or the
  server closes it as `unresponsive` (see [Pings](#pings)). The turn under way
  ends as a dropped connection (not `"Couldn't finish the reply."`), even if no
  `input-request` was open or the client reconnects before turn cleanup runs,
  and its host tools stop.
- **What is kept.** Each started session that has a question the client asked and
  nobody has answered, or an answer its client has not acknowledged, stays as it was:
  its Decisions stay open in the document and can be answered, and an answer given
  meanwhile is held. Other sessions end without withdrawing open Decisions. Chat says
  nothing of the connection itself: the machine button and its menu carry that state,
  and nothing confirms it came back.
  Nothing waits on the client in the meantime: `@chopin` and `invoke_planner` are
  refused as [without an attached Planner](#without-an-attached-planner), and no
  other account can attach. The document is not let go either: a Default machine's
  idle period, a machine that went quiet (including while actively replying), and the
  owner's GitHub credential being renewed end nothing.
- **Nothing but an explicit end.** There is no deadline. The operator's
  `PLANNER_ATTACH_GRACE_MS` leases only a connection that detached, or dropped with
  nothing to keep. A client may be away for minutes or for days; it resumes the same
  session and receives what was answered or cancelled meanwhile.
- **A question the client drops while away.** Cancelling a question while the link
  is down ends the client's wait at once, with a local `cancelled` result, and the
  next link does not name it in `resume`. Because `resume` omitting a request does
  not distinguish a local cancel from a client that lost its in-memory state, Chopin
  detaches the waiter and leaves the Decision card open in the document so a human's
  answer can still be handed to the Planner as a turn. Only an explicit
  `input-cancel` frame on a live link withdraws the Decision card.
- **Stop withdraws a question.** Stop on a Planner that only waits on a question
  withdraws the question explicitly, and Chat says so; the client learns of it when it
  resumes. That ends what the link kept, and the account holds the document for the
  grace period as a detached one does.
- **How to resume.** The same account attaches again, offering
  `resumable-sessions`, and sends `resume` as its first message after `attached`:
  `{ "type": "resume", "sessions": [{ "session": "", "requests": [""] }] }`, every
  session it still holds with the `input-request` ids it still waits on. The server
  answers `resumed` in the same shape: the sessions it kept and gave back, each with
  the requests it still holds, whether open or answered while the link was down. It
  then sends each answered request's `input-result` the client has not acknowledged,
  and the client acknowledges it with `input-received`. A session or request the
  client does not name detaches its waiter (leaving any open Decision card in the
  document for durable handoff, and handing any already-answered unacknowledged
  decision to the Planner as a turn); one the server does not list has ended there:
  the client settles its questions as cancelled and calls its `destroy` handler for
  the session.
  A client that sends anything else first, or does not offer the feature, holds
  nothing to resume. A `refused` with `retry` (`unavailable`, see
  [Ownership](#ownership)) does not end the client's questions: Chopin could not decide,
  so the same `resume` is sent again on the client's backoff, which may or may not
  succeed. Any other `refused` (`planner-attached` included, whoever holds the
  document) and any `error` ends them.
- **A client that does not offer the feature.** When its link drops, Chopin ends
  the turn as a dropped connection, forgets its sessions, and detaches waiters on
  its open `input-request` Decisions so the cards stay open in the document (with
  any subsequent human Save handed to the Planner as a turn once one attaches). The
  client itself still settles its local pending asks on close. A client that wants
  its sessions and direct `input-result` delivery to survive a drop must offer
  `resumable-sessions`; the package client does by default (`resumable: false` opts
  out).
- **What a client implements.** Offer `resumable-sessions` in `Chopin-Agent-Features`
  and check that `attached` lists it; acknowledge every `input-result` with
  `input-received`, including one for a request already settled; keep each session and
  its waiting `input-request` ids across a drop; on the next connection send `resume`
  first and handle `resumed`, then the redelivered `input-result`s; retry the same
  `resume` on a `refused` with `retry`, and treat any other `refused` or `error` as final.
- **What still ends the hold for good.** Its own `detach`; any definitive `refused`
  (every one without `retry`) or protocol error; the owner's sign-out or a credential
  that cannot be renewed (routine credential renewal, including rotating to a fresh
  delegated login for the same owner and repository on reconnect, does not end it); a
  Planner reset; revoking or unpairing the machine that attached it; the document's
  owner choosing another machine for it; archiving or deleting the document; a Stop
  that withdraws its last question; and the same account attaching with a client that
  does not resume, which includes a browser sign-in attaching over a paired machine's
  parked work, since that client cannot resume it. Of these, only archiving or deleting
  the document and Stop withdraw open Decision cards; every other hold end detaches
  waiters so open cards stay in the document and any unacknowledged answers fall back
  to the Planner as turns, while a later `resume` finds no held session. A server
  restart does not end the hold: see below. A person with write access can always end
  a disconnected Planner by resetting it.

#### When the server is restarting

A server that is restarting closes every link with 1012. A link that offered
`resumable-sessions` keeps what it held, as for any close it did not choose: 1012 is not
one of the closes that ends the link for good, and, unlike 1001, it says the server will be
back. A client that also offers `restart-notice` is told how soon, with `restarting` just
before the close, and follows this rule:

- On a 1012 close, connect again at once. Do not wait out the backoff: a proxy in front of
  Chopin holds the upgrade until the new process answers.
- Send `resume` as usual. The new process does not refuse it inside the window it announced:
  before it has restored the owner's browser sign-in (see [Ownership](#ownership)) it holds the
  `resume`, keeps the link, and answers when the sign-in is back. It may refuse it with
  `unavailable` and `retry` once the window is over with the sign-in still not back, or when it
  could not decide for another passing reason. Retry the same `resume` every 250 ms until
  `reconnectWithinMs` has passed since the close, then go back to the client's own backoff.
- Any other `refused`, and any `error`, is final, as for a resume at any other time.

A client without the feature sees only the 1012 close and resumes on its own backoff. If
that is longer than the server's hand-over window, the document shows its Planner as
disconnected once the window ends, as it does for any dropped link. The package client
offers the feature with `resumable-sessions` and reports `reconnectWithinMs` on the
`LinkClosed` its `closed` promise settles with; it leaves connecting again to its caller, so
the rule is for the backend to follow. The test client in `apps/server/src/testing/agent-link.ts`
(`resumeAfterRestart`) implements it.

#### After a server restart

The server keeps links, sessions and open requests in memory, and writes what a restart
must carry over to storage: when a link drops with work kept, and for every live link at
its cut, one `planner_link_holds` row per document with each session's waiting request
ids, for each question the decisions it asked and the kind of request it was, and the answers
the client has not acknowledged. The
server tells every link it is going down before it closes any socket, closes each with 1012
(with `restarting`, whose `reconnectWithinMs` is the hold's window, for a client that offered
`restart-notice`), and no link withdraws a question on the way out, so the Decisions the
Planner had asked stay open and answerable in the document.

The next process rebuilds each hold as a suspended one. Until its **hand-over window**
(`HANDOVER_PLANNER_WINDOW_MS`, 10 seconds by default, counted from the release of the lease: the
next process starts it as it rebuilds the hold, after the release) ends, the
document's members see the Planner attached; a
`@chopin` message, comment note or task draft sent before the client resumes is refused saying
it is still connecting, with nothing kept for later.
A returning client attaches, and sends `resume` as usual:

- **Before the owner's browser sign-in is back,** which a browser's cookie restores, the
  `resume` waits inside the window: nothing is refused, the link stays attached, the document
  shows the machine attached, and the sessions come back the moment the sign-in does. A
  `resume` still without it when the window is over, or sent after it, is refused with
  `unavailable` and `retry`, and the hold stays. A client that offered `restart-notice` retries
  every 250 ms until `reconnectWithinMs` has passed, then on its own backoff; there is no
  deadline for the hold itself. A paired machine's backend has no
  such wait: its login is made again from the machine's own authorization, and the
  credential it was issued is accepted at once, so no HTTP 401 follows a restart.
- **After it,** the sessions the client names come back, as after any dropped link, and
  `resumed` lists the requests the server holds. An answer given while the link was down,
  or sent and never acknowledged, is one: it is delivered once after `resumed`. A question the
  client still waited on is listed in `requests`, and the client keeps waiting on it. The new
  process asks the members of the document the same question again when the document opens: it
  is the Decision the old process created, still open in the document, and its answer goes to
  the client's own request, as an `input-result` with the result the old process would have
  sent, once. An answer given before the client is back waits and is sent after `resumed`; one
  given after goes straight to it. No turn of its own follows, because the question is waited
  on. A question a client resumes without detaches its waiter and leaves its Decision
  open in the document, so a later human Save hands the answer to the Planner as a
  turn. No turn of the new process opened a resumed session, yet it is
  the document's as before. A question it asks after the restart, an `input-request`
  on the resumed session, becomes Decisions as one asked before it did, and its answer goes to
  that request; the document is opened for it if nobody has it open, and kept open until the
  question ends.
- **An answer its client is never given.** When the client that asked does not come back to
  resume (it attaches with nothing to resume, or resumes without the session), an answer a
  member had given meanwhile cannot reach its request. It reaches the Planner once, as a turn of
  its own that names the question, the option chosen and who chose it, started when the Planner
  is attached (see [Decisions](decisions.md)). A question of a request that was not kept, one
  asked while the old process was stopping or after a crash, is not waited on at all, and its
  answer is handled the same way. Exactly one of the two delivers an answer.
- **A client that sends anything else first,** or resumes with nothing, holds nothing to
  resume: the kept sessions end.

When the window ends with no `resume`, the hold is disconnected, as a dropped link is
today: the document's members are told, and the
hand-over logs a miss naming the cause, the owner's sign-in or the client not back. It stays
for the client's return and nothing times it out. A hold that was already disconnected when the
cut came keeps its state and gets no window, and one in its grace period is not kept. An
explicit end (sign-out, a reset, revoking the machine, archiving the document) removes
the hold and its row. Under `AUTH_MODE=local`, which is never handed over, holds stay in
memory and a restart ends them as before.

After a crash, only the hold of a link that had already dropped is stored, with no window, so
its client's `resume` finds it disconnected; the live link's work is lost as it always was. A
crash of the process a cut handed over to leaves the same: it rewrote the row without the window
when it rebuilt the hold, so the process after it finds the hold disconnected and keeps the
sessions for the client's `resume`.
Neither the link closing nor the shutdown posts a Chat line: no "disconnected" notice,
since nobody stopped anything and Chopin merely restarted. An answer given to a Decision nobody
waits on any more reaches the Planner as a turn of its own once a Planner is attached
(see [Decisions](decisions.md)). Nothing is reported as the Planner stopping its work
because of a network drop.

A request is never asked twice: it keeps its `request` id and its card. The package
client implements resuming and asks for the feature by default: pass
`connectAgent({ resumable: false })` for a client that wants everything to end when
its link drops. Its `resumption` settles, when the link closes, with what to pass the
next `connectAgent` as `resume`, or with nothing when the link ended any other way.

A client that receives a frame it cannot parse should close with 4400 and reason
`malformed-message`. Node.js's `WebSocket` lets a caller close only with 1000 or
3000 to 4999, so a client cannot answer with 1008. The package client does
this and settles everything still waiting on the connection at once.

### A turn across a restart

A client that offers `turn-handover` (only beside `resumable-sessions`; the server names it in
`attached.features` only with that feature) keeps a turn running while Chopin restarts, and the
next process takes it back where the old one left it. Every `tools`, `part`, `host-tool-call` and
`turn-end` frame of a turn carries `seq` (see [Client to server](#client-to-server)).

- **The old process.** When its turn-wait runs out (`HANDOVER_TURN_WAIT_MS`), a process that is
  restarting sends `turn-handover` for a running turn instead of `abort`:
  `{ "type": "turn-handover", "session": "", "turn": "", "after": 0, "withinMs": 0 }`. From the
  moment it decides to, it applies and answers nothing more of the turn: what the client sends for
  it is dropped unanswered, never answered `The turn has ended.`. Before it sends the message, every
  host call of the turn that may write finishes in the server, nothing stopped half way, and what
  it came to goes with the turn; `after` is the `seq` of the last frame it applied. A turn whose
  write does not finish within a few seconds, or one nobody in Chat is waiting on, is cut off with
  `abort` as before. The process writes the turn into the document's link hold before it releases
  the writer lease; a turn it could not write is ended by that process itself, with a notice in
  Chat, and the client is sent `abort` on the link that is still open.
- **What the client does.** Keep the turn running across the close, with its pending host calls
  open (never settled as failed because the link closed) and every frame after `after` kept, and
  queue the frames it makes while the link is down, host calls included. A turn the client already
  ended keeps its frames, `turn-end` included, until the close. Name each such turn in the next
  `resume`, in `turns`, each in a session it also names in `sessions`. `turn-handover` covers the
  close that follows it alone: once a `resumed` lists or leaves out the turn, a later close without
  a new `turn-handover` ends the turn as before. If no `resumed` lists it within `withinMs` of the
  close, abort it locally and send nothing.
- **The next process.** It takes the turn out of the hold before it shows the hold, so no later
  process can take it back a second time, and holds it open in the document's Chat (busy, so
  nothing waiting in its line starts beside it). It answers a `resume` naming the turn once Chat
  holds it, and only for the same account, through the same machine, document, session and turn:
  `resumed` carries `turns`, `[{ "session": "", "turn": "", "after": 0 }]`, each turn it took back
  with its own cursor. Resend every kept frame with `seq` greater than `after`, in order, then go
  on live with the next `seq`. After `resumed` the server sends `host-tool-result` again for each
  write the turn made and runs again each read whose result may not have reached the client; a
  client ignores a result for a call it no longer waits on. A turn named but not listed was not
  taken back: abort it locally and send nothing for it. If `resumed` lists a turn the client
  already gave up (its `withinMs` passed), send only `turn-end` with `status: "aborted"` and
  `seq` one after `after`, never the frames it kept, whose calls it already treated as failed.
- **A turn nobody takes back.** The next process waits for the client at least `withinMs` and at
  least its hand-over window, counted from when it took the lease. A turn its client does not name
  in `resume`, one still not taken back by then, and one whose transcript is not the one it was
  handed over beside, ends in Chat with a notice that says why, each write it made with what it came
  to and every other call with how it was cut off. A process that is itself stopping answers no
  `resume` that names a turn, and writes the turn back into the hold for the process after it.
- **Every restart after.** A turn taken back is handed over again at the next restart, and at
  every one after. One a process restarts before it went on with (its client was sent `resumed`,
  but nothing of it was applied yet) is handed over as it came, with a new `turn-handover` whose
  `after` is the same cursor: the client keeps every frame after it, those it sent meanwhile
  included, for the process that takes the turn back.

Without the feature nothing changes: no frame carries `seq`, and a restart cuts the running turn
off with a notice in Chat.

The reference client (`packages/agent-link/src/client.ts`) asks for `turn-handover` with
`resumable-sessions`. On a link that accepted it, it numbers each turn frame as it sends it and
keeps it. After `turn-handover` it sends nothing more of that turn on that link; when the link
closes it keeps the turn running, its pending host calls open and new frames (host calls included)
queued, and carries the turn in `resumption`. The next `connectAgent` given that resumption names
the turn in `resume.turns`. When `resumed` lists it, the client resends every kept frame after
`after`, in order, then sends live on the new link; a later close without a new `turn-handover`
ends the turn. When `resumed` leaves it out, the client aborts it and sends nothing. `withinMs`
runs from the close; when it passes first the client aborts the turn, and if a `resume` had already
named it and `resumed` lists it, sends only `turn-end` with `status: "aborted"` and `seq`
`after + 1`. A turn that has ended keeps its frames, `turn-end` included, until its session's next
`turn`, an `abort` or `destroy` of it, or the close. An `abort` or `destroy` after a handover, a
detach, a resume refused without `retry`, or a server that no longer lists the feature ends a
handed-over turn.

## Planner backend commands

A paired machine can run a document's Planner without a browser sign-in. The
`chopin` CLI starts a Planner backend command for each document it is given and
hands it a credential; the backend attaches over this connection like any client.

```sh
chopin connect --planner https://chopin.example/octo-org/score/plan \
  --planner-command "my-planner --flag" --agent copilot
```

`--planner` may repeat. `--planner-command` is split into words as a POSIX
shell would, without expanding anything: single and double quotes, also inside
a word as in `--label="two words"`, and backslash escapes outside single
quotes; an unmatched quote is refused. `CHOPIN_PLANNER_COMMAND` may hold the
command as a JSON array of words instead. The command runs in the checkout of
the document's repository, in its own process group: the one `--checkout` named,
else a clone in `<base dir>/repos/<owner>/<repo>` that the connector makes once
and fetches again before each launch. In the [sandbox](chopin-cli.md#sandbox) that
checkout is read-only. Its standard output and error go
to the connector's a line at a time, with its credential, your `--env` values
and anything that looks like a token replaced with `[redacted]`; a line too
long to mask is left out, with a note in its place.

### Environment

Each launch gets the connector's environment, your `--env` values, and these:

| Variable                         | Value                                                                                              |
| -------------------------------- | -------------------------------------------------------------------------------------------------- |
| `CHOPIN_URL`                     | The server's origin.                                                                               |
| `CHOPIN_DOCUMENT`                | The document as given to `--planner`, or its URL when Chopin chose this machine.                   |
| `CHOPIN_PLANNER_TOKEN`           | This launch's [credential](#credential).                                                           |
| `CHOPIN_PLANNER_TOKEN_FILE`      | A file (mode `0600`) that always holds a current credential, replaced before it expires.           |
| `CHOPIN_CHECKOUT`                | The absolute root of the document's repository's checkout or clone.                                |
| `CHOPIN_WORKTREE`                | The command's own clone of the repository, in its microVM: `/work/<repository name>`.              |
| `CHOPIN_GITHUB_TOKEN`            | A token of Chopin's GitHub App for the document's repository, for pushing and draft pull requests. |
| `CHOPIN_GITHUB_TOKEN_EXPIRES_AT` | When that token expires, in ISO 8601.                                                              |
| `CHOPIN_GITHUB_TOKEN_FILE`       | A file (mode `0600`) that always holds the current token.                                          |
| `CHOPIN_MCP_TOKEN_FILE`          | A file (mode `0600`) holding the token for Chopin's tools at `/mcp`, renewed with the credential.  |

`CHOPIN_WORKTREE` stays the same across launches. The backend runs in a microVM of its
own (see [Sandbox](chopin-cli.md#sandbox)), and `CHOPIN_WORKTREE` is its own clone of the
repository there, on a disk that lasts between its launches: its first launch clones
`CHOPIN_CHECKOUT`'s repository at its `HEAD` before the backend starts, and later
launches find the clone as the backend left it. The backend works, commits and pushes
there; `git -C "$CHOPIN_WORKTREE" checkout -b <branch>` starts a branch.
**`CHOPIN_CHECKOUT` is read-only**: it is the person's own checkout, shared with the
microVM read-only, uncommitted files included, and nothing writes it. A backend reads
it, and does its work and its edits in `CHOPIN_WORKTREE`, from where its changes reach
the person as commits and a pushed branch. The disk goes when Chopin says its document
is archived or gone, when a writer resets the document's Planner in Chopin (the
credential's `reset` names when; a disk from before goes before the next launch), when
no Planner has run on it for 30 days, or when the machine is unpaired or revoked;
commits never pushed go with it.

### Forgotten-document cleanup

When the connector removes a Planner's disk because Chopin says its document is archived
or gone (never for a Planner reset, 30-day age, or unpair/revocation) and
`--planner-command` is configured, it runs that command once before removing the slot
while holding the disk lock, so the Planner can clean up state it kept for the document
outside the disk (for example sessions in the machine's agent store).

- **Environment**: `CHOPIN_FORGOTTEN_DOCUMENT=<document id>`, `CHOPIN_URL`, `CHOPIN_AI=chopin`,
  the slot's agent state directories (`ATOMIC_CODING_AGENT_DIR`, etc., with the machine's
  agent store settings written there when present), and the connector's `--env` values.
  No Chopin credential (`CHOPIN_PLANNER_TOKEN*`, `CHOPIN_MCP_TOKEN_FILE`), no GitHub
  token (`CHOPIN_GITHUB_TOKEN*`, `GITHUB_TOKEN`, `GH_TOKEN`), no `CHOPIN_DOCUMENT`, no
  checkout or worktree (`CHOPIN_CHECKOUT`, `CHOPIN_WORKTREE`), and no agent connection.
- **Sandbox**: runs in the machine's microVM from the Planner's image with the slot's
  agent folder mounted writable as its working directory and `HOME`, and no repository or
  disk mounted.
- **Bounds**: at most 2 minutes; a non-zero exit, error, or timeout logs one dimmed line
  (`Couldn't let the Planner of <document id> clean up: …`) and never stops the disk's
  removal. On exit 0, only the usual disk-removal line is logged.

The connector renews the Planner credential in `CHOPIN_PLANNER_TOKEN_FILE` 5 minutes
before it expires, for as long as the backend runs and Chopin still lets the machine run
the document, and tries again if it cannot reach Chopin, keeping the file it has. It
deletes the file when the backend exits, when the document is withdrawn, or when Chopin
refuses the machine for good, such as a revoked pairing. Its content, like the
launch's credential, never reaches the connector's output. A backend that outlives a
link, as a `resumable-sessions` one does, reads it again before reattaching.

The connector renews the GitHub token in the file 25 minutes before it expires,
so read the file before each use. It acts as the App's bot, so `gh api user`
fails with it; who the work is for is in `CHOPIN_STARTER_LOGIN`. Use the GitHub
token for Git and gh only, and `CHOPIN_MCP_TOKEN_FILE` for Chopin's tools. When
Chopin refuses a token the command doesn't start. The rest of what the launch
gets for GitHub, and what it doesn't inherit, is in
[Which GitHub account pushes](chopin-cli.md#which-github-account-pushes).

### Credential

The connector asks for a credential just before every launch:

```text
POST /api/connector/planner
Authorization: Bearer <machine token>
{ "document": "<document id or URL>" }

200 { "token": "chopin_p_…", "expiresAt": <milliseconds since the epoch>, "document": { "id": "", "url": "" }, "ai?": "chopin" }
```

Chopin issues it only when it runs `HARNESS=remote` with `AGENT` on and not
`AUTH_MODE=local`, where machines hold no GitHub authorization of their own
(otherwise 404), the machine is still paired and authorized (otherwise 401
`machine-revoked` or `machine-reauthorize`), and the machine's owner, checked
with the machine's own GitHub authorization, can push to or administer the
document's repository (otherwise 403 `repository-forbidden`; 404 `not-found`
for no such document, 409 `document-archived` for an archived one). The
credential can open connections to that one document for **15 minutes**. A connection it
opened does not depend on it afterwards: the server rechecks the machine as it
rechecks any owner. Chopin keeps only its SHA-256 digest, in `planner_credentials`,
written before the credential is handed out. A process that starts after a restart
therefore accepts an unexpired credential at once, and a backend that reconnects with it
is not refused with 401 while it waits for the machine's connector to renew it. The rows
go when the credential expires, when the document's Planner is stopped on the machine,
when the machine is unpaired or loses its GitHub authorization, and with the document.

Attached this way, the document's Planner owner is a login of the machine's
owner that no browser holds, whose GitHub token is the machine's own; Chopin's
repository tools act with it. That holds for a teammate's document too, when the
machine's owner shares it and someone chose it or made it their favorite (or Default machine gave it): the
Planner runs as the owner. So do the builds and runs that person starts on the
machine, which the connector claims with the same machine token; Chopin records
the person as who asked, and the build's agent is told to name them in each
pull request (see
[Share a machine with teammates](chopin-cli.md#share-a-machine-with-teammates)).

### What the backend must do

A Planner backend launched by `chopin connect --planner-command` follows these rules:

1. **Read environment variables:** Use `CHOPIN_URL`, `CHOPIN_DOCUMENT`, and `CHOPIN_PLANNER_TOKEN` (never passed in CLI arguments; never log tokens). Keep your working repository clone at `CHOPIN_WORKTREE` (remember `CHOPIN_CHECKOUT` is read-only).
2. **Use Chopin AI grants when offered:** When `CHOPIN_AI=chopin` (or `"ai": "chopin"` in the credential/version response), the connector starts the backend with clean, private agent state and zero personal logins; advertise `ai-credentials` and route all model requests through the session's `ai` grants, adding `x-chopin-launch` on each proxy call (see [Models through Chopin](#models-through-chopin) and [AI accounts through Chopin](chopin-cli.md#ai-accounts-through-chopin)).
3. **Connect and attach:** Open `/api/v1/agent` on `CHOPIN_URL` with subprotocol `chopin.agent.v1` and `Authorization: Bearer <CHOPIN_PLANNER_TOKEN>`, then send `attach` for `CHOPIN_DOCUMENT`.
4. **Handle drops and token renewal:**
   - _Without `resumable-sessions`:_ exit on HTTP 401 or any close other than your own `detach` (you may retry after `1001`, `1012`, or a dropped socket only while the 15-minute credential is still valid).
   - _With `resumable-sessions` (recommended):_ stay running across unexpected network drops and reconnect with `resume`, reading fresh credentials from `CHOPIN_PLANNER_TOKEN_FILE` before each reconnect and after any HTTP 401 (the connector refreshes that file 5 minutes before expiry). Retry on HTTP 503 or `refused` with `"retry": true`; exit cleanly on your own `detach`, any final `refused` without `retry` (including `planner-attached`), a deleted `CHOPIN_PLANNER_TOKEN_FILE` (machine revoked or document unassigned), or when nothing remains to resume.
5. **Exit cleanly on `SIGTERM`:** The connector sends `SIGTERM` to your process group on shutdown and force-kills survivors after 5 seconds (`taskkill /T /F` on Windows).

**Restart backoff:** When a backend exits while Chopin still assigns it the document, `chopin connect` restarts it with a fresh credential using exponential backoff (starting at 1 s, capped at 5 minutes, resetting after 1 minute of uptime). If the machine is revoked, needs re-pairing, or loses access to the document, the connector stops restarting it and reports why. Renaming a document updates the address shown in `chopin status` without killing a running backend.

This repository provides the protocol reference client (`@chopin/agent-link/client`) and connector supervision rather than bundling a first-party Planner backend binary.

### Plan sources

A backend that writes files for a document revision (a specification, a proof, a
schema) in `CHOPIN_WORKTREE` makes them reachable by a build by committing them on a
branch, pushing it to the document's repository, and recording where at `/mcp`,
with the MCP token in `CHOPIN_MCP_TOKEN_FILE`:

```json
{
	"name": "record_plan_source",
	"arguments": {
		"id": "<document id or URL>",
		"revision": 12,
		"branch": "plans/<document id>",
		"commit": "<40 hex characters>"
	}
}
```

`revision` is the document revision the files belong to, such as the one
`update_document` returned; `branch` is a branch name git accepts, without
`refs/heads/`; `commit` is the full SHA, already pushed. Chopin asks GitHub for the
commit with the machine's own grant and keeps one source per revision, the newest
20 revisions, beside the document; recording another commit for a revision replaces
it, and the same one again changes nothing. It answers
`{ "recorded": true, "revision", "branch", "commit" }`, or an error whose `code` is
`invalid-plan-source` (a bad branch or SHA), `plan-source-unavailable` (GitHub has
no such commit in the repository), `revision-conflict` with the document's current
`revision` (one it has not reached), `document-archived`, `document-unavailable` or
`repository-forbidden`. A server without the tool answers JSON-RPC error `-32601`.

A build of the tasks drafted against revision R starts from the source recorded for
the newest revision at or before R, instead of the builder's checkout or the default
branch: its worktree is detached at that commit. Build checks the commit again with
the building machine's grant as it is pressed, and refuses with
`plan-source-unavailable` when GitHub no longer has it; a connector that cannot fetch
it fails the build naming the commit. The build records the source, the Build tab
says _Built from plan revision 12 at plans/…@1a2b3c4_, and its run's
`read_implementation` returns it as `planSource`. A rebuild of a built document keeps
the base it had unless a source was recorded for a revision after the one last built,
which the rebuild then starts from. The Planner's `read_implementation_graph` returns
the source for the current revision as `plan_source`. A document with no recorded
source builds as before.

A backend that marks the plan a draft or ready to build calls `set_plan_state` at
`/mcp` with the same token; under it, `idempotencyKey` is required, and a `ready`
needs `basedOn`, the `seq` of the plan state it read. See
[Marking the plan draft or ready](local-agent-mcp.md#marking-the-plan-draft-or-ready-with-set_plan_state).
