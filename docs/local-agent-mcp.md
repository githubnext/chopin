# Connect a coding agent over MCP

This guide is for developers who want a coding agent to work with Chopin documents. After it, Claude Code, Codex CLI, GitHub Copilot CLI, or Atomic can read, create, edit, decide, and build Chopin documents through Chopin's HTTP MCP server (`/mcp`). You don't need a local Chopin server. To run Chopin itself, see [Self-hosting](self-hosting.md) instead.

> [!IMPORTANT]
> `/mcp` stays active even when `AGENT=off`. An app you connect can edit documents, answer decisions, and, with your approval, start builds. Connect only apps you trust, and always use HTTPS.

## Quick setup

Each client signs in to Chopin with OAuth, so no token goes in a file or an environment variable. Your MCP endpoint is your Chopin's address followed by `/mcp`, for example `https://chopin.example.com/mcp`.

Set your Chopin's address once in your shell:

```bash
export CHOPIN_URL="https://CHOPIN_HOST"
```

Replace `CHOPIN_HOST` with your Chopin's host name, for example `chopin.example.com`.

Then follow the steps for your client. When a client first connects, Chopin opens in your browser: sign in with GitHub, check what the app asks for, and click **Approve**. The client keeps the sign-in and renews it. If the app names itself by a web address instead of registering, the approval page also shows the site its details came from, such as `vscode.dev`: approve only if that's the app's own site.

### Claude Code

1. Add the server:

   ```bash
   claude mcp add --scope user --transport http chopin "${CHOPIN_URL%/}/mcp"
   ```

2. In a Claude Code session, run `/mcp`, select `chopin`, and authenticate.

### Codex CLI

1. Add the server:

   ```bash
   codex mcp add chopin --url "${CHOPIN_URL%/}/mcp"
   ```

2. Sign in:

   ```bash
   codex mcp login chopin
   ```

### GitHub Copilot CLI

1. Add the server:

   ```bash
   copilot mcp add --transport http chopin "${CHOPIN_URL%/}/mcp"
   ```

2. When the server shows as needing authentication, run `/mcp auth chopin` in a Copilot session.

### Atomic

1. Add the server:

   ```bash
   atomic mcp add chopin --url "${CHOPIN_URL%/}/mcp"
   ```

2. Sign in:

   ```bash
   atomic mcp login chopin
   ```

### Approval and scopes

Chopin's consent page names the app, the GitHub account it acts as, the address it sends you back to, and what it can do. The following table lists what each scope lets an app do:

| Scope             | What the app can do                                                                                                                                                                                                                     |
| ----------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `documents:read`  | List and read documents and their decisions                                                                                                                                                                                             |
| `documents:write` | Create, edit, rename, archive, and restore documents, upload images, and set the plan state and what a document needs                                                                                                                   |
| `work:start`      | Instruct a Planner, start builds, and drive a build's implementation lifecycle: work that runs on your AI accounts. Answering a decision and orchestrating need it too, with `documents:write`, because an answer can start the Planner |

The following rules apply to every app you connect:

