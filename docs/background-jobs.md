# Background jobs and workers

This guide explains the durable PostgreSQL background job framework of Chopin. It tells how to register a new job definition, how public web search stays isolated from private documents, and how to test background jobs. It is for contributors who add or maintain asynchronous server work. For live Planner sessions, see [Hosted agent (Planner)](hosted-agent.md). For database tables, see [Storage and persistence](storage.md).

The background job system of Chopin runs durable work that can be tried again, in PostgreSQL, outside the live Planner chat session. Each job runs plain TypeScript, or one or more new, disposable AI sessions (**workers**).

> [!IMPORTANT]
> Only job types registered in the source code of Chopin can run. Database rows store a job type name, a version, and validated JSON input. They never store executable code. A new job type needs a code change and a deploy.

## Vocabulary

The following table defines the core terms of the background job subsystem:

| Term              | Meaning                                                                                               |
| ----------------- | ----------------------------------------------------------------------------------------------------- |
| Definition        | The `JobDefinition` in code for one `TYPE@VERSION` pair (job type name and integer version).          |
| Job               | One persisted work row in PostgreSQL, with normalized input and a status.                             |
| Target            | The resource that the job updates, for example a document or a research request.                      |
| Target generation | A version number for each target. A newer generation cancels older unfinished work.                   |
| Attempt           | One claim by a runner. It can end before the execution, if credentials or capacity are not available. |
| Failure           | An attempt that counts against `maxAttempts`.                                                         |
| Claim generation  | A fencing token that blocks expired or cancelled workers from late writes.                            |
| Artifact          | Validated JSON output that does not change, committed one time at completion.                         |
| Worker            | A disposable run session, optionally with one isolated AI model session.                              |

Job counters are independent of the document editing counters. These are the Yjs epoch, the document sequence, the plan revision, the storage revision, the research revision, and the task-graph counters.

## Architecture

The following diagram shows how schedulers, routes, `JobService`, PostgreSQL, `JobRunner`, and isolated AI workers interact:

```mermaid
flowchart LR
	E[Scheduler, route, or service] --> S[JobService]
	S -->|validate, normalize, fingerprint| P[(PostgreSQL)]
	P -->|fenced claim| R[JobRunner]
	R --> C[Credential resolver]
	C --> X[Registered executor]
	X -->|optional disposable session| A[Isolated AI worker]
	X -->|progress updates| P
	X -->|candidate artifact| S
	S -->|validate and commit| P
	P --> I[job:changed notification]
	P --> D[Optional domain projection]
```

Four components divide the queueing, the persistence, and the execution:

- **`JobRegistry`:** Holds all registered versions, and selects the highest version for new jobs.
- **`JobService`:** Enforces the caller `origins`, canonical JSON, size caps, idempotency, supersession, artifact validation, and `publish()` hooks. Always put jobs in the queue through `JobService`, never through `storage.jobs.enqueue()`.
- **`BackgroundJobStore`:** Does atomic, fenced PostgreSQL transitions.
- **`JobRunner`:** Claims pending rows, resolves credentials, enforces concurrency limits, renews heartbeats, runs executors, and handles retries and shutdown.

## Register a job definition

To add a new durable background job type, do these steps:

1. Choose a lowercase hyphenated `type` name, and start at `version: 1`.
2. Write strict `input` and `artifact` codecs that accept only the exact expected keys and plain JSON.
3. Allow only the caller `origins` that are necessary (`scheduler`, `planner`, or `user`). Enforce the authorization at routes or tools.
4. Choose `credential: "active-planner"` (uses the Planner owner of the document) or `"none"`.
5. Set `timeoutMs`, `maxAttempts`, `maxAiCredits`, `maxInputBytes`, and `maxArtifactBytes`.
6. Declare fixed `progress` stage labels: 1–32 labels, each of 160 characters at most. Put no private text and no model text in them.
7. In `execute()`, obey `execution.signal` and `execution.deadline`. Clean up resources in `finally`.
8. For AI work, open new isolated workers with structured output schemas.
9. Optional: Add a `publish()` hook only when the completion needs an external freshness gate.
10. Register each supported version explicitly in `apps/server/src/main.ts`. Chopin does not scan folders.
11. Put jobs in the queue through `enqueueScheduler()`, `enqueuePlanner()`, or `enqueueUser()`. Give a `targetKey` that has no prefix, and a deterministic `idempotencyKey`.
12. Keep domain observers idempotent. Callbacks in memory are not a durable queue.
13. Optional: Add browser serialization (`apps/server/src/jobs/browser.ts`) only if the UI shows the job. Jobs are hidden by default.
14. Write tests for codecs, permissions, retries, cancellation, claim loss, credentials, and publication.

## Definition contract

Each registered definition implements the `JobDefinition` TypeScript type:

