# Connect a local coding agent

Connect your coding agent to Chopin's remote HTTP MCP server so it can read, create, update, and implement Chopin documents directly. Connecting over MCP does not require running a local Chopin server.

> [!IMPORTANT]
> The `/mcp` endpoint is always active, even when `AGENT=off`. Because callers with repository push or admin access can create or edit documents, answer decisions, and manage builds, always use HTTPS and treat your bearer token as a secret credential.

Set your Chopin server URL and export your GitHub CLI token for the account that has access to your repositories. Keep the token in your shell environment or user-level agent settings. Never commit it, put it in a repository `.env`, or share it.

If your Chopin server restricts access by GitHub organization, your token must be able to read private organization membership (`gh auth login` includes `read:org`; custom classic tokens need `read:org`, and fine-grained tokens need **Members: Read-only** plus SSO authorization if your organization uses SAML SSO).

MCP authentication is independent of browser GitHub App sessions. Chopin checks your token against its user/organization allowlist and asks GitHub directly for your repository permissions. The Chopin GitHub App does not need to be installed for MCP document calls (though browser views, WebSockets, and the hosted Planner still require an App installation). Calling `invoke_planner` never passes your MCP token to the Planner; the Planner always runs under the document's Planner owner.

```bash
export CHOPIN_URL="https://your-chopin-instance.example"
export GITHUB_TOKEN="$(gh auth token)"
```

Your MCP endpoint URL is `${CHOPIN_URL%/}/mcp`.

Command-line MCP clients normally omit the HTTP `Origin` header, which Chopin allows. If a client sends an `Origin` header, it must exactly match your Chopin server's configured origin.

## Available workflows

Over `/mcp`, a coding agent can:

- list and read active or archived Chopin documents for a repository, including optional generated summaries and filtered decision snapshots (`decisions` and `decisionCounts`);
- answer open or reopened decisions with `answer_decision`, running the same validation, persistence, and Planner follow-up as clicking **Save** in the browser;
- create a document from a structured brief, Markdown plan, and repository metadata (`create_document`);
- update an existing document's Markdown against its latest revision (`update_document`);
- rename, archive, and restore documents without deleting their history;
- upload PNG, JPEG, WebP, or GIF images (`upload_image`) for use in document Markdown;
- mark a document's plan as a draft or ready to build (`set_plan_state`);
- say what a machine must have to run a document's work, such as `os:windows` or `tool:verus` (`set_document_needs`);
- start, draft-then-start, retry, or rebuild an implementation on a paired machine (`build_plan`);
- coordinate groups of linked top-level documents created from a parent document (`orchestrate`);
- read an approved task graph (`read_implementation`) and report task, pull request, blocker, revision, and verification updates; and
- send an instruction to a document's Planner (`invoke_planner`).

When creating a document, the coding agent is responsible for reading `baseBranch` and `baseCommit` from its local Git checkout (Chopin validates their format without looking them up on GitHub).

`create_document` and `update_document` check new passages for places where a diagram or table would clarify the plan. If the response returns visual `issues`, add the suggested visuals using the included syntax instructions and retry. A rejected write saves nothing, so you can reuse the same `idempotencyKey` after re-reading the current revision. Visual checks require the server's helper model even when `AGENT=off`.

See [Experimental implementation lifecycle](implementation-lifecycle.md) for how approved plans run on connected machines.

## Hand an instruction to the Planner

`invoke_planner` sends an instruction to an existing document's Planner and returns as soon as the instruction is accepted (without waiting for the Planner to finish its reply). It works across all Planner harnesses and both hosted and local authentication modes.

Because child documents do not have their own Chat, calling `invoke_planner` on a child document posts to its parent document's Chat with the child set as the active focus. Archived documents return `document-archived`, and orphaned children return `document-unavailable`.

The instruction appears in Chat under your GitHub handle and runs under the document's normal Planner ownership rules (the same as typing `@chopin` in the browser):

