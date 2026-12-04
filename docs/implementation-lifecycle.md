# Building from a plan

Chopin turns an approved technical document into a tracked implementation build on the hosted runner pool (or via an external coding agent over `/mcp`).

## Actors

- **Planner:** Reads the document and drafts or updates the task dependency graph (`read_implementation_graph`, `edit_implementation_graph`).
- **Writer (or write-authorized MCP caller):** Clicking **Build plan** (or calling MCP `build_plan` / `orchestrate build`) approves the task graph and queues the build on the hosted runner pool.
- **Pool runner (`chopin` CLI):** Clones the exact base commit inside an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md), runs the coding agent over ACP, claims the task graph, and exposes run-scoped MCP tools pinned to that document and run.
- **External coding agent (`/mcp`):** Any write-authorized agent can also read an approved task graph over `/mcp` and drive the lifecycle directly.

See the [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md) for coding-agent instructions.

## Drafting tasks and starting a build

Clicking **Build plan** in a top-level document's header drafts tasks whenever no tasks exist for the current revision (or the last build returned for changes), then queues the build automatically. Opening the **Build** tab alone never drafts or starts a build. Child documents do not support builds.

- **What blocks Build plan:** Empty document, unresolved accepted comments, unfinished required investigations, or a plan marked **Draft** ([Draft or ready to build](#draft-or-ready-to-build)). Clicking a blocked button jumps to the blocker.
- **What does not block Build plan:** Open or reopened Decisions never block a build ([Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status badge:** Shows **Breaking into tasks…**, **Building 3 of 8**, **Built**, **N changes to build**, **Building changes…**, or **Build stopped** / **Build failed** with **Retry**.
- **Incremental rebuilds:** After a build completes, later document edits show **N changes to build**. Clicking **Build** queues a rebuild onto existing PRs without re-drafting tasks.
- **Deduplication:** Concurrent **Build plan** clicks start one drafting turn or return the active build rather than duplicating it.

### Running builds on the pool

1. Resolve accepted comments and finish any required investigations.
2. Click **Build plan** (or call `build_plan`). Chopin drafts tasks if needed and queues the build on the hosted runner pool (see [Hosted runner pool](chopin-cli.md#the-pool)).
3. The build clones from GitHub—the plan's recorded commit (`record_plan_source`), or else the default branch head. If the recorded commit is missing on GitHub, Chopin refuses with `"Push it, or rebuild the plan."`
4. A document's builds run on its leased pool runner within that VM's capacity. Extra builds wait in line (`"Starts when a machine has room (N ahead)"`; `queued` with `position` and `machine: "Chopin pool"` from MCP) and start in turn by person.
5. Inside the sandbox, the coding agent receives a run-scoped MCP server exposing only `read_implementation` and the task lifecycle tools (`start_implementation`, `start_task`, `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`). It implements ready tasks, opens reviewable PRs crediting the starter, and submits whole-graph verification.

The starter can click **Stop build** at any time (including while queued). `#task-<id>` links open the **Build** tab with that task expanded.

### How builds end and recover

When a claimed build ends, Chopin releases the graph lock and unlocks the document:

| Outcome                  | Meaning                                                                                       |
| ------------------------ | --------------------------------------------------------------------------------------------- |
| **Built**                | All tasks completed and whole-graph verification passed.                                      |
| **Stopped by @login**    | Stopped manually; existing commits and PRs stay intact.                                       |
| **Blocked**              | Agent recorded a task blocker and ended its turn.                                             |
| **Build failed**         | Run errored or its pool VM stayed unreachable past `CHOPIN_BUILD_RESUME_MS` (default 10 min). |
| **Returned for changes** | Agent called `request_revision` so the plan can be revised.                                   |

- **No fixed time limit:** Builds run until finished, stopped, failed, or unreachable past `CHOPIN_BUILD_RESUME_MS` (10 min). Pool runners renew GitHub App tokens, MCP tokens, and AI launches automatically, surviving brief server restarts (`503` triggers retries).
- **Failure handoff to the Planner:** When a build ends blocked, failed, unfinished, or returned for changes (or a rebuild fails), Chopin posts a one-line summary in Chat and asks the document's Planner once (`build-handoff:<build id>`) to explain why and recommend next steps without starting a new build. Manual stops and successes trigger no handoff.
- **Current limits:** ACP-compatible agents only; agent schedules ready tasks from the graph; reported PRs always wait for human review; mid-build blockers do not auto-resume.

## Draft or ready to build

A document's plan can be marked **draft** or **ready** to build (unmarked plans build normally):

- **Who marks it:** The Planner (`set_plan_state`), any repository writer (**Mark ready…** / **Convert to draft…** in the Build view), or `/mcp` (`set_plan_state`).
- **Revision-scoped:** A `ready` mark applies only to its exact document revision; any subsequent edit turns it back to `draft` until marked ready again.
- **Build gate:** Draft plans refuse all builds under the document lock (`not-ready` with `blockers`). Converting to `draft` while a build is queued, starting, or running is refused with `building`.
- **Member draft hold:** After a person clicks **Convert to draft**, neither the Planner nor an agent MCP token can mark it `ready` (`member-draft`) until a person marks it ready or asks the Planner to in Chat/Decisions.
- **Auto re-check after human edits:** 30 seconds after a person edits a ready plan, Chopin asks the Planner once (at most once per revision and every 5 minutes) to review and re-mark ready or revise.

## Which model a build runs

Every build reads the document's Chat model and reasoning-level choice when claimed (`modelChoice`, `{}` if unset; see [Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level)). Before prompting, the connector applies `model` and `thought_level` via ACP `session/set_config_option` (`apps/connector/src/build-model.ts`), falling back to the agent's default if the starter's AI accounts do not offer that model (never carrying an incompatible thinking level to the fallback model).

## Open decisions never block a build

Unanswered or reopened Decisions never prevent **Build plan**, **Build**, or **Retry**. Instead, `read_implementation` and `read_rebuild` include `unapprovedDecisions` with every open question, options, instructions never to close them, and an **Assumed, not yet approved** Markdown section for pull request bodies.

## Task graphs and MCP lifecycle tools

Each task graph stores ordered tasks, dependencies, acceptance criteria, and three counters: `planRevision`, `graphVersion`, and `graphRevision`. States move `draft` → `approved` → `locked` (claimed atomically by `start_implementation`). Passing `report_verification` completes the graph permanently; stopping, failing, or `request_revision` returns it to `approved` and unlocks the document.

| Tool                          | What it does                                                                                                                             |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `build_plan`                  | Start, draft-then-start, retry, or rebuild on the runner pool ([details](local-agent-mcp.md#starting-builds-with-build_plan)).           |
| `read_implementation`         | Read approved task graph, plan text, and repository metadata.                                                                            |
| `start_implementation`        | Lock that exact graph version with repository, branch, and commit; returns `runId`.                                                      |
| `start_task` / `block_task`   | Start a dependency-ready task or record a blocker without unlocking the graph.                                                           |
| `report_pr` / `complete_task` | Link a PR to a task and complete it (or pass `noChange: { reason, evidence }` when no code edit is needed; mutually exclusive with PRs). |
| `report_verification`         | Submit whole-graph verification evidence; failures reopen named tasks.                                                                   |
| `request_revision`            | Unlock the document so the plan can be revised.                                                                                          |

Every call after `start_implementation` requires a unique `idempotencyKey` and the permanent document UUID. Queuing or starting a build locks the document against planning edits, Planner writes, and Decision changes until the build ends. External `/mcp` callers authenticate with a GitHub bearer token (read to inspect, write to claim or report).

## When a model provider asks to wait

Unattended builds and investigations on Chopin's AI accounts wait out provider `Retry-After` pauses for up to 10 minutes (`httpIdleTimeoutMs`). Longer waits or other provider errors end the run with a classified reason (rate limit, quota, auth refused, unavailable, too large, output limit, model refusal, or other failure), HTTP status, provider/model, and `retryAt`—never raw upstream text. Chopin disables **Retry** and **Build plan** until `retryAt` (shown on each reader's clock) and passes `retryAt` to the Planner handoff.

## Verification

```sh
bun run e2e e2e/implementation-launcher.e2e.ts e2e/connector.e2e.ts
```
