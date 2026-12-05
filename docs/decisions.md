# Decisions

This guide explains how Decisions work in Chopin—how teams and the Planner open, draft, explore, and settle decisions, how the global Decisions inbox behaves, how external agents answer decisions over Model Context Protocol (MCP), and how `CONVERSATION_PLAN` raises decision cards from Chat. It is for Chopin writers, external agent authors, and contributors. For Decisions inbox HTTP endpoints, see [Decisions inbox](channels.md#decisions-inbox); for Chat research offers, see [Chat](chat.md).

Decisions store a team's answers to open questions and accepted comments as attributed records separate from document prose. Use a **Decision** for a choice people must make (such as "How should onboarding work?"). Use repository reading or `/research` for factual questions.

When a person or the Planner opens a decision, it appears as an open card in the **Decisions** tab and beside the related document section. Anyone with write access can draft an answer together in real time:

- **Choice decisions:** List selectable options (single-choice or multi-choice) and can include a criteria comparison table.
- **Written decisions:** Provide a shared text field for a free-form answer.

Click **Save** to settle a decision (on a phone, the shared **Save** bar submits every answer you edited). Chopin records who settled it and when. Drafts, Planner suggestions, and Chat agreement never settle a decision on their own.

Click **Reopen** to reconsider a settled decision; the prior answer stays in history while the team drafts a new one. Click **Discard** to set a decision aside while keeping its history. Questions keep their original wording so reopening never quietly changes what was asked.

## Planner decision tools

The Planner creates decisions with three tools:

- **`open_decisions`:** Opens up to 10 choice or written decisions beside provisional passages and returns immediately. Stable keys reuse cards on retry and reject mismatched reuse. Discarded cards are never recreated under the same key. If a target paragraph changed since the last read, Chopin asks the Planner to re-read before placing cards. Stopping the Planner keeps already-saved cards.
- **`open_decision`:** Creates one open written decision and returns immediately, anchored at a named heading or paragraph (or the first section).
- **`ask`:** Pauses the Planner turn until a person submits a choice or written answer (`response: "text"`, empty `options`, `multiple: false`).

### What happens when you save a decision

Saving a decision triggers up to two follow-up actions:

1. **Document prose update:** For decisions tied to specific passages, Chopin queues a background update to weave the saved answer into those passages while preserving answers from other decisions sharing them. If the passage was deleted or became ambiguous, the update fails cleanly rather than guessing.
2. **Planner turn:** When you save an answer to a decision the Planner opened, Chopin can start its runner and send the answer to the Planner. Drafting an answer doesn't start a runner. Answers saved within 5 seconds (up to 30 seconds after the first) batch into one turn, and Chat posts a short notice such as `@ana answered 3 decisions`. Answers wait in storage until an authorized Planner is available and never deliver twice.
   - **Browser Save authority:** Runs under whoever saved the earliest still-standing answer, allowing `create_document` or `orchestrate` under their write access.
   - **No delegated authority:** Agent-submitted answers (through MCP `answer_decision` or `orchestrate`), answers delivered after a server restart, or answers older than 1 hour run without person authority. Ask the Planner in Chat instead.

When the Planner rewrites a section directly, `anchor_plan` re-links existing decisions (up to eight blocks per passage). When an external agent replaces the document through MCP `update_document`, cards stay linked to their surviving block (or the nearest preceding heading).

## Option previews and criteria

Choice cards support visual previews and structured comparison matrices:

- **Option previews:** Choice options can include a framed `preview` Markdown block beneath the label and description—uploaded images, Mermaid diagrams, compact tables, or short code snippets (up to 16,000 characters). The Planner uploads images through `upload_plan_image` (up to 1 MiB, alt text required); only document readers can view them. Clicking an image zooms it without selecting the option.
- **Criteria matrix:** Choice decisions can include up to five named **criteria** (up to 40 characters each) as columns against options as rows. Any writer can add criteria while the decision is open (no duplicates; existing criteria can't be edited or removed) and mark cells **Yes**, **Partly**, or **No**. Cell marks sync live, stay optional for saving, and are never filled in by the Planner. Settling saves the matrix with the answer; reopening archives it in history.

## Explore a decision

Every open decision in a top-level document has a **Research** menu with three ways to gather evidence before settling:

- **Research the web:** Starts background web research from an optional prompt.
- **Investigate the codebase:** Runs an investigation on the hosted runner pool (disabled with a reason if no runner is available).
- **Ask someone:** Pings a teammate in Chat to share their take (tagged **Supports** or **Objects** under **Takes**; only the asked person can submit it).

While research or an investigation runs, the button switches to a status badge with **Stop** while **Save** stays usable. Only the person who started a finding or asked a teammate can stop it. Decisions keep up to 20 findings (dropping the oldest completed research or investigation first while keeping active work and takes) and feed completed findings into follow-up prose updates.

## Decision pages, rationale, and collapsing

Use these document views to inspect detail, record rationale, and manage long decision lists:

- **Expand decision:** Click **Expand decision** on any top-level document decision to open it as a full-page child document showing status (**Open**, **Exploring**, **Waiting for**, **Settled**), the question and options, **Findings**, **Takes**, and shared **Notes**. Decisions inside child documents can't expand further.
- **A settled decision's why:** Every settled decision has a one-sentence **why** (up to 300 characters) that any writer can add, edit, or clear. Chopin drafts one automatically when an authorized Planner is available, never overwriting human edits or clears. Reopening moves the previous **why** into history.
- **Collapsing cards:** Collapse individual cards in the **Decisions** tab or use **Collapse all** and **Expand all** (saved per browser). Collapsed open cards appear as a compact list; following a direct link expands the target card. Collapsing affects only your browser view.

## Collaboration and persistence

Creating a decision commits the record, shared draft, and document link before broadcasting. Saving checks the current draft revision so stale tabs can't overwrite newer edits. Reconnecting restores shared drafts, and reopening or discarding preserves the full answer history.

## Decisions inbox

The global **Decisions** tab gathers every open decision card across your sidebar projects (including child documents, excluding archived documents), newest asked first. It counts cards rather than questions, rechecks GitHub read access on every request, tracks per-person seen state (reopened cards become unread again), and updates live over `/ws/sidebar`.

The inbox supports these actions:

- **Saving from the inbox:** Enforces write access, active document status, and revision checks, and refuses to overwrite an unsaved human draft in the document. If two people save at once, the first wins and the inbox card clears with **Answered elsewhere**. Saving triggers the same Planner turn, prose update, and rationale draft under your sign-in, holding the document loaded briefly (up to 10 minutes) while work runs. Reading a card starts no work. Open the document to discard a card or add an option.
- **Past decisions:** Listed after open decisions with **Show more past decisions** pagination. Each row shows the chosen answer (or **Discarded**, **Cancelled**, or **Expired**) and opens read-only with **Open in document** (`K` and `J` step through open decisions only).
- **Search:** **Search decisions** filters open and past decisions live and queries the server for older settled decisions matching every word (up to 10 words, 200 characters) across title, question, answer, project, or document. Press `⌘K` (macOS) or `Ctrl+K` (Linux and Windows) for document search. See [Decisions inbox](channels.md#decisions-inbox).

## Read and answer over MCP

External agents on `/mcp` (and `orchestrate` `decisions` and `answer`) follow the same rules as the browser:

- **`read_document`:** Accepts `includeDecisions`, `decisionStatus` (`"all"`, one status, or a list), and `decisionOrigin` (`"planner"`, `"conversation"`, or `"human"`), returning matching cards, revisions, draft flags, settled answers, and document-wide counts.
- **`answer_decision`:** Takes a decision or question ID, open revision, `idempotencyKey`, and answer (`optionIds`, `text`, or `answers`). It refuses to overwrite an unsaved human draft (`draft-in-progress`), deduplicates retries, and triggers the same Planner follow-up as **Save**. See [Answering decisions with `answer_decision`](local-agent-mcp.md#answering-decisions-with-answer_decision).

## Decisions raised from Chat (`CONVERSATION_PLAN`)

When `CONVERSATION_PLAN=on` is set on the server (default `off`), Chopin analyzes Chat messages to raise sourced decision cards and attach options, reasons, constraints, support, or objections—without settling anything automatically. Startup requires a helper model (`DECISIONS_MODEL`, or `JEV_API_KEY` for `typesafe/jev-latest`, or `OPENAI_API_KEY` for `openai-decisions/gpt-6-luna`; `DECISIONS_TIMEOUT_MS` defaults to `30000` ms, range `100`–`60000` ms). `CONVERSATION_PLAN` runs independently of `AGENT=off` and separately from [research offers](chat.md#research-offers-from-chat).

The following flow shows how Chat messages and saves move through `CONVERSATION_PLAN`:

```text
Saved Chat message
  → durable analysis queue (outside the document lock)
  → bounded exact source-span classification
  → policy validates attribution, target, and transitions
  → events and pending effects commit to the channel sidecar
  → effects create or update cards and enqueue scoped Planner work

Human Save
  → decision record, projection, and pending work commit
  → card action mirrors into conversation history
  → scoped Planner updates prose for that decision generation
```

`CONVERSATION_PLAN` enforces these boundaries and limits:

- **Records own decisions:** Classifier suggestions never settle a decision; saving always requires an authorized action, preserving stable option IDs and history across reopen, discard, and retry.
- **Exact source quotes:** Quoted spans reference saved Chat message offsets; generated labels never masquerade as a person's exact words.
- **Commit before publishing:** Fenced commits precede broadcasts; stale classification results recheck state before committing so they never overwrite intervening human edits.
- **Known limits:** Interrupted multi-step Planner refinements can leave earlier durable edits behind. Useful discussion can remain unapplied, and mock fixture suites verify mechanics rather than live model semantic quality.

### Implementation entry points

The following table lists the primary source files for Decisions and `CONVERSATION_PLAN`:

| Responsibility                       | Entry points                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Classifier transport and config      | [jev.ts](../apps/server/src/conversation-plan/jev.ts), [config.ts](../apps/server/src/config.ts)                                                                                                                                                                                          |
| Source spans, interpretation, policy | [quotes.ts](../apps/server/src/conversation-plan/quotes.ts), [interpret.ts](../apps/server/src/conversation-plan/interpret.ts), [policy.ts](../apps/server/src/conversation-plan/policy.ts)                                                                                               |
| Events, replay, restoration          | [domain.ts](../apps/server/src/conversation-plan/domain.ts), [events.ts](../apps/server/src/conversation-plan/events.ts), [state-restoration.ts](../apps/server/src/conversation-plan/state-restoration.ts)                                                                               |
| Processing, effects, mirroring       | [runtime.ts](../apps/server/src/conversation-plan/runtime.ts), [service.ts](../apps/server/src/conversation-plan/service.ts), [effects.ts](../apps/server/src/conversation-plan/effects.ts), [card-mirror-runner.ts](../apps/server/src/conversation-plan/card-mirror-runner.ts)          |
| Decision records and Save            | [records.ts](../apps/server/src/questions/records.ts), [service-submit.ts](../apps/server/src/questions/service-submit.ts), [card-actions.ts](../apps/server/src/questions/card-actions.ts)                                                                                               |
| Scoped Planner jobs                  | [planner-jobs.ts](../apps/server/src/conversation-plan/planner-jobs.ts), [job-prompts.ts](../apps/server/src/conversation-plan/job-prompts.ts), [job-scope.ts](../apps/server/src/agent/job-scope.ts)                                                                                     |
| Persistence and wire contracts       | [plan/service.ts](../apps/server/src/plan/service.ts), [conversation-plan.d.ts](../packages/protocol/conversation-plan.d.ts)                                                                                                                                                              |
| Chat and evidence UI                 | [room-workspace.tsx](../apps/web/src/room-workspace.tsx), [decision-entry.tsx](../apps/web/src/chat/decision-entry.tsx), [evidence-popover.tsx](../apps/web/src/conversation-plan/evidence-popover.tsx), [analysis-overview.tsx](../apps/web/src/conversation-plan/analysis-overview.tsx) |
| Research consent and execution       | [processor-research-consent.ts](../apps/server/src/conversation-plan/processor-research-consent.ts), [accepted-research.ts](../apps/server/src/conversation-plan/accepted-research.ts), [research/service.ts](../apps/server/src/research/service.ts)                                     |
