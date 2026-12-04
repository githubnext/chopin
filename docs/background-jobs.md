# Background jobs and workers

Chopin's background job system runs durable, retryable work in PostgreSQL outside the live Planner chat session. Each job executes either plain TypeScript or one or more fresh, disposable AI sessions (**workers**).

> [!IMPORTANT]
> Only job types registered in Chopin's source code can run. Database rows store a job type name, version, and validated JSON input—never executable code. Adding a job type requires a code change and deploy.

This guide covers the framework, how to register a job definition, how public web search stays isolated from private documents, and how to test jobs. See [Hosted agent](hosted-agent.md) for the Planner and [Storage](storage.md) for database tables.

## Vocabulary

| Term              | Meaning                                                                                  |
| ----------------- | ---------------------------------------------------------------------------------------- |
| Definition        | Code-owned `JobDefinition` for one `type@version` pair.                                  |
| Job               | One persisted work row in PostgreSQL with normalized input and status.                   |
| Target            | Resource the job updates (such as a document or research request).                       |
| Target generation | Version number per target; a newer generation cancels older unfinished work.             |
| Attempt           | One claim by a runner (may end before execution if credentials or capacity are missing). |
| Failure           | An attempt that counts against `maxAttempts`.                                            |
| Claim generation  | Fencing token blocking expired or cancelled workers from saving late writes.             |
| Artifact          | Immutable, validated JSON output committed once on completion.                           |
| Worker            | Disposable execution session (optionally one isolated AI model session).                 |

Job counters are independent of document editing counters (Yjs epoch, document sequence, plan revision, storage revision, research revision, and task-graph counters).

## Architecture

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

- **`JobRegistry`:** Holds all registered versions and selects the highest version for new jobs.
- **`JobService`:** Enforces caller `origins`, canonical JSON, size caps, idempotency, supersession, artifact validation, and `publish()` hooks. Always enqueue through `JobService`, never `storage.jobs.enqueue()`.
- **`BackgroundJobStore`:** Performs atomic, fenced PostgreSQL transitions.
- **`JobRunner`:** Claims pending rows, resolves credentials, enforces concurrency limits, renews heartbeats, runs executors, and handles retries and shutdown.

## Registration checklist

