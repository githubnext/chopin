# Planner coaching behavioral evaluation

This opt-in diagnostic runs eleven [frozen synthetic scenarios](scenarios.json.freeze) to inspect Planner coaching inside invoked turns (including two-turn coworker confusion and user correction cases). It is a manual development diagnostic—normal test commands never make live model calls.

## Validate cases offline

```sh
bun evals/planner-coach/run.ts --list
bun evals/planner-coach/run.ts --cases coworker-confusion,user-correction
bun test evals/planner-coach
bunx --no-install tsgo --noEmit --skipLibCheck -p evals/planner-coach
```

## Run live turns

Live runs require `--live`, a full Planner instructions file, and an existing `gh auth` login (read in-process, never passed on the command line). The runner forces the Copilot SDK adapter against in-memory storage and synthetic repository fixtures, writing redacted traces and an unscored scorecard to `--out`:

```sh
bun evals/planner-coach/run.ts \
  --live --instructions <path-to-instructions.txt> \
  --cases coworker-confusion,user-correction \
  --label baseline --model gpt-6-luna \
  --out /tmp/planner-coach-runs --run-id baseline-01 \
  --max-tools 16 --turn-timeout-ms 120000 --question-wait-ms 2000
```

Use `--cases all` for the full cohort, keep the same cases, model, and limits across candidate runs, and treat all output artifacts as private local material: inspect them before sharing and keep output directories outside Git commits.

## Fixture boundaries and scoring

- Runs `createPlannerAgent`, `openPlannerSession`, and real document, graph, and decision tools against in-memory storage with synthetic read-only repository fixtures (no database, builds, background jobs, or real GitHub reads). The fixture's decision interface is invented for these scenarios and is **not evidence of Chopin's actual UI**.
- Each turn receives up to 100 prior Chat entries (50,000-character cap). `open_decisions` creates real anchored cards; blocking `ask` aborts at `--question-wait-ms` as `awaiting-human`.
- Mechanical checks verify revision use, tool authority, structured decision calls, and evidence reads—they do **not** measure grounding, usefulness, respectful coaching, or whether a claim follows its source. Scorecards start **unscored** and require independent human or reviewer rubric grading (0/1/2 per axis) with trace evidence. Report live rubric judgments separately from scripted runner tests.
