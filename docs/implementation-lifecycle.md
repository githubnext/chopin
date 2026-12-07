# Building from a plan

This guide explains how Chopin turns an approved technical document into a tracked implementation build on the hosted runner pool or through an external coding agent over the Model Context Protocol (MCP) endpoint `/mcp`. It is for Chopin writers starting builds, external agent authors calling task lifecycle tools, and contributors working on `apps/server/src/tasks` or `apps/connector`. For coding-agent build instructions, see the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md).

## Actors

Four roles participate in a build lifecycle:

- **Planner:** Reads the document and drafts or updates the task dependency graph (`read_implementation_graph` and `edit_implementation_graph`).
- **Writer (or write-authorized MCP caller):** Clicking **Build plan** (or calling MCP `build_plan` or `orchestrate build`) approves the task graph and queues the build on the hosted runner pool.
- **Pool runner (`chopin` CLI):** Fetches the repository on the host using a 1-hour GitHub App token bound to the run's recorded machine (ignoring the machine's own Git configuration), clones the exact base commit into an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md), runs the coding agent over Agent Client Protocol (ACP), claims the task graph, and exposes run-scoped MCP tools pinned to that document and run.
- **External coding agent (`/mcp`):** Any write-authorized agent can read an approved task graph over `/mcp` and drive the lifecycle directly.

## Drafting tasks and starting a build

