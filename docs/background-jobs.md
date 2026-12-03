# Background jobs and workers

Chopin's background job system runs durable, retryable work in PostgreSQL outside the live Planner chat session. Each job runs either plain TypeScript code or one or more fresh, isolated AI model sessions (called **workers**). Workers are disposable and separate from the document's Planner chat, external coding agents, or plugins.

> [!IMPORTANT]
> Only job types registered directly in Chopin's source code can run. Database rows store a job type name, version, and validated JSON input, never executable code. Adding a new job type requires a code change and deployment.

This guide explains how the background job framework works, how to register a new job definition, and how document descriptions and multi-stage research keep private data isolated from public web search. See [Hosted agent](hosted-agent.md) for the main Planner and [Storage](storage.md) for the database model.

## Vocabulary

| Term                            | Plain meaning                                                                                   |
| ------------------------------- | ----------------------------------------------------------------------------------------------- |
| Definition                      | The code-owned `JobDefinition` for one `type@version` pair.                                     |
| Job                             | One saved work request in PostgreSQL with normalized input and status.                          |
| Target                          | The resource the job updates (such as a document or a research request).                        |
| Target generation               | Version number for a target's work; a newer generation cancels older unfinished generations.    |
| Attempt                         | One time a runner claims a job (may end before running if credentials or capacity are missing). |
| Failure                         | An attempt that counts against the retry limit (`maxAttempts` compares against `failures`).     |
| Claim generation                | Fencing counter that blocks an expired or cancelled worker from saving late results.            |
| Artifact                        | The immutable, validated JSON output written once when a job finishes.                          |
| Worker                          | A fresh, disposable execution session (optionally backed by an isolated AI model session).      |
| Background-job channel revision | Notification counter for job changes on a document, separate from document editing counters.    |

These job counters are independent of document editing counters (Yjs epoch, document sequence, plan revision, storage revision, research revision, and implementation graph counters).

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

Each component has one clear responsibility:

- **`JobRegistry`:** holds every registered job version and picks the highest version for newly created jobs.
- **`JobService`:** enforces allowed callers ("origins"), canonical JSON, size limits, idempotency fingerprints, queueing, cancellation, artifact validation, and publication hooks. Always enqueue through `JobService`, never directly through `storage.jobs.enqueue()`.
- **`BackgroundJobStore`:** performs atomic, fenced state transitions in PostgreSQL.
- **`JobRunner`:** polls and wakes for pending work, resolves credentials, enforces concurrency caps, renews claim heartbeats, runs executors, and manages retries and graceful shutdown.
- **Executor:** implements the job's logic and enforces worker tool boundaries.

## Registration checklist

Follow these steps when adding a new background job type:

1. Pick a stable lowercase hyphenated `type` name and start at `version: 1`.
2. Write strict, deterministic `input` and `artifact` codecs (validators).
3. Allow only the caller `origins` (`scheduler`, `planner`, `user`) you actually need, and check user permissions at the route, socket, or tool boundary.
4. Choose `credential: "active-planner"` (uses the document's Planner owner) or `"none"`. For user-triggered `active-planner` jobs, establish or check ownership before queueing.
5. Set timeout, retry limit (`maxAttempts`), aggregate AI credit cap (`maxAiCredits`), and input/artifact byte limits.
6. Declare fixed code-owned `progress` labels containing zero private or model-generated text.
7. Honor `execution.signal` and `execution.deadline` inside `execute()`, cleaning up resources in `finally`.
8. For AI work, open fresh isolated workers using structured output schemas.
9. Add a `publish()` hook only when completion must check an external freshness gate.
10. Register every supported version in `apps/server/src/main.ts`.
11. Call the matching `JobService.enqueue*()` method from your scheduler, route, or tool, passing an unprefixed `targetKey` and stable `idempotencyKey`.
12. Add idempotent domain reconciliation if completion updates another table or creates a child document.
13. Add browser or Planner visibility only if needed (new types are hidden by default).
14. If adding new database tables, update both PostgreSQL and memory adapters, migrations, and shared storage contract tests.
15. Test codecs, permissions, retries, cancellation, credentials, publication, and UI paths.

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

At startup, `JobRegistry` verifies that types and stage names are lowercase hyphenated IDs, versions and limits are positive safe integers, labels and descriptions are non-empty, `origins` is non-empty and unique, `progress` defines 1 to 32 labels (at most 160 characters each), and every `type@version` is unique. `label` and `description` are internal catalog metadata and never create UI automatically.

### Strict codecs

Input and artifact codecs act as security and schema boundaries:

- Accept only exact expected keys and reject unknown fields.
- Normalize strings and collections deterministically and enforce length/size limits.
- Return plain JSON only (no `undefined`, `Date`, class instances, non-finite numbers, sparse arrays, or cycles).
- Validate provenance and references rather than trusting raw model output.

`JobService` canonicalizes JSON (sorting keys, checking depth and UTF-8 bytes) before and after parsing. When changing a stored contract, introduce a new version and keep the old version registered while any saved pending, paused, or running jobs might still reference it. New requests use the highest version; the runner executes each row with its exact stored version.

## Minimal definition

A small example of a non-AI job definition:

```ts
import { JobExecutionError } from "./registry";

import type { JsonValue } from "../storage/model";
import type { JobDefinition } from "./registry";

type ExampleInput = {
	resourceId: string;
};

type ExampleArtifact = {
	resourceId: string;
	result: string;
};

async function analyze(
	resourceId: string,
	signal: AbortSignal,
	deadline: Date,
): Promise<string> {
	if (signal.aborted || Date.now() >= deadline.getTime()) {
		throw new Error("analysis stopped");
	}
	return `Analyzed ${resourceId}`;
}

function record(value: JsonValue): Record<string, JsonValue> {
	if (!value || typeof value !== "object" || Array.isArray(value)) {
		throw new Error("expected object");
	}
	return value;
}

function input(value: JsonValue): ExampleInput {
	let item = record(value);
	let resourceId = typeof item.resourceId === "string" ? item.resourceId.trim() : "";
	if (Object.keys(item).length !== 1 || !resourceId || resourceId.length > 128) {
		throw new Error("invalid example input");
	}
	return { resourceId };
}

function artifact(value: JsonValue): ExampleArtifact {
	let item = record(value);
	if (
		Object.keys(item).length !== 2
		|| typeof item.resourceId !== "string"
		|| typeof item.result !== "string"
		|| item.result.length > 4_000
	) throw new Error("invalid example artifact");
	return { resourceId: item.resourceId, result: item.result };
}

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
		input: { parse: input },
		artifact: { parse: artifact },
		async execute(execution) {
			await execution.progress("analyze", "started");
			if (execution.signal.aborted) {
				throw new JobExecutionError("analysis-cancelled");
			}
			let result = await analyze(
				execution.input.resourceId,
				execution.signal,
				execution.deadline,
			);
			await execution.progress("analyze", "completed");
			return artifact({ resourceId: execution.input.resourceId, result });
		},
	};
}
```

Even non-AI jobs currently require a positive `maxAiCredits` value as catalog metadata.

## Register a definition

Register every active version explicitly in `apps/server/src/main.ts` (there is no automatic folder scanning):

```ts
let definitions: JobDefinition[] = [];
if (config.backgroundJobs) {
	definitions.push(exampleDefinition());
}
let jobRegistry = new JobRegistry(definitions);
```

Enqueue jobs using the method matching the caller:

```ts
let result = await jobs.enqueueUser({
	channelId,
	type: "example-analysis",
	targetKey: resourceId,
	idempotencyKey: `example-analysis:${requestId}`,
	input: { resourceId },
});
```

| Method               | Caller type                                     |
| -------------------- | ----------------------------------------------- |
| `enqueueScheduler()` | Internal scheduler or coordinator               |
| `enqueuePlanner()`   | Planner tool or Planner-initiated domain action |
| `enqueueUser()`      | Explicit authenticated user request             |

Origins record provenance only; they do not replace authentication or permission checks at the route or tool boundary. Pass `targetKey` without the job type prefix (`JobService` automatically prefixes `resource-id` to `example-analysis:resource-id`).

### Idempotency and supersession

- **Idempotency key:** unique per channel. Repeating the same key with the same normalized input returns the existing job (`repeated: true`); repeating it with different input, target, origin, or version returns a conflict.
- **Target generation:** a new idempotency key for the same `targetKey` bumps the target generation and cancels older pending, paused, or running jobs for that target. Consumers must ignore artifacts from superseded generations.
- Base `idempotencyKey` on the request identity and `targetKey` on the resource identity (never on timestamps).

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

Execution flow:

1. `JobService` validates origin and input, computes the fingerprint, supersedes older generations for the same target, and inserts a `pending` row under the writer lease before publishing `job:changed`.
2. `JobRunner` claims pending rows with `FOR UPDATE ... SKIP LOCKED` (or reclaims expired running claims).
3. The runner resolves the exact stored definition version, re-parses the stored input, checks credentials and concurrency limits, and invokes `execute()` with cloned input, abort signal, deadline, and progress callback.
4. `JobService` validates the returned artifact, runs any `publish()` hook, commits `completed` plus the immutable artifact atomically under the claim fence, and notifies observers.

Default runner settings: global concurrency `2`, per-owner concurrency `1`, 30-second claim TTL, 10-second heartbeat, 1-second poll interval, exponential retry backoff up to 5 minutes, and 10-second shutdown grace period.

### Claims and late output

Every write from a running job checks channel, job ID, runner process ID (`claim_owner`), claim generation, unexpired lease, and current target generation. If a job is cancelled, superseded, timed out, or revoked while its worker is still running, fencing blocks any late progress or artifact from saving. Executors must still check `execution.signal` and `execution.deadline` and clean up resources in `finally` so external work does not leak.

### Attempts and retries

- `attempts` counts every claim; `failures` counts only errors that spend retry budget (compared against `maxAttempts`).
- Recoverable conditions such as credential rotation, capacity limits, or server shutdown requeue the job without incrementing `failures`.
- Throw `JobExecutionError` to record a safe, code-owned reason code; unclassified errors save as `attempt-error`.

### Progress and diagnostics

Progress stages use only labels declared in the definition (`started`, `completed`, and best-effort `interrupted`, up to 32 stored entries). Neither durable progress/reason codes nor log-only diagnostics (`execution.diagnostic()`) may contain prompts, model prose, search queries, document text, URLs, credentials, file paths, or raw upstream error bodies.

`JobExecutionError` accepts up to 20 safe structured diagnostic fields (booleans, non-negative integers, or short token strings). Unrecognized reason codes display generically in the browser.

**Public web-search budgeting and diagnostics:**

- Before searching, the public research stage connects to GitHub MCP and lists tools, classifying setup errors as `web-search-credential-rejected` (HTTP 401/403), `web-search-not-offered` (no `web_search` tool), or `web-search-unavailable` (other errors). Setup failures log the credential prefix (`ghu_` or `gho_`, never the token) and a sanitized 160-character error summary to the server console only.
- Each `web_search` call has a 3-minute limit (upstream runs an AI search agent, so valid replies can take over a minute). One evidence attempt allows up to 4 calls, stops starting new calls when under 90 seconds remain on `RESEARCH_EVIDENCE_TIMEOUT_MS` (default 10 minutes), and clamps each call's timeout to leave a 30-second margin for submission.
- An attempt retries once (2 attempts, up to 30 AI credits each, 60 total) and fails with `web-search-failed` only if zero calls succeeded (or `web-search-authorization-timeout` if auth stalls). Partial prose is never published after the deadline. See [Self-hosting troubleshooting](self-hosting.md#troubleshooting) for operator remediation steps.

## Publication hooks

Add an optional `publish({ job, artifact, commit })` hook only when saving the final artifact requires an external freshness lock (for example, `document-summary@1` rechecks that the document revision and hash have not changed before committing). The hook must invoke `commit()` at most once while active; if `commit()` succeeds and the hook throws afterward, completion still stands and the error is logged. Domain observers that react after completion must be idempotent because in-memory observer callbacks are not a durable queue.

## Credentials and ownership

- **`credential: "active-planner"`:** reuses the document's existing Planner owner and Copilot entitlement via `ActiveOwnerBindings` without claiming ownership itself. If no valid owner is active, the job pauses as `owner-unavailable`. Before running, Chopin verifies session, credential revision, ownership generation, admission, repository ID, GitHub App installation, write role, and expiry. Stored claim bindings contain only IDs and revisions, never raw tokens. Under `HARNESS=remote`, whose model work runs in the attached client, the credential also names `payer`, whoever caused the work (`jobPayer` in `apps/server/src/jobs/worker-payer.ts`), and the worker's session runs on that person's AI accounts; under `HARNESS=copilot-sdk` it runs on their own GitHub sign-in's Copilot, and waits while they aren't signed in; where the client runs each person's work on their own accounts, a job nobody can be named for waits as `owner-unavailable` (see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- **`credential: "none"`:** skips owner checks. Note that setting `AGENT=off` still disables the entire job runner.

## Model-backed workers

Background workers never share the Planner's conversation session. Each stage runs its own named `HarnessAgent` with a fresh disposable session and fixed structured output schema: four agents for research (public evidence, private document analysis, private report synthesis, and private answer synthesis), `summaryAgent` for document descriptions, and `researchBriefAgent` for Chat research offers.

Where work runs on its payer's own AI accounts, a worker names its model from their accounts' models (`workerCredential`, `runModel`): the operator's `MODEL` or `HISTORY_MODEL` where those offer it, else their default, else their first. Where their models can't be listed, the job fails with `models-unread` before any session opens and is tried again. The machine's own person's worker names none instead, so their machine runs its default, and under `HARNESS=copilot-sdk` the configured model goes as it is, so their own Copilot decides, as for a Chat turn. The artifact records the model that ran.

### Private worker

Private workers declare an empty tool list (`activeTools: []`), giving them zero access to MCP servers, web search, URL fetch, repository files, shells, or plugins. They can finish only by returning valid structured output.

### Public research worker

Only the public evidence worker receives the `web_search` tool (via GitHub MCP), and it receives **only** the submitted brief with zero private document content. Accepted citations must be canonical public HTTPS URLs returned in tool citation metadata (bare URLs typed by the model are ignored), and Chopin never fetches cited URLs itself. Never combine private document context and web search in the same worker.

### Executor-owned limits

`JobRunner` does not automatically enforce `limits.maxAiCredits`; each model-backed executor must cap its own per-session credit budgets so their sum stays within `maxAiCredits`:

- `document-summary@1` shares one 64-credit disposable session across its chunk and reduction turns.
- Each research stage runs in a fresh 30-credit session (60 credits across the two initial answer stages).

Always recheck `credential.authorize`, observe abort signals, and destroy the harness session in `finally`.

## Current definitions

| Definition            | Production trigger                     | Persisted input                                                                  | Worker isolation                                                                                               |
| --------------------- | -------------------------------------- | -------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------- |
| `document-summary@1`  | Open, edit, restore, or MCP save       | Plan revision, source hash, generator version, `output:"description"` (no prose) | Private worker; loads source at runtime and verifies revision/hash before publishing                           |
| `version-summary@1`   | Opening document History               | Up to 20 unsummarized recent version IDs and source hashes                       | Private worker (`HISTORY_MODEL`); summarizes block diffs into one-line session descriptions (4 AI credits max) |
| `research-evidence@1` | Research request submitted             | Workspace ID, initial turn, exact submitted brief                                | Public worker with `web_search` only; zero private document context                                            |
| `research-answer@1`   | Evidence job completes                 | Parent document snapshot, normalized public evidence, compatibility history      | Two no-web private workers (document analysis, then report synthesis) with structured output                   |
| `research-brief@1`    | Chat research offer created or updated | Offer generation, selected Chat sources, decision snapshots, prior brief         | Private no-tool worker; verifies source IDs and offer generation before saving                                 |

`document-summary@1` runs lazily (debounced after edits, or on open/restore/MCP save) whenever an active Planner owner is available, with no database-wide backfill. Blank documents produce `Empty document` without calling a model. Descriptions project into sidebar metadata without advancing document revisions or `updatedAt`, and stay separate from MCP creation briefs and Chat transcripts. The Planner can inspect jobs with `list_background_jobs` and `read_background_job`, treating artifacts as untrusted evidence.

## Research request orchestration

1. Submitting `/research` saves the exact brief and stable request ID, ensures Planner ownership if needed, and queues `research-evidence@1` immediately.
2. The public evidence worker searches using only the brief (zero private document content).
3. When evidence validates, Chopin idempotently queues `research-answer@1` with a snapshot of the parent document.
4. Two no-web private workers analyze the parent document and synthesize the final report.
5. After converting and validating canonical MDX, one fenced database transaction creates the child document and links it to the research card.
6. Failures or cancellations publish no child; explicit retries keep the same brief and request ID while starting a fresh evidence generation.

Here, **private** means never exposed to public web search; private worker inputs are still sent to the configured AI model provider under the active owner's credentials.

## Archive and deletion

- **Archiving a document:** suspends document-description scheduling and blocks new research requests or retries, while letting already-started jobs settle cleanly (publication still rechecks that the parent is active, so an archived document never gains a new child).
- **Deleting a document:** blocks new claims for that channel, aborts running attempts, cancels pending/paused/running jobs, waits briefly, closes the room, and cascades all channel-owned job and research rows atomically.

## Storage and retention

Adding a standalone job type requires no database migration because the generic tables handle it:

- `background_job_channels` (channel invalidation counter)
- `background_job_targets` (current target generations)
- `background_jobs` (requests, claims, normalized inputs, progress, safe failure reasons)
- `background_job_artifacts` (immutable completed JSON outputs)

Add a migration only when introducing domain-specific tables. Never modify an applied migration (checksums fail startup). See [Storage](storage.md#postgresql-schema). Note that job inputs and artifacts stay stored until their parent document is deleted (there is no automatic TTL pruning).

## Browser and Planner integration

Chopin has no generic "Background Work" screen; research progress renders directly inside the inline research card (`queued`, `searching`, `analyzing`, `writing`, `publishing`, `ready`, `failed`, or `cancelled`). Internal `job:list`, `job:get`, `job:cancel`, and `job:changed` routes remain available (readers can list/read; writers can cancel active user-origin research jobs). New job types are invisible in the UI unless you explicitly add browser serialization (`apps/server/src/jobs/browser.ts`) and protocol types (`packages/protocol/job.d.ts`).

## Configuration

Only the exact value `off` disables these environment flags (changes require a server restart and never delete stored rows):

| `AGENT` | `BACKGROUND_JOBS` | `WEB_RESEARCH` | Behavior                                                                                |
| ------- | ----------------- | -------------- | --------------------------------------------------------------------------------------- |
| on      | on                | on             | Document descriptions, public research evidence, and private research synthesis all run |
| on      | on                | off            | Document descriptions and private research synthesis run; no new public web searches    |
| off     | on                | forced off     | Runner and description scheduler disabled; stored jobs and descriptions remain intact   |
| any     | off               | forced off     | No background jobs execute                                                              |

Keep deprecated job definitions registered while disabling their enqueue paths so old rows do not pause as `unregistered-type`.

## Common failure traps

- Registering a definition without adding a caller that enqueues it, or removing an old version while saved jobs still reference it.
- Passing an already-prefixed `targetKey` or reusing an `idempotencyKey` with different normalized input.
- Trusting stamped job origins instead of enforcing authentication and repository permissions at routes or tools.
- Logging or storing tokens, prompts, queries, document text, URLs, or raw provider errors in progress or diagnostics.
- Assuming `JobRunner` enforces `maxAiCredits`, or confusing `attempts` with `failures` against `maxAttempts`.
- Ignoring `execution.signal` or reusing the live Planner conversation instead of opening a fresh isolated worker.
- Giving a private worker external tools, or giving one worker both private document context and web search.
- Calling `publish()`'s `commit()` zero times, twice, or too late, or broadcasting state before committing to PostgreSQL.
- Calling `storage.jobs.enqueue()` directly instead of `JobService`.

## Testing

```bash
# Focused job and research suites
bun test apps/server/src/jobs apps/server/src/research

# Full unit suite (memory adapter)
bun test

# Real PostgreSQL contract, fencing, and migrations
bun run test:postgres

# Types and CI checks
bun run types
bun run ci

# Browser integration tests (run with AGENT=off and seeded job states)
bun run e2e
```

Inject mock engines in definition tests rather than calling live models, covering strict codecs, public/private context isolation, progress stages, citation validation, retries, timeouts, claim loss, and shutdown.

## Main implementation points

- Definition registry and service: `apps/server/src/jobs/registry.ts`, `apps/server/src/jobs/service.ts`
- Runner, claims, and retries: `apps/server/src/jobs/runner.ts`
- Built-in definitions: `apps/server/src/jobs/document-summary.ts`, `apps/server/src/jobs/research-workspace.ts`, `apps/server/src/jobs/document-description.ts`
- Wiring and ownership: `apps/server/src/main.ts`, `apps/server/src/agent/active-owner.ts`, `apps/server/src/harness/agents.ts`
- Storage and research orchestration: `apps/server/src/storage/model.ts`, `apps/server/src/storage/port.ts`, `apps/server/src/storage/postgres/jobs.ts`, `packages/protocol/job.d.ts`, `apps/server/src/research/service.ts`