1. Pick a lowercase hyphenated `type` name and start at `version: 1`.
2. Write strict `input` and `artifact` codecs that accept only exact expected keys and plain JSON.
3. Allow only the caller `origins` (`scheduler`, `planner`, `user`) needed; enforce auth at routes or tools.
4. Choose `credential: "active-planner"` (uses the document's Planner owner) or `"none"`.
5. Set `timeoutMs`, `maxAttempts`, `maxAiCredits`, `maxInputBytes`, and `maxArtifactBytes`.
6. Declare fixed `progress` stage labels (1–32 labels, ≤160 chars each) containing zero private or model text.
7. Honor `execution.signal` and `execution.deadline` inside `execute()` and clean up in `finally`.
8. For AI work, open fresh isolated workers with structured output schemas.
9. Add a `publish()` hook only when completion needs an external freshness gate.
10. Register every supported version explicitly in `apps/server/src/main.ts` (no folder scanning).
11. Enqueue via `enqueueScheduler()`, `enqueuePlanner()`, or `enqueueUser()` with an unprefixed `targetKey` and deterministic `idempotencyKey`.
12. Keep domain observers idempotent (in-memory callbacks are not a durable queue).
13. Add browser serialization (`apps/server/src/jobs/browser.ts`) only if the UI needs it (hidden by default).
14. Test codecs, permissions, retries, cancellation, claim loss, credentials, and publication.

## Definition contract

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

- **Strict codecs:** Reject unknown fields, normalize strings deterministically, enforce size limits, and return plain JSON (no `undefined`, `Date`, `NaN`/`Infinity`, or cycles). Even non-AI jobs require a positive `maxAiCredits`.
- **Versioning:** When changing stored input or artifact shape, add a new version and keep the old version registered while saved pending, paused, or running rows can reference it.
- **Idempotency and supersession:** `JobService` prefixes `targetKey` with `<type>:` automatically. Repeating `(channelId, idempotencyKey)` with identical normalized input returns the existing job (`repeated: true`); different input, target, origin, or version returns a conflict. A new `idempotencyKey` for the same `targetKey` bumps the target generation and cancels older unfinished jobs.

Minimal non-AI example:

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

1. `JobService` validates origin and input, supersedes older generations for the target, and inserts `pending` under the writer lease before emitting `job:changed`.
2. `JobRunner` claims rows with `FOR UPDATE ... SKIP LOCKED` (and reclaims expired running claims). Defaults: global concurrency `2`, per-owner concurrency `1`, 30 s claim TTL, 10 s heartbeat, 1 s poll interval, exponential backoff up to 5 min, 10 s shutdown grace.
3. Every write from a running job checks channel, job ID, `claim_owner`, claim generation, unexpired lease, and current target generation so late output from cancelled or expired attempts cannot commit.
4. `attempts` counts every claim; `failures` counts only errors spending `maxAttempts`. Recoverable states (credential rotation, capacity limits, shutdown) requeue without incrementing `failures`. Throw `JobExecutionError` for safe reason codes (up to 20 safe diagnostic fields—never tokens, prompts, queries, document text, URLs, paths, or raw upstream errors).

**Publication hooks (`publish()`):** Use only when completion needs an external freshness lock (for example, `document-summary@1` rechecks document revision and hash). Call `commit()` at most once; if `commit()` succeeds and `publish()` throws afterward, completion stands and the error logs.

## Credentials and isolated AI workers

- **`credential: "active-planner"`:** Reuses the document's existing Planner owner without claiming ownership (pausing as `owner-unavailable` if missing). Verifies session, credential revision, ownership generation, admission, repository ID, App installation, write role, and expiry before running.
  - Under `HARNESS=remote`, `jobPayer` (`apps/server/src/jobs/worker-payer.ts`) runs the worker on the attributing person's AI accounts. Unattributed jobs wait as `owner-unavailable`.
  - Under `HARNESS=copilot-sdk`, workers run on the payer's GitHub sign-in Copilot and wait while they are signed out.
- **`credential: "none"`:** Skips owner checks (`AGENT=off` still disables the runner).

Background workers never share the Planner's live session. Each stage runs a fresh disposable `HarnessAgent` with a structured output schema:

- **Model selection:** Workers on a person's AI accounts select `MODEL` or `HISTORY_MODEL` when offered, else their default or first model (failing with `models-unread` to retry if accounts cannot be read). Artifacts record the model used.
- **Private workers** declare `activeTools: []` (no web search, URL fetch, MCP, repo files, shell, or plugins).
- **Public research worker** receives only `web_search` (via GitHub Copilot MCP) and **only** the submitted brief with zero private document context. Citations must be canonical public HTTPS URLs returned in tool citation metadata; Chopin never fetches cited URLs.
- **Web-search budgeting:** Setup checks classify failures as `web-search-credential-rejected` (401/403), `web-search-not-offered`, or `web-search-unavailable` (logging token prefix `ghu_`/`gho_` and a 160-char sanitized summary to server logs only). Each `web_search` call has a 3-minute limit; an attempt allows up to 4 calls within `RESEARCH_EVIDENCE_TIMEOUT_MS` (default 10 minutes), stops starting calls with <90 s left, leaves a 30 s submission margin, and retries once (2 attempts, 30 AI credits each).
- **Executor-owned credit caps:** `JobRunner` does not enforce `limits.maxAiCredits`; executors cap their own disposable sessions (`document-summary@1`: 64 credits across chunk/reduce; research stages: 30 credits each).

## Current definitions

| Definition            | Trigger                             | Persisted input                                                             | Worker isolation                                                                                  |
| --------------------- | ----------------------------------- | --------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `document-summary@1`  | Open, edit, restore, or MCP save    | Plan revision, source hash, generator version, `output:"description"`       | Private worker; reads source at runtime and rechecks revision/hash before publishing              |
| `version-summary@1`   | Opening History                     | Up to 20 unsummarized recent version IDs and source hashes                  | Private worker (`HISTORY_MODEL`); summarizes diffs into one-line session notes (4 AI credits max) |
| `research-evidence@1` | `/research` submitted               | Workspace ID, initial turn, exact submitted brief                           | Public worker with `web_search` only; zero private document context                               |
| `research-answer@1`   | Evidence completes                  | Parent document snapshot, normalized public evidence, compatibility history | Two no-web private workers (document analysis, then report synthesis)                             |
| `research-brief@1`    | Chat research offer created/updated | Offer generation, Chat sources, decision snapshots, prior brief             | Private no-tool worker; verifies source IDs and offer generation before saving                    |

`document-summary@1` runs lazily with no backfill; blank documents become `Empty document` without calling a model. The Planner inspects jobs with `list_background_jobs` and `read_background_job`, treating artifacts as untrusted evidence.

## Research orchestration, archive, and storage

1. Submitting `/research` saves the brief and queues `research-evidence@1`.
2. The public worker searches using only the brief.
3. Validated evidence idempotently queues `research-answer@1` with a parent document snapshot.
4. Two no-web private workers analyze the document and synthesize the report.
5. Validated canonical MDX commits in one fenced transaction creating the child document (at revision 0) and linking the research card. Failures or cancellations create no child.

**Archive and deletion:** Archiving pauses new descriptions and research requests while letting active jobs settle (publication still refuses archived parents). Deleting a document blocks new claims, aborts active attempts, cancels queued jobs, and cascades all rows atomically.

**Tables:** `background_job_channels`, `background_job_targets`, `background_jobs`, and `background_job_artifacts`. Standalone new job types need no migration. Job rows persist until the parent document is deleted (no automatic TTL pruning).

**Browser visibility:** There is no generic Background Work page; research progress shows on inline cards. Internal `job:list`, `job:get`, `job:cancel`, and `job:changed` routes enforce read/write document access.

## Configuration

Only the exact value `off` disables these flags (restarting the server applies changes without deleting rows):

| `AGENT` | `BACKGROUND_JOBS` | `WEB_RESEARCH` | Behavior                                                           |
| ------- | ----------------- | -------------- | ------------------------------------------------------------------ |
| `on`    | `on`              | `on`           | Descriptions, public web research, and private synthesis all run   |
| `on`    | `on`              | `off`          | Descriptions and private synthesis run; no new public web searches |
| `off`   | `on`              | forced off     | Runner and description scheduler disabled; stored rows stay intact |
| any     | `off`             | forced off     | No background jobs run                                             |

Keep deprecated definitions registered while disabling enqueue paths so old rows do not pause as `unregistered-type`.

## Common failure traps

- Registering a definition without enqueuing it, or removing an old version while saved rows still reference it.
- Passing an already-prefixed `targetKey`, or reusing an `idempotencyKey` with different normalized input.
- Trusting job `origins` instead of checking auth and permissions at routes or tools.
- Logging or saving tokens, prompts, queries, document text, URLs, or raw provider errors in progress or diagnostics.
- Assuming `JobRunner` enforces `maxAiCredits`, or confusing `attempts` with `failures`.
- Ignoring `execution.signal`, or reusing the live Planner conversation instead of opening an isolated worker.
- Mixing private document context and `web_search` in one worker.
- Calling `publish()`'s `commit()` zero or two times, or broadcasting before committing.
- Calling `storage.jobs.enqueue()` directly instead of `JobService`.

## Testing and implementation points

```bash
bun test apps/server/src/jobs apps/server/src/research
bun test
bun run test:postgres
bun run types
bun run ci
bun run e2e
```

Inject mock engines rather than calling live models, covering strict codecs, public/private isolation, progress stages, citation validation, retries, claim loss, and shutdown.

- Registry, service, and runner: `apps/server/src/jobs/registry.ts`, `service.ts`, `runner.ts`
- Built-in definitions: `apps/server/src/jobs/document-summary.ts`, `version-summary.ts`, `research-workspace.ts`, `research-brief.ts`
- Wiring and storage: `apps/server/src/main.ts`, `apps/server/src/agent/active-owner.ts`, `apps/server/src/storage/postgres/jobs.ts`, `apps/server/src/research/service.ts`