- **Starting work needs its own approval.** A client that names no scope gets `documents:read` and `documents:write`; one that names scopes gets those it names that Chopin knows, plus `documents:read`. The first call that starts work is refused with `insufficient_scope`, and a client that supports it asks you to approve `work:start` with a new sign-in. The scope alone isn't enough: a call that starts work also needs your admission and an AI account to pay for it, as in the browser.
- **Approving needs a recent GitHub sign-in.** If your Chopin sign-in is older than 10 minutes, Chopin sends you through GitHub first, and the GitHub account must be the one you're signed in to Chopin with. A stolen Chopin cookie alone can't connect an app.
- **What an app holds.** An app gets a Chopin token for `/mcp` alone, never your GitHub token. It lasts an hour and the app renews it. Chopin's own reads of GitHub for you use your Chopin sign-in. An app that supports DPoP (Demonstrating Proof of Possession) binds its renewals to a key it keeps, so a copy of its refresh token is useless without that key ([DPoP-bound refresh tokens](authentication.md#dpop-bound-refresh-tokens)).
- **How long a connection lasts.** It ends after 30 days unused, or 90 days after you approved it, and then you approve again.
- **Disconnecting an app.** You can disconnect an app at any time under **Connected apps** (see [Disconnect an app](#disconnect-an-app)). Signing out of the browser session you approved it from also disconnects every app approved there, and the sign-in page then names them. An app can also revoke its own connection. A connection works only while you have a Chopin sign-in; if your sign-ins have all ended, the app's calls are refused with the address to sign in again, and work again after you do. If you revoke Chopin's GitHub App, or GitHub otherwise refuses your authorization, Chopin ends every app connection you approved, and you approve each app again after you sign in. While Chopin waits for GitHub to confirm your authorization, your apps' calls answer `503` with `Retry-After: 60`, and they work again once GitHub confirms it (see [Pending refusals](authentication.md#pending-refusals)).
- **A notice in your other browsers.** After you approve an app, every other browser you're signed in to Chopin with shows a notice naming it, such as **atomic was connected to your Chopin account**, until you click **Review** or **Dismiss** in one of them. A Chopin tab you're looking at shows it within a minute, and one in the background shows it when you come back to it. The browser you approved it from shows no notice, because it showed you the consent page. An app chooses its own name, so check when and where it was approved too. If you don't recognize the app, click **Review** and disconnect it.
- **Access rules.** Your GitHub account must pass the server's allowlist. Chopin asks GitHub for your repository permissions with your own sign-in.
- **`Origin` header.** CLI clients normally omit `Origin`, which Chopin allows. Any sent `Origin` must match the server's configured origin.

### Disconnect an app

**Connected apps** lists every app that can use Chopin as you: what it can do, when and from which browser you approved it, and when it last renewed its access. An app at work renews its access at least once an hour.

To disconnect an app:

1. In Chopin, click your GitHub handle at the bottom of the sidebar. If the **Add project** picker is open over the sidebar, close it first. On a phone, tap **Documents**, then tap your handle.
2. Click **Connected apps**.
3. Next to the app, click **Disconnect**.
4. In the dialog, click **Disconnect** to confirm.

The app disappears from the list. Its next call to `/mcp` is refused, and so is its next attempt to renew its access. To use the app again, connect it again from the app.

### Use a GitHub token instead (deprecated)

Chopin still accepts a GitHub token as `/mcp`'s bearer for clients that can't sign in with OAuth, unless the server's operator turned that off with `MCP_GITHUB_BEARER=deny`. Chopin logs each person who still uses it. If your client can't sign in with OAuth, pass the token from your environment, never written in a file. For example, with Codex CLI:

```bash
codex mcp add chopin --url "${CHOPIN_URL%/}/mcp" --bearer-token-env-var GITHUB_TOKEN
```

With a token, an organization allowlist needs `read:org` (classic token or `gh auth login`) or **Members: Read-only** (fine-grained), plus SAML SSO approval where the organization uses SSO.

### Verify the connection

To confirm the connection, start your coding agent inside a repository checkout and ask:

```text
Use the Chopin list_documents tool to list documents for this repository. Return each document's id, title, and optional description.
```

An empty list (`{"documents":[]}`) confirms the connection works on a repository with no documents yet.

## Available workflows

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

Under `HARNESS=remote`, an instruction attributed to you can request a pool runner. If no Planner can take it, Chopin returns `planner-not-attached`.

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
- **Idempotency.** `idempotencyKey` (up to 128 characters, kept 7 days per user and document) waits until the instruction enters a turn or Chat's queue. Retrying the exact call returns the original result; changing fields returns `idempotency-conflict`. Refusals that post nothing free the key; an unconfirmed remote delivery returns `planner-unavailable` and locks the key so retries never double-send.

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
- **The same follow-up again.** A follow-up sent again without an `idempotencyKey` while the same one, also sent without a key, still waits is accepted and starts nothing. A follow-up kept under a key matches only that key.

Chopin counts a follow-up as delivered when its prompt reaches the Planner, not when its notice appears in Chat:

- If its turn ends before the prompt goes out, for example because the machine disconnects while the turn starts, the follow-up waits for the next chance under the same notice. After three such tries, counted across server restarts, Chopin drops it.
- If a restart or a dropped connection cuts the turn off after the prompt might have reached the Planner, Chopin doesn't send it again.
- If someone stops its turn before the prompt goes out, Chopin drops it.
- Before delivery, Chopin checks again that you're still the document's creator (the parent's, for a child document) or the Planner's holder, and that you still have write access.
- Archiving or deleting the document removes its waiting follow-ups, and archiving a child document removes those about that child.

### Refusal codes

Instead of a result, `invoke_planner` can return one of the following refusal codes:

| Refusal code                                                          | Meaning                                                                                                                                                                                                                  |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `planner-not-attached`                                                | No Planner is attached to this document.                                                                                                                                                                                 |
| `planner-owner-unavailable`                                           | No Planner owner and no active browser sign-in for your account.                                                                                                                                                         |
| `checkout-unverified`                                                 | Under `HARNESS=atomic`, the `checkout` you passed isn't a Git checkout whose `origin` matches the repository. You can leave `checkout` out.                                                                              |
| `planner-unavailable`                                                 | Planner disabled, room closing, or unconfirmed keyed delivery.                                                                                                                                                           |
| `planner-busy`                                                        | An automatic follow-up needs a free turn, and a turn is running.                                                                                                                                                         |
| `queue-full`                                                          | 50 messages already wait in line for this document's Planner.                                                                                                                                                            |
| `system-turn-forbidden`                                               | You aren't the document's creator (the parent's, for a child document) or the account that holds its Planner, so you can't send an automatic follow-up. Send it without `"as": "system"` to post it as your own message. |
| `system-turn-limited`                                                 | The document and its child documents together have taken 10 automatic follow-ups in the last hour, or 10 already wait for their sleeping Planner. The `message` says when to try again.                                  |
| `idempotency-conflict`                                                | `idempotencyKey` was already used with a different request.                                                                                                                                                              |
| `document-archived` / `document-unavailable` / `repository-forbidden` | Archived, missing, or caller lacks write access.                                                                                                                                                                         |

(`create_document` also returns `title-taken` if another document in the repository uses that title case-insensitively.)

## Reading and answering decisions

### Reading decisions with `read_document`

Pass optional filters to `read_document` to include `decisions` and document-wide `decisionCounts`:

- `includeDecisions: true`
- `decisionStatus`: `"all"`, one status (`"open"`, `"reopened"`, `"answered"`, `"discarded"`, `"cancelled"`, `"expired"`), or a list
- `decisionOrigin`: `"planner"`, `"conversation"`, or `"human"`

Each returned decision includes `id`, `status`, `origin`, `revision`, `paused`, `draftInProgress`, `questions` (with options and optional `preview`), `settled` (when answered), `previous`, and `historyCount`.

### Answering decisions with `answer_decision`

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

## Starting builds with `build_plan`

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

Success statuses: `started`, `queued` (with `position` and `machine: "Chopin pool"`), `already-building`, `drafting`, or `rebuilding`. Plans marked draft return `not-ready` with `blockers`; missing pushed plan commits return `plan-source-unavailable`.

Refusal codes: `child-document`, `implementation-active`, `revision-conflict`, `open-decisions`, `not-ready`, `graph-required`, `graph-stale`, `retry-required`, `already-built`, `nothing-to-build`, `no-workspace`, `no-capable-machine`, `plan-source-unavailable`, `planner-not-attached`, `planner-unavailable`, `document-archived`, `repository-forbidden`, `document-unavailable`, `sign-in-required` (a launch, such as a Planner turn still finishing after its person signed out of the browser, asked for a build; the person signs in again to start new work).

## Marking the plan draft or ready with `set_plan_state`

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

## Setting runner needs and plan commits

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

Refusal codes: `revision-conflict`, `invalid-plan-source`, `plan-source-unavailable`, `document-archived`, `document-unavailable`, `repository-forbidden`.

## Orchestrating created documents with `orchestrate`

Manages direct, unarchived, same-repository top-level documents created from an umbrella document (`createdFrom`, up to 200 documents; never grandchildren, nested research children, or archived docs). Pass `id`, `operation`, and that operation's arguments:

| Operation   | Access                   | What it does                                                                                                                                              |
| ----------- | ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `open`      | Write (not launch token) | Create up to 20 linked top-level documents (`idempotencyKey`, `title`, `brief`, `document`, optional `instruction` and `os`) and refresh the index table. |
| `list`      | Read                     | List created documents with `os`, `planner`, `openDecisions`, `build`, and `planState`.                                                                   |
| `read`      | Read                     | Read one `target` document with paginated text (`offset`, `limit`, `column`) and structured `blocks`, `questions`, `comments`, `source`.                  |
| `decisions` | Read                     | Read decisions across all or selected `targets` with optional `status` and `origin` filters.                                                              |
| `answer`    | Write                    | Settle one decision on a `target` document using `answer_decision` rules.                                                                                 |
| `instruct`  | Write                    | Send an instruction (≤64 KiB) to all or selected `targets`; interrupts non-human turns and queues behind human turns.                                     |
| `build`     | Write                    | Start builds for all or selected `targets` (`draftIfNeeded`, `requireSettledDecisions`, `retry`, `rebuild`) on the runner pool.                           |
| `index`     | Write                    | Create or refresh `## Documents created from this one` inside the umbrella document.                                                                      |

Targets not directly created from `id` return in `unknown` (or refuse with `target-not-created` on `read` and `answer`).

Scoped launch tokens on pool runners: a **Planner** launch token reaches its own document, direct children, and direct same-repo `createdFrom` documents (cannot call `create_document` or `orchestrate open`); a **build/investigation** launch token reaches only its own document.

## Upload an image

`upload_image` stores PNG, JPEG, WebP, or GIF images (never SVG) up to 16 MiB, verifying file bytes against `mimeType` and resizing images over 1 MiB (JPEG stays JPEG; others convert to WebP). Uploading the same bytes to the same document reuses the path (`/images/HASH.EXTENSION`, where `HASH` is the bytes' SHA-256).

For example, to upload a one-pixel PNG, send:

```json
{
	"id": "/documents/octo-org/score/release-readiness",
	"data": "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg==",
	"mimeType": "image/png"
}
```

Viewing uploaded images requires a browser session with read access to that document (`404` otherwise), so copied Markdown doesn't render hosted images outside Chopin.

## Troubleshooting

- **HTTP `401` with "Sign in at …":** The app hasn't signed in, or its sign-in ended. Sign in again from the client (`/mcp` in Claude Code, `codex mcp login chopin`, `/mcp auth chopin`, `atomic mcp login chopin`). If the message says the app's sign-in "has ended or expired", your Chopin sign-ins may all have ended: open Chopin in a browser and sign in.
- **HTTP `403` with `insufficient_scope`:** The call needs a scope the app wasn't given, usually `work:start`. Sign in again from the client and approve it.
- **HTTP `403` without a challenge:** Your account failed the server allowlist, or the client sent a foreign `Origin` header.
- **HTTP `503`:** GitHub was unreachable or rate-limited while Chopin checked your identity, membership, or role, or Chopin's database didn't answer while it checked the app's sign-in. Try again shortly. A `503` doesn't mean the app's sign-in ended, so keep it rather than signing in again.
- **The consent page says you signed in to GitHub as someone else:** Your browser's GitHub session belongs to another account than your Chopin sign-in. Sign out of Chopin, then start again from the app.
- **`repository-forbidden`:** Your account can't reach the repository or lacks the required role (read for `list`, `read`, and decisions; write for changes). `invoke_planner` also needs a Planner owner or a live browser sign-in.

Use [creating-chopin-plans](../skills/creating-chopin-plans/SKILL.md) to turn a conversation into a Chopin document and [implementing-chopin-plans](../skills/implementing-chopin-plans/SKILL.md) to build from an approved plan.

## References

- [Claude Code MCP servers](https://docs.anthropic.com/en/docs/claude-code/mcp)
- [Codex CLI MCP servers](https://developers.openai.com/codex/mcp/)
- [GitHub Copilot CLI MCP servers](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers)
- [MCP authorization specification](https://modelcontextprotocol.io/specification/2026-07-28/basic/authorization)