Clicking **Build plan** in a top-level document's header drafts tasks whenever no tasks exist for the active revision (or the last build returned for changes), then queues the build automatically. If the document's session is asleep, one click is still enough: Chopin keeps the click until the session runs (see [Build plan while the session sleeps](#build-plan-while-the-session-sleeps)). Opening the **Build** tab alone never requests a runner, drafts tasks, or starts a build. Child documents don't support builds.

Task drafting and build queueing behave as follows:

- **What blocks Build plan:** An empty document, unresolved accepted comments, unfinished required investigations, or a plan marked **Draft** (see [Draft or ready to build](#draft-or-ready-to-build)). Clicking a blocked button jumps to the blocker.
- **What doesn't block Build plan:** Open or reopened Decisions never block a build (see [Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status badge:** The badge shows the current stage, such as **Queued**, **Preparing tasks**, **Building 3 of 8**, **Built**, or **Building changes…**. When a press ends without a build, or a first build fails, the badge reads **Build stopped** and offers **Build plan**, which presses it again. When a rebuild fails, the badge reads **Build failed** and offers **Retry**, which runs that rebuild again. A reason that names a button names the one beside it; a reason that a first build and a rebuild can share says to try again. When a blocker prevents a rebuild, the badge shows **Comments pending** or **Waiting to build**.
- **Incremental rebuilds:** After a build completes, the badge counts unbuilt edits, such as **1 change ready** or **3 changes ready**. Click **Build** to queue a rebuild on the existing pull requests (PRs) without drafting tasks again.
- **Deduplication:** Concurrent **Build plan** clicks start one drafting turn or return the active build rather than duplicating it.

### Build plan while the session sleeps

When you click **Build plan** and the document's session (its Planner) isn't running, you don't need to click again. Chopin asks the pool for one runner, keeps your click in storage, and builds once the session runs:

1. The badge reads **Queued**. The **Build** tab says where the session stands, such as **Waiting for a machine, 2nd in line**.
2. After the session starts, Chopin drafts the tasks and queues the build as your request, on your AI accounts. Your page doesn't need to stay open.
3. The badge moves on to **Preparing tasks**, then **Building**.

A kept click follows these rules:

- **One build per click:** Clicking **Build plan** again while a click is kept, from another tab or by another writer, joins the kept click instead of starting a second build. If anyone starts a build after your click, that build is the one your click asked for, and Chopin doesn't start a second one.
- **The revision you clicked:** A kept click builds the document as it was when you clicked. If the document changes before its tasks are drafted, the click ends and says so. A click on the changed document replaces the kept one.
- **Restarts and deploys:** The click survives a server restart or a zero-downtime deploy. The server that takes over asks for the runner again and carries on.
- **Time limit:** A kept click whose tasks haven't started drafting an hour after the click ends.
- **Signing out everywhere:** When Chopin handles your click, it records the time on the database's clock and your sign-out generation, a count that grows with each sign-out everywhere, so no clock decides what follows. It does this before it checks your sign-in again for the Build, and it checks that sign-in once more as it keeps the click. A sign-out everywhere that lands after your click, before it's kept, ends the click at once. If you're signed out everywhere after your click, the click ends without a build: nothing is queued, so no machine gets tokens for it. The build is recorded only in a database write that reads your sign-out everywhere itself, so a sign-out that lands at any moment before the build is recorded ends the click too. This holds even if you sign in again before the Planner attaches, and whether the sign-out comes before its tasks are drafted or while they draft. Chat says: **This build didn't start because you signed out everywhere after pressing Build. Press Build again to start it.** A click you make after signing in again builds as usual.
- **Signing out of one browser:** Signing out of the browser you clicked in doesn't end the click. You keep your access, so the build starts once the Planner attaches.
- **A click kept by an earlier release:** A click kept before Chopin recorded when each click was made counts as made before any sign-out everywhere. If you were ever signed out everywhere, it ends without a build, with the same Chat line. Otherwise it builds as before.
- **A draft that stops answering:** Once Chopin is drafting a kept click's tasks, the draft may take as long as it needs while it keeps producing output. If it produces nothing for 10 minutes, Chopin stops the draft and the click ends with **Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again.** The draft stops even when its session never answered at all, so Chat takes the next message, and the next **Build plan** drafts afresh. A restart doesn't lose this limit: the server that takes over times the draft again.
- **Cancel:** Click **Cancel** beside the **Queued** badge, or **Cancel build** in the **Build** tab. Any writer can cancel a kept click. Cancelling also gives up the runner request, unless a Chat message or a saved answer still waits for the Planner. If the build has already started, **Cancel build** says so; select **Stop** on the build instead.
- **A reason for every end without a build:** Chat and the badge say why, for example **Build didn’t start: it waited an hour without starting. Select Build plan once this session is running.** A cancel names who cancelled. Other reasons include a document that changed after the click, losing write access to the repository, an archived document, a blocker such as accepted comments, and a draft that saved no tasks.
- **Refused at once:** Chopin keeps nothing in two cases:
  - Nothing would ever start the session: the pool has no runner for it, or, on a server without a pool, no agent client is connected. The badge then reads **Build stopped** and says who can add one.
  - Your sign-in ended while the click was being kept. Chopin says **You were signed out of Chopin as you pressed Build plan. Sign in again, then select Build plan.**

To confirm that a kept click is waiting, open the **Build** tab: its card reads **Queued** with where the session stands. An MCP `build_plan` call is kept the same way and answers `held`; `read_implementation` then reports how it stands (see [Start a build with `build_plan`](mcp-tools.md#start-a-build-with-build_plan)).

### Running builds on the pool

Verify that accepted comments are resolved, required investigations are complete, and the plan isn't marked **Draft**, then start the build:

- Click **Build plan** (or call MCP `build_plan`). Chopin drafts tasks if needed and queues the build on the hosted runner pool (see [Hosted runner pool](chopin-cli.md#the-pool)).

After you start a build, Chopin runs it in this order:

1. The pool runner clones from GitHub—the plan's recorded commit from `record_plan_source`, or else the default branch head. If the recorded commit is missing on GitHub, Chopin refuses with `"Push it, or rebuild the plan."`
2. A document's builds run on its leased pool runner within that VM's capacity. Extra builds wait in line and start in turn by person. Chopin shows **Starts when a machine is free** and adds the number of builds ahead, such as **(2 ahead)**, if any. MCP returns `queued` with `position` and `machine: "Chopin pool"`, and `read_implementation` returns the same as `waiting`.
   - **Beside the Planner:** On a runner whose `chopin` connector holds the document's work under one budget, the build starts beside the Planner, whatever their sizes, and the two share the runner's memory. If memory runs out, the kernel ends the build first, unless the build lowered its own out-of-memory score, and it reclaims the Planner's memory last. Only this document's work shares that runner. The two bullets below apply only to a runner whose connector doesn't do that.
   - **When the Planner holds the room:** On a runner whose memory fits the document's Planner or a build but not both, the build waits for the Planner to stop. A Planner that is idle with its latest reply saved stops at once, and the build starts; the Planner starts again the next time you use it. While the Planner is replying, Chopin shows **Starts when this document's Planner finishes its reply. They share one machine, and the Planner starts again the next time you use it**, and MCP adds `waitingForPlanner: { "replying": true }`. Otherwise it shows **Starts when this document's Planner stops**, with the same second sentence, and MCP adds `waitingForPlanner: {}`.
   - **When the Planner kept unsaved files:** A Planner whose latest reply left files only on its machine (files it changed there, not your repository) keeps its room until a later reply saves them. If you need those files, send the Planner a message now: its next reply may save them, and then the build starts. Or select **Stop** on the build. Chopin shows **Starts when this document's Planner saves the files its last reply left on its machine. Its next reply may save them: send it a message now if you need them, or stop the build. Its machine stops taking work by TIME, or sooner if it's lost; files still unsaved when it then closes are dropped, and the build moves to another machine**, where `TIME` is your local time 12 hours after the runner was leased. TIME is when the runner's life ends, not a promise that the files are kept until then: the runner can close sooner, for example when its VM is lost, and it closes once its last reply there is done, dropping what is still unsaved. MCP adds `waitingForPlanner: { "unsaved": true, "closingBy": "…" }`, with `closingBy` as an ISO 8601 time. The runner's 4-hour release for unsaved files doesn't apply while the build waits, because the build counts as work on the runner.
3. Inside the sandbox, the coding agent receives a run-scoped MCP server exposing only `read_implementation` and the task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, and `request_revision`). It implements ready tasks, opens reviewable PRs crediting the starter, and submits whole-graph verification.

The starter can select **Stop** on the build at any time, including while it is queued. `#task-TASK_ID` links (where `TASK_ID` is a task identifier) open the **Build** tab with that task expanded.

### How builds end and recover

When a claimed build ends, Chopin releases the graph lock and unlocks the document. The following table summarizes each build outcome (where `LOGIN` is the starter's GitHub login):

| Outcome                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Built**                | All tasks completed and whole-graph verification passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| **Stopped by @LOGIN**    | Stopped manually; existing commits and PRs stay intact.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| **Blocked**              | Agent recorded a task blocker and ended its turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Build failed**         | Run errored, its pool VM stayed unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes), or its VM's `chopin` connector started again without the build: it ends once the VM has been connected again for a minute and the build's old connection has gone 90 seconds unheard, saying the machine running it stopped. A build that ran out of memory on its runner reads "Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners." |
| **Returned for changes** | Agent called `request_revision` so the plan can be revised.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

Build duration, Planner handoffs, and boundaries follow these rules:

- **No fixed time limit:** Builds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes; configurable from 1 second to 60 minutes). Pool runners renew GitHub App tokens, MCP tokens, and AI launches automatically, surviving brief server restarts (`503` triggers retries).
- **Failure handoff to the Planner:** When a build ends blocked, failed, unfinished, or returned for changes (or a rebuild fails), Chopin posts a one-line summary in Chat. Chopin asks the Planner to explain the result and recommend next steps without starting a new build. If the Planner is asleep, Chopin waits until it attaches after another request. This handoff doesn't start a runner. Manual stops and successes trigger no handoff.
- **Where a build works:** The agent's repository is its own clone in the run's sandbox, and it adds extra worktrees in a folder beside it. The build's prompt names both paths, and `CHOPIN_RUN_WORKTREES` holds the worktrees folder, so tools and hooks can find it without parsing the prompt.
- **Known limits:** Only ACP-compatible agents are supported, the agent schedules ready tasks from the graph, reported PRs always wait for human review, and mid-build blockers don't auto-resume.

## Draft or ready to build

A document's plan can be marked **draft** or **ready** to build (unmarked plans build normally):

- **Who marks it:** The Planner (`set_plan_state`), any repository writer (**Mark ready…** or **Convert to draft…** in the **Build** view), or `/mcp` (`set_plan_state`).
- **Revision-scoped:** A `ready` mark applies only to its exact document revision; any subsequent edit turns it back to `draft` until marked ready again.
- **Build gate:** Draft plans refuse all builds under the document lock (`not-ready` with `blockers`). Converting to `draft` while a build is queued, starting, or running is refused with `building`.
- **Member draft hold:** After a person clicks **Convert to draft**, neither the Planner nor an agent MCP token can mark it `ready` (`member-draft`) until a person marks it ready or asks the Planner to in Chat or Decisions.
- **Auto re-check after human edits:** 30 seconds after a person edits a ready plan, Chopin asks the Planner once (at most once per revision and every 5 minutes) to review and re-mark ready or revise.

## Which model a build runs

Every build reads the document's Chat model and reasoning-level choice when claimed (`modelChoice`, or `{}` if unset; see [Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level)). Before prompting, the connector applies `model` and `thought_level` through ACP `session/set_config_option` (`apps/connector/src/build-model.ts`), falling back to the agent's default if the starter's AI accounts don't offer that model without carrying an incompatible thinking level to the fallback model.

## Open decisions never block a build

Unanswered or reopened Decisions never prevent **Build plan**, **Build**, or **Retry**. Instead, `read_implementation` and `read_rebuild` include `unapprovedDecisions` with every open question, options, instructions never to close them, and an **Assumed, not yet approved** Markdown section for PR descriptions.

## Task graphs and MCP lifecycle tools

Each task graph stores ordered tasks, dependencies, acceptance criteria, and three counters: `planRevision`, `graphVersion`, and `graphRevision`. States move `draft` → `approved` → `locked` (claimed atomically by `start_implementation`). Passing `report_verification` completes the graph permanently; stopping, failing, or `request_revision` returns it to `approved` and unlocks the document.

The following table lists the MCP task lifecycle tools:

| Tool                          | What it does                                                                                                                                             |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build_plan`                  | Starts, drafts-then-starts, retries, or rebuilds on the runner pool (see [Start a build with `build_plan`](mcp-tools.md#start-a-build-with-build_plan)). |
| `read_implementation`         | Reads the approved task graph, plan text, and repository metadata.                                                                                       |
| `start_implementation`        | Locks that exact graph version with repository, branch, and commit; returns `runId`.                                                                     |
| `start_task` / `block_task`   | Starts a dependency-ready task or records a blocker without unlocking the graph.                                                                         |
| `report_pr` / `complete_task` | Links a PR to a task and completes it (or accepts `noChange: { reason, evidence }` when no code edit is needed; mutually exclusive with PRs).            |
| `report_verification`         | Submits whole-graph verification evidence; failures reopen named tasks.                                                                                  |
| `request_revision`            | Unlocks the document so the plan can be revised.                                                                                                         |

Every call after `start_implementation` requires a unique `idempotencyKey` and the permanent document UUID. Queuing or starting a build locks the document against planning edits, Planner writes, and Decision changes until the build ends. External `/mcp` callers sign in with OAuth (`documents:read` and repository read access to inspect; `work:start` and repository write access to start builds, claim a graph, or report lifecycle updates); a GitHub bearer token remains accepted as a deprecated fallback unless `MCP_GITHUB_BEARER=deny` is set (see [Connect a coding agent over MCP](local-agent-mcp.md)).

## When a model provider asks to wait

Unattended builds and investigations on Chopin's AI accounts wait out provider `Retry-After` pauses for up to 10 minutes (`httpIdleTimeoutMs`). Longer waits or other provider errors end the run with a classified reason (rate limit, quota, auth refused, unavailable, too large, output limit, model refusal, or other failure), HTTP status, provider and model, and `retryAt`—never raw upstream text. Chopin disables **Retry** and **Build plan** until `retryAt` (shown on each reader's clock) and passes `retryAt` to the Planner handoff.

## Verify changes locally

To run the build launcher and connector end-to-end specs, run:

```bash
bun run e2e e2e/implementation-launcher.e2e.ts e2e/connector.e2e.ts
```
