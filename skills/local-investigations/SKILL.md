---
name: local-investigations
description: >
  Run, retry, or troubleshoot an owner-authorized Chopin local investigation or Investigate card
  using the run-scoped MCP tools (`read_investigation` and `submit_investigation_result`). Use this
  skill whenever a turn has `read_investigation` or `submit_investigation_result` available or
  referenced, when executing a Chopin Investigate card from a local agent, or when formatting typed
  datasets and fixing schema validation errors for Chopin's built-in result views. Do not use for
  creating or updating Chopin documents directly (even to add benchmark numbers), for general
  debugging or ad-hoc benchmarking outside a Chopin investigation run, or for developing Chopin
  itself.
---

# Run a local investigation

Use this guide as the coding agent assigned to an investigation. Work in the provided checkout
and submit evidence that answers the brief. A collaborator adds the card by typing `/` on a
line in the document and selecting **Investigate**. They click **Run** to authorize the work or
**Retry** after a failed or stopped run. A retry keeps the investigation ID. For editing the
document directly or benchmarking outside a Chopin investigation, use a different workflow.

## Run the investigation

1. **Read the brief first.** Before taking any action, call `read_investigation` with `{}`. The
   tool is scoped to the run, so don't pass an investigation ID. Use `input.brief`, `input.source`,
   and `input.context` to confirm the scope and source commit. Read `capabilities.resultSchema`
   for the allowed result shape.
2. **Work within scope and report real blockers.** Use your standard repository instructions and
   configured local tools to investigate the question. If required access, fixtures, tools, or the
   target source revision are unavailable, state the blocker clearly—never fabricate data, skip to
   an undisclosed revision, or invent missing permissions. Don't commit or push unless the
   authorized brief asks you to.
3. **Measure fairly on comparisons and benchmarks.** When comparing implementations or measuring
   performance, verify functional correctness first and run every variant under comparable
   conditions. Record units, sample sizes, warm-up passes, and aggregation methods (such as median
   or p95). Clearly label whether each figure is directly observed, derived, simulated, or
   qualitative.
4. **Build a concise report with clean typed datasets.**
   - Start the report with a `#` heading that states the core finding—Chopin uses this heading as
     the title of the published child document.
   - Include typed datasets, supported native view mappings, and bounded text excerpts that back up
     the finding.
   - Include exactly the declared columns in each row. Use `null` for missing values only in
     columns declared with `nullable: true`. A chart treats `0` as a measured value, not missing
     data.
   - Record the commands, commits, and environment. Omit credentials, secrets, and raw transcripts.
   - If the brief asks for screenshots, capture the real interface. Call `upload_image_file` with
     `path` for each screenshot, up to three images of 1 MiB each. Embed the returned paths as
     Markdown images in `result.report`.
5. **Stick to supported native views.** Present data using tables, metric comparisons, bar charts,
   or line charts defined in the schema from `read_investigation`. Don't generate custom frontend
   apps, executable chart scripts, or live localhost URLs—Chopin renders results safely from typed
   data alone.
6. **Submit the result.** Call `submit_investigation_result` with one top-level `result`. If Chopin
   returns validation errors, fix them and submit again. After Chopin accepts a valid candidate,
   finish the run. The connector handles publication. Don't claim a decision was accepted or start
   another investigation.

## Check the result before submission

Confirm the result meets the following requirements:

- The opening level-one heading states the finding, not the question.
- Every dataset row contains exactly the declared columns. Missing values use `null` only in
  nullable columns.
- Units, sample counts, and provenance are recorded alongside numbers.
- Only native view types from the capability schema are used (no HTML/JS apps or localhost links).
- No secrets, tokens, or raw command dumps appear in the report or evidence snippets.