- If the document already has a Planner owner, the turn runs under that owner.
- Otherwise, if you have an active Chopin browser sign-in with that same GitHub account, Chopin claims ownership for you.
- Without either, the call returns `planner-owner-unavailable` and posts nothing.

On servers using `HARNESS=remote`, the Planner runs in an external client connected over `/api/v1/agent` (see [Agent connection](agent-connection.md)), and only connecting that client claims ownership. If no Planner client is currently attached (for example, while detached, during a grace window, or after its owner signed out), `invoke_planner` returns `planner-not-attached` and does not queue the message:

```json
{
	"code": "planner-not-attached",
	"message": "Connect a machine to get a reply. Connect an agent client to https://chopin.example/documents/octo-org/score/release-readiness over the agent connection from a session in a checkout of octo-org/score."
}
```

Example request:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and ask blocking questions in Decisions.",
	"checkout": "/absolute/path/to/score"
}
```

The instruction must be non-empty text up to 64 KiB (UTF-8), preserved verbatim.

`checkout` applies only under `HARNESS=atomic` (where the Planner runs directly on the server host without an OS sandbox). Chopin verifies that the folder's Git `origin` matches the document's repository and remembers it until the server restarts. Other harnesses ignore `checkout`.

### Retrying safely

For automated handoffs that must run at most once, pass a unique `idempotencyKey` (up to 128 characters):

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "Run the planning workflow and ask blocking questions in Decisions.",
	"idempotencyKey": "release-readiness-handoff-1"
}
```

- Keys are scoped per user and per document and retained for 7 days (deleted immediately if the document is deleted).
- Repeating the exact same request with the same key returns the original result without posting a second message, even if the document was renamed.
- Reusing a key with a different instruction, `as` mode, or document returns `idempotency-conflict`.
- Keyed calls wait until the instruction actually enters a Planner turn, or is saved in the line of messages waiting for one, before returning. If a call fails before reaching a turn, retrying with the same key resumes safely without posting a duplicate. If delivery to an already-running remote turn timed out without confirmation, Chopin returns `planner-unavailable` and locks that key so retries never double-send (use a new key if you want to resend).
- Refusals that posted nothing (`planner-not-attached`, `planner-busy`, `queue-full`, `system-turn-forbidden`) leave the key unused so you can retry after fixing the issue.

Calls without an `idempotencyKey` post a new message every time.

### Automatic follow-ups

