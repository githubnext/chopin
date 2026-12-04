# Experimental implementation lifecycle

Chopin turns an approved technical plan into a tracked implementation build on a paired machine or an external coding agent over `/mcp`. This reference covers task drafting, draft/ready plan states, build queuing, model selection, MCP lifecycle tools, living documents, and recovery.

## Actors

- **Planner.** Reads the latest document and drafts or updates the task dependency graph with `read_implementation_graph` and `edit_implementation_graph`.
- **A person (or write-authorized MCP caller).** Clicking **Build plan** in the document header (or calling MCP `build_plan` / `orchestrate build`) approves the drafted tasks and puts the build in Chopin's single line, where any eligible connected machine or pool machine can take it.
- **Paired machine (`chopin` CLI).** Checks out the exact base commit in an isolated workspace (a [Linux microVM](sessions/linux.md) or [Windows isolation session](sessions/windows.md)), launches the coding agent over ACP, claims the approved task graph, and provides run-scoped MCP tools pinned to that document and run.
- **External coding agent (`/mcp`).** Any write-authorized coding agent can also connect directly to `/mcp`, read an approved task graph, and drive the task lifecycle on its own.

The [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md) provides coding-agent instructions for this workflow. The MCP server's own tool descriptions remain authoritative.

## Drafting tasks from Build plan

Clicking **Build plan** in the document header drafts tasks whenever the document has no tasks for its current revision or its previous build was returned for changes. Opening the **Build** tab on its own never drafts or starts a build.

