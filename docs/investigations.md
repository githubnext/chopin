# Codebase investigations

Chopin delegates codebase investigations to a coding agent running on the hosted runner pool. The agent inspects one exact Git commit in an isolated sandbox and submits a structured report with tables, charts, and evidence. Collaborators filter results live and record decisions anchored to that evidence.

## Start and inspect an investigation

1. On a blank line in a top-level document, type `/` and choose **Investigate**.
2. Enter your brief and click **Propose investigation**. Chopin inserts an investigation card marked **Ready to run** (the Planner can also propose investigations; a person must always click **Run**).
3. Click **Run**. Chopin places the investigation on the document's pool runner (or claims an idle VM matching the document's OS and needs; see [Hosted runner pool](chopin-cli.md#the-pool)). If the pool is busy, the job waits in line and starts in turn by person.
4. Live progress appears on the card. When finished, Chopin publishes the report as a child document and turns the card into a link to it.

## Rules and boundaries

- **Exact Git commit.** Each investigation clones from GitHub using a 1-hour single-repository App token—the plan's recorded commit, or the default branch head—inside an isolated [Linux MXC sandbox](sessions/linux.md) or [Windows isolation session](sessions/windows.md). Retrying reuses the exact commit so findings stay comparable.
- **Permissions and locks.** Any repository writer can cancel a **Ready to run** card; only the starter can cancel a running investigation. Chopin rechecks server admission, push access, and archive state before running. Investigations cannot run while a build locks the document, and stop cleanly if the document is archived or locked mid-run.
- **Card lifecycle.** Deleting a **Ready to run** card cancels it. Failed, stopped, or interrupted cards can be removed directly. Running and completed cards stay in the document, and the Planner cannot move or delete them.
- **Screenshots and tools.** Investigations can attach up to three screenshots (PNG, JPEG, or WebP; images over 1 MiB resize automatically) by saving files inside the repository and calling `upload_image_file({ path })` (paths outside the repo and symlinks are blocked). The agent reads its brief with `read_investigation` and submits its report with `submit_investigation_result`.
- **Retries and disconnects.** Interrupted investigations never restart automatically. Click **Retry** on a failed, stopped, or interrupted card to return it to **Ready to run**, then click **Run**. Pool VMs survive brief server restarts and network drops by reconnecting automatically with backoff.

## Results, required investigations, and decisions

- **Required investigations.** The Planner can mark an investigation as required before building and state why. **Build plan** stays disabled until the required investigation finishes and the Planner incorporates its findings. Optional investigations never block builds. If the follow-up review fails, click **Apply findings** on the completed card.
- **Native views.** Reports support Markdown prose, structured datasets, native tables, metric comparisons, bar charts, line charts, and text evidence. Arbitrary UI code or external embeds are rejected.
- **Shared selections and decisions.** Filters and row selections in the published child document sync across collaborators. Click **Record decision** beneath any view to save an evidence-backed decision, then use **Insert decision evidence in document** to embed the snapshot in the parent document.
- **Retention.** Published child documents cannot be deleted while linked from an investigation (both parent and child can be archived). Child documents cannot start their own investigations or builds.

## Development verification

```sh
bun test packages/experiment apps/connector apps/server/src/experiments
bun run e2e experiments.e2e.ts connector.e2e.ts --project=chromium
```

See the [local-investigations skill](../skills/local-investigations/SKILL.md) for report authoring guidance.
