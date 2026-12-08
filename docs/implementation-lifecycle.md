# Build from a plan

This guide explains how Chopin makes a tracked implementation build from an approved technical document. The build runs on the hosted runner pool, or through an external coding agent over the Model Context Protocol (MCP) endpoint `/mcp`. This guide is for Chopin writers who start builds, and for authors of external agents who call the task lifecycle tools. For build instructions for coding agents, see the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md). For internal implementation details, see [Architecture](architecture.md).

## Actors

Four roles take part in the lifecycle of a build:

- **Planner:** Reads the document. Writes or updates the task dependency graph (`read_implementation_graph` and `edit_implementation_graph`).
- **Writer, or MCP caller with write authorization:** Clicks **Build plan**, or calls MCP `build_plan` or `orchestrate build`. This approves the task graph and queues the build on the hosted runner pool.
- **Pool runner (`chopin` CLI):** Does these steps:
  1. Fetches the repository on the host. It uses a GitHub App token that is valid for 1 hour, only for the machine that the run recorded. The runner ignores the Git configuration of the machine.
  2. Clones the exact base commit into an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md).
  3. Runs the coding agent over Agent Client Protocol (ACP), and claims the task graph.
  4. Gives the agent MCP tools that work only for that document and that run.
- **External coding agent (`/mcp`):** Any agent with write authorization can read an approved task graph over `/mcp` and control the lifecycle directly.

## Draft tasks and start a build

