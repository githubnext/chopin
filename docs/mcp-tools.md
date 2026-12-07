# Chopin MCP tool reference

This reference is for developers and coding agents that call Chopin's MCP server (`/mcp`). The server's `tools/list` answer advertises the input and output schemas of the tools enabled for you, and your client reads them; some output schemas name only the top-level object. This page explains the arguments, answers, and refusals that need more than a schema. To connect a client first, see [Connect a coding agent over MCP](local-agent-mcp.md).

## Tools at a glance

Over `/mcp`, a coding agent can:

- list, read, create, update, rename, archive, and restore documents (`list_documents`, `read_document`, `create_document`, `update_document`, `rename_document`, `archive_document`, `restore_document`);
- upload PNG, JPEG, WebP, or GIF images (`upload_image`);
- read filtered decisions (`read_document`) and settle open decisions (`answer_decision`);
- send an instruction to a document's Planner (`invoke_planner`);
- mark a plan draft or ready (`set_plan_state`), set runner capability needs (`set_document_needs`), and record pushed plan-file commits (`record_plan_source`);
- start, retry, or rebuild implementations on the runner pool (`build_plan`), coordinate linked documents (`orchestrate`), and drive an approved task graph (`read_implementation`, `start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`).

Launches on Chopin's machines can also open and edit draft pull requests and read their checks in their own repository (`open_pull_request`, `update_pull_request`, `read_pull_request`, `read_branch_rules`), where the server sets `GITHUB_TOOLS=on` ([Pull request tools](github-app-identity.md#pull-request-tools)). A person's own token gets `launch-required` from these tools.

Document writes validate strictly against Chopin's MDX dialect (no server-side visual classifier gate). To caption an image or a diagram, wrap it in `<Figure>` and end it with `<Caption>…</Caption>` on its own line; to fold blocks under a one-line summary, use `<Details summary="…">`; to close a callout to its title alone, give it `fold="0"` ([Captioned figures, disclosures and folded callouts](hosted-agent.md#layouts-build-status-and-background-jobs)). When creating a document, the agent reads `baseBranch` and `baseCommit` from its local Git checkout. See [Building from a plan](implementation-lifecycle.md) for how builds run on the hosted runner pool.

## Document URLs, updates, and large reads

Tools accept either a document UUID or canonical URL (`/documents/:owner/:repository/:slug`) in `id`, except `rename_document`, `start_implementation`, and task lifecycle tools, which require the permanent UUID returned by reads. Renaming updates the slug without changing the UUID or revision, and old slugs redirect.

