---
name: implementing-chopin-plans
description: >
  Implement an approved Chopin task graph from a local coding-agent workspace using Chopin's MCP
  implementation lifecycle tools (`read_implementation`, `start_implementation`, `start_task`,
  `block_task`, `report_pr`, `complete_task`, `report_verification`, `request_revision`). Use this
  skill whenever the user asks to build, execute, resume, or verify an approved Chopin plan or task
  graph by document URL or UUID, or when reporting task PRs, blockers, no-change tasks, or
  graph-wide verification evidence back to Chopin.
---

# Implement a Chopin plan

Use this guide as a coding agent implementing an approved Chopin task graph in a local checkout.
If Chopin started the build for you, follow the build prompt and the tools scoped to that run. The
connector has already claimed its graph. For either path, follow the connected server's Model
Context Protocol (MCP) initialization instructions and tool schemas.

## Verify the checkout and claim the graph

1. Initialize a Chopin MCP session. If your client manages the HTTP transport for you, let it keep
   the `Mcp-Session-Id` returned by initialization. A claim or lifecycle write without a registered
   session can return `session-required`.
2. Pass the canonical document URL or UUID as `id` to `read_implementation`. Read the current
   graph rather than relying on a copy of the document.
3. Inspect `document.id`, the approved graph's revisions, tasks, acceptance criteria, dependencies,
   and current lifecycle state.
4. Verify that the working tree is clean, its `origin` remote points to `repository.name`
   (the GitHub owner and repository), and it's on `repository.baseBranch` at
   `repository.baseCommit`. If any check fails, report the mismatch and stop before claiming.
5. Claim the graph with `start_implementation`. Pass `document.id` as `id`. Pass
   `graph.planRevision`, `graph.number`, and `graph.revision` as `planRevision`, `graphVersion`,
   and `graphRevision`, respectively. Pass the verified checkout as `repository`, `branch`, and
   `commit`. After the claim succeeds, use the returned `run.id` as `runId` in lifecycle calls.

Note on identifiers: `read_implementation` accepts either a canonical URL or a UUID, whereas
`start_implementation` and every later lifecycle tool require the UUID returned as `document.id`.

## Run ready tasks

Call `read_implementation` before each lifecycle transition to check the latest state. Use a fresh
`idempotencyKey` for each lifecycle action. If you don't know whether an action succeeded, retry
with the same key and identical arguments.

Follow these rules while running tasks:

- **Respect dependency order.** Only work on tasks whose `dependsOn` tasks are already complete.
  Call `start_task` before working on a task. If you delegate independent tasks, keep responsibility
  for MCP reporting, code review, verification, and opening pull requests (PRs).
- **Handle open decisions without blocking.** If `read_implementation` returns
  `unapprovedDecisions`, those decisions are still open. Don't wait for answers, block tasks on
  them, or try to answer or close them. Proceed using your best judgment, append the returned
  `pullRequestSection` verbatim to the end of each PR body, and add a short note after each item
  stating what you assumed.
- **Stay strictly in scope.** Make only the changes required by the active task. Don't edit the
  Chopin plan or graph directly. Use your runtime's delegation tools rather than launching a
  separate top-level coding-agent session.
- **Stop immediately when the lifecycle requires it.** If Chopin transitions to a blocker or asks
  to release the graph, halt code changes, explain what needs to change, and wait for the next
  valid state.
- **Review before reporting.** Run an independent review pass on each task's diff before opening or
  updating its PR—prefer a fresh reviewer subagent when available, or review with fresh eyes after
  stepping back. Fix in-scope findings and run targeted tests.
- **Keep a 1:1 PR mapping.** Open exactly one pull request per code-changing task, and update that
  same PR if verification returns the task to work. Call `report_pr` before `complete_task`.
  For a task that needs no code change, don't open an empty PR. Call `complete_task` with `summary`
  and `noChange` containing `reason` and `evidence`.

## Request a revision

While an implementation run is active, Chopin locks the document and refuses `update_document` with
`document-locked`. That lock prevents silent drift between the plan and in-flight code. Blocking a
single task with `block_task` keeps the run active and doesn't release the lock.

When scope, acceptance criteria, or task dependencies genuinely need to change:

1. Stop making code edits.
2. Call `request_revision` per the MCP contract to end the active run and release the graph lock.
3. Hand the requested plan changes back to the document authoring workflow (`creating-chopin-plans`
   or a collaborator in Chopin), which reads the latest source and revision, preserves server-owned
   projections, and updates the document without recreating it. Never silently switch from
   implementing to rewriting the plan yourself.
4. Resume locally when `read_implementation` exposes the revised approved graph and a fresh
   `start_implementation` claim succeeds. Chopin has no approval-only step. **Build plan** and
   `build_plan` approve the graph and start or queue a hosted build. If a hosted run holds the
   claim, don't start a competing local run.

## Verify the whole graph

After every task is complete, verify the whole graph independently of the per-task checks:

- Run the relevant build, type check, lint, and test commands across the combined changes.
- Record concrete evidence for every task: exact commands run, observed outcomes, and any
  limitations or skipped environments.
- Submit the evidence with `report_verification`. Only an accepted passing result finishes the
  implementation cleanly; if verification returns named tasks to work, address the feedback on
  those tasks' existing PRs and re-verify.

## Common stops

Use the following table to check what to do when a prerequisite isn't met:

| Situation                                      | Action                                                                             |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| Live MCP instructions conflict with skill      | Follow live MCP instructions.                                                      |
| Local checkout repo or base ref mismatches     | Stop before claiming or modifying code; report the mismatch.                       |
| A task's dependency isn't complete             | Leave the task waiting until its dependencies finish.                              |
| Open decisions appear in `read_implementation` | Proceed with best judgment; append `pullRequestSection` + assumptions to every PR. |
| Scope, criteria, or dependencies must move     | Stop code work, call `request_revision`, and hand back to document authoring.      |
| Task needs no code change                      | Complete with `noChange` (reason + checked evidence); don't open an empty PR.      |
| Verification evidence is incomplete            | Don't report a passing result; run missing checks or report concrete blockers.     |

Keep this provider-neutral skill directory intact when installing it in your local runtime's shared
skills path. Use the [starter prompt](prompt.md) after Chopin exposes an approved graph through
`read_implementation`.