When an automated step (such as a finished benchmark or build script) needs the Planner to update a document without pretending a human typed a Chat message, pass `"as": "system"`:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"instruction": "The benchmark finished. Read its results and update the document.",
	"as": "system"
}
```

Chat shows a quiet system notice (`Automatic follow-up requested by @octocat.`) and sends the instruction directly to the Planner. System follow-ups require a dedicated turn (returning `planner-busy` if a turn is already running), can be sent only by the document's creator or its current remote Planner owner, and are capped at 10 per hour per document.

### `invoke_planner` refusal codes

| Code                        | Meaning and what to do                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `planner-not-attached`      | No Planner client is currently connected to this document. Connect a machine or Planner client first.                          |
| `planner-owner-unavailable` | Nobody currently owns the Planner and your account has no active browser login. Sign in to Chopin in a browser first.          |
| `checkout-unverified`       | Under `HARNESS=atomic`, the `checkout` path does not exist or its Git `origin` does not match the document's repository.       |
| `planner-unavailable`       | The Planner is disabled, the room is closing, or a keyed instruction failed to reach a turn (check `message` before retrying). |
| `planner-busy`              | `as: "system"` needs a free turn and one is running. Retry once idle.                                                          |
| `queue-full`                | 50 messages already wait in line for this document's Planner, so the instruction was not added. Retry once some are answered.  |
| `system-turn-forbidden`     | Only the document's creator or remote Planner owner may pass `as: "system"`.                                                   |
| `system-turn-limited`       | The document reached the limit of 10 automatic follow-ups in the past hour. Try again later.                                   |
| `idempotency-conflict`      | This `idempotencyKey` was already used with a different request on this document.                                              |
| `document-archived`         | The document (or its parent) is archived. Restore it before invoking the Planner.                                              |
| `document-unavailable`      | The document does not exist or cannot be reached.                                                                              |
| `repository-forbidden`      | Your token lacks write access to this repository.                                                                              |

Document titles must be unique within a repository (case-insensitive). `create_document` returns `title-taken` if a title is already in use; pick another title with a new idempotency key.

## Reading a large document

`read_document` returns the document Markdown with a brief header (`id`, `title`, `revision`, `url`, and size) in text output, plus the complete document in `structuredContent`. Because many coding agents truncate tool outputs larger than 20 KiB, Chopin caps each text response at 16,000 bytes.

When a document exceeds 16,000 bytes, `read_document` returns its heading outline (with line numbers), the first slice of content, and a ready-made `next:` hint showing the `offset` (1-based line number) and optional `limit` to read the next section. Very long single lines continue with a 1-based `column` offset. Following `next:` reads every character of the document verbatim without overlap or gaps.

## Reading decisions with `read_document`

By default, `read_document` returns only document metadata, brief, and Markdown source. Add any of these optional filters to include decisions (works identically whether the document is open in a browser or idle in storage):

- `includeDecisions: true`: adds `decisions` and `decisionCounts` to `structuredContent` and appends a concise `Decisions:` summary to the text output.
- `decisionStatus`: `"all"`, a single status (`"open"`, `"reopened"`, `"answered"`, `"discarded"`, `"cancelled"`, or `"expired"`), or a list of statuses. Automatically enables `includeDecisions`.
- `decisionOrigin`: `"planner"`, `"conversation"`, or `"human"`. Automatically enables `includeDecisions`.

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"decisionStatus": ["open", "reopened"],
	"decisionOrigin": "planner"
}
```

Returned fields when decisions are included:

- `decisionCounts`: totals across the whole document for every status (`open`, `reopened`, `answered`, `discarded`, `cancelled`, `expired`, `total`), regardless of filters.
- `decisions`: matching decision cards, each with:
  - `id`, `status`, `origin`, and `revision` (pass `revision` to `answer_decision`)
  - `paused`: `true` if settlement is paused pending verification
  - `draftInProgress`: `true` if a person currently has unsaved edits on the card
  - `questions`: each question's `id`, `header`, `question`, optional `description`, `multiple`, `response`, and `options` (`id`, `label`, optional `description` and `preview`)
  - `settled` (when answered): `{ by, at, answers, optionIds, why? }`
  - `previous` (when reopened or previously answered) and `historyCount`

## Answering decisions with `answer_decision`

`answer_decision` settles an open or reopened decision with the same validation, persistence, live browser update, and Planner follow-up as clicking **Save** in Chopin. It requires push or admin access to the repository.

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"decisionId": "01J...card-or-question-id...",
	"revision": 0,
	"idempotencyKey": "settle-db-choice-1",
	"optionIds": ["01J...option-id..."]
}
```

Arguments:

- `id` (required): document UUID or canonical URL.
- `decisionId` (required): the decision card ID or any question ID inside that card.
- `revision` (required): open draft revision from `read_document`.
- `idempotencyKey` (required): unique nonblank string (up to 128 characters) scoped per user and document.
- Answer values (pass flat `optionIds` or `text` for single-question cards, or `answers` keyed by question ID for multi-question cards):
  - `optionIds`: selected option IDs for choice questions.
  - `text`: answer text for written (`response: "text"`) questions.
  - `answers`: `{ "<questionId>": { "optionIds": [...], "text": "..." } }`.

Example response:

```json
{
	"status": "answered",
	"replayed": false,
	"decisionId": "01J...card-id...",
	"committedAt": 1795770222,
	"resolver": "octocat",
	"answers": { "01J...question-id...": "PostgreSQL" },
	"decision": { "...": "updated DecisionSnapshot" }
}
```

Behavior and guarantees:

- Repeating the exact same `(idempotencyKey, payload)` returns the original result with `replayed: true` and the original `committedAt` without modifying state or triggering a duplicate Planner turn.
- Reusing the same key with a different payload returns `idempotency-conflict`. Refusals that change nothing free the key so you can correct and retry.
- Settling an open Planner decision queues the same Planner follow-up turn as browser **Save**; answering a blocking `ask` unblocks that turn directly.

Refusal codes (`isError: true`): `idempotency-conflict`, `unknown-decision`, `implementation-active`, `paused`, `already-settled`, `state-diverged`, `stale` (includes `currentRevision`), `draft-in-progress` (protects unsaved human edits; includes `currentRevision`), `invalid-answer`, `document-archived`, `repository-forbidden`, `document-unavailable`.

## Starting builds with `build_plan`

`build_plan` starts, drafts-then-starts, retries, or rebuilds a top-level document's build on a paired machine using the same logic as the browser's **Build plan**, **Build**, and **Retry** buttons. It requires push or admin access to the repository.

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"idempotencyKey": "release-build-1",
	"planRevision": 4,
	"requireSettledDecisions": true,
	"draftIfNeeded": true
}
```

