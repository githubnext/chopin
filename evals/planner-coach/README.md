# Planner coaching behavioral evaluation

This guide shows contributors how to validate and run Chopin's opt-in Planner coaching evaluation across 11 [frozen synthetic scenarios](scenarios.json.freeze), including two-turn coworker confusion and user correction cases. It is a manual development diagnostic—normal test commands never make live model calls.

## Validate cases offline

Run the offline scenario listing, dry-run validation, unit tests, and typecheck from the repository root:

```bash
bun evals/planner-coach/run.ts --list
bun evals/planner-coach/run.ts --cases coworker-confusion,user-correction
bun test evals/planner-coach
bunx --no-install tsgo --noEmit --skipLibCheck -p evals/planner-coach
```

## Run live turns

Live runs drive the GitHub Copilot Software Development Kit (SDK) adapter against in-memory storage and synthetic repository fixtures, writing redacted traces and an unscored scorecard to `--out`.

### Before you begin

You need the following:

- A full Planner instructions file on disk.
- An authenticated `gh auth` sign-in (read in-process, never passed on the command line).
- An output directory outside every Git checkout (passed as an absolute path to `--out`).

### Run a live batch

Run the coaching harness with `--live`:

```bash
bun evals/planner-coach/run.ts \
  --live --instructions INSTRUCTIONS_FILE \
  --cases coworker-confusion,user-correction \
  --label baseline --model gpt-6-luna \
  --out OUTPUT_DIR --run-id RUN_ID \
  --max-tools 16 --turn-timeout-ms 120000 --question-wait-ms 2000
```

Replace the following:

- `INSTRUCTIONS_FILE`: path to the Planner instructions text file.
- `OUTPUT_DIR`: absolute path to an output directory outside Git, for example `/tmp/planner-coach-runs`.
- `RUN_ID`: directory-safe run identifier of at most 80 characters, for example `baseline-01`.

Pass `--cases all` to run the full cohort. Keep the same cases, model, and limits across baseline and candidate runs. Treat all output artifacts as private local material: inspect them before sharing and keep output directories outside Git commits.

## Fixture boundaries and scoring

Keep these test boundaries in mind when interpreting results:

- The harness runs `createPlannerAgent`, `openPlannerSession`, and real document, graph, and decision tools against in-memory storage with synthetic read-only repository fixtures (no database, builds, background jobs, or real GitHub reads). The fixture's decision interface is synthetic and isn't evidence of Chopin's actual UI.
- Each turn receives up to 100 prior Chat entries (50,000-character cap). `open_decisions` creates real anchored cards; blocking `ask` stops at `--question-wait-ms` as `awaiting-human`.
- Mechanical checks verify revision use, tool authority, structured decision calls, and evidence reads—they don't measure grounding, usefulness, respectful coaching, or whether a claim follows its source. Scorecards start **unscored** and require independent human or reviewer rubric grading (`0`, `1`, or `2` per axis) with trace evidence. Report live rubric judgments separately from scripted runner tests.
