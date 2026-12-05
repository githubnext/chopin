# Real Planner visual acceptance

This runbook shows contributors how to run Chopin's opt-in live Planner visual acceptance suite against the production GitHub Copilot Software Development Kit (SDK) Planner, PostgreSQL, and a real Chromium reopen. For the frozen cohorts and grading criteria, see [Planner visual development acceptance](../evals/planner-visual/README.md) and the [rubric](../evals/planner-visual/rubric.md).

This suite exercises Chat, document tools, PostgreSQL, and a fresh browser reopen while keeping the GitHub API and Model Context Protocol (MCP) source boundary synthetic. Every case loads through [`evals/datasets/v2.ts`](../evals/datasets/v2.ts) and verifies against the committed [development cohort freeze](../evals/planner-visual/cohort-v2.json.freeze), which pins exact document seeds, prompts, hashes, provenance, and cutoffs. The seven discussion inputs are attributed adaptations, the Rust Request for Comments (RFC) is an original source excerpt, and `D01` is synthetic; links are inert. Don't compare this cohort's scores directly with earlier raw-comment trials.

The paired assessment uses the [native five-case subset](../evals/planner-visual/native-five-v1.json.freeze) and Chopin's native document dialect (prose, Markdown tables, allowlisted MDX components, SeeCode diagrams, and ordinary Decisions). It is a development diagnostic, not a replacement ten-case benchmark or general accuracy claim.

Normal `bun run e2e` never sends live Planner turns. This suite requires explicit opt-in, selected case IDs, phase, subset, an isolated database, a model, and a clean committed checkout. Before starting the server, the runner writes `run-config.json` with the complete static Planner instructions and hash, model and harness configuration, cohort and dataset hashes, selected cases and prompts, offered tool names, generation defaults, and commit SHA. Fresh channels have no earlier conversation bootstrap, repeated batches under one run ID must match `run-config.json` exactly, and each case reserves its ID before running so accidental retries can't spend model calls.

## Set up the local environment

Prepare an isolated PostgreSQL instance and build the checkout before running any live batch.

### Before you begin

You need the following:

- Free local ports `8870` (app), `8871` (fake MCP), and `8872` (isolated PostgreSQL).
- Docker installed locally to run PostgreSQL `17`.
- An authenticated `gh auth token` available to the local server process. The preload keeps the token in memory, uses it only for the hosted Copilot session, denies repository-source requests, and never writes it to disk.
- A clean, committed Git checkout and explicit approval for live-model budget.

### Start the database and build Chopin

1. Start a disposable PostgreSQL container on port `8872`:

   ```bash
   docker run --rm --name chopin-visual-acceptance-db \
     -e POSTGRES_USER=chopin -e POSTGRES_PASSWORD=chopin \
     -e POSTGRES_DB=chopin_visual_acceptance \
     -p 127.0.0.1:8872:5432 postgres:17-alpine
   ```

2. In the checkout under assessment, install dependencies, migrate the isolated database, and build:

   ```bash
   bun install --frozen-lockfile
   DATABASE_URL='postgresql://chopin:chopin@127.0.0.1:8872/chopin_visual_acceptance?sslmode=disable' \
   APP_ORIGIN='http://127.0.0.1:8870' \
   GITHUB_APP_SLUG='chopin-e2e' GITHUB_APP_CLIENT_ID='e2e' \
   GITHUB_APP_CLIENT_SECRET='e2e' \
   SESSION_ENCRYPTION_KEY='3333333333333333333333333333333333333333333333333333333333333333' \
   bun run migrate
   bun run build
   ```

## Run the bounded five-case batch

Verify the cohort hashes first, then run the baseline and candidate batches under separate run IDs.

1. Verify cohort integrity and confirm `git status` is clean:

   ```bash
   bun test evals/planner-visual/cohort.test.ts
   ```

2. Run the released five-case baseline batch. For the candidate batch, set `E2E_VISUAL_PHASE=correction` and use a separate `E2E_VISUAL_RUN_ID` after committing guidance changes and validating examples:

   ```bash
   E2E_PLANNER_VISUAL_ACCEPTANCE=1 \
   E2E_VISUAL_PHASE=baseline \
   E2E_VISUAL_SUBSET='native-five-development-v1' \
   E2E_VISUAL_CASE_IDS='R1,A1,E1,D1,S1' \
   E2E_VISUAL_RUN_ID='RUN_ID' \
   E2E_VISUAL_MODEL='gpt-6-luna' \
   E2E_VISUAL_QUESTION_ANSWER='Tiptap' \
   E2E_DATABASE_URL_0='postgresql://chopin:chopin@127.0.0.1:8872/chopin_visual_acceptance?sslmode=disable' \
   SESSION_ENCRYPTION_KEY='3333333333333333333333333333333333333333333333333333333333333333' \
   bun node_modules/@playwright/test/cli.js test --config e2e/planner-visual-acceptance.config.ts
   ```

   Replace `RUN_ID` with a lowercase slug of 3 to 64 letters, digits, and hyphens that starts with a letter or digit, for example `native-baseline-example`. For the native five-case subset, `E2E_VISUAL_PHASE` accepts `baseline` or `correction`.

`E2E_VISUAL_QUESTION_ANSWER` is a runner control that lets an `ask` turn finish, not a gold answer. Playwright's short server shutdown might leave the writer lease active for up to 30 seconds; confirm the lease expired before starting the candidate batch. Count every Planner turn, including repair turns, against your released budget, and don't send Jev calls in native five-case mode.

## Run the Jev three-case live check

The [separate frozen subset](../evals/planner-visual/jev-three-v1.json.freeze) selects `R1`, `E1`, and `D1` using `E2E_VISUAL_SUBSET='jev-three-development-v1'`, `E2E_VISUAL_PHASE='jev-candidate'`, `gpt-6-luna`, `DECISIONS_MODEL=typesafe/jev-latest` (resolving to `jev-1.13.0`), a Jev API key, and no `E2E_VISUAL_QUESTION_ANSWER`. The run configuration records the routed Planner instructions, tool names, visual code hashes, thresholds, and caps.

This mode enforces strict live-call budgets:

- Reserves each Jev HTTP call before network dispatch, including calls that later fail.
- Caps calls at three per case and nine overall.
- Writes `jev-stop.json` and stops later cases on missing case identity, a fourth call in one case, a tenth call overall, a failed response, or model drift.
- Records any unexpected `ask` as incomplete without answering it, and never retries or repairs a case for a better result.
- Writes stage answers and usage without credentials to `jev-dispatches.jsonl`, linking source seed, Chat prompt, tool frames, saved source, and reopened browser evidence to the same channel ID.

The separate preflight artifact fixes the case roles and release budget. Don't run this mode until its external provider calls are released for the exact committed head. The native five-case mode and its answer control remain unchanged.

## Inspect run evidence

Evidence writes to the git-ignored directory `e2e/test-results/planner-visual-acceptance/RUN_ID/` (where `RUN_ID` is `E2E_VISUAL_RUN_ID`): source before, after, and on reopen, exact case prompt, question and tool frames, blocked source attempts, browser render data and screenshots, latency, and an explicit usage-unavailable marker if Chat exposes no token count. Judge presentation fit, source fidelity, semantic usefulness, and persisted rendering separately; valid syntax or fluent prose alone doesn't establish useful visual authoring.