Arguments:

- `id` (required): top-level document UUID or canonical URL.
- `idempotencyKey`: optional key (1 to 128 characters) recorded on graph approval.
- `planRevision`: optional revision check; returns `revision-conflict` with the current `revision` if the document moved on.
- `requireSettledDecisions` (default `false`): by default, open decisions do not block builds and are handed to the builder as unapproved assumptions (matching browser Build). Set `true` to refuse with `open-decisions` if any decision is open or reopened.
- `draftIfNeeded` (default `true`): if no up-to-date task graph exists, starts a Planner drafting turn and automatically queues the build once tasks are saved. If called while the Planner is already mid-turn, returns `graph-required` or `graph-stale` so the Planner calls `edit_implementation_graph` first. Set `false` to refuse immediately instead of drafting.
- `retry` (default `false`): set `true` to retry a failed or stopped build at the same revision (otherwise returns `retry-required`).
- `rebuild` (default `false`): set `true` to queue an incremental rebuild of newer edits onto a delivered live build.

Success responses:

- `{ "status": "started", "build": { ... } }`: a new build holds a slot on a machine; its connector claims it next.
- `{ "status": "queued", "build": { ... }, "position": 2, "machine": "Chopin pool" }`: the build waits in Chopin's single line for an eligible machine with room (`position: 1` is next; builds start in turn by person as machines free up).
- `{ "status": "already-building", "build": { ... } }`: an active build already exists for this caller and revision (includes `position` and `machine` if still queued).
- `{ "status": "drafting", "planRevision": 4 }`: the Planner started drafting tasks and will queue the build automatically once saved.
- `{ "status": "rebuilding", "build": { ... } }`: queued an incremental rebuild.

Plans marked draft, or edited after being marked ready, return `not-ready` with reasons in `blockers`. Unmarked plans build normally. With the GitHub App configured, if the plan's commit is not on GitHub, `build_plan` refuses with `plan-source-unavailable` (`"Push it, or rebuild the plan."`) instead of falling back to the branch head.

Refusal codes (`isError: true`): `child-document`, `implementation-active`, `revision-conflict`, `open-decisions`, `not-ready`, `graph-required`, `graph-stale`, `retry-required`, `already-built`, `nothing-to-build`, `no-workspace`, `no-capable-machine`, `plan-source-unavailable`, `planner-not-attached`, `planner-unavailable`, `document-archived`, `repository-forbidden`, `document-unavailable`.

## Marking the plan draft or ready with `set_plan_state`

