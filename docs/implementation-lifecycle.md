# Build from a plan

This guide explains how Chopin turns an approved technical document into a tracked implementation build on the hosted runner pool or through an external coding agent over the Model Context Protocol (MCP) endpoint `/mcp`. It is for Chopin writers starting builds and external agent authors calling task lifecycle tools. For coding-agent build instructions, see the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md); for internal implementation details, see [Architecture](architecture.md).

## Actors

Four roles participate in a build lifecycle:

- **Planner:** Reads the document and drafts or updates the task dependency graph (`read_implementation_graph` and `edit_implementation_graph`).
- **Writer (or write-authorized MCP caller):** Clicks **Build plan** (or calls MCP `build_plan` or `orchestrate build`) to approve the task graph and queue the build on the hosted runner pool.
- **Pool runner (`chopin` CLI):** Fetches the repository on the host using a 1-hour GitHub App token bound to the run's recorded machine (ignoring the machine's own Git configuration), clones the exact base commit into an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md), runs the coding agent over Agent Client Protocol (ACP), claims the task graph, and exposes run-scoped MCP tools pinned to that document and run.
- **External coding agent (`/mcp`):** Any write-authorized agent can read an approved task graph over `/mcp` and drive the lifecycle directly.

## Draft tasks and start a build

Click **Build plan** in a top-level document's header to draft tasks whenever no tasks exist for the active revision (or the last build returned for changes) and queue the build automatically. If the document's session is asleep, one click is enough: Chopin keeps your click until the session runs (see [Build plan while the session sleeps](#build-plan-while-the-session-sleeps)). Opening the **Build** tab alone never requests a runner, drafts tasks, or starts a build. Child documents don't support builds.

Task drafting and build queueing work as follows:

- **What blocks Build plan:** An empty document, unresolved accepted comments, unfinished required investigations, or a plan marked **Draft** (see [Draft or ready to build](#draft-or-ready-to-build)). Clicking a blocked button jumps to the blocker.
- **What doesn't block Build plan:** Open or reopened Decisions never block a build (see [Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status badge:** Shows the current stage, such as **Queued**, **Preparing tasks**, **Building 3 of 8**, **Built**, or **Building changes…**. If a click ends without a build or a first build fails, the badge reads **Build stopped** with **Build plan**. If a rebuild fails, it reads **Build failed** with **Retry**. When a blocker prevents a rebuild, it reads **Comments pending** or **Waiting to build**.
- **Incremental rebuilds:** After a build completes, the badge counts unbuilt edits (for example, **1 change ready** or **3 changes ready**). Click **Build** to queue a rebuild on the existing pull requests (PRs) without drafting tasks again.
- **Deduplication:** Concurrent **Build plan** clicks start one drafting turn or return the active build rather than duplicating it.

### Build plan while the session sleeps

When you click **Build plan** while the document's Planner isn't running, Chopin requests a pool runner, stores your click, and starts the build after the session connects:

1. The badge reads **Queued**. The **Build** tab shows queue status, such as **Waiting for a machine, 2nd in line**.
2. After the session starts, Chopin drafts the tasks and queues the build under your AI accounts. You don't need to keep the page open.
3. The badge advances to **Preparing tasks**, then **Building**.

To confirm that a kept click is waiting, open the **Build** tab and check that its card reads **Queued**. An MCP `build_plan` call behaves the same way and returns `held`; `read_implementation` reports its live status (see [Start a build with `build_plan`](mcp-tools.md#start-a-build-with-build_plan)).

A kept click follows these rules:

- **One build per click:** Clicking **Build plan** again while a click is kept (from another tab or another writer) joins the kept click instead of queueing a second build. If someone starts a build after your click, that build satisfies your click.
- **Revision match:** A kept click builds the exact revision you clicked. If the document changes before tasks start drafting, the click ends and reports why; clicking again on the new revision replaces it.
- **Restarts and time limit:** Kept clicks survive server restarts and zero-downtime deploys. A kept click expires if task drafting hasn't started within one hour.
- **Stalled drafting:** After Chopin starts drafting a kept click's tasks, the draft can run as long as it produces output. If it produces nothing for 10 minutes, Chopin stops the draft, ends the click with **Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again.**, and frees Chat for the next message. A server restart doesn't lose this limit: the replacement server starts timing draft silence again.
- **Cancelling:** Any writer can click **Cancel** beside the **Queued** badge, or **Cancel build** in the **Build** tab, releasing the runner request unless a Chat message or saved answer still waits for the Planner. If the build already started, click **Stop** on the build instead.
- **End notices:** Chat and the badge always state why a click ended without a build — for example, **Build didn’t start: it waited an hour without starting. Select Build plan once this session is running.** Cancels name who cancelled; other reasons include document edits, lost write access, archiving, blockers, or drafting zero tasks.
- **Immediate refusal:** Chopin refuses without keeping the click when no runner or agent client can start the session (badge reads **Build stopped** and says who can add one), or if your sign-in ends while keeping it (**You were signed out of Chopin as you pressed Build plan. Sign in again, then select Build plan.**).

#### Sign-out behavior for kept clicks

- **Signing out everywhere:** Chopin records the database-clock timestamp and your sign-out generation before rechecking your sign-in and saving the click. Signing out everywhere after clicking — before the click is kept, before tasks draft, while tasks draft, or at any moment before the build commits — cancels the click so no machine receives tokens, even if you sign in again before the Planner attaches. Chat posts: **This build didn't start because you signed out everywhere after pressing Build. Press Build again to start it.** Clicks made after signing back in work normally.
- **Signing out of one browser:** Signing out of a single browser leaves your access intact, so the build still starts after the Planner attaches.
- **Clicks from earlier releases:** Any kept click recorded without a click timestamp counts as preceding any sign-out everywhere; if you ever signed out everywhere, it ends with the same Chat notice.

<a id="running-builds-on-the-pool"></a>

### Run builds on the pool

Confirm that accepted comments are resolved, required investigations are finished, and the plan isn't marked **Draft**, then start the build:

- Click **Build plan** (or call MCP `build_plan`). Chopin drafts tasks if needed and queues the build on the hosted runner pool (see [Hosted runner pool](chopin-cli.md#the-pool)).

After you start a build, Chopin runs it in this order:

1. The pool runner clones from GitHub — the plan's recorded commit from `record_plan_source`, or else the default branch head. If the recorded commit isn't on GitHub, Chopin refuses with `"Push it, or rebuild the plan."`
2. Builds run on the document's leased pool runner within that VM's capacity. Extra builds wait in line in turn by person, showing **Starts when a machine is free** (plus the queue count such as **(2 ahead)**); MCP returns `queued` with `position` and `machine: "Chopin pool"`, and `read_implementation` reports the same as `waiting`.
3. Inside the sandbox, the coding agent receives a run-scoped MCP server exposing only `read_implementation` and the task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, and `request_revision`). It implements ready tasks, opens reviewable PRs crediting the starter, and submits whole-graph verification.

The starter can select **Stop** on a build at any time, including while queued. `#task-TASK_ID` links (where `TASK_ID` is a task identifier) open the **Build** tab with that task expanded.

#### How builds share a runner with the Planner

- **Shared memory budget:** On runners whose connector manages the document's work under one budget, the build runs alongside the Planner and shares the runner's memory. Under memory pressure, the kernel stops the build first (unless the build lowered its own out-of-memory score) and protects the Planner's memory last. Only that document's work shares the runner.
- **Older connectors without shared budgets:** If the runner's memory fits only the Planner or the build, the build waits for the Planner to stop. An idle Planner whose latest reply is saved stops right away and restarts the next time you use it. While the Planner replies, Chopin shows **Starts when this document's Planner finishes its reply. They share one machine, and the Planner starts again the next time you use it** (`waitingForPlanner: { "replying": true }`); otherwise it shows **Starts when this document's Planner stops** (`waitingForPlanner: {}`).
- **Unsaved Planner files (when waiting for the Planner's room):** On an older connector without a shared memory budget, if a build is kept out by the Planner's room and the Planner's latest reply left unsaved files on its machine (changed machine files, not your repository), the Planner keeps the runner until a later reply saves them. Send the Planner a message if you need those files, or click **Stop** on the build.

  Chopin shows **Starts when this document's Planner saves the files its last reply left on its machine. Its next reply may save them: send it a message now if you need them, or stop the build. Its machine stops taking work by TIME, or sooner if it's lost; files still unsaved when it then closes are dropped, and the build moves to another machine**, where `TIME` is 12 hours after runner lease in your local time.

  `TIME` is the cutoff when the runner stops taking new work — in-progress work can outlast it, and it isn't a guarantee that files stay until then: the runner can close sooner if the VM is lost, and closes after its last reply finishes, dropping unsaved files. MCP adds `waitingForPlanner: { "unsaved": true, "closingBy": "ISO_TIMESTAMP" }` (where `ISO_TIMESTAMP` is that cutoff in ISO 8601 UTC). The 4-hour idle release for unsaved files doesn't apply while the build waits.

### How builds end and recover

When a claimed build ends, Chopin releases the graph lock and unlocks the document. The following table summarizes each build outcome (where `LOGIN` is the starter's GitHub login):

| Outcome                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Built**                | All tasks completed and whole-graph verification passed.                                                                                                                                                                                                                                                                                                                                                        |
| **Stopped by @LOGIN**    | Stopped manually; existing commits and PRs stay intact.                                                                                                                                                                                                                                                                                                                                                         |
| **Blocked**              | Agent recorded a task blocker and ended its turn.                                                                                                                                                                                                                                                                                                                                                               |
| **Build failed**         | Run errored, its pool VM stayed unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes), or its connector restarted without the build (ending after 1 minute reconnected and 90 seconds unheard). An out-of-memory build shows `"Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners."` |
| **Returned for changes** | Agent called `request_revision` so the plan can be revised.                                                                                                                                                                                                                                                                                                                                                     |

Build duration, Planner handoffs, and boundaries follow these rules:

- **No fixed time limit:** Builds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 minutes; range 1 second to 60 minutes). Pool runners renew GitHub App tokens, MCP tokens, and AI launches automatically, surviving brief server restarts (`503` triggers retries).
- **Failure handoff to the Planner:** When a build ends blocked, failed, unfinished, or returned for changes (or a rebuild fails), Chopin posts a one-line summary in Chat and asks the Planner to explain the result and suggest next steps without starting a new build. If the Planner is asleep, Chopin waits for its next attachment instead of starting a runner. Manual stops and successes trigger no handoff.
- **Working directories:** The agent works in its own clone inside the run's sandbox and adds extra worktrees in a sibling directory named by both the build prompt and `CHOPIN_RUN_WORKTREES`.
- **Known limits:** Only ACP-compatible agents are supported, the agent schedules ready tasks from the graph, reported PRs wait for human review, and mid-build blockers don't auto-resume.

## Draft or ready to build

A document's plan can be marked **draft** or **ready** to build (unmarked plans build normally):

- **Who marks it:** The Planner (`set_plan_state`), any repository writer (**Mark ready…** or **Convert to draft…** in the **Build** view), or `/mcp` (`set_plan_state`).
- **Revision-scoped:** A `ready` mark applies only to its exact document revision; any subsequent edit reverts it to `draft` until marked ready again.
- **Build gate:** Draft plans refuse all builds under the document lock (`not-ready` with `blockers`). Converting to `draft` while a build is queued, starting, or running fails with `building`.
- **Member draft hold:** After a person clicks **Convert to draft**, neither the Planner nor an agent MCP token can mark it `ready` (`member-draft`) until a person marks it ready or asks the Planner in Chat or Decisions.
- **Auto re-check after human edits:** 30 seconds after a person edits a ready plan, Chopin asks the Planner once (at most once per revision and every 5 minutes) to review and re-mark ready or revise.

## Which model a build runs

Every build reads the document's Chat model and reasoning-level choice when claimed (`modelChoice`, or `{}` if unset; see [Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level)). Before prompting, the runner applies `model` and `thought_level` over ACP `session/set_config_option`. If the starter's AI accounts don't offer that model, the runner falls back to the agent's default without carrying an incompatible thinking level onto the fallback model.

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

Every call after `start_implementation` requires a unique `idempotencyKey` and the permanent document UUID. Queuing or starting a build locks the document against planning edits, Planner writes, and Decision changes until the build ends. External `/mcp` callers sign in with OAuth (`documents:read` and repository read access to inspect; `work:start` and repository write access to start builds, claim a graph, or report lifecycle updates); a GitHub bearer token remains accepted as a deprecated fallback unless `GITHUB_BEARER=deny` is set (see [Connect a coding agent over MCP](local-agent-mcp.md)).

## When a model provider asks to wait

Unattended builds and investigations on Chopin's AI accounts wait out provider `Retry-After` pauses for up to 10 minutes. Longer waits or other provider errors end the run with a classified reason (rate limit, quota, auth refused, unavailable, too large, output limit, model refusal, or other failure), HTTP status, provider and model, and `retryAt` — never raw upstream text. Chopin disables **Retry** and **Build plan** until `retryAt` (shown on each reader's clock) and passes `retryAt` to the Planner handoff.

## What's next

- Follow the build workflow for coding agents in the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md).
- Look up MCP build tool inputs and responses in [Chopin MCP tool reference](mcp-tools.md).
- Run codebase investigations before building with [Codebase investigations](investigations.md).