```ts
type JobDefinition<Input extends JsonValue, Artifact extends JsonValue> = {
	type: string;
	version: number;
	label: string;
	description: string;
	origins: readonly ("scheduler" | "planner" | "user")[];
	credential: "active-planner" | "none";
	limits: {
		timeoutMs: number;
		maxAttempts: number;
		maxAiCredits: number;
		maxInputBytes: number;
		maxArtifactBytes: number;
	};
	progress?: Readonly<Record<string, string>>;
	input: { parse(value: JsonValue): Input };
	artifact: { parse(value: JsonValue): Artifact };
	execute(execution: JobExecution<Input>): Promise<Artifact>;
	publish?(publication: JobPublication): Promise<void>;
};
```

Definitions obey these validation, versioning, and idempotency rules:

- **Strict codecs:** They refuse unknown fields, normalize strings deterministically, and enforce size limits. They return plain JSON, with no `undefined`, `Date`, `NaN`, `Infinity`, or cycles. Jobs without AI also need a positive `maxAiCredits`.
- **Versioning:** When you change the form of the stored input or artifact, add a new version. Keep the old version registered while saved pending, paused, or running rows can refer to it.
- **Idempotency and supersession:** These rules apply:
  - `JobService` adds the `TYPE:` prefix of the job to `targetKey` automatically.
  - A repeat of `(channelId, idempotencyKey)` with identical normalized input returns the existing job (`repeated: true`).
  - A different input, target, origin, or version returns a conflict.
  - A new `idempotencyKey` for the same `targetKey` increases the target generation, and cancels older unfinished jobs.

The following example shows a minimal job definition without AI:

```ts
export function exampleDefinition(): JobDefinition<ExampleInput, ExampleArtifact> {
	return {
		type: "example-analysis",
		version: 1,
		label: "Example analysis",
		description: "Analyzes one example resource.",
		origins: ["user"],
		credential: "none",
		progress: { analyze: "Analyzing resource" },
		limits: {
			timeoutMs: 60_000,
			maxAttempts: 2,
			maxAiCredits: 1,
			maxInputBytes: 8 * 1024,
			maxArtifactBytes: 16 * 1024,
		},
		input: { parse: parseExampleInput },
		artifact: { parse: parseExampleArtifact },
		async execute(execution) {
			await execution.progress("analyze", "started");
			if (execution.signal.aborted) throw new JobExecutionError("analysis-cancelled");
			let result = await analyze(execution.input.resourceId, execution.signal, execution.deadline);
			await execution.progress("analyze", "completed");
			return parseExampleArtifact({ resourceId: execution.input.resourceId, result });
		},
	};
}
```

## Durable lifecycle

A job row moves only through these allowed status transitions:

```text
pending -> running
pending / running -> paused
paused -> pending
running -> pending              (retry or crash recovery)
running -> completed
running -> failed
pending / paused / running -> cancelled
pending / paused / running -> superseded
```

Each job has four runtime phases:

1. `JobService` validates the origin and the input, and supersedes older generations for the target. It inserts a `pending` row under the writer lease before it sends `job:changed`.
2. `JobRunner` claims rows with `FOR UPDATE ... SKIP LOCKED`, and claims expired running claims again. These are the defaults:
   - Global concurrency `2`, and concurrency `1` for each owner.
   - A claim time to live (TTL) of 30 seconds, a heartbeat of 10 seconds, and a poll interval of 1 second.
   - Exponential backoff up to 5 minutes, and a shutdown grace of 10 seconds.
3. Each write from a running job checks the channel, the job ID, and `claim_owner`. It also checks the claim generation, an unexpired lease, and the current target generation. As a result, late output from cancelled or expired attempts cannot commit.
4. `attempts` counts each claim. `failures` counts only errors that use `maxAttempts`. These rules apply:
   - Recoverable states (credential rotation, capacity limits, shutdown) go back into the queue, and do not increase `failures`.
   - Throw `JobExecutionError` for safe reason codes, with up to 20 safe diagnostic fields. Never include tokens, prompts, queries, document text, URLs, paths, or raw upstream errors.

**Publication hooks (`publish()`):** Add `publish()` only when the completion needs an external freshness lock. For example, `document-summary@1` checks again the document revision and hash. Call `commit()` one time at most. If `commit()` succeeds and `publish()` throws after that, the completion stays, and the error is logged.

## Credentials and isolated AI workers

The credential resolution depends on `definition.credential`:

