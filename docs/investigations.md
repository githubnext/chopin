# Codebase investigations

This guide shows Chopin writers and contributors how to run codebase investigations on the hosted runner pool, inspect structured reports, and record evidence-backed decisions. For authoring investigation reports as an agent, see the [local-investigations skill](../skills/local-investigations/SKILL.md); for build runs, see [Building from a plan](implementation-lifecycle.md).

Chopin delegates codebase investigations to a coding agent running on the hosted runner pool. The agent inspects one exact Git commit in an isolated sandbox and submits a structured report with tables, charts, and evidence. Collaborators filter results live and record decisions anchored to that evidence.

## Start and inspect an investigation

Run an investigation from any top-level document when you want evidence from the repository before making a decision.

### Before you begin

You need the following:

- Write access to a top-level Chopin document (child documents can't start investigations).
- An active hosted runner pool matching the document's OS and needs (see [Hosted runner pool](chopin-cli.md#the-pool)).
- No active build locking the document.

### Run the investigation

1. On a blank line in a top-level document, type `/` and select **Investigate**.
2. Enter your brief and click **Propose investigation**. Chopin inserts an investigation card marked **Ready to run**. (The Planner can also propose investigations, but a person must always click **Run**.)
3. Click **Run**. Chopin places the investigation on the document's pool runner, or claims an idle VM matching the document's OS and needs. If the pool is busy, the job waits in line and starts in turn by person.
4. Watch live progress on the card. When the agent finishes, Chopin publishes the report as a child document and turns the card into a link to that report.

## Rules and boundaries

Investigations enforce these isolation, permission, and retry rules:

- **Exact Git commit:** On the host, the pool runner fetches from GitHub using a 1-hour, single-repository GitHub App token bound to the run's recorded machine (ignoring the machine's own Git configuration)—from the plan's recorded commit, or else the default branch head—and then clones the working copy inside an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md). Retrying reuses the exact commit so findings stay comparable.
- **Permissions and locks:** Any repository writer can cancel a **Ready to run** card; only the starter can cancel a running investigation. Chopin rechecks server admission, push access, and archive state before running. Investigations can't run while a build locks the document, and stop cleanly if the document is archived or locked mid-run.
- **Card lifecycle:** Deleting a **Ready to run** card cancels it. You can remove failed, stopped, or interrupted cards directly. Running and completed cards stay in the document, and the Planner can't move or delete them.
- **Screenshots and tools:** Investigations can attach up to three screenshots (`PNG`, `JPEG`, or `WebP`, at most 1 MiB each) by saving files inside the repository and calling `upload_image_file({ path })`, which rejects files larger than 1 MiB as well as paths or symlinks leaving the repository (direct server `upload_investigation_image` calls resize images up to 16 MiB to fit 1 MiB). The agent reads its brief with `read_investigation` and submits its report with `submit_investigation_result`.
- **Server restarts:** A running investigation continues if its pool machine reconnects and reports the same run before the recovery window closes. Chopin waits up to two minutes after it starts again. The investigation stays on that machine, and you don't need to click **Run** again. If Chopin loses the machine or the time runs out, it marks the run **Interrupted**. A prototype's report can show only screenshots uploaded since the restart: Chopin answers `missing-image` for an earlier one, and the agent uploads it again. The limit of three screenshots per run counts again from the restart.
- **Retries:** Interrupted investigations don't restart automatically. To run one again, click **Retry** to return the card to **Ready to run**, then click **Run**.

## Results, required investigations, and decisions

Completed investigations integrate with builds, native report views, and Decisions:

- **Required investigations:** The Planner can mark an investigation as required before building and explain why. **Build plan** stays disabled until the required investigation finishes and the Planner incorporates its findings. Optional investigations never block builds. If the follow-up review fails, click **Apply findings** on the completed card.
- **Native views:** Reports support Markdown prose, structured datasets, native tables, metric comparisons, bar charts, line charts, and text evidence. Arbitrary UI code and external embeds are rejected.
- **Shared selections and decisions:** Filters and row selections in the published child document sync across collaborators. Click **Record decision** beneath any view to save an evidence-backed decision, then click **Insert decision evidence in document** to embed the snapshot in the parent document.
- **Retention:** Published child documents can't be deleted while linked from an investigation, though both parent and child can be archived. Child documents can't start their own investigations or builds.

## Verify changes locally

To run the investigation unit tests and end-to-end browser specs locally, run:

```bash
bun test packages/experiment apps/connector apps/server/src/experiments
bun run e2e experiments.e2e.ts connector.e2e.ts --project=chromium
```

## What's next

- Read report authoring rules in the [local-investigations skill](../skills/local-investigations/SKILL.md).
- Learn how builds consume plan sources in [Building from a plan](implementation-lifecycle.md).
