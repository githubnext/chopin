# Research offers from Chat

When `CONVERSATION_PLAN=on` is set on the server, Chopin watches ordinary Chat messages for moments where external research would help. A message might explicitly ask to look something up or point out an unanswered question about an external tool, standard, or competitor. Chopin can pick up the topic directly from the message or from recent discussion and open decisions. Ambiguous comments and questions that only require reading the repository are ignored.

Research detection runs independently of decision detection. A message does not need an open decision to trigger a research offer, and a single message can contribute to a decision and propose research at the same time.

## Offer lifecycle

When Chopin spots a good research opportunity, it shows an offer card in Chat with three buttons: **Start research**, **Edit brief**, and **Dismiss**. Chopin drafts the initial research brief in the background from the relevant Chat messages. If background drafting is unavailable, Chopin falls back to a self-contained excerpt from the message itself. An offer stays hidden until a usable brief is ready, and creating an offer does not start a research job or create a child document yet.

Anyone with write access to the repository can edit, start, or dismiss an offer. Everyone in the document sees the same shared card:

- While nobody has edited the brief, new relevant Chat messages refresh it automatically.
- Once someone clicks **Edit brief**, people control the wording. Later Chat messages suggest optional sourced additions instead of overwriting human edits.
- Multiple people can edit the brief together in real time. Clicking **Done** closes the editor once changes are saved, and unsent edits survive temporary disconnects.
- If a later message adds meaningful context to the same topic, the card moves beneath that message while keeping its original history.
- Related follow-up discussion updates the existing offer rather than creating duplicates. A dismissed topic only reappears if someone makes a fresh explicit request or significantly changes the scope.
- New requirements raised after a research task has already started can produce a separate follow-up offer.

**Starting research locks the brief.** When someone clicks **Start research**, the browser saves any pending edits and the server seals the brief permanently before launching the job. Edits arriving after that point are ignored. If two people click **Start research** at the same time, Chopin creates only one research job and credits the first click.

While research runs, the card shows live progress (such as waiting for web search results or writing the report). Once the report finishes, Chopin publishes it as a child document under the current document and links to it from the card. If the job fails, the card shows a plain error message and a **Retry research** button that reuses the same sealed brief. You can still type `/research` in the document at any time to start research manually.

Public web search runs through GitHub's Copilot MCP endpoint using the signed-in user's GitHub App token. If that connection fails, the card tells you whether GitHub rejected the login, did not grant web search access to that account, or was temporarily unavailable, and the server log records the full reason. See [Self-hosting troubleshooting](self-hosting.md#troubleshooting) for operator checks.

## How Chopin decides whether to suggest research

Decision analysis and research analysis run on separate queues whenever a Chat message is saved, outside the document edit lock. A failure in one queue never affects or rolls back the other.

Chopin evaluates each message with a dedicated helper-model check and applies clear thresholds before showing an offer:

- Explicit research requests (90% or higher explicit intent) pass with a 70% external-suitability score.
- Implied research opportunities require an 80% external-suitability score.
- Every offer must also meet thresholds for significance, clear subject, real source evidence, and an unresolved question. Updates to an existing offer can also qualify when the scope meaningfully expands.
- Message diagnostics show the exact scores, thresholds, model versions, and a button to retry failed analysis.

Background brief drafting runs in an isolated worker with no access to the web, repository files, shell commands, or document edits. It checks version numbers before saving so an older draft never overwrites human edits or a started brief. If a research job fails, Chopin posts a single quiet notice in Chat ("Research could not be completed"), unless the research was started from a decision card (which posts its own decision-specific notice instead).

## Configuration

- `CONVERSATION_PLAN=on` enables both automatic decision cards and research offers from Chat. The default is `off`.
- `DECISIONS_MODEL` and `DECISIONS_TIMEOUT_MS` configure the shared helper model. See [Decisions](self-hosting.md#decisions).
- Brief drafting uses the server's active Planner harness and the document's current Planner owner without claiming a new owner.
- Setting `AGENT=off` or `BACKGROUND_JOBS=off` disables background brief drafting, though excerpt-based offers can still appear. Starting research still checks normal permissions and runner availability, and shows an explanation on the card if execution is unavailable.
- Research offers work only on top-level documents. Child documents do not suggest another level of child research.

## Verification

To verify research offers locally:

```bash
bun test packages/draft apps/server/src/conversation-plan apps/server/src/jobs
bun run types
bun run ci
bun run build
bun --bun node_modules/@playwright/test/cli.js test --config e2e/source/playwright.config.ts research-offers.native.ts
E2E_RESEARCH_OFFERS=1 bun run e2e research-conversation.e2e.ts --project chromium --workers 1
```

The end-to-end suite uses mock classifier fixtures with live research execution disabled to verify sign-in, live updates, persistence across restarts, admission rules, collaborative brief editing, and dismissal. Mock fixtures test the mechanics; validating classification quality against real language requires live model checks covering paraphrases, implied topics, comparisons, negation, and unrelated chatter.