- **`credential: "active-planner"`:** Uses the existing Planner owner of the document, and does not claim the ownership. If there is no owner, the job pauses as `owner-unavailable`. Before it runs, Chopin verifies the session, the credential revision, the ownership generation, and the admission. It also verifies the repository ID, the GitHub App installation, the write role, and the expiry. These rules apply:
  - Under `HARNESS=remote`, `jobPayer` (`apps/server/src/jobs/worker-payer.ts`) runs the worker on the AI accounts of the person that the job is attributed to. Jobs with no attribution wait as `owner-unavailable`.
  - Under `HARNESS=copilot-sdk`, workers run on the Copilot of the GitHub sign-in of the payer. They wait while the payer is signed out.
- **`credential: "none"`:** Skips the owner checks. `AGENT=off` still disables the runner.

Background workers never share the live session of the Planner. Each stage opens a new disposable `HarnessAgent`, with a structured output schema. These rules apply:

- **Model selection:** Workers on the AI accounts of a person select `MODEL` or `HISTORY_MODEL` when it is offered. If not, they select the default or the first model. If the accounts cannot be read, they fail with `models-unread`, and try again. Artifacts record the model that was used.
- **Private workers:** They declare `activeTools: []`: no web search, URL fetch, Model Context Protocol (MCP), repository files, shell, or plugins.
- **Public research worker:** It gets only `web_search` (through GitHub Copilot MCP), and **only** the submitted brief, with no private document context. Citations must be canonical public HTTPS URLs from the citation metadata of the tool. Chopin never fetches cited URLs.
- **Web-search budgeting:** These rules apply:
  - Setup checks classify failures as `web-search-credential-rejected` (`401` or `403`), `web-search-not-offered`, or `web-search-unavailable`. They log the token prefix `ghu_` or `gho_`, and a sanitized summary of 160 characters, to the server logs only.
  - Each `web_search` call has a limit of 3 minutes.
  - An attempt allows up to four calls within `RESEARCH_EVIDENCE_TIMEOUT_MS` (10 minutes by default). It starts no calls with fewer than 90 seconds left, and keeps a margin of 30 seconds for the submission.
  - It tries again one time: two attempts, with 30 AI credits each.
- **Credit caps that executors own:** `JobRunner` does not enforce `limits.maxAiCredits`. Executors cap their own disposable sessions:
  - `document-summary@1`: 64 credits across the chunk and reduce steps.
  - `research-brief@1`: 30 credits.
  - `research-evidence@1` and `research-answer@1`: 30 credits for each stage.
  - `version-summary@1`: 30 credits.

  Only the Copilot SDK harness (`HARNESS=copilot-sdk`) applies these caps. Copilot refuses a session limit below 30 AI credits, so the harness opens a session with a lower cap at 30 credits. The Atomic and remote harnesses take no credit limit.

## Built-in definitions

The following table lists the background job definitions registered in Chopin:

| Definition            | Trigger                                | Persisted input                                                                                             | Worker isolation                                                                                                |
| --------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `document-summary@1`  | Open, edit, restore, or MCP save       | Plan revision, source hash, generator version, `output:"description"`                                       | Private worker. It reads the source at runtime, and checks the revision and the hash again before it publishes. |
| `version-summary@1`   | Opening **History**                    | IDs and source hashes from the newest 20 editing sessions, without the sessions that already have summaries | Private worker (`HISTORY_MODEL`). It summarizes diffs into one-line session notes (30 AI credits).              |
| `research-evidence@1` | `/research` submitted                  | Workspace ID, initial turn, exact submitted brief                                                           | Public worker with only `web_search`, and no private document context.                                          |
| `research-answer@1`   | Evidence completes                     | Parent document snapshot, normalized public evidence, compatibility history                                 | Two private workers with no web: document analysis, and then report synthesis.                                  |
| `research-brief@1`    | Chat research offer created or updated | Offer generation, Chat sources, decision snapshots, earlier brief                                           | Private worker with no tools. It verifies the source IDs and the offer generation before it saves.              |

`version-summary@1` runs once for each set of sessions that History asks about. When that job fails, History asks again when someone opens it 10 minutes or more after the failure. Each failure in a row doubles the wait, up to 1 day. Only one job for a set of sessions is in the queue at a time.

A newer History request replaces the job of an older one, but an older request never replaces a newer request's job. Chopin reads where History's jobs are when a request arrives, before it reads the sessions. It queues the request's first job only while no job was queued since. It queues a retry only while the failed job is still the latest one for History. When a newer request queued a job after a request arrived, Chopin reads the sessions again, as for a request that arrives at that time, up to 3 times. So the newest sessions are summarized even when an older request queued its job first.

`document-summary@1` runs only when it is needed, with no backfill. Blank documents become `Empty document` without a model call. The Planner examines jobs with `list_background_jobs` and `read_background_job`, and treats artifacts as untrusted evidence.

## Research orchestration, archive, and storage

A submission of `/research` runs a pipeline of five steps across public and private workers:

1. The submission of `/research` saves the brief, and puts `research-evidence@1` in the queue.
2. The public worker searches with only the brief.
3. Validated evidence puts `research-answer@1` in the queue idempotently, with a snapshot of the parent document.
4. Two private workers with no web analyze the document and write the report.
5. Validated canonical MDX commits in one fenced transaction. It creates the child document at revision 0, and links the research card. Failures or cancellations create no child.

These rules apply to the lifecycle, the storage, and the UI:

- **Archive and deletion:** An archive pauses new descriptions and research requests, and lets active jobs settle. Publication still refuses archived parents. A deletion of a document blocks new claims, stops active attempts, cancels queued jobs, and cascades all rows in one step.
- **Tables:** `background_job_channels`, `background_job_targets`, `background_jobs`, and `background_job_artifacts`. New job types that stand alone need no database migration. Job rows stay until the parent document is deleted. There is no automatic TTL removal.
- **Browser visibility:** There is no generic Background Work page. The progress of research shows on inline cards. The internal `job:list`, `job:get`, `job:cancel`, and `job:changed` routes enforce read and write document access.

## Configuration

Only the exact value `off` turns these features off. A restart of the server applies changes, and deletes no stored rows. The following table lists each combination of flags:

| `AGENT` | `BACKGROUND_JOBS` | `WEB_RESEARCH` | Behavior                                                                 |
| ------- | ----------------- | -------------- | ------------------------------------------------------------------------ |
| `on`    | `on`              | `on`           | Descriptions, public web research, and private synthesis all run.        |
| `on`    | `on`              | `off`          | Descriptions and private synthesis run. No new public web searches.      |
| `off`   | `on`              | forced `off`   | The runner and the description scheduler are disabled. Stored rows stay. |
| any     | `off`             | forced `off`   | No background jobs run.                                                  |

Keep deprecated definitions registered while you disable their enqueue paths. As a result, old rows do not pause as `unregistered-type`.

## Common failure traps

Do not make these implementation mistakes when you add or edit jobs:

- A definition that you register but never put in the queue, or the removal of an old version while saved rows still refer to it.
- A `targetKey` that already has the prefix, or an `idempotencyKey` used again with different normalized input.
- Trust in job `origins`, instead of checks of authentication and permissions at routes or tools.
- Tokens, prompts, queries, document text, URLs, or raw provider errors in logs, progress, or diagnostics.
- The assumption that `JobRunner` enforces `maxAiCredits`, or confusion between `attempts` and `failures`.
- A job that ignores `execution.signal`, or that uses the live Planner conversation instead of an isolated worker.
- Private document context and `web_search` in one worker.
- Zero calls or two calls of the `commit()` of `publish()`, or a broadcast before the commit.
- A direct call of `storage.jobs.enqueue()` instead of `JobService`.

## Chat research offers and group turn-taking

The helper classifier of the server enforces these internal payload limits and admission thresholds. Independent server switches enable them:

- **Group turn-taking payload (`AGENT=on`, independent of `CONVERSATION_PLAN`):** Replies to one person skip the helper model. Group checks send the latest message, up to 10 recent messages, and a short excerpt of the document. They also send up to four open decision questions (24,000 characters at most).
- **Research-offer admission thresholds (`CONVERSATION_PLAN=on`):** These rules apply:
  - Explicit requests (≥90% explicit intent) need ≥70% external suitability.
  - Implied opportunities need ≥80% external suitability.
  - Each offer also needs sufficient significance, a clear subject, source evidence, and a question that is not resolved.
  - Message diagnostics show the exact scores, the thresholds, and a retry control.

## Test background jobs

Inject mock engines. Do not call live models. Cover strict codecs, public and private isolation, progress stages, citation validation, retries, claim loss, and shutdown. Run the job, research, and repository verification suites:

```bash
bun test packages/draft apps/server/src/conversation-plan apps/server/src/jobs apps/server/src/research
bun test
bun run test:postgres
bun run types
bun run ci
bun run build
bun run e2e
bun --bun node_modules/@playwright/test/cli.js test --config e2e/source/playwright.config.ts research-offers.native.ts
E2E_RESEARCH_OFFERS=1 bun run e2e research-conversation.e2e.ts --project chromium --workers 1
```

Mock classifier fixtures test the mechanics: sign-in, live synchronization, persistence, brief editing, and dismissal. Tests with live models are still necessary to judge the quality of classification on real language.

The primary background job implementation files are at these paths:

- Registry, service, and runner: `apps/server/src/jobs/registry.ts`, `service.ts`, `runner.ts`
- Built-in definitions: `apps/server/src/jobs/document-summary.ts`, `version-summary.ts`, `research-workspace.ts`, `research-brief.ts`
- Wiring and storage: `apps/server/src/main.ts`, `apps/server/src/agent/active-owner.ts`, `apps/server/src/storage/postgres/jobs.ts`, `apps/server/src/research/service.ts`
