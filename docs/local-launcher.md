# Local implementation builds

Clicking **Build plan** in Chopin runs your approved plan on a connected machine through the same [connector used for local investigations](local-experiments.md). Chopin tracks every task, its dependencies, any blockers, and the pull request links for each completed task. Before prompting your coding agent, the connector locks the approved task graph so nobody overwrites the plan mid-build. Finishing an agent turn is separate from passing verification.

## Connect a workspace

Connect a machine with the `chopin` CLI as described in [Use your own machine with Chopin](chopin-cli.md). See [Trouble connecting](local-experiments.md#trouble-connecting) for pairing issues, refusals, or stale locks.

Each **Build plan** click starts an isolated agent session inside its microVM. If an agent asks for interactive tool permission, the prompt appears in the connector terminal with the command or file paths involved, and is declined automatically when running in the background without a terminal. Inside the microVM, the agent runs with its normal tools and project instructions.

## Build a plan

1. Resolve any accepted document comments and finish required investigations. Until then, **Build plan** in the document header stays disabled and its tooltip explains what is left. Open Decisions never block a build: Chopin tells the agent which questions are still open, and the agent uses its best judgment and lists those assumptions in each pull request. See [open decisions never block a build](implementation-lifecycle.md#open-decisions-never-block-a-build).
2. Click **Build plan**. If the task list is missing or older than the document, Chopin asks the Planner to draft tasks silently (without posting in Chat) and starts building right away. See [drafting tasks from Build plan](implementation-lifecycle.md#drafting-tasks-from-build-plan).
3. Chopin routes the build to the machine selected for the document. It picks a machine with a free build slot for that repository, preferring whichever machine last worked on this document; when every slot is taken, the build waits in line on the machine and starts by itself as one finishes (see [Builds on a busy machine](implementation-lifecycle.md#builds-on-a-busy-machine)). If you selected a teammate's shared machine (or set one as your default), the build runs there under that machine owner's connection while recording you as the requester. See [Share a machine with teammates](chopin-cli.md#share-a-machine-with-teammates). If no eligible machine is connected, the header shows **Build stopped**, the Build tab shows the connect command to run, and **Retry** tries again once a machine connects. Starting the build records the exact document revision, task graph version, base commit, connection, and requester, and locks the document against planning edits while it runs.
4. Clicking **Build plan** opens the **Build** tab. It lists each task's goal, acceptance criteria, dependencies, and status. Opening the tab on its own never starts a build. While running, it shows the agent's latest activity and how recently it updated. The person who started the build can click **Stop build** at any time, including while the build is still queued.
5. The connector creates a clean isolated Git workspace at that exact commit on a new branch without touching your existing local edits. It starts a new Agent Client Protocol (ACP) session and claims the task graph before sending the build prompt.
6. The coding agent works through ready tasks (using subagents for independent tasks when supported), integrates prerequisites, opens small reviewable pull requests linked back to the document and task, and reports task and verification status to Chopin.

During a build, Chopin gives the coding agent a dedicated, single-run MCP tool server containing only `read_implementation` and the seven task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`). The run token pins the document and run ID automatically, so the agent cannot report against another document. The connector's own token handles job pickup and heartbeats. A machine runs an investigation only while no build holds one of its slots, and starts no build while an investigation runs. The connector prefers HTTP MCP when the agent supports it and falls back to its standard-I/O bridge otherwise. If you use Atomic outside a Chopin-managed microVM, use `@bastani/atomic-acp` 0.0.3 or newer (microVMs install `atomic@0.10.27` and `@bastani/atomic-acp@0.0.25`); older versions ignore the run-scoped MCP tools.

The Build tab loads the current snapshot when you open it and updates live as the agent reports progress. It replaces the main pane while open (alongside Document and Decisions). Leaving the Build tab does not stop the run. A `#task-<id>` link opens the Build tab with that task expanded.

Clicking **Build plan** twice for the same approved task graph returns the same build rather than launching a duplicate. Refreshing the browser keeps task progress, blockers, and pull request links. If a machine disconnects or stops sending heartbeats, Chopin marks the build as needing attention. After a server restart, opening the document resumes tracking the saved build.

## Current limits and recovery

- **ACP-compatible agents only.** Built-in support covers GitHub Copilot CLI and Atomic; any other coding agent needs an ACP adapter.
- **Agent-driven task scheduling.** The coding agent decides task order and whether to launch subagents based on the prompt instructions rather than a server-side scheduler.
- **No automatic merging.** Reported pull requests appear beside their tasks for human review; Chopin never merges them automatically.
- **Tasks that need no code change.** If a task is already satisfied, the agent completes it with `noChange` and its reason and evidence instead of opening an empty pull request. Build displays it as **No change needed**. See [Tasks that need no change](implementation-lifecycle.md#tasks-that-need-no-change).
- **Decisions raised during implementation.** New questions raised by the agent appear as task blockers. Interactive resolution and automatic resume from a blocker are not yet built.

To debug a failed build, check the connector output and the retained workspace folder. If startup failed before the agent claimed the task graph, click **Retry** in the header to create a fresh attempt. Repeating the same retry request is safe and will not launch duplicate work.

When a claimed build stops or fails, Chopin automatically releases the task graph lock and unlocks the document for editing so it never stays stuck read-only. The Build tab keeps the run's tasks, blockers, and pull requests, and displays how it ended in plain words matching the Chat summary and connector log:

- **Built**: the build finished and verified. The connector prints **Finished** along with the pull request URLs.
- **Stopped by @login**: stopped manually from Chopin. Existing commits and pull requests stay intact, the agent stops on its next heartbeat (typically within 10 seconds), and any queued automatic rebuilds are cancelled.
- **Blocked**: the agent recorded a blocker on a task and ended its turn.
- **Build failed**: the run ended with an error.
- **Returned for changes**: the agent or a reviewer requested plan changes.

Pressing `Ctrl-C` in the connector terminal also stops the active build and disconnects the machine. Once a run ends, its run token stops accepting further reports, though an admitted repository writer can still continue the lifecycle over ordinary `/mcp`. Failures never overwrite your local edits, and restarting does not automatically resume an interrupted agent session. Clicking **Build plan** again asks the Planner to update the tasks and launches a fresh build.

## Verification

```sh
bun run e2e e2e/implementation-launcher.e2e.ts e2e/connector.e2e.ts
```

These end-to-end tests exercise browser pairing, the real connector, workspace creation, scoped MCP claims, persisted blockers, and reporting multiple pull requests through verification using mock GitHub and ACP fixtures (no real GitHub pull requests are created).

To test against a real coding agent, set `CHOPIN_TEST_ACP_COMMAND` to a JSON array with your agent's ACP command and run `bun test apps/connector/src/acp.test.ts`. That check verifies the agent calls the authenticated `read_implementation` tool provided over ACP rather than replying with plain text. Live checks use your local model credentials and quota, but they do not modify code or open pull requests.