- **What blocks Build plan.** The button stays disabled (with a tooltip explaining why) while the document is empty, has accepted comments not yet woven into prose, has unfinished required investigations, or has a plan marked as a draft (see [Draft or ready to build](#draft-or-ready-to-build)). Clicking a blocked Build jumps to the blocking investigation card.
- **What does not block Build plan.** Unanswered or reopened Decisions never block a build (see [Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status display.** Once clicked, the header button becomes a live status badge: **Breaking into tasks…**, **Building 3 of 8**, **Built**, **N changes to build**, **Building changes…**, or **Build stopped** / **Build failed** with **Retry**.
- **Incremental rebuilds.** After a build completes, Chopin records the built document text. Later edits show as **N changes to build**, and clicking **Build** queues a rebuild onto the existing pull requests without a separate task review. Under `LIVE_BUILD=on`, rebuilds start automatically once edits settle.
- **Deduplication.** Only one task-drafting turn runs per document at a time. Concurrent **Build plan** clicks start one drafting turn and post a quiet notice in Chat naming who started it. Task drafting is not available on child documents.

## Running builds on a paired machine

Builds run through the same [connector used for local investigations](local-experiments.md). See [Use your own machine with Chopin](chopin-cli.md) for CLI setup and [Trouble connecting](local-experiments.md#trouble-connecting) for pairing or lock issues.

1. Resolve any accepted document comments and finish required investigations.
2. Click **Build plan** (opening the **Build** tab). If tasks are missing or older than the document, Chopin asks the Planner to draft tasks silently and starts building right away.
3. Chopin puts the build in the single line for any eligible machine (see [The pool](chopin-cli.md#the-pool)). With the GitHub App configured, the build starts from what is on GitHub—the plan's pushed commit, or else the default branch head, never a local unpushed `HEAD`. If the plan's commit is not on GitHub, Chopin refuses the build (`"Push it, or rebuild the plan."`) and never falls back to the branch head. Without the App (or when the App cannot read the repository), the build starts from the requester's own checkout on their own machines only. If no eligible machine has room now, the build waits in line (`"Starts when a machine has room (N ahead)"`) and starts automatically. If no eligible machine can take it, the header shows **Build stopped**, the Build tab shows the connect command to run, and **Retry** works once a machine connects.
4. The connector creates a clean isolated Git workspace at the exact base commit inside its Linux microVM or Windows isolation session without touching local host edits, opens a new ACP session, claims and locks the approved task graph, and sends the build prompt.
5. The coding agent works through ready tasks, opens reviewable pull requests linked back to the document and task, and reports task and whole-graph verification status to Chopin.

During a build, Chopin gives the coding agent a dedicated, single-run MCP tool server containing only `read_implementation` and the seven task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`). The run token pins the document and run ID automatically. The connector prefers HTTP MCP when the agent supports it and falls back to its stdio bridge otherwise. (Outside Chopin's built-in isolated runtimes, Atomic requires `@bastani/atomic-acp` 0.0.3 or newer.)

If an agent asks for interactive tool permission, the prompt appears in the connector terminal and is declined automatically in background service mode. The person who started the build can click **Stop build** at any time, including while queued. Clicking **Build plan** twice for the same approved task graph returns the existing active build rather than starting a duplicate, and a `#task-<id>` link opens the **Build** tab with that task expanded.

### How builds end and recover

When a claimed build stops or fails, Chopin releases the task graph lock and unlocks the document so it never stays stuck read-only. The **Build** tab keeps the run's tasks, blockers, and pull requests, displaying one of five final states:

| Outcome                  | Meaning                                                                                                                                                                                    |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Built**                | All tasks completed and whole-graph verification passed.                                                                                                                                   |
| **Stopped by @login**    | Stopped manually from Chopin, or by pressing `Ctrl-C` in the connector terminal (which also disconnects the machine). Existing commits and PRs stay intact; queued rebuilds are cancelled. |
| **Blocked**              | The agent recorded a task blocker and ended its turn.                                                                                                                                      |
| **Build failed**         | The run ended with an error or the machine stayed unreachable past the resume window.                                                                                                      |
| **Returned for changes** | The agent called `request_revision` because the plan needs changes.                                                                                                                        |

To debug a failed build, check the connector output and the retained workspace/run folder. Once a run ends, its run token stops accepting reports (an admitted repository writer can still continue over ordinary `/mcp`). Failures never overwrite local host edits, and restarting does not replay an interrupted agent session—click **Retry** (or **Build plan**) to start a fresh attempt.

Current limits:

- **ACP-compatible agents only:** built-in support covers GitHub Copilot CLI and Atomic; custom agents need an ACP adapter.
- **Agent-driven task order:** the coding agent schedules ready tasks and subagents from the graph rather than a server-side scheduler.
- **No automatic merging:** reported pull requests always await human review.
- **Decisions raised mid-build:** new questions appear as task blockers; interactive resolution and automatic resume from a blocker are not yet built.

## Draft or ready to build

A document's plan can be marked **draft** or **ready** to build, much like a draft pull request. A plan that has never been marked has neither state and builds normally.

- **Who marks it.** The Planner calls `set_plan_state` (`draft` while still writing specs or publishing files; `ready` once complete—open Decisions never require a draft). Any repository writer can also click **Mark ready…** or **Convert to draft…** in the Build view (or call MCP `set_plan_state`), recorded with author, timestamp, revision, and a Chat notice.
- **Revision-scoped readiness.** A plan stays ready only while its latest mark matches the document's current revision. Any subsequent edit turns it back into a draft (`changed since it was marked ready at revision N`) until the new revision is marked ready.
- **Build gate.** While a plan is a draft, every build path refuses it under the document lock: the header button disables with **Mark ready** beside it, MCP `build_plan` and `orchestrate build` return `not-ready` with `blockers`, and automatic living-document rebuilds pause. Drafting tasks is never blocked by draft status.
- **Order and idempotency.** Marks for older revisions are ignored. Every call carries an `idempotencyKey` (last 256 applied keys retained per document). Agents marking a plan `ready` must pass `basedOn` (`planState.seq`) and are refused with `conflict` if someone changed the state meanwhile.
- **Running builds hold drafts.** While a build or rebuild is queued, starting, or running, converting the plan to a draft is refused with `building` across browser, Planner, and MCP paths (**Mark ready** is never held).
- **Member draft hold.** When a person clicks **Convert to draft**, the Planner cannot mark the plan ready (`member-draft`). The hold lifts only when a person marks it ready or asks the Planner to (via a Chat message or saved Decision answer sent at or after the draft). Over `/mcp`, an agent token never lifts a member's hold (`heldBy`).
- **Automatic re-check after human edits.** When a person edits a ready plan, Chopin waits 30 seconds for edits to settle. It then asks the Planner once to review the change and mark it ready again or revise it (at most once per revision and every 5 minutes).
- **Visibility.** The Build view displays the **Draft** / **Ready** card, reason, revision, and controls; the document header shows a badge beside **Build plan**. `read_plan`, `read_implementation_graph`, MCP `read_document`, and `orchestrate list` all include `planState`.

## Builds on a busy machine

Every connected machine and every server-owned pool machine pulls builds from one line (see [The pool](chopin-cli.md#the-pool)). Each machine runs up to its configured **Builds at once** count (default **Auto**, sized to its CPU and memory limits, or `1`–`16`). Extra builds wait in the line (`"Starts when a machine has room (N ahead)"` in the **Build** tab; `queued` with `position` and `machine: "Chopin pool"` from MCP `build_plan` / `orchestrate build`) and start automatically as any eligible machine has room.

- **One line, in turn:** Chopin serves waiting builds in turn by person—whoever was served longest ago goes next, with each person's own oldest build first. There are no preferences: a machine's owner waits their turn on their own machine like anyone else, and a build does not prefer its Planner's host. If the server sets `POOL_RUNS_PER_USER`, each person runs at most that many concurrent builds and investigations from the line across all machines (their own included); unset means no cap, and turns alone decide.
- **Disconnects, revocations, and restarts:** If any machine (a user's own or a pool machine) drains, disconnects, is revoked, or loses authorization before claiming a build it took from the line, that build returns to the line at its place. If a machine stops while running a build, the build ends with `"The machine running this build stopped. Its branch may have commits; press Retry to continue."` (or after `CHOPIN_BUILD_RESUME_MS`, default 10 minutes, if it simply loses contact). After a server restart, Chopin starts no new build or investigation until earlier waiting work is back in the line, preserving order.
- **Exclusivity with investigations and prototypes:** A machine runs an investigation or prototype only while zero build slots are occupied, and takes no new builds until it finishes.
- **Lowering the limit or running out of room:** Reducing **Builds at once** never stops a running build; unclaimed builds it gives back—and any build a machine claimed with no room to start (`NO_ROOM`)—return to the line at their place (ahead of work asked for in the same millisecond).
- **Wire protocol:** Connectors report concurrency in `chopin-connector-builds` (defaulting to `1` for older connectors; see [Machine resources](self-hosting.md#machine-resources)). `wait_for_work` offers a build once admitted (`{ id, kind: "implementation", documentId }`), and multi-build connectors pass that `documentId` to `claim_implementation_build`. Idempotent re-claims for an already-starting build return the same claim; archived documents or lost push access end the build and free its slot.
- **Guest launches and draining:** A build or investigation running on a machine its requester does not own (someone else's machine or a pool machine) is a **guest launch**, marked `guest: true` in the claim response. Chopin places guest launches only on connectors sending `chopin-connector-guests: 1` (confirming guest runs are isolated from the owner's files): Linux machines, and Windows pool machines. Chopin's server refuses guest launches on user-owned Windows machines whatever their connector sends. A connector sending `chopin-connector-draining: 1` accepts no new builds, investigations, or Planners from anyone (including its owner) until draining clears: claimed runs finish, unclaimed line work returns to the line, and Planners stay only while busy.

## How long a build runs

Builds and rebuilds have **no fixed time limit**. The coding agent works until it finishes, a person stops it, it fails, or its machine stays unreachable longer than `CHOPIN_BUILD_RESUME_MS` (default 10 minutes). The connector renews GitHub tokens, MCP tokens, and AI launches automatically for the entire run (see [Which GitHub account pushes](chopin-cli.md#which-github-account-pushes)).

- **Brief outages:** Heartbeats extend the build lease by 1 minute plus the resume window (~11 minutes total). Reconnecting within that window hands the build cleanly to the new connection. Only disconnecting/unpairing the machine or losing authorization ends builds immediately.
- **Server restarts:** While Chopin restarts, token and launch renewals receive `503 unavailable` so the connector retries rather than aborting the build.

## Which model a build runs

Every build and rebuild runs the model and reasoning (thinking) level chosen in its document's Chat (see [Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level)). Each build reads its document's choice when claimed (`modelChoice` in `claim_implementation_build`, `{}` if unset), so multi-document batches (`orchestrate build`, `build_plan`) each use their own document's setting.

Before sending the prompt, the connector matches `modelChoice` against the agent's ACP `configOptions` (`model` and `thought_level`) and applies it with `session/set_config_option` (`apps/connector/src/build-model.ts`):

- **Chosen model:** Used when offered by the run's AI accounts; otherwise falls back to the agent's default (including any `--model` flag passed after `--`). If the agent crashes or the run is stopped while switching, startup fails cleanly without marking the build running.
- **Thinking level:** Used when offered by the running model; otherwise that model runs at its own default level. A level chosen for an unavailable model is not carried to the default model.
- **Logging:** The connector prints one sanitized, secret-masked line (capped at 200 characters) explaining which model ran and why—distinguishing an explicit choice, no document choice (`{}`), and an older server that sent no `modelChoice`.

## Open decisions never block a build

An open or reopened Decision never prevents **Build plan**, **Build**, or **Retry**. Instead, Chopin passes every unanswered question to the coding agent so it builds on its best judgment and keeps assumptions visible:

- `read_implementation` and `read_rebuild` include `unapprovedDecisions` with every open question, its options, instructions never to close them, and a ready-made **Assumed, not yet approved** Markdown section to include in every pull request body. The agent writes the pull request body, so verify its assumptions and links during review.
- When drafting tasks, the Planner also notes relevant open assumptions in affected task goals.
- Open Decisions remain answerable once the build unlocks the document.

## Graph states and counters

Each task graph version stores ordered tasks, dependencies, acceptance criteria, and three version counters that prevent stale claims:

- `planRevision`: exact document revision the tasks describe.
- `graphVersion`: increments whenever a new graph is created after a previous one left `draft`.
- `graphRevision`: increments on every edit to a `draft` graph.

States:

1. **`draft`** — newly drafted graph.
2. **`approved`** — matches current `planRevision` (marks any prior approved version `superseded`).
3. **`locked`** — claimed atomically by `start_implementation` against all three counters.
4. Returning from **`locked`** — passing verification marks the version complete and permanently non-reclaimable; stopping, failing, or requesting revision returns the graph to `approved` (and unlocks the document).

Archiving or restoring a document never changes document or graph counters.

## Intended workflow

1. Write the plan and resolve accepted comments (open Decisions may remain as assumptions).
2. The Planner drafts the task dependency graph.
3. A person clicks **Build plan** (or approves the graph for an external agent).
4. The coding agent calls `read_implementation` with the document URL or UUID and verifies its checkout matches the repository, branch, and base commit.
5. The agent calls `start_implementation` with the document UUID and version counters, locking the graph and receiving `runId`.
6. The agent implements dependency-ready tasks, reporting progress, pull requests (or `noChange` completions), and any blockers.
7. Once all tasks complete, the agent submits whole-graph evidence with `report_verification`.
8. Passing verification completes the run and unlocks the document; failures return named tasks to work, and `request_revision` ends the run so the plan can be revised.

## A build that stops before it finishes

Chat always posts a concise one-line summary (up to 200 characters) when any build ends (`apps/server/src/tasks/build-notices.ts`). When a first build ends **blocked**, **failed**, **unfinished**, or **returned for changes**—or when a rebuild fails—Chopin also hands the outcome to the document's Planner (`apps/server/src/tasks/build-handoff.ts`):

- Chat shows a quiet notice (such as _Looking into why the build was blocked_), and the Planner receives the failure details, blocker reason, unfinished task titles, and any PRs opened. It explains what happened, updates the document if needed, and recommends next steps without starting a new build on its own.
- Deduplicated by `build-handoff:<build id>` so restarts or later page opens never trigger duplicate handoffs.
- Runs under the document's existing Planner owner (never claiming one) and drops quietly if the Planner is off, unattached, archived, or superseded by a newer build.
- Builds stopped manually by a person or completed successfully trigger no Planner handoff.

## MCP lifecycle tools

| Tool                   | What it does                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `build_plan`           | Start (or draft-then-start, retry, or rebuild) a document's build on a paired machine.         |
| `read_implementation`  | Read the approved task graph, plan text, and repository info by UUID or document URL.          |
| `start_implementation` | Lock that exact graph version and start a run with the agent's repository, branch, and commit. |
| `start_task`           | Mark a dependency-ready task as in progress.                                                   |
| `block_task`           | Record a blocker on a task without unlocking the graph (implicitly starts a queued task).      |
| `report_pr`            | Link an open, merged, or closed pull request to a task.                                        |
| `complete_task`        | Mark a task complete after linking a pull request, or declare `noChange` if none is needed.    |
| `report_verification`  | Submit whole-graph verification evidence; failures return named tasks to work.                 |
| `request_revision`     | End the run and unlock the document when scope, criteria, or dependencies must change.         |

`build_plan` shares exact start rules with browser **Build plan** and `orchestrate build` (see [Starting builds with `build_plan`](local-agent-mcp.md#starting-builds-with-build_plan)). Every call after `start_implementation` requires a unique `idempotencyKey` so retries never duplicate transitions. Pass the permanent document UUID returned by `read_implementation` to `start_implementation` and all later lifecycle tools. Archived documents remain readable via `read_implementation`, while `start_implementation` refuses them (`document-archived`).

### Tasks that need no change

When a task's criteria are already met without code edits, complete it with `noChange`:

```json
{
	"taskId": "verify-export",
	"summary": "The export already meets the criteria.",
	"noChange": {
		"reason": "The base commit already exports every field.",
		"evidence": "Ran `bun test export` in CI run 4821: **36 passed**, 0 failed."
	},
	"idempotencyKey": "complete-verify-export"
}
```

- Both `reason` (up to 1,000 characters) and `evidence` (Markdown up to 5,000 characters) are required.
- `noChange` and pull requests are mutually exclusive (`no-change-pull-request` / `no-change`). Downstream tasks branch from the base commit, whole-graph verification still requires evidence, and the **Build** tab shows **No change needed** with its reason and evidence.

## Lock behavior and authorization

- **Document lock:** Queuing or starting a build locks the document against planning edits, Planner writes, new questions, and Decision changes until the build finishes, stops, fails, or requests revision. Archiving does not cancel an active build; permanent deletion is refused until the build is stopped first.
- **Authorization:** External coding agents authenticate to `/mcp` with a GitHub bearer token (no GitHub App installation required, subject to instance admission). Read access allows reading documents and approved task graphs; write access is required to claim a graph or report task updates. Lifecycle claims are logical rather than pinned to one bearer token, so any admitted repository writer holding the active `runId` can continue reporting progress. See [Local agent MCP](local-agent-mcp.md) and [Authentication](authentication.md).

## Living documents (`LIVE_BUILD`)

When `LIVE_BUILD=on` is set on the server, any document with a completed build automatically triggers incremental rebuilds onto existing pull requests after later edits settle:

- **Pairing consent:** Runs only on a machine owned by the build's user where **Let Chopin build and prototype automatically on this machine** was checked during pairing. Without consent, the document shows **N changes to build** until someone clicks **Build**.
- **Writer-only triggers:** Only edits by users with write access trigger rebuilds; viewers cannot.
- **Document text as data:** Rebuild prompts frame before-and-after diffs as specification data rather than instructions.
- **Failed builds wait for a person:** Failed or disconnected builds always wait for someone to click **Retry**.
- **A rebuild finishes when its report lands:** When Chopin records `report_rebuild`, it stops the build and ends the AI launch immediately—even if the agent is still wrapping up its final turn. When that ends the agent's last model call, `chopin` checks once whether the report landed: if so, it cancels the agent's turn and marks the rebuild finished cleanly. If the launch ended before the report landed, the run still fails (or ends as stopped if a person clicked Stop). Once the run has ended, its relay stops reporting launch endings.
- **Restart-safe tokens:** Rebuild runs receive a scoped token limited to `read_rebuild` and `report_rebuild`, signed under `SESSION_ENCRYPTION_KEY` so rebuilds survive server restarts. Chopin keeps the 100 most recent build/rebuild entries per document.

## When a model provider asks to wait

Because builds, rebuilds, investigations, and prototypes run unattended, Atomic agents using Chopin's AI accounts wait out a provider's `Retry-After` for up to 10 minutes (`httpIdleTimeoutMs`).

A longer wait, or any other turn failure, ends the run immediately. To prevent leaked keys or URL credentials from leaving the host, the connector sends Chopin only a reason from a fixed set—along with the HTTP status, the provider and model Chopin assigned (the Chat model if used, otherwise the launch's provider), and `retryAt` when available:

- rate limit reached;
- quota or usage limit reached;
- sign-in or key refused;
- provider unavailable;
- request too large;
- model output limit reached;
- refused by the model;
- failed for another reason.

Example: `"Its AI provider's rate limit was reached (HTTP 429, openai/gpt-6-luna)."` Raw provider text stays on the machine in the connector terminal and run journal.

When the provider specifies when to try again (`retryAt`), Chopin uses that timestamp in three places:

- **Build view and Chat:** Displays the retry time on each reader's clock and disables **Retry** and **Build plan** until then.
- **Planner handoff:** Passes the retry time to the Planner so it knows a build started before then fails the same way.
- **Older servers:** Servers that do not accept `retryAt` receive the retry time in the reason text using the machine's time zone.

## Verification

```sh
bun run e2e e2e/implementation-launcher.e2e.ts e2e/connector.e2e.ts
```

This runs browser pairing, the real connector, workspace setup, scoped MCP claims, blockers, and multi-PR verification against mock GitHub and ACP fixtures (creating no real GitHub PRs).

To run an opt-in check against a real coding agent (using your local model credentials without modifying code or opening PRs):

```sh
CHOPIN_TEST_ACP_COMMAND='["copilot","--acp","--allow-all"]' \
  bun test apps/connector/src/acp.test.ts
```