- **Reading large documents.** `read_document` caps text output at 16,000 UTF-8 bytes so agents don't truncate it (`structuredContent` holds the full document). Larger documents return a heading outline, the first slice, and a `next:` call with 1-based `offset`, optional `limit`, and `column` for long lines.
- **Updating safely (`update_document`).** Pass the latest `revision` (conflicts return `revision-conflict` with the current revision) and a fresh `idempotencyKey` (up to 128 characters; retries return the original result, while changing the payload under the same key returns `idempotency-conflict`). Preserve existing Decision, Questionnaire, Research, and Investigation tags verbatim (`protected-projection` otherwise). Active builds return `document-locked`; archived documents return `document-archived`.
- **Fixing a refused diagram.** `create_document` and `update_document` check every `wireframe` and `seecode` fence they add. A fence that fails is refused with one `issues` entry: its `code` is `invalid-wireframe` or `invalid-seecode`, its `message` says what to fix (a wireframe's line numbers count from inside the fence), and its `path` names the fence, for example `root > code[2]` for the third code block at the top level. An update doesn't check again a fence that the document already holds unchanged, so you can edit around one that a person left broken.
- **Sessions and deletion.** `Mcp-Session-Id` persists across server restarts and expires after 30 days idle (`session-required` afterward). `list_documents` hides archived documents unless `includeArchived: true`. Permanent deletion is browser-only so a human always confirms it.
- **Generated descriptions.** `list_documents` and `read_document` include an optional model-generated one-line `description` refreshed lazily in the background; treat it as catalogue metadata, not specification text.

## Choose the OS of a new document

Each document's Planner runs on one OS. To choose it, pass `os` to `create_document`, or on each document of `orchestrate` `open`: `linux` (the default) or `windows`. The OS is fixed from creation, so to work on the other OS, create another document. A retry with the same `idempotencyKey` and another `os` returns `idempotency-conflict`.

For example, to create a document on Windows, add `os` to the `create_document` arguments:

```json
{ "idempotencyKey": "desktop-app-plan-1", "title": "Desktop app", "os": "windows" }
```

The example shows only the fields this section is about; `create_document` also requires `repository`, `baseBranch`, `baseCommit`, `brief`, and `plan`.

## Hand an instruction to the Planner

`invoke_planner` posts an instruction to a document's Planner and returns as soon as it is accepted. On a child document, it posts to the parent's Chat with the child in focus.

The instruction appears under your GitHub handle and runs under normal Planner ownership (never using your raw MCP token):

- If the document has a Planner owner, the turn runs under that owner.
- Otherwise, if you have an active browser sign-in on this server, Chopin claims ownership for you.
- Without either, it returns `planner-owner-unavailable` and posts nothing.

Under `HARNESS=remote`, an instruction attributed to you can request a pool runner. Chopin waits up to 20 seconds for the runner's Planner. If it's still starting after that, what happens depends on how you call:

- **With a token Chopin issued to your MCP client, while you're signed in to Chopin in a browser:** the instruction waits in the document's Chat, marked **starting the machine**, and runs once the Planner is ready. The result adds `"waiting": true` and a `message` that says so. If the machine doesn't start, or the instruction waits an hour, Chat says why and it doesn't run.
- **Otherwise:** Chopin returns `planner-not-attached`, and you send it again in a moment.

If the runner's start has already failed, or no runner can take the document, Chopin returns `planner-not-attached` either way.

Before a waiting instruction runs, Chopin checks again that your client's access, that browser sign-in, and your write access still stand. If you signed out of that browser, signed out everywhere, or removed the client's access while it waited, Chat says it wasn't read, and nothing runs for it. Signing in again doesn't bring it back.

For example, the following result says an instruction is waiting for its Planner:

```json
{
	"id": "0198f7c2-4c1e-7a51-9d1b-2f6c3a8e5b10",
	"title": "Release readiness",
	"url": "https://chopin.example.com/documents/octo-org/score/release-readiness",
	"waiting": true,
	"message": "A machine is starting this document's Planner, so the instruction waits in its Chat and runs once the Planner is ready; if the machine doesn't start within an hour, Chat says why and the instruction doesn't run."
}
```

For example, the following arguments hand the Planner an instruction under an idempotency key:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and open blocking questions in Decisions.",
	"idempotencyKey": "release-readiness-handoff-1"
}
```

The following rules apply to every instruction:

- **Limits and `checkout`.** Instructions must be non-empty UTF-8 up to 64 KiB. Optional `checkout` applies only under `HARNESS=atomic` (Chopin verifies its Git `origin` matches the repository); other harnesses ignore it.
- **Idempotency.** `idempotencyKey` (up to 128 characters, kept 7 days per user and document) waits until the instruction enters a turn or Chat's queue. Retrying the exact call returns the original document and posts nothing; a retry of a waiting instruction doesn't repeat `waiting`. Changing fields returns `idempotency-conflict`. Refusals that post nothing free the key; an unconfirmed remote delivery returns `planner-unavailable` and locks the key so retries never double-send. If Chopin posted the instruction but couldn't save its place in line, it returns `planner-unavailable` and Chat says the instruction wasn't read; retrying the exact call delivers it again without posting it twice.

### Send an automatic follow-up

An automatic follow-up is an instruction nobody typed, such as one your client sends when its own work ends. Chat shows a short system notice that names you instead of your message, and the instruction goes to the Planner alone. Only the document's creator, or the account whose client holds its Planner, can send one, and a document takes at most 10 an hour. On a child document, the follow-up goes to its parent's Planner, so the parent's creator and Planner holder decide who can send one, and the parent and all its child documents share these limits.

To send an automatic follow-up, add `"as": "system"` to the arguments:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and open blocking questions in Decisions.",
	"idempotencyKey": "release-readiness-handoff-1",
	"as": "system"
}
```

A successful reply confirms that Chopin accepted the follow-up, not that it ran. What happens next depends on the Planner:

