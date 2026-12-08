# Codebase investigations

This guide shows Chopin writers and agent authors how to run codebase investigations on the hosted runner pool. It also shows how to read the structured reports and record decisions that rest on evidence. To write investigation reports as an agent, see the [local-investigations skill](../skills/local-investigations/SKILL.md). For build runs, see [Build from a plan](implementation-lifecycle.md).

Chopin gives codebase investigations to a coding agent on the hosted runner pool. The agent examines one exact Git commit in an isolated sandbox. Then it submits a structured report with tables, charts, and evidence. Collaborators filter the results live and record decisions that have an anchor in that evidence.

## Start and inspect an investigation

When you want evidence from the repository before you make a decision, run an investigation from a top-level document.

### Before you begin

Make sure that you have these items:

- Write access to a top-level Chopin document. A child document cannot start an investigation.
- An active hosted runner pool that matches the OS and the needs of the document (see [Hosted runner pool](chopin-cli.md#the-pool)).
- No active build that locks the document.

### Run the investigation

1. On a blank line in a top-level document, type `/` and select **Investigate**.
2. Write your brief, and then click **Propose investigation**. Chopin adds an investigation card with the mark **Ready to run**. The Planner can also propose investigations, but a person must always click **Run**.
3. Click **Run**. Chopin puts the investigation on the pool runner of the document. If there is no such runner, Chopin claims an idle VM that matches the OS and needs of the document. If the pool is busy, the job waits in line. Jobs start in turn by person.
4. Watch the live progress on the card. When the agent finishes, Chopin publishes the report as a child document. The card then becomes a link to that report.

## Rules and boundaries

Investigations obey these rules for isolation, permissions, and retries:

- **Exact Git commit:** The run uses the commit that the plan recorded. If there is no recorded commit, the run uses the head of the default branch. These steps occur:
  1. On the host, the pool runner fetches the commit from GitHub. It uses a GitHub App token for one repository. The token is valid for 1 hour, and only for the machine that the run recorded. The runner ignores the Git configuration of the machine.
  2. The runner clones the working copy inside an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md).

  A retry uses the same exact commit, so you can compare the findings.
- **Permissions and locks:** Any repository writer can cancel a **Ready to run** card. Only the person who started an investigation can cancel it while it runs. Before a run, Chopin checks the server admission, the push access, and the archive state again. An investigation cannot run while a build locks the document. If a person archives or locks the document during a run, the investigation stops safely.
- **Card lifecycle:** When you delete a **Ready to run** card, Chopin cancels it. You can remove failed, stopped, or interrupted cards directly. Cards that run or that are complete stay in the document. The Planner cannot move or delete them.
- **Screenshots and tools:** An investigation can attach up to three screenshots (`PNG`, `JPEG`, or `WebP`). Each screenshot can be 1 MiB at most. These rules apply:
  - The agent saves the files in the repository and calls `upload_image_file({ path })`.
  - `upload_image_file` refuses files larger than 1 MiB. It also refuses paths and symlinks that go outside the repository.
  - A direct server call to `upload_investigation_image` makes images up to 16 MiB smaller, so that they fit in 1 MiB.
  - The agent reads its brief with `read_investigation` and submits its report with `submit_investigation_result`.
- **Server restarts:** An investigation in progress continues if its pool machine connects again within two minutes after the server restarts. The machine must report the same run. If Chopin loses the machine, or the machine is too late, Chopin marks the run **Interrupted**. After a restart, these rules apply:
  - A report can use only screenshots that the agent uploaded after the restart. For earlier screenshots, the server returns `missing-image`, so that the agent can upload them again.
  - The limit of three screenshots starts again at the restart.
- **Retries:** An interrupted investigation does not start again automatically. To run it again, click **Retry**. The card goes back to **Ready to run**. Then click **Run**.

## Results, required investigations, and decisions

Completed investigations work with builds, native report views, and Decisions:

- **Required investigations:** Before a build, the Planner can mark an investigation as required and give the reason. **Build plan** stays disabled until the required investigation finishes and the Planner adds its findings. Optional investigations never block builds. If the follow-up review fails, click **Apply findings** on the completed card.
- **Native views:** A report can contain Markdown text, structured datasets, native tables, metric comparisons, bar charts, line charts, and text evidence. Chopin refuses arbitrary UI code and external embeds.
- **Shared selections and decisions:** Filters and row selections in the published child document update for all collaborators. To save a decision that rests on the evidence, click **Record decision** below a view. Then, to put the snapshot in the parent document, click **Insert decision evidence in document**.
- **Retention:** You cannot delete a published child document while an investigation links to it. You can archive both the parent and the child. A child document cannot start its own investigations or builds.

<a id="whats-next"></a>

## Next steps

- For the rules to write a report, see the [local-investigations skill](../skills/local-investigations/SKILL.md).
- To learn how builds use plan sources, see [Build from a plan](implementation-lifecycle.md).