`set_plan_state` marks a document's plan as a draft or ready to build (see [Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build)). It requires push or admin access to the repository.

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"state": "ready",
	"revision": 7,
	"reason": "Spec and tests are in and published",
	"basedOn": 3,
	"idempotencyKey": "release-ready-7"
}
```

Arguments:

- `id` (required): document UUID or canonical URL.
- `state` (required): `draft` or `ready`.
- `reason` (required): one plain sentence, 1 to 500 characters, shown beside the state.
- `revision`: the document revision checked. Required for `ready`, which must name the current revision; a `draft` without it is for the current one.
- `basedOn`: the `seq` of the plan state read with `read_document` (`planState.seq`), or 0 when the plan was never marked. Required for `ready` from a launch (agent) token; any other mark may pass it to be refused if the plan state moved.
- `idempotencyKey`: 1 to 128 characters, fresh for each call and reused only to retry it. Required from a launch token; Chopin keeps the last 256 applied keys per document, and a key applied before changes nothing.

A launch token's mark is recorded as the Planner's; a member's own token records the member and posts their mark in Chat.

Success returns `{ "recorded": true, "changed": true, "planState": { "state", "reason", "revision", "by", "at", "seq" } }` (`changed: false` for a replayed key). `read_document` returns the current mark as `planState` (with `changedSince` once edited after `ready`) and a `plan:` line in its text header.

Common refusal codes (`isError: true`):

- `conflict`: the plan state changed since `basedOn` (returns current `planState`).
- `member-draft`: a launch token tried to mark `ready` while a member's **Convert to draft** holds (only a member or a member-initiated Planner turn can lift it).
- `building`: converting to `draft` while a build is queued, starting, or running (`ready` is never blocked).
- `stale-revision` / `revision-conflict`: revision is older than current or not yet reached.
- `revision-required`, `based-on-required`, `idempotency-key-required`, `document-archived`, `document-unavailable`, `repository-forbidden`.

## Saying what a document needs with `set_document_needs`

`set_document_needs` sets the capability labels a machine must have to run a document's work from Chopin's single line (see [The pool](chopin-cli.md#the-pool)). It requires push or admin access to the repository; a Planner's launch token may set them only for its own document.

```json
{ "id": "/documents/octo-org/score/release-readiness", "needs": ["tool:verus"] }
```

- `id` (required): document UUID or canonical URL.
- `needs` (required): up to 16 labels, such as `os:windows` or `tool:verus`. Replaces previous needs; an empty list clears them. A pool launch adds the pool's default `os:` label unless `needs` names one.

Success returns `{ "needs": [...] }`, deduplicated as saved. Refusal codes (`isError: true`): `invalid-needs` (with `message`), `document-archived`, `repository-forbidden`, `document-unavailable`.

## Orchestrating created documents with `orchestrate`

`orchestrate` manages a group of top-level documents that were created from a single umbrella document (`createdFrom`). Each is a separate document with its own Chat and Planner, not a document nested in the umbrella. It operates only on direct, unarchived, same-repository top-level documents created from `id` (never documents those created in turn, documents nested in another such as published research, archived documents, or documents from other repositories).

Pass `id` (the umbrella document's UUID or URL), `operation`, and that operation's fields:

- `open`: create up to 20 linked top-level documents (`documents`, each with `idempotencyKey`, `title`, `brief`, `document`, and optional `instruction`) and refresh any existing index table. Not allowed under a launch MCP token.
- `list`: list created documents with `id`, `title`, `url`, `planner` (`working` | `idle` | `stopped`), `openDecisions`, and `build` (`not built` | `building` | `built` | `failed` | `stopped`). Once a plan is marked, it also includes `planState` (`state`, `reason`, `revision`, and `changedSince` after edits). Read access is enough.
- `read`: read one created `target` document (by ID or URL) as the Planner reads a document, returning its `revision`, addressable `blocks`, `questions`, accepted `comments`, and `source` in `structuredContent`. The text result returns the same view paginated via `offset`, `limit`, `column`, and `next:`. Read-only; read access is enough.
- `decisions`: read decisions across all or selected (`targets`) created documents, with optional `status` (default `"all"`) and `origin` filters. Read access is enough.
- `answer`: settle one decision on a created `target` document (`target`, `decisionId`, `revision`, `idempotencyKey`, plus answer fields) using the same rules as `answer_decision`.
- `instruct`: send an `instruction` (up to 64 KiB) to all or selected (`targets`) created documents as the person's message. An idle or stopped Planner starts immediately, and any running non-human turn stops like **Stop** so the instruction runs next (`interrupted: true`). A human request or an earlier instruction from the same document finishes first while the new instruction waits behind it (`queued: true`). If a stopped turn has not ended within 30 seconds, the instruction stays in place to start once it ends (`pending: true`, `reason: "interrupt-pending"`). Instructions are never steered into a running turn.
- `build`: start builds for all or selected (`targets`) created documents (`draftIfNeeded`, `requireSettledDecisions`, `retry`, `rebuild`), returning per-document status (`started`, `queued` with `position` and `machine`, `drafting`, `already-building`, `rebuilding`, or `refused`, `not-ready` with `blockers` for a document whose plan is a draft) and refreshing any existing index table. Eligible machines take builds from Chopin's single line up to each machine's **Builds at once** limit; the rest wait in line and start automatically, so building many documents never needs a retry.
- `index`: create or update the `## Documents created from this one` summary table inside the umbrella document. It gains a Plan column once any created document's plan was marked draft or ready.

