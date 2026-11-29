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

# Implementing Chopin plans

Execute an approved Chopin implementation graph cleanly in a local checkout while keeping Chopin's
durable lifecycle state in sync. Chopin's live MCP initialization instructions and tool schemas are
authoritative—if anything here differs from what the connected server returns, follow the server.

## 1. Verify the checkout and claim the graph

1. Call `read_implementation` with the canonical Chopin document URL (or UUID). Always read fresh
   state from Chopin instead of relying on a copied plan or remembered tool calls.
2. Inspect the returned document UUID (`document.id`), task graph, acceptance criteria, task
   dependencies, repository metadata (`name`, `baseBranch`, `baseCommit`), revisions, and current
   lifecycle state.
3. Verify the local checkout matches the graph's repository identity, base branch, remotes, base
   commit, and clean working tree before claiming or editing anything. Claiming against the wrong
   repo or commit causes every downstream PR and verification check to target the wrong base. If
   anything mismatches, surface the exact difference and stop.
4. Claim the graph by calling `start_implementation` with the returned document UUID, current plan
   and graph revisions, and local checkout context. Only start editing code after the claim
   succeeds, and keep the returned `runId` for all subsequent lifecycle calls.

Note on identifiers: `read_implementation` accepts either a canonical URL or a UUID, whereas
`start_implementation` and every later lifecycle tool require the UUID returned as `document.id`.

## 2. Execute ready tasks

Re-read `read_implementation` before each lifecycle transition so you act on the server's latest
state.

- **Respect dependency order.** Only work on tasks whose `dependsOn` tasks are already complete. If
  your runtime supports subagents, you may delegate independent ready root tasks, while keeping the
  owning agent responsible for MCP reporting, code review, verification evidence, and PR creation.
- **Handle open decisions without blocking.** If `read_implementation` returns
  `unapprovedDecisions`, those decisions are still open. Do not wait for answers, block tasks on
  them, or try to answer or close them. Proceed using your best judgment, append the returned
  `pullRequestSection` verbatim to the end of each PR body, and add a short note after each item
  stating what you assumed.
- **Stay strictly in scope.** Make only the changes required by the active task. Do not edit the
  Chopin plan or graph directly, and do not launch a nested top-level coding-agent CLI session.
- **Stop immediately when the lifecycle requires it.** If Chopin transitions to a blocker or asks
  to release the graph, halt code changes, explain what needs to change, and wait for the next
  valid state.
- **Review before reporting.** Run an independent review pass on each task's diff before opening or
  updating its PR—prefer a fresh reviewer subagent when available, or review with fresh eyes after
  stepping back. Fix in-scope findings and run targeted tests.
- **Keep a 1:1 PR mapping.** Open exactly one pull request per code-changing task, and update that
  same PR if verification later returns the task to work. If a task requires no code changes, do not
  open an empty PR—complete it with `noChange`, stating both the reason and the concrete evidence
  you checked.

## 3. When the plan or graph must change

While an implementation run is active, Chopin locks the document and refuses `update_document` with
`document-locked`. That lock prevents silent drift between the plan and in-flight code. Blocking a
single task with `block_task` keeps the run active and does not release the lock.

When scope, acceptance criteria, or task dependencies genuinely need to change:

1. Stop making code edits.
2. Call `request_revision` per the MCP contract to end the active run and release the graph lock.
3. Hand the requested plan changes back to the document authoring workflow (`creating-chopin-plans`
   or a collaborator in Chopin), which reads the latest source and revision, preserves server-owned
   projections, and updates the document without recreating it. Never silently switch from
   implementing to rewriting the plan yourself.
4. Resume implementation only after the revised graph is approved (via **Build plan** in Chopin or
   MCP `build_plan`), `read_implementation` exposes the new approved graph, and a fresh
   `start_implementation` claim succeeds against its current revisions and checkout context.

## 4. Verify the whole graph

Once every task is marked complete, run an independent whole-graph verification pass rather than
relying only on per-task checks:

- Execute all relevant build, typecheck, lint, and test commands across the combined changes.
- Record concrete evidence for every task: exact commands run, observed outcomes, and any
  limitations or skipped environments.
- Submit the evidence with `report_verification`. Only an accepted passing result finishes the
  implementation cleanly; if verification returns named tasks to work, address the feedback on
  those tasks' existing PRs and re-verify.

## Quick boundary reference

| Situation                                      | Action                                                                             |
| ---------------------------------------------- | ---------------------------------------------------------------------------------- |
| Live MCP instructions conflict with skill      | Follow live MCP instructions.                                                      |
| Local checkout repo or base ref mismatches     | Stop before claiming or modifying code; report the mismatch.                       |
| A task's dependency is not complete            | Leave the task waiting until its dependencies finish.                              |
| Open decisions appear in `read_implementation` | Proceed with best judgment; append `pullRequestSection` + assumptions to every PR. |
| Scope, criteria, or dependencies must move     | Stop code work, call `request_revision`, and hand back to document authoring.      |
| Task needs no code change                      | Complete with `noChange` (reason + checked evidence); do not open an empty PR.     |
| Verification evidence is incomplete            | Do not report a passing result; run missing checks or report concrete blockers.    |

Keep this provider-neutral skill directory intact when installing it in your local runtime's shared
skills path. Use [prompt.md](prompt.md) as a starter once Chopin exposes an approved graph through
`read_implementation`.
