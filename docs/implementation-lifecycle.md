# Experimental implementation lifecycle

Chopin lets teams turn a technical plan into tracked implementation work on a coding agent. It turns the plan into a versioned list of tasks with dependencies (an implementation graph), lets a person approve and start the build on a paired machine (or lets an external coding agent claim it over `/mcp`), tracks task progress and pull requests, and verifies every task before marking the build complete. See [Local implementation builds](local-launcher.md) for how builds run on a connected machine.

## Actors

- **Planner.** Reads the latest document and drafts or updates the task list with `read_implementation_graph` and `edit_implementation_graph`.
- **A person (or write-authorized MCP caller).** Clicking **Build plan** in the document header (or calling MCP `build_plan` / `orchestrate build`) approves the drafted tasks and queues the build on the machine selected for the document (your own machine or a teammate's shared machine).
- **Connected machine (`chopin` CLI).** Checks out the exact base commit in an isolated microVM workspace, launches the coding agent over ACP, claims the approved task graph, and provides run-scoped MCP tools pinned to that document and run.
- **External coding agent (`/mcp`).** Any write-authorized coding agent can also connect directly to `/mcp`, read an approved task graph, and run through the task lifecycle on its own.

The [implementing-chopin-plans skill](../skills/implementing-chopin-plans/SKILL.md) provides coding-agent instructions for this workflow. The MCP server's own tool descriptions remain authoritative.

## Drafting tasks from Build plan

Clicking **Build plan** in the document header drafts tasks whenever the document has no tasks for its current revision or its previous build was returned for changes. Opening the **Build** tab on its own never drafts or starts a build.

- **What blocks Build plan.** The button stays disabled (with a tooltip explaining why) while the document is empty, has accepted comments that have not yet been incorporated into the prose, has unfinished required investigations, or its plan is a draft (see [Draft or ready to build](#draft-or-ready-to-build)). Clicking a blocked Build jumps to the blocking investigation card.
- **What does not block Build plan.** Unanswered or reopened Decisions never block a build (see [Open decisions never block a build](#open-decisions-never-block-a-build)).
- **Status display.** Once clicked, the header button becomes a live status badge: **Breaking into tasks…**, **Building 3 of 8**, **Built**, **N changes to build**, **Building changes…**, or **Build stopped** / **Build failed** with **Retry**.
- **Incremental rebuilds.** After a build completes, Chopin records the built document text. Subsequent edits show as **N changes to build**, and clicking **Build** queues a rebuild onto the existing pull requests without requiring a separate task review. Under `LIVE_BUILD=on`, rebuilds start automatically once edits settle.
- **Deduplication.** Only one task-drafting turn runs per document at a time. If two people click **Build plan** together, Chopin starts a single drafting turn and posts one quiet system notice in Chat naming who started it. Task drafting is not available on child documents.

## Draft or ready to build

A document's plan can be a **draft** or **ready to build**, as a pull request is a draft or ready for review. A plan nobody ever marked has neither state and builds as it always did.

- **Who marks it.** The Planner marks the plan with its `set_plan_state` tool by its own judgment: a draft while it is still writing what a build needs (with why, such as _Writing the formal files_), ready once everything is in the plan and its files are published. Open decisions never keep a plan a draft. A member who can push marks it too, with **Mark ready** or **Convert to draft** in the Build view (or `set_plan_state` over `/mcp` with their own token); there is no separate "Build anyway", since marking it ready is the override. A member's mark is recorded with who, when and the revision, and posted in Chat.
- **Ready belongs to its revision.** A plan is ready only while its latest mark is ready and was made on the document's current revision. Any later edit makes it a draft again, shown as _changed since it was marked ready at revision N_, until someone marks the new revision ready.
- **What it blocks.** While the plan is a draft, every way a build starts refuses it with the reason: the Build button (disabled, with the reason and **Mark ready** beside it), the one-click Build that drafts tasks first, MCP `build_plan` and `orchestrate build` (`not-ready`, with `blockers`), and automatic rebuilds of a living document. The check runs under the document's lock in the same step that commits the build, so a plan converted to a draft while a build was being pressed never builds. A one-click Build whose plan became a draft while its tasks were drafted says why in Chat (_Build didn't start: …_). The blockers read _The plan is a draft: \<reason\>_ and _The plan changed after it was marked ready at revision N; it is a draft until the Planner checks revision M._ Drafting tasks is never blocked by the plan state.
- **Order of marks.** A mark for an older revision than the one held counts for nothing, so a late call from an earlier Planner turn never undoes a newer mark; at the same revision the later one Chopin receives wins. Every call names itself with an `idempotencyKey` (agents must; the Build view sends one per press and keeps it on that press's retries, and the server makes one for a member's call without it), and Chopin keeps the last 256 keys it applied with the document, so a retried call changes nothing however many marks came since. Each mark has a `seq`; an agent marking a plan ready passes `basedOn`, the `seq` of the plan state it read, and is refused with `conflict` and the mark now held if someone marked the plan since, so a ready decided before a member's **Convert to draft** never undoes it.
- **A running build holds a draft.** While a build of the plan, a first build or a rebuild, is queued, starting or running, a mark that would make the plan a draft is refused with `building`, for a member's **Convert to draft**, the Planner's own tool and `set_plan_state` over `/mcp` alike, and the plan stays as it is. The check is made under the document's lock, the one builds are queued, picked up and ended under, so a draft and a build commit one at a time: a build pressed after a draft refuses the draft plan, and a draft asked for after a build was queued is refused until that build ends. A key already applied still answers as it did, a refused draft's key is not kept (the same call goes through once the build ends), and **Mark ready** is never held by a build.
- **A member's draft holds.** A member's **Convert to draft** stands until a member marks the plan ready, or asks the Planner to: the Planner's ready is refused with `member-draft` (and the member's mark) unless it comes, through its own tool, from a turn a member asked for after that draft: a Chat message sent, or a Decision answer saved, at or after it. A turn that was already running when the member converted the plan doesn't count, and over `/mcp` an agent's ready never lifts a hold. A Planner's own draft keeps the hold; a member's **Mark ready** is never held. The plan state names the member as `heldBy`.
- **After an edit.** When a person's edit makes a ready plan a draft again, Chopin asks the document's Planner once, after the edits stop for 30 seconds and never while it is working, to check the new revision: mark it ready again if the change leaves what the code must do as it was, or say what must change and revise the plan. It asks at most once per revision and at most once every five minutes per document; edits Chopin's own agents write ask nothing. The Build view shows the plan as being checked meanwhile.
- **In the web app.** Beside Build plan in the document header, a **Draft** badge (its tooltip the reason) and **Mark ready…** while the plan is a draft, or a **Ready** badge until the first build. Once the plan was ever marked, the Build tab opens before a first build, and its top card shows **Draft** or **Ready**, the reason, who marked it at which revision and when, **Checking the changes** while the Planner checks a changed plan, and **Mark ready…** or **Convert to draft…** for a member who can edit. While a build runs, **Convert to draft…** stays in place but greyed out, its tooltip saying why and what to do (_A build is running. Stop it first to convert the plan to a draft._ for whoever started it and can stop it, _A build is running. Convert the plan to a draft once it ends._ for everyone else; a phone says it above the tab bar when it is tapped), and it comes back when the build ends. Each asks first: Mark ready quotes why the plan is a draft and says Chat records it. A one-click Build refused because the plan became a draft meanwhile shows Build plan held by that reason, never a stopped build, and Build plan can be pressed again once someone marks the plan ready. Phones show the card in Build only.
- **Where it shows.** The Build snapshot carries `planState` (`state`, `reason`, `revision`, `by`, `at`, `seq`, and `changedSince` / `checking` once it changed since ready). The Planner reads it in `read_plan` and `read_implementation_graph` (`plan_state`, with `ready` and `changed_since_ready`), MCP callers in `read_document` (`planState`), and `orchestrate list` gives each created document's `planState`; the index table gets a Plan column once any of them was marked.

## Builds on a busy machine

A machine runs several builds at once, as many as its owner set under **Builds at once** on the machine's page (Auto fits as many as its memory and CPU limits hold side by side). A build pressed while every slot is taken is never refused: it waits in line on that machine, earliest asked for first, and starts by itself as soon as one finishes. The Build tab says how many wait ahead of it, and MCP `build_plan` and `orchestrate build` answer `queued` with its `position` in line and the `machine`. Building many documents at once (for example every document an umbrella document created) therefore needs no retries: each one starts as a slot frees.

- **The line belongs to the machine.** A connector that drops and registers again keeps every build's place: builds that waited on its earlier connection move to the new one in the order they were asked for. A build still waiting when its machine stays away as long as a running build may (`CHOPIN_BUILD_RESUME_MS`, ten minutes by default) ends as disconnected; one whose machine is disconnected from Chopin (its owner disconnects it, or `chopin unpair`) ends at once. After Chopin restarts, it looks up every document whose build is still going, once it is serving, and starts no build until it has them back (at most a minute): running builds keep their slots, and waiting ones join the line by when they were asked for, ahead of anything asked for since, even in the same millisecond. A running build the lookup missed takes its slot back on its first renewal, which can leave the machine holding one build more than it runs at once until one ends. A pressed rebuild that lands while its machine is being disconnected is ended by the sweep once that machine's window passes, rather than at once.
- **Prototypes and investigations run alone.** A machine runs a prototype or investigation only while no build holds one of its slots, and starts no build while one runs; each waits for the other instead of being refused.
- **Connectors from before.** A connector that does not report how many builds it runs at once runs one at a time, and the rest wait in line on its machine the same way.
- **Fewer at once.** Lowering **Builds at once** never stops a build already running: the builds not started yet that no longer fit go back to the head of the line, in order, and start as running ones finish.
- **On the wire.** A connector reports how many builds it runs at once in `chopin-connector-builds` on every request (see [Machine resources](self-hosting.md#machine-resources)). `wait_for_work` offers a build only once it holds a slot, as `{ id, kind: "implementation", documentId }`, and a connector that runs several builds names that `documentId` when it calls `claim_implementation_build`. A claim of a build waiting for a slot, or past the machine's builds at once, is refused `workspace-busy`; a claim of a build whose document was archived since it was offered, or whose machine's owner can no longer push to its repository, ends that build, frees its slot and is refused `invalid-state`, as is any other claim refused for the work it names (gone or moved), which a connector skips without stopping. A claim that comes again, from any connection of the same machine, for a build it already claimed answers the same claim, so a connector whose answer was lost can ask again. When a build ends, the next one in line takes its slot at once and the machine's poll is woken. `LIVE_BUILD` is not needed for any of this; it only starts rebuilds by itself.

## How long a build runs

A build or rebuild has no time limit, since nobody can tell beforehand how long its proofs take. Its agent works until it ends its turn, a person stops it (Stop in Chopin, or Ctrl-C at the machine's terminal), it fails, or its machine can't reach Chopin for longer than a run may (`CHOPIN_BUILD_RESUME_MS`, ten minutes by default). The connector renews every credential the build holds before it expires for as long as it lasts (see [Which GitHub account pushes](chopin-cli.md#which-github-account-pushes)).

- **A blip doesn't end a build.** Its heartbeat sets it to expire a minute on, and it gets that window past it, whatever else its connection says: after a blip, the machine's first request may come before the heartbeat that renews the build. Its connector, registered again, takes the build over on its new connection with its next heartbeat or report. So a build ends only once no heartbeat came for that minute and the whole window (about 11 minutes by default): as stopped responding when its machine is still heard from, and as disconnected when it never came back. A machine disconnected from Chopin (by its owner, `chopin unpair`, its owner losing access, or its authorization ending) ends every build of it at once, running or waiting, whatever its connection was doing.
- **A restart doesn't either.** While Chopin starts, a run asking for its GitHub token, its token for Chopin's tools or its AI launch is answered 503 `unavailable`, never that its build is gone, so it asks again.

## Which model a build runs

A build or rebuild runs the model and thinking level chosen in its document's Chat, the ones its Planner runs ([Choosing the model and reasoning level](hosted-agent.md#choosing-the-model-and-reasoning-level)). Each build reads its own document's choice as its machine claims it, so a choice made after Build was pressed counts, and builds started together for several documents (Build plan, MCP `build_plan`, `orchestrate` `build`) each run their own document's. The answer to `claim_implementation_build` carries it as `modelChoice` (`{ model?, thinkingLevel? }`, `{}` where nobody chose). Nothing chooses a model for one build alone; a person changes the document's choice in Chat before pressing Build.

The connector checks the choice against what its agent's ACP session offers (`configOptions`, the `model` and `thought_level` categories), which for an agent on Chopin's AI accounts are the models of the run's accounts, and sets it with `session/set_config_option` before the prompt (`apps/connector/src/build-model.ts`):

- The chosen model runs where the session offers it, else the agent's default: one the run's AI accounts don't offer, or one the agent refuses to switch to. An agent that exits, or a run stopped, while it switches ends the build's start as at any other request: nothing is said of its model and Chopin never hears the build running.
- The chosen thinking level runs where the model that runs offers it, else that model's own. A level chosen alone runs on the agent's default model; one chosen for a model the build can't run is not carried to the default.
- The machine's terminal, and so the connector's log, says which applies: for example _The build runs github-copilot/claude-opus-5.5 at thinking level medium, as chosen in its document's Chat._, _…, its agent's default: its document has no model choice._, or, from a Chopin that sends no `modelChoice`, _…, its agent's default: Chopin didn't send a model choice._ Each name in it, and the agent's words, is shown on one line without terminal escapes or control characters, at most 200 characters, with the run's secrets masked, as in its other lines, before it is cut short, so a cut never shows part of one.

The agent's default is still what an agent given `--model` after `--` runs for a document with no choice, or a choice it can't run.

## Open decisions never block a build

An open or reopened Decision never prevents **Build plan**, **Build**, or **Retry**. Chopin does not answer or close open Decisions for you; instead, it passes them to the coding agent so the agent uses its best judgment and keeps every assumption visible:

- Both `read_implementation` and `read_rebuild` include an `unapprovedDecisions` list with every unanswered question, its options, instructions never to close them, and a ready-made **Assumed, not yet approved** Markdown section.
- Chopin instructs the coding agent to paste that section at the end of every pull request description (and updated rebuild pull request) with a brief note explaining what it assumed. Because the agent writes the pull request body, verify it during review.
- When drafting tasks, the Planner also notes relevant assumptions in affected task goals.

Open Decisions remain answerable once the build finishes or unlocks the document. Accepted comments awaiting prose updates, required investigations, stale plan revisions, a plan marked a draft, and active builds still block starting a new build.

## Graph states and counters

Each task graph version stores ordered tasks, dependencies, acceptance criteria, and three version numbers used to prevent stale claims:

- `planRevision`: the exact document revision the tasks describe.
- `graphVersion`: increments whenever a new graph is created after a previous one left `draft`.
- `graphRevision`: increments on every edit to a `draft` graph.

Lifecycle states:

1. A newly drafted graph starts in **`draft`**.
2. Approving a graph verifies it matches the current `planRevision` and moves it to **`approved`** (marking any earlier approved version as **`superseded`**).
3. Claiming a graph checks all three version numbers atomically and moves it to **`locked`**.
4. When a run ends (whether it passes, is stopped, fails, or requests revision), the graph returns to **`approved`**. A graph that passed verification stays permanently ineligible for re-claiming. A revision-requested graph can be replaced by a new draft; the old version stays active until the replacement is approved.

Archiving or restoring a document does not change any document or graph version counter.

## Intended workflow

1. Write the plan and resolve accepted comments (open Decisions may remain and will be documented as assumptions).
2. The Planner reads the latest document and drafts the task dependency graph.
3. A person reviews and approves the graph (or clicks **Build plan** to draft and approve in one flow).
4. The coding agent calls `read_implementation` with the document URL or UUID from its repository checkout.
5. The agent verifies that its checkout matches the repository, branch, and commit returned by Chopin.
6. The agent calls `start_implementation` with the document UUID and version counters, locking the graph and receiving a unique `runId`.
7. The agent implements tasks whose dependencies are complete, reporting progress along the way.
8. Each task finishes with either a reported pull request and summary, or a **No change needed** completion with reason and evidence.
9. Once every task is complete, the agent submits whole-graph verification evidence with `report_verification`.
10. Passing verification completes the run and unlocks the document. Failing verification returns specific tasks to work. If the plan itself needs changes, `request_revision` ends the run and unlocks the document for editing.

When a build on a connected machine stops or fails after claiming the graph, Chopin automatically records a revision request with the failure reason and unlocks the document so it never stays stuck read-only. Re-running **Build plan** starts a fresh attempt rather than replaying an interrupted session.

## A build that stops before it finishes

Chat gets a line for every build that ends (`apps/server/src/tasks/build-notices.ts`), cut to 200 characters. A build that stopped before it finished also goes to the document's Planner (`apps/server/src/tasks/build-handoff.ts`), so the people there aren't left with that line and nothing else. That is a first build that ended in one of these ways, or a rebuild that failed:

- ended **blocked**: its agent blocked a task;
- **failed**: with an error, including one that never started;
- stopped **unfinished**: its agent ended its turn with tasks left and said nothing about them ("Build stopped before it finished.");
- was **returned for changes**: its agent called `request_revision` with a reason.

How the Planner hears it:

- The Planner gets one turn nobody typed, shown in Chat as "Looking into why the build was blocked", "… failed", "… stopped before it finished" or "… was returned for changes". Its instruction carries what happened in full: the blocked task's title and reason, the error, the titles of the tasks left, or the reason it was returned, with the pull requests the build opened first. It asks the Planner to tell the people what stopped the build and what it means for the document, to change the document if the build needs that (asking a Decision only where a person has to choose), and to say what comes next, without starting a build unless a person asks for one.
- It starts once per build end: its Chat notice has the stable id `build-handoff:<build id>`, so a repeat or a restart starts nothing again, and a build end seen only when a document is opened later starts nothing.
- It starts as other server-authored turns do: under the document's existing Planner owner only, never claiming one. Under `HARNESS=remote` a machine is asked to start the Planner and the turn waits a bounded time for it to attach. While the Planner runs another turn it waits in line. It is dropped, leaving only the Chat line, when nothing can take it (no agent, no owner, no Planner attached in time, an archived document, a process shutting down) or once a newer build has started.
- A build a person stopped, in Chopin or with Ctrl-C at the machine's terminal, and a build that finished, hand nothing over.

## MCP lifecycle tools

| Tool                   | What it does                                                                                   |
| ---------------------- | ---------------------------------------------------------------------------------------------- |
| `build_plan`           | Start (or draft-then-start, retry, or rebuild) a document's build on a paired machine.         |
| `read_implementation`  | Read the approved task graph, plan text, and repository info by UUID or document URL.          |
| `start_implementation` | Lock that exact graph version and start a run with the agent's repository, branch, and commit. |
| `start_task`           | Mark a dependency-ready task as in progress.                                                   |
| `block_task`           | Record a blocker on a task without unlocking the graph (also starts a queued task implicitly). |
| `report_pr`            | Link an open, merged, or closed pull request to a task.                                        |
| `complete_task`        | Mark a task complete after linking a pull request, or declare `noChange` if none is needed.    |
| `report_verification`  | Submit whole-graph verification evidence; failures return named tasks to work.                 |
| `request_revision`     | End the run and unlock the document when scope, criteria, or dependencies must change.         |

`build_plan` uses the exact same build-start rules as the browser's **Build plan** button and `orchestrate build`. Open Decisions do not block by default; pass `requireSettledDecisions: true` to require all Decisions to be settled first. When `draftIfNeeded` is `true` (the default) and tasks are missing or stale, Chopin drafts tasks with the Planner and automatically queues the build as soon as the graph saves. See [Starting builds with `build_plan`](local-agent-mcp.md#starting-builds-with-build_plan).

Every call after `start_implementation` requires a unique `idempotencyKey` so retries never duplicate transitions. Calling `block_task` on a queued task skips dependency checks so blockers discovered early are never lost. Calling `complete_task` on an already-complete task returns `already-complete`.

### Tasks that need no change

When a task requires no code change (for example, a verification task whose criteria are already met), complete it without a pull request using `noChange`:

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

- Both `reason` (up to 1,000 characters) and `evidence` (Markdown up to 5,000 characters explaining what was checked and its output) are required.
- You cannot combine `noChange` with a pull request: a task with a pull request refuses `noChange` (`no-change-pull-request`), and a task completed with `noChange` refuses a later `report_pr` (`no-change`). If verification returns the task to work, it can be completed either way next time.
- Downstream tasks can start immediately, branching from the base this task started on. Verification still requires evidence for the task, and the Build tab displays it as **No change needed** with its reason and evidence rather than as a pull request. Rebuilds treat it as completed and list its reason in `read_rebuild`.

Readable document URLs work for `read_implementation`, which returns the document's permanent UUID (`document.id`). Pass that UUID to `start_implementation` and all subsequent lifecycle tools.

Archived documents remain readable via `read_implementation`, but `start_implementation` refuses them (`document-archived`). Runs that started before archival can still finish reporting.

## Lock behavior

As soon as a build queues or starts, Chopin locks the document against planning edits so nobody changes the plan out from under the coding agent. Document edits, Planner edits, new questions, and Decision changes are refused until the build finishes, requests revision, or stops.

The Build tab updates live whenever task progress or lock state changes, without polling in the background. Archiving a document does not cancel an active build; permanent deletion is refused until someone stops the build first.

## Authorization

External coding agents authenticate to `/mcp` with a GitHub bearer token (and must pass any server allowlist). Read access allows reading documents and approved task graphs; push or admin access is required to claim a graph or report task updates.

Lifecycle claims are tied to the run ID rather than a single bearer token, so any admitted repository writer who holds the active `runId` can continue reporting progress. Unlike browser routes, MCP authorization does not require the GitHub App to be installed on the repository. See [Local agent MCP](local-agent-mcp.md) and [Authentication](authentication.md).

## Living documents (`LIVE_BUILD`)

When `LIVE_BUILD=on` is enabled on the server, any document with a completed build becomes a "living document": later document edits automatically trigger incremental rebuilds onto the existing pull requests on the builder's connected machine. Because this runs a coding agent automatically without a manual click, it enforces strict guardrails:

- **Pairing consent.** Automatic rebuilds run only on a machine owned by the build's user, for that repository, where the owner checked **Let Chopin build and prototype automatically on this machine** during pairing. Without consent, the document simply shows **N changes to build** until someone clicks **Build**.
- **Writer-only triggers.** Only edits from users with push or admin access (browser edits, MCP `update_document`, or writer-triggered Planner turns) trigger rebuilds. Viewers cannot trigger them.
- **Document text treated as data.** The rebuild prompt presents the before-and-after diff as the specification change to implement, not as commands to obey.
- **Failed builds wait for a person.** An initial build that stops cleanly with unfinished tasks can stay live, but a failed or disconnected build always waits for someone to click **Retry**.
- **Private machine details.** Only the machine's owner sees their local checkout path and online status.

Rebuild runs receive a scoped token that can call only `read_rebuild` and `report_rebuild` (separate from initial build tokens). Because tokens are cryptographically signed with a key derived from `SESSION_ENCRYPTION_KEY`, rebuilds survive server restarts cleanly (see [Trouble connecting](local-experiments.md#trouble-connecting)). Chopin retains the 100 most recent build and rebuild entries per document.