```json
{
	"id": "/documents/octo-org/score/umbrella-plan",
	"operation": "decisions",
	"status": ["open", "reopened"]
}
```

Any target not directly created from `id` is returned in `unknown` (or refused with `target-not-created` for `read` and `answer`, as is an archived one).

Scoped launch tokens on paired machines:

- A **Planner** launch token can access its own document, the documents nested directly in it, and direct same-repository documents created from it, but cannot create new documents with `create_document` or `orchestrate open`.
- A **build/investigation run** launch token can access only its own document.

## Document URLs and IDs

`create_document`, `update_document`, and `read_document` return the document's readable canonical URL:

```text
/documents/:owner/:repository/:slug
```

`read_document`, `read_implementation`, `archive_document`, `restore_document`, `update_document`, `upload_image`, `invoke_planner`, `answer_decision`, `build_plan`, and `orchestrate` all accept either a document UUID or its canonical URL in `id`. Use the permanent UUID returned by reads for `rename_document`, `start_implementation`, and task lifecycle calls; use the readable URL when sharing links with people. Renaming a document updates its URL slug without changing its UUID or revision, and old URLs continue to redirect.

Example `update_document` call:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"revision": 4,
	"plan": "# Release readiness\n\nRevised implementation approach.\n",
	"idempotencyKey": "review-round-2"
}
```

Key rules for `update_document`:

- Pass the `revision` from your latest `read_document`. If someone edited the document meanwhile, Chopin returns `revision-conflict` with the current revision so you can re-read and retry.
- Pass a fresh `idempotencyKey` (up to 128 characters) for each distinct update. Retrying the same key and payload returns the original result even after a server restart; changing the payload under the same key returns `idempotency-conflict`.
- Preserve existing Decision, Questionnaire, and Research embeds verbatim from your latest read; altering or dropping them returns `protected-projection`.
- Active builds return `document-locked`, and archived documents return `document-archived`.
- Answered decisions stay anchored to their text when those paragraphs stay unchanged; if an update rewrites or deletes them, the Planner re-links them on its next turn.

MCP sessions (`Mcp-Session-Id` returned by `initialize`) persist across server restarts and expire after 30 days of inactivity. If a session expires, lifecycle calls return `session-required` until your client re-initializes.

## Upload an image

Documents accept external `https:` image URLs or images hosted directly on Chopin via `upload_image`. Pass the document `id` or URL, standard base64-encoded image bytes in `data`, and `mimeType` (`image/png`, `image/jpeg`, `image/webp`, or `image/gif`; SVG is never allowed).

- Maximum upload size is 16 MiB, and file bytes must match the declared MIME type.
- Images larger than 1 MiB are automatically resized to fit under 1 MiB (JPEGs stay JPEG; other formats convert to WebP).

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
	"mimeType": "image/png"
}
```