- **The Planner is attached and idle.** The follow-up runs at once as its own turn. While another turn runs, the call returns `planner-busy`.
- **The remote Planner is asleep.** Chopin keeps the follow-up, without requesting a runner, for up to an hour; up to 10 follow-ups can wait for a document and its child documents together. After the next work request on the document, such as someone's Chat message or Build press, makes the Planner available, Chopin delivers the follow-ups that were already waiting when that request came, each as its own turn after the work that request asked for. A server restart before the Planner arrives changes nothing, and a Chat message still waiting across a restart counts as a work request. A follow-up that arrives after the request waits for the next one.
- **The server is restarting.** During a deploy, a follow-up that would have run at once is kept, and the new server delivers it as soon as its Planner can take it, without waiting for a work request. While a turn runs or messages wait in line, the call still returns `planner-busy`, as on any server.
- **The same follow-up again.** A follow-up sent again without an `idempotencyKey` while the same one, also sent without a key, still waits is accepted and starts nothing. A follow-up kept under a key matches only that key. Once a follow-up has run, the same one sent again without a key runs again, so to retry safely after a lost reply, pass an `idempotencyKey`.

Chopin counts a follow-up as delivered when its prompt reaches the Planner, not when its notice appears in Chat:

- If its turn ends before the prompt goes out, for example because the machine disconnects while the turn starts, the follow-up waits for the next chance under the same notice. After three such tries, counted across server restarts, Chopin drops it.
- If a restart or a dropped connection cuts the turn off after the prompt might have reached the Planner, Chopin doesn't send it again.
- If someone stops its turn before the prompt goes out, Chopin drops it.
- Before delivery, Chopin checks again that you're still the document's creator (the parent's, for a child document) or the Planner's holder, and that you still have write access.
- Archiving or deleting the document removes its waiting follow-ups, and archiving a child document removes those about that child.

### Refusal codes

Instead of a result, `invoke_planner` can return one of the following refusal codes:

| Refusal code                                                          | Meaning                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planner-not-attached`                                                | No Planner is attached to this document and none can wait for it: no runner can take the document, its start failed, its machine is reconnecting, or one is still starting after 20 seconds and the call can't wait (see [above](#hand-an-instruction-to-the-planner)). The `message` says which, and whether to send it again. |
| `planner-owner-unavailable`                                           | No Planner owner and no active browser sign-in for your account.                                                                                                                                                                                                                                                                |
| `checkout-unverified`                                                 | Under `HARNESS=atomic`, the `checkout` you passed isn't a Git checkout whose `origin` matches the repository. You can leave `checkout` out.                                                                                                                                                                                     |
| `planner-unavailable`                                                 | Planner disabled, room closing, or unconfirmed keyed delivery.                                                                                                                                                                                                                                                                  |
| `planner-busy`                                                        | An automatic follow-up needs a free turn, and a turn is running.                                                                                                                                                                                                                                                                |
| `queue-full`                                                          | 50 messages already wait in line for this document's Planner.                                                                                                                                                                                                                                                                   |
| `system-turn-forbidden`                                               | You aren't the document's creator (the parent's, for a child document) or the account that holds its Planner, so you can't send an automatic follow-up. Send it without `"as": "system"` to post it as your own message.                                                                                                        |
| `system-turn-limited`                                                 | The document and its child documents together have taken 10 automatic follow-ups in the last hour, or 10 already wait for their sleeping Planner. The `message` says when to try again.                                                                                                                                         |
| `idempotency-conflict`                                                | `idempotencyKey` was already used with a different request.                                                                                                                                                                                                                                                                     |
| `document-archived` / `document-unavailable` / `repository-forbidden` | Archived, missing, or caller lacks write access.                                                                                                                                                                                                                                                                                |

(`create_document` also returns `title-taken` if another document in the repository uses that title case-insensitively.)

## Read and answer decisions

A document's decisions are the questions it asks its collaborators. Two tools read and settle them:

- `read_document` returns the document with its decisions, filtered as you ask.
- `answer_decision` answers an open decision.

### Read decisions with `read_document`

Pass optional filters to `read_document` to include `decisions` and document-wide `decisionCounts`:

- `includeDecisions: true`
- `decisionStatus`: `"all"`, one status (`"open"`, `"reopened"`, `"answered"`, `"discarded"`, `"cancelled"`, `"expired"`), or a list
- `decisionOrigin`: `"planner"`, `"conversation"`, or `"human"`

Each returned decision includes `id`, `status`, `origin`, `revision`, `paused`, `draftInProgress`, `questions` (with options and optional `preview`), `settled` (when answered), `previous`, and `historyCount`.

### Answer decisions with `answer_decision`

`answer_decision` settles an open or reopened decision using the same validation and Planner follow-up as browser **Save** (write access required):

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"decisionId": "DECISION_ID",
	"revision": 0,
	"idempotencyKey": "settle-db-choice-1",
	"optionIds": ["OPTION_ID"]
}
```

Replace `DECISION_ID` with the decision's `id` from `read_document`, and `OPTION_ID` with the `id` of one of its options. Pass `optionIds` or `text` for single-question cards, or `answers: { "QUESTION_ID": { "optionIds": [...], "text": "..." } }` for multi-question cards, where `QUESTION_ID` is a question's `id`. Repeating `(idempotencyKey, payload)` returns `replayed: true` with no duplicate Planner turn.

Refusal codes: `idempotency-conflict`, `unknown-decision`, `implementation-active`, `paused`, `already-settled`, `state-diverged`, `stale` (includes `currentRevision`), `draft-in-progress` (protects unsaved human edits), `invalid-answer`, `document-archived`, `repository-forbidden`, `document-unavailable`.

## Start a build with `build_plan`

`build_plan` starts, drafts-then-starts, retries, or rebuilds a top-level document's build on the hosted runner pool (write access required):

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"idempotencyKey": "release-build-1",
	"planRevision": 4,
	"requireSettledDecisions": false,
	"draftIfNeeded": true
}
```

- `planRevision`: optional concurrency check (`revision-conflict` if moved).
- `requireSettledDecisions` (default `false`): by default, open decisions pass as unapproved assumptions; set `true` to refuse with `open-decisions`.
- `draftIfNeeded` (default `true`): drafts tasks with the Planner if missing or stale, then queues the build automatically (returns `graph-required` / `graph-stale` if called mid-Planner-turn or when `false`).
- `retry` / `rebuild` (default `false`): retry a stopped/failed build at the same revision, or queue a rebuild of newer edits onto a delivered build.

Success statuses: `started`, `queued` (with `position` and `machine: "Chopin pool"`), `already-building`, `drafting`, `rebuilding`, or `held`. A build that waits only for the room its document's Planner holds on the runner also carries `waitingForPlanner`: `replying: true` while the Planner's reply runs, or `unsaved: true` with `closingBy` while the Planner keeps files its last reply didn't save. `closingBy` is the ISO 8601 time the runner's life ends, when it takes no new work at the latest; it can close sooner, and it drops files still unsaved as it closes, so it isn't a time the files are kept until. Sending the Planner a message lets its next reply save them (see [Running builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)). `read_implementation` returns the same `position`, `machine`, and `waitingForPlanner` as `waiting` while the document's latest build waits in the pool's line. Plans marked draft return `not-ready` with `blockers`; missing pushed plan commits return `plan-source-unavailable`.

A build counts as asked for when the call begins, on the database's clock. Chopin then reads your access again: your app's grant, or the launch whose token you call with, and your Chopin sign-in. If that access ended in the meantime, as signing out everywhere ends it, the call returns `sign-in-required` and starts nothing. A Planner's call whose turn ended in the meantime returns `turn-required`. Nothing is queued for a build once you're signed out everywhere after the call began, whether it starts at once, drafts its tasks first, or is kept. `orchestrate`'s `build` works the same way, and with a launch's token it, too, needs your live Chopin sign-in.

When the document's Planner isn't running, `build_plan` doesn't fail: Chopin asks for a runner and keeps the request, as it keeps a **Build plan** click (see [Build plan while the session sleeps](implementation-lifecycle.md#build-plan-while-the-session-sleeps)). The answer is `held`:

```json
{
	"status": "held",
	"held": {
		"id": "0f8b6c2e-7d1a-4a39-9d51-3c2f7e9b1a44",
		"seq": 1,
		"by": "U_kgDOB",
		"until": "2026-03-01T11:00:00.000Z",
		"state": "waiting"
	}
}
```

- `held.id` is Chopin's own id for the kept request. Calling `build_plan` again for the same revision and the same `requireSettledDecisions` and `retry` while the request is kept answers the same `held` and starts nothing; with other values it refuses `implementation-active`, so wait for the kept request or cancel it first. A call for a newer revision starts that one instead, and the older request ends, saying why.
- The kept request runs with what you asked: its revision, `requireSettledDecisions`, `retry`, and your `idempotencyKey` for the approval record. Chopin keeps it only while you're signed in to Chopin in a browser, and ties it to that browser sign-in; when you're not signed in, `build_plan` refuses `planner-not-attached` as before. If that sign-in ends before the request runs (you sign out, or sign out everywhere), the request ends without starting anything, and signing in again doesn't bring it back. The request keeps the time you made the call, and its build counts from then.
- After the Planner attaches, Chopin drafts the tasks and queues the build as your request. To follow it, call `read_implementation`. Until the tasks are approved, it answers `implementation-unavailable` with `buildHeld`, whose `state` is `waiting`, `drafting`, `built`, or `ended`. An `ended` request carries its reason in `ended`, such as **Build didn’t start: it waited an hour without starting. Select Build plan once this session is running.** The reason names the button a person selects in Chopin; as an agent, call `build_plan` again. Once the build is queued, `read_implementation` answers the task graph, with `buildHeld` in state `built`.
- A kept request gives up an hour after the call if its tasks haven't started drafting. A draft that produces no output for 10 minutes is stopped, and the request ends with **Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again.** To try again, call `build_plan`.
- When the Planner is running and `build_plan` answers `drafting` at once, Chopin follows that request the same way while you're signed in to Chopin in a browser. `read_implementation` reports it in `buildHeld`, first as `drafting`, then as `built` or as `ended` with its reason. The same 10-minute limit applies, so a draft that never answers ends within it, and calling `build_plan` again drafts afresh.

`build_plan` still refuses `planner-not-attached` when nothing would ever start the session: the pool has no runner for it, or, on a server without a pool, no agent client is connected.

Refusal codes: `child-document`, `implementation-active`, `revision-conflict`, `open-decisions`, `not-ready`, `graph-required`, `graph-stale`, `retry-required`, `already-built`, `nothing-to-build`, `no-workspace`, `no-capable-machine`, `plan-source-unavailable`, `planner-not-attached`, `planner-unavailable`, `document-archived`, `repository-forbidden`, `document-unavailable`, `sign-in-required` (a launch, such as a Planner turn still finishing after its person signed out of the browser, asked for a build; the person signs in again to start new work).

## Mark the plan draft or ready with `set_plan_state`

Marks a document's plan `draft` or `ready` to build (see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build); write access required):

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"state": "ready",
	"revision": 7,
	"reason": "Spec and tests are published",
	"basedOn": 3,
	"idempotencyKey": "release-ready-7"
}
```