Click **Build plan** in the header of a top-level document. If no tasks exist for the active revision, Chopin drafts tasks and queues the build automatically. This also applies when the last build came back for changes. If the session of the document sleeps, one click is sufficient. Chopin keeps your click until the session runs (see [Build plan while the session sleeps](#build-plan-while-the-session-sleeps)).

When you only open the **Build** tab, Chopin does not request a runner, draft tasks, or start a build. Child documents do not support builds.

Task drafts and build queues work like this:

- **What blocks Build plan:** An empty document, unresolved accepted comments, required investigations that are not finished, or a plan with the mark **Draft** (see [Draft or ready to build](#draft-or-ready-to-build)). When you click a blocked button, Chopin shows the blocker.
- **What does not block Build plan:** Open or reopened Decisions never block a build (see [Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status badge:** The badge shows the current stage, for example **Queued**, **Preparing tasks**, **Building 3 of 8**, **Built**, or **Building changes…**. These badges also occur:
  - If a click ends without a build, or a first build fails, the badge shows **Build stopped** with **Build plan**.
  - If a rebuild fails, the badge shows **Build failed** with **Retry**.
  - When a blocker stops a rebuild, the badge shows **Comments pending** or **Waiting to build**.
- **Incremental rebuilds:** After a build is complete, the badge counts the edits that are not built yet, for example **1 change ready** or **3 changes ready**. To queue a rebuild on the existing pull requests (PRs), click **Build**. Chopin does not draft the tasks again.
- **No duplicates:** When people click **Build plan** at the same time, Chopin starts one drafting turn, or returns the active build. It does not make a duplicate build.

### Build plan while the session sleeps

You can click **Build plan** while the Planner of the document is not in operation. Chopin then requests a pool runner, keeps your click, and starts the build after the session connects:

1. The badge shows **Queued**. The **Build** tab shows the queue status, for example **Waiting for a machine, 2nd in line**.
2. After the session starts, Chopin drafts the tasks and queues the build under your AI accounts. You do not have to keep the page open.
3. The badge changes to **Preparing tasks**, and then to **Building**.

To make sure that a kept click waits, open the **Build** tab. Make sure that its card shows **Queued**. An MCP `build_plan` call works the same way and returns `held`. `read_implementation` reports its live status (see [Start a build with `build_plan`](mcp-tools.md#start-a-build-with-build_plan)).

A kept click obeys these rules:

- **One build per click:** You can click **Build plan** again while Chopin keeps a click, from a different tab or as a different writer. The new click joins the kept click, and Chopin does not queue a second build. If a person starts a build after your click, that build completes your click.
- **Revision match:** A kept click builds the exact revision that you clicked. If the document changes before the task drafts start, the click ends and reports why. A new click on the new revision replaces it.
- **Restarts and time limit:** Kept clicks stay after server restarts and deploys with zero downtime. A kept click expires if the task drafts do not start within one hour.
- **Stalled drafts:** After Chopin starts to draft the tasks of a kept click, the draft can run as long as it makes output. If it makes no output for 10 minutes, Chopin does these steps:
  1. Stops the draft.
  2. Ends the click with **Build didn’t start: Chopin stopped answering while drafting tasks; nothing was built. Select Build plan to try again.**
  3. Makes Chat free for the next message.

  A server restart does not lose this limit. The new server measures the silence of the draft again from the start.
- **Cancel a kept click:** Any writer can click **Cancel** next to the **Queued** badge, or **Cancel build** in the **Build** tab. Chopin then releases the runner request, unless a Chat message or a saved answer still waits for the Planner. If the build already started, click **Stop** on the build.
- **End notices:** Chat and the badge always tell why a click ended without a build. An example is **Build didn’t start: it waited an hour without starting. Select Build plan once this session is running.** A cancel notice names the person who cancelled. Other reasons are document edits, loss of write access, an archived document, blockers, or a draft with zero tasks.
- **Immediate refusal:** Chopin refuses the click, and does not keep it, in these cases:
  - No runner or agent client can start the session. The badge shows **Build stopped** and tells who can add one.
  - Your sign-in ends while Chopin keeps the click. Chopin then shows **You were signed out of Chopin as you pressed Build plan. Sign in again, then select Build plan.**

#### Sign-out behavior for kept clicks

- **Sign-out everywhere:** Before Chopin checks your sign-in again and saves the click, it records the time from the database clock and your sign-out generation. These rules apply:
  - If you sign out everywhere after the click, Chopin cancels the click, and no machine gets tokens. This applies at each stage before the build commits: before Chopin keeps the click, before the tasks draft, and while the tasks draft. It applies even if you sign in again before the Planner attaches.
  - Chat posts this notice: **This build didn't start because you signed out everywhere after pressing Build. Press Build again to start it.**
  - Clicks that you make after you sign in again work normally.
- **Sign-out from one browser:** When you sign out of one browser, your access does not change. The build still starts after the Planner attaches.
- **Clicks from earlier releases:** A kept click without a click time counts as earlier than each sign-out everywhere. If you ever signed out everywhere, the click ends with the same Chat notice.

<a id="running-builds-on-the-pool"></a>

### Run builds on the pool

Before you start the build, make sure of these conditions:

- All accepted comments are resolved.
- The required investigations are finished.
- The plan does not have the mark **Draft**.

Then click **Build plan**, or call MCP `build_plan`. If necessary, Chopin drafts the tasks. Then it queues the build on the hosted runner pool (see [Hosted runner pool](chopin-cli.md#the-pool)).

After you start a build, Chopin runs it in this sequence:

1. The pool runner clones from GitHub. It uses the commit that the plan recorded with `record_plan_source`. If there is no recorded commit, it uses the head of the default branch. If the recorded commit is not on GitHub, Chopin refuses with `"Push it, or rebuild the plan."`
2. The build runs on the leased pool runner of the document, within the capacity of that VM. Extra builds wait in line in turn by person. They show **Starts when a machine is free**, with the queue count, for example **(2 ahead)**. MCP returns `queued` with `position` and `machine: "Chopin pool"`. `read_implementation` reports the same as `waiting`.
3. In the sandbox, the coding agent gets an MCP server for this run only. The server gives only `read_implementation` and the task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, and `request_revision`). The agent does the ready tasks and opens PRs for review that credit the starter. Then it submits the verification for the full graph.

The starter can select **Stop** on a build at any time, also while the build is in the queue. A `#task-TASK_ID` link opens the **Build** tab with that task expanded. `TASK_ID` is the identifier of a task.

#### How builds share a runner with the Planner

- **Shared memory budget:** On some runners, the connector manages all work of the document under one budget. There, the build runs together with the Planner and shares the memory of the runner. If memory is low, the kernel stops the build first, unless the build lowered its own out-of-memory score. The kernel protects the memory of the Planner last. Only the work of that document shares the runner.
- **Older connectors without shared budgets:** If the memory of the runner fits only the Planner or only the build, the build waits for the Planner to stop. An idle Planner whose latest reply is saved stops immediately. It starts again the next time that you use it. These badges show:
  - While the Planner replies, Chopin shows **Starts when this document's Planner finishes its reply. They share one machine, and the Planner starts again the next time you use it** (`waitingForPlanner: { "replying": true }`).
  - At other times, Chopin shows **Starts when this document's Planner stops** (`waitingForPlanner: {}`).
- **Unsaved Planner files, when the build waits for the room of the Planner:** This applies to an older connector without a shared memory budget. The room of the Planner can keep a build out. The latest reply of the Planner can also leave unsaved files on its machine. These are changed files on the machine, not files in your repository.

  The Planner then keeps the runner until a later reply saves the files. If you need those files, send the Planner a message. If you do not, click **Stop** on the build.

  Chopin shows **Starts when this document's Planner saves the files its last reply left on its machine. Its next reply may save them: send it a message now if you need them, or stop the build. Its machine stops taking work by TIME, or sooner if it's lost; files still unsaved when it then closes are dropped, and the build moves to another machine**. `TIME` is 12 hours after the runner lease, in your local time.

  `TIME` is the time when the runner stops to take new work. These rules apply:
  - Work that is in progress can continue after `TIME`.
  - `TIME` does not guarantee that the files stay until then. The runner can close sooner if Chopin loses the VM.
  - The runner closes after its last reply finishes, and drops the unsaved files.

  MCP adds `waitingForPlanner: { "unsaved": true, "closingBy": "ISO_TIMESTAMP" }`. `ISO_TIMESTAMP` is that time in ISO 8601 UTC. While the build waits, the 4-hour idle release for unsaved files does not apply.

### How builds end and recover

When a claimed build ends, Chopin releases the graph lock and unlocks the document. The following table gives each build outcome. `LOGIN` is the GitHub login of the starter.

| Outcome                  | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Built**                | All tasks are complete, and the verification of the full graph passed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| **Stopped by @LOGIN**    | A person stopped the build. The existing commits and PRs stay.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| **Blocked**              | The agent recorded a task blocker and ended its turn.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| **Build failed**         | The run had an error. Or, its pool VM was not available for longer than `CHOPIN_BUILD_RESUME_MS` (default 10 minutes). Or, its connector restarted without the build. In that case, the build fails when its old connection is silent for 90 seconds, and the new connection does not renew the build within one minute after the machine connects again. When the memory of the machine is full, the build shows `"Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners."` |
| **Returned for changes** | The agent called `request_revision`, so that people can change the plan.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |

The duration, Planner handoffs, and boundaries of builds obey these rules:

- **No fixed time limit:** A build runs until it finishes, stops, fails, or is not available for longer than `CHOPIN_BUILD_RESUME_MS`. The default is 10 minutes, and the range is 1 second to 60 minutes. Pool runners renew GitHub App tokens, MCP tokens, and AI launches automatically. Builds continue after short server restarts. A `503` makes the runner try again.
- **Failure handoff to the Planner:** A build can end as blocked, failed, not finished, or returned for changes. A rebuild can also fail. Then Chopin posts a summary of one line in Chat. Chopin asks the Planner to explain the result and suggest next steps, without a new build. If the Planner sleeps, Chopin waits for its next attachment, and does not start a runner. Manual stops and successful builds start no handoff.
- **Working directories:** The agent works in its own clone in the sandbox of the run. It adds extra worktrees in a sibling directory. Both the build prompt and `CHOPIN_RUN_WORKTREES` give the name of that directory.
- **Known limits:** These limits apply:
  - Chopin supports only agents that are compatible with ACP.
  - The agent schedules the ready tasks from the graph.
  - Reported PRs wait for review by a person.
  - A blocker during a build does not continue automatically.

## Draft or ready to build

The plan of a document can have the mark **draft** or **ready** to build. A plan without a mark builds normally. These rules apply:

- **Who marks it:** The Planner (`set_plan_state`), any repository writer (**Mark ready…** or **Convert to draft…** in the **Build** view), or `/mcp` (`set_plan_state`).
- **Revision scope:** A `ready` mark applies only to its exact document revision. A later edit changes the mark back to `draft` until a person or the Planner marks it ready again.
- **Build gate:** A draft plan refuses all builds under the document lock (`not-ready` with `blockers`). A change to `draft` fails with `building` while a build is in the queue, starts, or runs.
- **Draft hold by a member:** A person can click **Convert to draft**. After that, the Planner and an agent MCP token cannot mark the plan `ready` (`member-draft`). This continues until a person marks it ready, or asks the Planner in Chat or Decisions.
- **Automatic check after edits by a person:** A person can edit a ready plan. 30 seconds later, Chopin asks the Planner one time to review the plan. The Planner marks it ready again or changes it. Chopin asks at most one time for each revision, and at most one time every 5 minutes.

## Which model a build runs

When Chopin claims a build, the build reads the Chat model and reasoning level of the document. These are in `modelChoice`, or `{}` if there is no choice. See [Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level).

Before the runner sends a prompt, it applies `model` and `thought_level` over ACP `session/set_config_option`. The AI accounts of the starter possibly do not offer that model. Then the runner uses the default model of the agent. It does not use a thinking level that the default model cannot accept.

## Open decisions never block a build

Unanswered or reopened Decisions never stop **Build plan**, **Build**, or **Retry**. Instead, `read_implementation` and `read_rebuild` include `unapprovedDecisions`. It contains each open question, its options, and instructions never to close the questions. It also contains a Markdown section **Assumed, not yet approved** for PR descriptions.

## Task graphs and MCP lifecycle tools

Each task graph keeps ordered tasks, dependencies, acceptance criteria, and three counters: `planRevision`, `graphVersion`, and `graphRevision`. The states go from `draft` to `approved` to `locked`. `start_implementation` claims the graph and locks it in one step. When `report_verification` passes, the graph is complete permanently. A stop, a failure, or `request_revision` changes the graph back to `approved` and unlocks the document.

The following table lists the MCP task lifecycle tools:

| Tool                          | What it does                                                                                                                                                                      |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `build_plan`                  | Starts a build on the runner pool. It can also draft first and then start, retry, or rebuild (see [Start a build with `build_plan`](mcp-tools.md#start-a-build-with-build_plan)). |
| `read_implementation`         | Reads the approved task graph, the plan text, and the repository metadata.                                                                                                        |
| `start_implementation`        | Locks that exact graph version with the repository, branch, and commit. Returns `runId`.                                                                                          |
| `start_task` / `block_task`   | Starts a task whose dependencies are ready, or records a blocker without an unlock of the graph.                                                                                  |
| `report_pr` / `complete_task` | Links a PR to a task and completes the task. When no code edit is necessary, it accepts `noChange: { reason, evidence }`. You cannot use `noChange` with PRs.                     |
| `report_verification`         | Submits the verification evidence for the full graph. Failures reopen the named tasks.                                                                                            |
| `request_revision`            | Unlocks the document so that people can change the plan.                                                                                                                          |

Each call after `start_implementation` needs a unique `idempotencyKey` and the permanent UUID of the document. When a build is queued or starts, Chopin locks the document against planning edits, Planner writes, and Decision changes until the build ends.

External `/mcp` callers sign in with OAuth. To inspect, they need `documents:read` and repository read access. To start builds, claim a graph, or report lifecycle updates, they need `work:start` and repository write access. Chopin still accepts a GitHub bearer token as a deprecated fallback, unless the server sets `GITHUB_BEARER=deny` (see [Connect a coding agent over MCP](local-agent-mcp.md)).

## When a model provider asks to wait

Unattended builds and investigations on the AI accounts of Chopin wait for a provider `Retry-After` pause of up to 10 minutes. A longer wait, or another provider error, ends the run. The run then reports these items, and never the raw text from the provider:

- A classified reason: rate limit, quota, refused authentication, not available, too large, output limit, model refusal, or other failure.
- The HTTP status.
- The provider and the model.
- `retryAt`.

Chopin disables **Retry** and **Build plan** until `retryAt`. Each reader sees `retryAt` in local time. Chopin also gives `retryAt` to the Planner handoff.

<a id="whats-next"></a>

## Next steps

- For the build workflow for coding agents, see the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md).
- For the inputs and responses of the MCP build tools, see [Chopin MCP tool reference](mcp-tools.md).
- To run codebase investigations before a build, see [Codebase investigations](investigations.md).