`upload_image` returns a hosted path (`/images/<sha256>.png`) and Markdown snippet (`![](/images/<sha256>.png)`). Add descriptive alt text and place it into the document with `update_document`. Uploading the same bytes to the same document returns the same path without duplicating storage.

Uploading requires write access to an active document. Viewing an uploaded image in the browser requires a signed-in session with read access to that document; all other requests receive `404`. Because hosted images require a Chopin session, they will not render if you copy the Markdown outside Chopin.

`list_documents` hides archived documents unless you pass `includeArchived: true`. Archiving and restoring are safe to repeat. Permanent document deletion is intentionally unavailable over MCP so a human always confirms deletion in the browser.

## Generated descriptions

`list_documents`, `read_document`, and document summary responses include an optional one-line `description` summarizing the document's purpose. Treat it as model-generated catalogue metadata rather than authoritative specification text. While a refreshed description is being generated in the background, Chopin continues returning the previous completed description.

Background description generation runs after document creation, updates, or restores whenever the document has an active browser Planner owner.

## Claude Code

Install and sign in to Claude Code, then register Chopin in your user configuration:

```bash
claude mcp add --scope user --transport http chopin "${CHOPIN_URL%/}/mcp" \
  --header "Authorization: Bearer ${GITHUB_TOKEN}"
```

Claude Code saves the expanded token value when you run this command. Whenever your GitHub token refreshes or changes, remove and re-add the MCP server before reconnecting.

## Codex CLI

Install and sign in to Codex CLI, then register Chopin. Codex reads the token dynamically from the named environment variable instead of writing it to disk:

```bash
codex mcp add chopin --url "${CHOPIN_URL%/}/mcp" \
  --bearer-token-env-var GITHUB_TOKEN
```

## GitHub Copilot CLI

Install and sign in to GitHub Copilot CLI, then add Chopin to your user MCP configuration. Keep the single quotes around the header so Copilot reads `GITHUB_TOKEN` at connection time:

```bash
copilot mcp add --transport http chopin "${CHOPIN_URL%/}/mcp" \
  --header 'Authorization: Bearer ${GITHUB_TOKEN}'
```

## Verify the connection

Start your coding agent inside a repository checkout and ask:

```text
Use the Chopin list_documents tool to list the documents available for this repository. Return each document's id, title, and optional description.
```

An empty list (`{"documents":[]}`) confirms the connection works on a repository that has no documents yet. Use `rename_document` with a document's UUID and new `title` to rename it without changing its content or revision.

## Access and troubleshooting

- **HTTP `401`:** Your GitHub token is invalid or expired. Run `gh auth login`, export `GITHUB_TOKEN="$(gh auth token)"`, update Claude Code's stored header if applicable, and reconnect.
- **HTTP `403`:** Your GitHub account is not on this server's allowlist, or the client sent a mismatched `Origin` header.
- **HTTP `503`:** GitHub was unavailable or rate-limited while checking your identity, organization membership, or repository role. Verify `read:org` / **Members: Read-only** access and any required SAML SSO authorization.
- **`repository-forbidden`:** Your token cannot see the repository or lacks the required role (it does not mean the GitHub App is missing). Read (pull) access covers `list_documents`, `read_document`, `read_implementation`, and read-only `orchestrate` actions (`list`, `decisions`). Write (push or admin) access is required for creating, updating, renaming, archiving, restoring, uploading images, answering decisions, starting builds, mutating `orchestrate` actions, and task lifecycle calls. `invoke_planner` also needs an active Planner owner or live browser session.

Use the [creating-chopin-plans skill](../skills/creating-chopin-plans/SKILL.md) to turn a coding-agent conversation into a clean Chopin document or update one after review, and the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md) to work through an approved plan.

## References

- [Claude Code MCP servers](https://docs.anthropic.com/en/docs/claude-code/mcp)
- [Codex CLI MCP servers](https://developers.openai.com/codex/mcp/)
- [GitHub Copilot CLI MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