- `reason` (1–500 characters) explains the state.
- `revision` is required for `ready` (must match current revision).
- `basedOn` (`planState.seq`, or `0` if unmarked) and `idempotencyKey` (last 256 kept) are required when calling `ready` from a launch token.

Refusal codes: `conflict`, `member-draft` (a human's draft hold cannot be lifted by an agent token), `building`, `stale-revision`, `revision-conflict`, `revision-required`, `based-on-required`, `idempotency-key-required`, `document-archived`, `document-unavailable`, `repository-forbidden`.

## Set runner needs and plan commits

Two tools record what a document needs beyond its text: `set_document_needs` sets the capabilities its runner must have, and `record_plan_source` records the commits of plan files you pushed.

### `set_document_needs`

Sets up to 16 capability labels a pool runner must provide (such as `tool:cuda`), replacing previous needs (`[]` clears them). Pool launches add the server's default OS label unless `needs` names one.

A document's OS is fixed when its Planner starts (its first message or turn) or, for a document an agent creates, from creation. After that, a list with no `os:` label keeps the document's OS, a list naming the same OS changes nothing of it, and a list naming another OS returns `os-fixed` with a message such as `This Planner runs on Linux. To use Windows, start a new Planner.`

For example, to require `tool:cuda` and keep the document's OS, send:

```json
{ "id": "/documents/octo-org/score/release-readiness", "needs": ["tool:cuda"] }
```

Refusal codes: `invalid-needs`, `os-fixed`, `document-archived`, `repository-forbidden`, `document-unavailable`.

### `record_plan_source`

Records a pushed GitHub branch and 40-character commit SHA holding plan source files for a document revision (`revision` at most the current revision). Builds at or after that revision start from that commit. Push the commit first: Chopin verifies it exists on GitHub and keeps the newest 20 recorded revisions.

For example, to record a pushed commit for revision 12, send:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"revision": 12,
	"branch": "plans/release-readiness",
	"commit": "0123456789abcdef0123456789abcdef01234567"
}
```

Refusal codes: `revision-conflict`, `invalid-plan-source`, `plan-source-unavailable`, `document-archived`, `document-unavailable`, `repository-forbidden`, and `turn-required` for a Planner's call made outside a live turn (see [Writes a Planner makes need its turn](#writes-a-planner-makes-need-its-turn)).

## Orchestrate created documents with `orchestrate`

Manages direct, unarchived, same-repository top-level documents created from an umbrella document (`createdFrom`, up to 200 documents; never grandchildren, nested research children, or archived docs). Pass `id`, `operation`, and that operation's arguments:

| Operation   | Access                   | What it does                                                                                                                                                                                        |
| ----------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`      | Write (not launch token) | Create up to 20 linked top-level documents (`idempotencyKey`, `title`, `brief`, `document`, optional `instruction` and `os`) and refresh the index table.                                           |
| `list`      | Read                     | List created documents with `os`, `planner`, `openDecisions`, `build`, and `planState`.                                                                                                             |
| `read`      | Read                     | Read one `target` document with paginated text (`offset`, `limit`, `column`) and structured `blocks`, `questions`, `comments`, `source`.                                                            |
| `decisions` | Read                     | Read decisions across all or selected `targets` with optional `status` and `origin` filters.                                                                                                        |
| `answer`    | Write                    | Settle one decision on a `target` document using `answer_decision` rules.                                                                                                                           |
| `instruct`  | Write                    | Send an instruction (≤64 KiB) to all or selected `targets`; interrupts non-human turns and queues behind human turns. During a server restart, it queues for the new server.                        |
| `build`     | Write                    | Start builds for all or selected `targets` (`draftIfNeeded`, `requireSettledDecisions`, `retry`, `rebuild`) on the runner pool; a target whose Planner sleeps answers `held`, as `build_plan` does. |
| `index`     | Write                    | Create or refresh `## Documents created from this one` inside the umbrella document.                                                                                                                |

