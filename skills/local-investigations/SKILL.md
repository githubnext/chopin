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

# Local investigations

A collaborator proposes an investigation in Chopin by typing `/` on a document line and selecting
**Investigate**, then starts it by clicking **Run** on the card (or **Retry** after a failed or
stopped run, which reuses the same investigation ID). Your job is to answer that scoped brief
honestly using the local repository and submit clean, schema-valid evidence back to Chopin.

## Workflow

1. **Read the brief first.** Call `read_investigation` before taking any action. Its sealed brief,
   source context, and capability schema define the exact question, authorized scope, and allowed
   output shapes for this run.
2. **Work within scope and report real blockers.** Use your standard repository instructions and
   configured local tools to investigate the question. If required access, fixtures, tools, or the
   target source revision are unavailable, state the blocker clearly—never fabricate data, skip to
   an undisclosed revision, or invent missing permissions.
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
   - Include every required column on every row. Represent missing values explicitly as `null`
     rather than `0`, because Chopin's native charts would plot `0` as a real measurement.
   - Preserve source and capture provenance (commands, commits, environment details) while keeping
     credentials, secrets, and raw unedited transcripts out of the output.
5. **Stick to supported native views.** Present data using tables, metric comparisons, bar charts,
   or line charts defined in the schema from `read_investigation`. Do not generate custom frontend
   apps, executable chart scripts, or live localhost URLs—Chopin renders results safely from typed
   data alone.
6. **Submit and validate before finishing.** Call `submit_investigation_result` with your completed
   report and datasets. If Chopin returns schema or validation errors, fix them and resubmit until
   a valid candidate is accepted. The connector handles durable publication; do not claim that a
   document decision was accepted and do not start another investigation yourself.

## Output checklist before submitting

- Leading `# <concise finding>` title summarizes the answer rather than restating the prompt.
- Every dataset row contains all required columns, with explicit `null` for missing values.
- Units, sample counts, and provenance are recorded alongside numbers.
- Only native view types from the capability schema are used (no HTML/JS apps or localhost links).
- No secrets, tokens, or raw command dumps appear in the report or evidence snippets.
