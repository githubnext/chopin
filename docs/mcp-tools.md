# Chopin MCP tool reference

This reference is for developers and coding agents that call the MCP server of Chopin (`/mcp`). The `tools/list` answer of the server advertises the input and output schemas of the tools that are enabled for you, and your client reads them. Some output schemas name only the top-level object. This page explains the arguments, answers, and refusals that need more than a schema. To connect a client first, see [Connect a coding agent over MCP](local-agent-mcp.md).

## Tools at a glance

Over `/mcp`, a coding agent can do these things:

- List, read, create, update, rename, archive, and restore documents (`list_documents`, `read_document`, `create_document`, `update_document`, `rename_document`, `archive_document`, `restore_document`).
- Upload PNG, JPEG, WebP, or GIF images (`upload_image`).
- Read filtered decisions (`read_document`), and settle open decisions (`answer_decision`).
- Send an instruction to the Planner of a document (`invoke_planner`).
- Mark a plan draft or ready (`set_plan_state`), set the capability needs of the runner (`set_document_needs`), and record pushed plan-file commits (`record_plan_source`).
- Start, retry, or rebuild implementations on the runner pool (`build_plan`), and coordinate linked documents (`orchestrate`).
- Drive an approved task graph (`read_implementation`, `start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`).

Launches on the machines of Chopin can also open and edit draft pull requests in their own repository, and read their checks. The tools are `open_pull_request`, `update_pull_request`, `read_pull_request`, and `read_branch_rules`. This applies where the server sets `GITHUB_TOOLS=on` ([Pull request tools](github-app-identity.md#pull-request-tools)). The own token of a person gets `launch-required` from these tools.

Document writes validate strictly against the MDX dialect of Chopin. There is no visual classifier gate on the server. These rules apply:

- To add a caption to an image or a diagram, wrap it in `<Figure>`, and end it with `<Caption>…</Caption>` on its own line.
- To fold blocks under a one-line summary, use `<Details summary="…">`.
- To close a callout to its title alone, give it `fold="0"`.

For these layouts, see [Captioned figures, disclosures and folded callouts](hosted-agent.md#layouts-build-status-and-background-jobs). When the agent creates a document, it reads `baseBranch` and `baseCommit` from its local Git checkout. For how builds run on the hosted runner pool, see [Build from a plan](implementation-lifecycle.md).

## Document URLs, updates, and large reads

Tools accept a document UUID or a canonical URL (`/documents/:owner/:repository/:slug`) in `id`. The exceptions are `rename_document`, `start_implementation`, and the task lifecycle tools, which need the permanent UUID that reads return. A rename updates the slug, and does not change the UUID or the revision. Old slugs redirect.

- **Reading large documents:** `read_document` caps text output at 16,000 UTF-8 bytes, so that agents do not cut it (`structuredContent` holds the full document). Larger documents return a heading outline, the first part, and a `next:` call. The call has a 1-based `offset`, an optional `limit`, and `column` for long lines.
- **Updating safely (`update_document`):** These rules apply:
  - Give the latest `revision`. A conflict returns `revision-conflict`, with the current revision.
  - Give a new `idempotencyKey`, of up to 128 characters. Retries return the original result. A change of the payload under the same key returns `idempotency-conflict`.
  - Keep existing Decision, Questionnaire, Research, and Investigation tags exactly as they are. If not, Chopin returns `protected-projection`.
  - Active builds return `document-locked`. Archived documents return `document-archived`.
- **Fixing a refused diagram:** `create_document` and `update_document` check each `wireframe` and `seecode` fence that they add. A fence that fails is refused with one `issues` entry. These rules apply:
  - Its `code` is `invalid-wireframe` or `invalid-seecode`.
  - Its `message` tells what to correct. The line numbers of a wireframe count from inside the fence.
  - Its `path` names the fence, for example `root > code[2]` for the third code block at the top level.
  - An update does not check again a fence that the document already holds without changes. As a result, you can edit around a fence that a person left broken.
- **Sessions and deletion:** `Mcp-Session-Id` stays across server restarts, and expires after 30 days without use (`session-required` after that). `list_documents` hides archived documents unless you give `includeArchived: true`. Permanent deletion is possible only in the browser, so that a person always confirms it.
- **Generated descriptions:** `list_documents` and `read_document` include an optional one-line `description` that a model makes. Chopin refreshes it in the background, when necessary. Treat it as catalogue metadata, not as specification text.

## Choose the OS of a new document

The Planner of each document runs on one OS. To choose it, give `os` to `create_document`, or on each document of `orchestrate` `open`: `linux` (the default) or `windows`. The OS is fixed from the creation. To work on the other OS, create a different document. A retry with the same `idempotencyKey` and a different `os` returns `idempotency-conflict`.

For example, to create a document on Windows, add `os` to the `create_document` arguments:

```json
{ "idempotencyKey": "desktop-app-plan-1", "title": "Desktop app", "os": "windows" }
```

The example shows only the fields that this section is about. `create_document` also needs `repository`, `baseBranch`, `baseCommit`, `brief`, and `plan`.

## Hand an instruction to the Planner

`invoke_planner` posts an instruction to the Planner of a document, and returns as soon as Chopin accepts it. On a child document, it posts to the Chat of the parent, with the child in focus.

The instruction shows under your GitHub handle, and runs under the usual Planner ownership. It never uses your raw MCP token. These rules apply:

- If the document has a Planner owner, the turn runs under that owner.
- If not, and you have an active browser sign-in on this server, Chopin claims the ownership for you.
- Without either, it returns `planner-owner-unavailable`, and posts nothing.

Under `HARNESS=remote`, an instruction attributed to you can request a pool runner. Chopin waits up to 20 seconds for the Planner of the runner. If the Planner is still starting after 20 seconds, the result depends on how you call:

- **With a token that Chopin issued to your MCP client, while you are signed in to Chopin in a browser:** The instruction waits in the Chat of the document, marked **starting the machine**. It runs after the Planner is ready. The result adds `"waiting": true`, and a `message` that tells this. If the machine does not start, or the instruction waits an hour, Chat tells why, and the instruction does not run.
- **In other cases:** Chopin returns `planner-not-attached`. Send it again soon.

If the start of the runner already failed, or no runner can accept the document, Chopin returns `planner-not-attached` in both cases.

Before an instruction that waits runs, Chopin checks again that these still stand: the access of your client, that browser sign-in, and your write access. You can sign out of that browser, sign out everywhere, or remove the access of the client while the instruction waits. Then Chat tells that Chopin did not read it, and nothing runs for it. A new sign-in does not bring it back.

For example, the following result tells that an instruction waits for its Planner:

```json
{
	"id": "0198f7c2-4c1e-7a51-9d1b-2f6c3a8e5b10",
	"title": "Release readiness",
	"url": "https://chopin.example.com/documents/octo-org/score/release-readiness",
	"waiting": true,
	"message": "A machine is starting this document's Planner, so the instruction waits in its Chat and runs once the Planner is ready; if the machine doesn't start within an hour, Chat says why and the instruction doesn't run."
}
```

For example, the following arguments give the Planner an instruction under an idempotency key:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and open blocking questions in Decisions.",
	"idempotencyKey": "release-readiness-handoff-1"
}
```

The following rules apply to each instruction:

- **Limits and `checkout`:** Instructions must be UTF-8 that is not empty, up to 64 KiB. The optional `checkout` applies only under `HARNESS=atomic`. Chopin verifies that its Git `origin` matches the repository. Other harnesses ignore it.
- **Idempotency:** `idempotencyKey` has up to 128 characters. Chopin keeps it 7 days for each user and document. It waits until the instruction goes into a turn or into the queue of Chat. These rules apply:
  - A retry of the exact call returns the original document, and posts nothing. A retry of an instruction that waits does not repeat `waiting`.
  - A change of fields returns `idempotency-conflict`.
  - Refusals that post nothing free the key.
  - A remote delivery that is not confirmed returns `planner-unavailable`, and locks the key, so that retries never send two times.
  - Chopin can post the instruction, but fail to save its place in the line. Then it returns `planner-unavailable`, and Chat tells that Chopin did not read the instruction. A retry of the exact call delivers it again, without a second post.

### Send an automatic follow-up

An automatic follow-up is an instruction that nobody typed, for example one that your client sends when its own work ends. Chat shows a short system notice that names you, not your message, and the instruction goes only to the Planner. These rules apply:

- Only the creator of the document, or the account whose client holds its Planner, can send one.
- A document accepts 10 each hour at most.
- On a child document, the follow-up goes to the Planner of its parent. As a result, the creator and the Planner holder of the parent decide who can send one. The parent and all its child documents share these limits.

To send an automatic follow-up, add `"as": "system"` to the arguments:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and open blocking questions in Decisions.",
	"idempotencyKey": "release-readiness-handoff-1",
	"as": "system"
}
```

A reply that succeeds confirms that Chopin accepted the follow-up, not that it ran. The next events depend on the Planner:

- **The Planner is attached and idle:** The follow-up runs immediately, as its own turn. While a different turn runs, the call returns `planner-busy`.
- **The remote Planner is asleep:** Chopin holds the follow-up for up to an hour, and does not request a runner. Up to 10 can wait across a document and its children. These rules apply:
  - The next work request, for example a Chat message or a Build click, wakes the Planner. Chopin then delivers each follow-up that already waited, each as its own turn, after the work of that request.
  - Server restarts do not drop follow-ups that wait. A Chat message that waits across a restart counts as a work request.
  - Follow-ups that come later wait for the next request.
- **The server restarts:** During a deploy, Chopin holds a follow-up that would have run immediately. The new server delivers it as soon as its Planner is free, without a wait for a work request. While a turn runs or messages wait in the line, the call still returns `planner-busy`.
- **Duplicate follow-ups:** These rules apply:
  - If you send the same unkeyed follow-up again while an identical unkeyed one still waits, nothing changes.
  - Keyed follow-ups match only their `idempotencyKey`.
  - After a follow-up runs, the same text without a key runs again. As a result, give an `idempotencyKey` for safe retries after a lost reply.

Chopin counts a follow-up as delivered when its prompt gets to the Planner, not when its notice shows in Chat. These rules apply:

- Its turn can end before the prompt goes out, for example because the machine disconnects while the turn starts. Then the follow-up waits for the next chance, under the same notice. After three such tries, counted across server restarts, Chopin drops it.
- A restart or a dropped connection can stop the turn after the prompt possibly got to the Planner. Then Chopin does not send it again.
- If a person stops its turn before the prompt goes out, Chopin drops it.
- Before the delivery, Chopin checks again that you are still the creator of the document, or the holder of the Planner. For a child document, the creator is the creator of the parent. It also checks that you still have write access.
- If a person archives or deletes the document, its follow-ups that wait are removed. If a person archives a child document, the follow-ups about that child are removed.

### Refusal codes

Instead of a result, `invoke_planner` can return one of the following refusal codes:

| Refusal code                                                          | Meaning                                                                                                                                                                                                                                                                                                                                                              |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `planner-not-attached`                                                | No Planner is attached to this document, and none can wait for it. No runner can accept the document, its start failed, its machine reconnects, or the Planner is still starting after 20 seconds and the call cannot wait (see [Hand an instruction to the Planner](#hand-an-instruction-to-the-planner)). The `message` tells which, and whether to send it again. |
| `planner-owner-unavailable`                                           | There is no Planner owner, and no active browser sign-in for your account.                                                                                                                                                                                                                                                                                           |
| `checkout-unverified`                                                 | Under `HARNESS=atomic`, the `checkout` that you gave is not a Git checkout whose `origin` matches the repository. You can omit `checkout`.                                                                                                                                                                                                                           |
| `planner-unavailable`                                                 | The Planner is disabled, the room closes, or a keyed delivery is not confirmed.                                                                                                                                                                                                                                                                                      |
| `planner-busy`                                                        | An automatic follow-up needs a free turn, and a turn runs.                                                                                                                                                                                                                                                                                                           |
| `queue-full`                                                          | 50 messages already wait in the line for the Planner of this document.                                                                                                                                                                                                                                                                                               |
| `system-turn-forbidden`                                               | You are not the creator of the document (of the parent, for a child document), or the account that holds its Planner. As a result, you cannot send an automatic follow-up. To post it as your own message, send it without `"as": "system"`.                                                                                                                         |
| `system-turn-limited`                                                 | The document and its child documents together got 10 automatic follow-ups in the last hour, or 10 already wait for their sleeping Planner. The `message` tells when to try again.                                                                                                                                                                                    |
| `idempotency-conflict`                                                | `idempotencyKey` was already used with a different request.                                                                                                                                                                                                                                                                                                          |
| `document-archived` / `document-unavailable` / `repository-forbidden` | The document is archived or missing, or the caller does not have write access.                                                                                                                                                                                                                                                                                       |

`create_document` also returns `title-taken` if a different document in the repository uses that title, compared without case.

## Read and answer decisions

The decisions of a document are the questions that it asks its collaborators. Two tools read and settle them:

- `read_document` returns the document with its decisions, filtered as you ask.
- `answer_decision` answers an open decision.

### Read decisions with `read_document`

To include `decisions` and the document-wide `decisionCounts`, give these optional filters to `read_document`:

- `includeDecisions: true`
- `decisionStatus`: `"all"`, one status (`"open"`, `"reopened"`, `"answered"`, `"discarded"`, `"cancelled"`, `"expired"`), or a list
- `decisionOrigin`: `"planner"`, `"conversation"`, or `"human"`

Each returned decision includes `id`, `status`, `origin`, `revision`, `paused`, `draftInProgress`, `questions` (with options and an optional `preview`), `settled` (when answered), `previous`, and `historyCount`.

### Answer decisions with `answer_decision`

`answer_decision` settles an open or reopened decision. It uses the same validation and Planner follow-up as **Save** in the browser, and needs write access:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"decisionId": "DECISION_ID",
	"revision": 0,
	"idempotencyKey": "settle-db-choice-1",
	"optionIds": ["OPTION_ID"]
}
```

Replace `DECISION_ID` with the `id` of the decision from `read_document`. Replace `OPTION_ID` with the `id` of one of its options. These rules apply:

- For cards with one question, give `optionIds` or `text`.
- For cards with more than one question, give `answers: { "QUESTION_ID": { "optionIds": [...], "text": "..." } }`, where `QUESTION_ID` is the `id` of a question.
- A repeat of `(idempotencyKey, payload)` returns `replayed: true`, with no duplicate Planner turn.

Refusal codes: `idempotency-conflict`, `unknown-decision`, `implementation-active`, `paused`, `already-settled`, `state-diverged`, `stale` (includes `currentRevision`), `draft-in-progress` (protects human edits that are not saved), `invalid-answer`, `document-archived`, `repository-forbidden`, `document-unavailable`.

## Start a build with `build_plan`

`build_plan` starts the build of a top-level document on the hosted runner pool. It can also draft tasks and then start, retry, or rebuild. It needs write access:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"idempotencyKey": "release-build-1",
	"planRevision": 4,
	"requireSettledDecisions": false,
	"draftIfNeeded": true
}
```

- `planRevision`: An optional concurrency check (`revision-conflict` if the revision moved).
- `requireSettledDecisions` (default `false`): By default, open decisions pass as unapproved assumptions. Set `true` to refuse with `open-decisions`.
- `draftIfNeeded` (default `true`): Drafts tasks with the Planner if they are missing or stale, and then puts the build in the queue automatically. It returns `graph-required` or `graph-stale` when you call it during a Planner turn, or when it is `false`.
- `retry` / `rebuild` (default `false`): Retry a stopped or failed build at the same revision, or put in the queue a rebuild of newer edits onto a delivered build.

The success statuses are `started`, `queued` (with `position` and `machine: "Chopin pool"`), `already-building`, `drafting`, `rebuilding`, and `held`. These rules apply:

- **Waiting for the Planner:** A build that waits only for the room of the Planner on the runner includes `waitingForPlanner`. Its value is `replying: true` while the Planner replies, or `unsaved: true` with `closingBy`. `closingBy` is the ISO 8601 max-life timestamp of the runner. The runner can close sooner, but it keeps the Planner and its unsaved files until a reply saves them. As a result, send the Planner a message to save them (see [Run builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)).
- **Queue visibility and gates:** `read_implementation` returns the same `position`, `machine`, and `waitingForPlanner` as `waiting` while the build is in the queue. Draft plans return `not-ready` with `blockers`. Missing pushed plan commits return `plan-source-unavailable`.

A build counts as requested when the call starts, on the database clock. Chopin then checks again your app grant (or launch token) and your Chopin sign-in. These rules apply:

- If the access ended during that time, for example after a sign-out everywhere, the call returns `sign-in-required`. For a Planner whose turn ended, it returns `turn-required`. The call puts nothing in the queue. This is true whether the build starts immediately, drafts tasks, or holds the request.
- The `build` operation of `orchestrate` enforces the same checks. It needs your live Chopin sign-in, even with a launch token.

When the Planner of the document does not run, `build_plan` does not fail. Chopin asks for a runner, and keeps the request, as it keeps a **Build plan** click (see [Build plan while the session sleeps](implementation-lifecycle.md#build-plan-while-the-session-sleeps)). The answer is `held`:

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

These rules apply to a kept request:

- **Repeats:** `held.id` is the own ID of Chopin for the kept request. These rules apply while Chopin keeps the request:
  - A new call of `build_plan` for the same revision, with the same `requireSettledDecisions` and `retry`, answers the same `held`, and starts nothing.
  - A call with other values refuses with `implementation-active`. Wait for the kept request, or cancel it first.
  - A call for a newer revision starts that revision. The older request ends, and tells why.
- **What it runs with:** The kept request runs with what you asked: its revision, `requireSettledDecisions`, `retry`, and your `idempotencyKey` for the approval record. These rules apply:
  - Chopin keeps it only while you are signed in to Chopin in a browser, and ties it to that browser sign-in. When you are not signed in, `build_plan` refuses with `planner-not-attached`, as before.
  - If that sign-in ends before the request runs (a sign-out, or a sign-out everywhere), the request ends without a start. A new sign-in does not bring it back.
  - The request keeps the time of your call, and its build counts from then.
- **Progress:** After the Planner attaches, Chopin drafts tasks and puts the build in the queue. To follow the progress, call `read_implementation`. These rules apply:
  - Until the tasks are approved, it returns `implementation-unavailable` with `buildHeld`. The `state` is `waiting`, `drafting`, `built`, or `ended`.
  - An `ended` state includes the human-facing reason in `ended`. An example is **Build didn’t start: it waited an hour without starting. Select Build plan once this session is running.** As an agent, call `build_plan` again.
  - After the build is in the queue, `read_implementation` returns the task graph, with `buildHeld` in state `built`.
- **Time limits:** A kept request stops an hour after the call, if its tasks did not start to draft. Chopin stops a draft that makes no output for 10 minutes. The request then ends with **Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again.** To try again, call `build_plan`.
- **A Planner that runs:** The Planner can run, and `build_plan` can answer `drafting` immediately. Then Chopin follows that request in the same way, while you are signed in to Chopin in a browser. `read_implementation` reports it in `buildHeld`: first as `drafting`, then as `built`, or as `ended` with its reason. The same limit of 10 minutes applies. As a result, a draft that never answers ends within it, and a new call of `build_plan` drafts again from the start.

`build_plan` still refuses with `planner-not-attached` when nothing would ever start the session. The pool has no runner for it, or, on a server without a pool, no agent client is connected.

Refusal codes: `child-document`, `implementation-active`, `revision-conflict`, `open-decisions`, `not-ready`, `graph-required`, `graph-stale`, `retry-required`, `already-built`, `nothing-to-build`, `no-workspace`, `no-capable-machine`, `plan-source-unavailable`, `planner-not-attached`, `planner-unavailable`, `document-archived`, `repository-forbidden`, `document-unavailable`, `sign-in-required`. `sign-in-required` means that a launch asked for a build after its person signed out of the browser. An example is a Planner turn that still finishes. To start new work, the person signs in again.

## Mark the plan draft or ready with `set_plan_state`

This tool marks the plan of a document `draft` or `ready` to build (see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)). It needs write access:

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
- `revision` is necessary for `ready`, and must match the current revision.
- `basedOn` (`planState.seq`, or `0` if not marked) and `idempotencyKey` (the last 256 are kept) are necessary when you call `ready` from a launch token.

Refusal codes: `conflict`, `member-draft` (an agent token cannot remove the draft hold of a person), `building`, `stale-revision`, `revision-conflict`, `revision-required`, `based-on-required`, `idempotency-key-required`, `document-archived`, `document-unavailable`, `repository-forbidden`.

## Set runner needs and plan commits

Two tools record what a document needs in addition to its text. `set_document_needs` sets the capabilities that its runner must have. `record_plan_source` records the commits of plan files that you pushed.

### `set_document_needs`

This tool sets a maximum of 16 capability labels that a pool runner must supply, for example `tool:cuda`. It replaces the previous needs. `[]` clears them. Pool launches add the default OS label of the server, unless `needs` names one.

The OS of a document is fixed when its Planner starts (its first message or turn). For a document that an agent creates, it is fixed from the creation. After that, these rules apply:

- A list with no `os:` label keeps the OS of the document.
- A list that names the same OS changes nothing of it.
- A list that names a different OS returns `os-fixed`, with a message such as `This Planner runs on Linux. To use Windows, start a new Planner.`

For example, to need `tool:cuda` and keep the OS of the document, send:

```json
{ "id": "/documents/octo-org/score/release-readiness", "needs": ["tool:cuda"] }
```

Refusal codes: `invalid-needs`, `os-fixed`, `document-archived`, `repository-forbidden`, `document-unavailable`.

### `record_plan_source`

This tool records a pushed GitHub branch and a commit SHA of 40 characters. The commit holds the plan source files for a document revision (`revision` is at most the current revision). Builds at or after that revision start from that commit. Push the commit first. Chopin verifies that it exists on GitHub, and keeps the newest 20 recorded revisions.

For example, to record a pushed commit for revision 12, send:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"revision": 12,
	"branch": "plans/release-readiness",
	"commit": "0123456789abcdef0123456789abcdef01234567"
}
```

Refusal codes: `revision-conflict`, `invalid-plan-source`, `plan-source-unavailable`, `document-archived`, `document-unavailable`, `repository-forbidden`. A Planner call made outside a live turn also gets `turn-required` (see [Writes a Planner makes need its turn](#writes-a-planner-makes-need-its-turn)).

## Orchestrate created documents with `orchestrate`

This tool manages the documents created from an umbrella document (`createdFrom`): direct, unarchived, top-level documents in the same repository, up to 200. It never manages grandchildren, nested research children, or archived documents. Give `id`, `operation`, and the arguments of that operation:

| Operation   | Access                     | What it does                                                                                                                                                                                                                    |
| ----------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`      | Write (not a launch token) | Creates up to 20 linked top-level documents (`idempotencyKey`, `title`, `brief`, `document`, and optional `instruction` and `os`), and refreshes the index table.                                                               |
| `list`      | Read                       | Lists the created documents with `os`, `planner`, `openDecisions`, `build`, and `planState`.                                                                                                                                    |
| `read`      | Read                       | Reads one `target` document, with paginated text (`offset`, `limit`, `column`) and structured `blocks`, `questions`, `comments`, and `source`.                                                                                  |
| `decisions` | Read                       | Reads the decisions across all or selected `targets`, with optional `status` and `origin` filters.                                                                                                                              |
| `answer`    | Write                      | Settles one decision on a `target` document, with the rules of `answer_decision`.                                                                                                                                               |
| `instruct`  | Write                      | Sends an instruction (64 KiB at most) to all or selected `targets`. It interrupts turns that are not human turns, and waits in the queue behind human turns. During a server restart, it waits in the queue for the new server. |
| `build`     | Write                      | Starts builds on the runner pool for all or selected `targets` (`draftIfNeeded`, `requireSettledDecisions`, `retry`, `rebuild`). A target whose Planner sleeps answers `held`, as `build_plan` does.                            |
| `index`     | Write                      | Creates or refreshes `## Documents created from this one` in the umbrella document.                                                                                                                                             |

Targets that were not created directly from `id` return in `unknown`. On `read` and `answer`, they refuse with `target-not-created`.

These rules apply to scoped launch tokens on pool runners:

- A **Planner** launch token gets to its own document, its direct children, and the direct `createdFrom` documents in the same repository. It cannot call `create_document` or `orchestrate open`.
- A **build/investigation** launch token gets only to its own document.

## Writes a Planner makes need its turn

This applies to the launch token of a Planner, on a client that runs each turn with the accounts of its own person (`turn-launches`). These rules apply:

- The Planner can make a call outside a live turn of its session, with no live launch of that session in `x-chopin-launch`. Such a call is made as nobody, and can only read.
- Outside a live turn, each tool that changes a document or starts work answers `turn-required`. This includes `upload_image` and `record_plan_source`, which the client makes itself.
- Make the write during a live turn of that session, and send the launch of that turn in `x-chopin-launch`.
- The own MCP token of a person is not affected.

## Upload an image

`upload_image` stores PNG, JPEG, WebP, or GIF images, up to 16 MiB. It never stores SVG. These rules apply:

- It verifies the file bytes against `mimeType`.
- It resizes images that are larger than 1 MiB. JPEG stays JPEG, and other formats change to WebP.
- An upload of the same bytes to the same document uses the same path again (`/images/HASH.EXTENSION`, where `HASH` is the SHA-256 of the bytes).
- An upload by a Planner made outside a live turn answers `turn-required` (see [Writes a Planner makes need its turn](#writes-a-planner-makes-need-its-turn)).

For example, to upload a one-pixel PNG, send:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
	"mimeType": "image/png"
}
```

To view uploaded images, you need a browser session with read access to that document (`404` if not). As a result, copied Markdown does not show hosted images outside Chopin.

<a id="whats-next"></a>

## Next steps

- To connect Claude Code, Codex CLI, GitHub Copilot CLI, or Atomic, and to correct sign-in errors, see [Connect a coding agent over MCP](local-agent-mcp.md).
- To follow a build from `build_plan` to merged pull requests, see [Build from a plan](implementation-lifecycle.md).
- To change a conversation into a document, or to build from an approved plan, use the [creating-chopin-plans](../skills/creating-chopin-plans/SKILL.md) and [implementing-chopin-plans](../skills/implementing-chopin-plans/SKILL.md) skills.