Targets not directly created from `id` return in `unknown` (or refuse with `target-not-created` on `read` and `answer`).

Scoped launch tokens on pool runners: a **Planner** launch token reaches its own document, direct children, and direct same-repo `createdFrom` documents (cannot call `create_document` or `orchestrate open`); a **build/investigation** launch token reaches only its own document.

## Writes a Planner makes need its turn

This applies to a Planner's launch token on a client that runs each turn on its own person's accounts (`turn-launches`). A call it makes outside a live turn of its session, with no live launch of that session in `x-chopin-launch`, is made as nobody and can only read. Every tool that changes a document or starts work answers `turn-required`, including `upload_image` and `record_plan_source`, which the client makes itself. Make the write during a live turn of that session, and send that turn's launch in `x-chopin-launch`. A person's own MCP token isn't affected.

## Upload an image

`upload_image` stores PNG, JPEG, WebP, or GIF images (never SVG) up to 16 MiB, verifying file bytes against `mimeType` and resizing images over 1 MiB (JPEG stays JPEG; others convert to WebP). Uploading the same bytes to the same document reuses the path (`/images/HASH.EXTENSION`, where `HASH` is the bytes' SHA-256). A Planner's upload made outside a live turn answers `turn-required` (see [Writes a Planner makes need its turn](#writes-a-planner-makes-need-its-turn)).

For example, to upload a one-pixel PNG, send:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
	"mimeType": "image/png"
}
```

Viewing uploaded images requires a browser session with read access to that document (`404` otherwise), so copied Markdown doesn't render hosted images outside Chopin.

## What's next

- To connect Claude Code, Codex CLI, GitHub Copilot CLI, or Atomic, and to fix sign-in errors, see [Connect a coding agent over MCP](local-agent-mcp.md).
- To follow a build from `build_plan` to merged pull requests, see [Building from a plan](implementation-lifecycle.md).
- To turn a conversation into a document, or build from an approved plan, use the [creating-chopin-plans](../skills/creating-chopin-plans/SKILL.md) and [implementing-chopin-plans](../skills/implementing-chopin-plans/SKILL.md) skills.
