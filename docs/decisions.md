# Decisions

This guide explains how Decisions work in Chopin. It covers these topics:

- How teams and the Planner open, draft, explore, and settle decisions.
- How the global Decisions inbox works.
- How external agents answer decisions over Model Context Protocol (MCP).
- How operators enable decision cards from Chat (`CONVERSATION_PLAN`).

This guide is for Chopin writers, authors of external agents, and operators. For the HTTP routes of the Decisions inbox, see [Decisions inbox](channels.md#decisions-inbox). For Chat research offers, see [Chat](chat.md). For the internal implementation files, see [Architecture](architecture.md).

Decisions keep the answers of a team to open questions and accepted comments. Each record shows who made it, and the records are separate from the document text. Use a **Decision** for a choice that people must make, for example "How should onboarding work?". For factual questions, read the repository or use `/research`.

When a person or the Planner opens a decision, an open card shows in the **Decisions** tab. The card also shows next to the related section of the document. Each person with write access can draft an answer with the others in real time. There are two types of decision:

- **Choice decisions:** List options that people can select, with a single choice or with more than one choice. A choice decision can include a table that compares criteria.
- **Written decisions:** Give a shared text field for an answer in free form.

To settle a decision, click **Save**. On a phone, the shared **Save** bar submits each answer that you edited. Chopin records who settled the decision and when. Drafts, Planner suggestions, and agreement in Chat never settle a decision alone.

To think again about a settled decision, click **Reopen**. The old answer stays in the history while the team drafts a new answer. To put a decision aside and keep its history, click **Discard**. Questions keep their original words, so a reopened decision never changes the question without a notice.

## Planner decision tools

The Planner creates decisions with three tools:

- **`open_decisions`:** Opens up to 10 choice decisions or written decisions next to provisional passages, and returns immediately.
  - Stable keys use the same cards again on a retry, and refuse a key that does not match its card.
  - Chopin never creates a discarded card again with the same key.
  - If a target paragraph changed since the last read, Chopin asks the Planner to read it again before it places the cards.
  - When you stop the Planner, the cards that Chopin already saved stay.
- **`open_decision`:** Creates one open written decision and returns immediately. The decision has an anchor at a named heading or paragraph, or at the first section.
- **`ask`:** Pauses the Planner turn until a person submits a choice or a written answer (`response: "text"`, empty `options`, `multiple: false`).

### What happens when you save a decision

When you save a decision, Chopin can do up to two follow-up actions:

1. **Update the document text:** A decision can be tied to specific passages. Then Chopin queues a background update that puts the saved answer into those passages. The update keeps the answers from other decisions that share the passages. If a person deleted the passage, or if the passage is not clear, the update fails safely. It does not guess.
2. **Start a Planner turn:** You can save an answer to a decision that the Planner opened. Chopin can then start its runner and send the answer to the Planner. A draft answer does not start a runner. These rules apply:
   - Chopin puts answers into one turn when they come within 5 seconds of each other. This continues for up to 30 seconds after the first answer.
   - Chat posts a short notice, for example `@ana answered 3 decisions`.
   - Answers wait in storage until an authorized Planner is available. Chopin never delivers an answer two times.
   - **Authority from a browser save:** When each answer in the turn has a known browser saver, the turn runs as the person who saved the earliest answer that still stands. Thus, `create_document` and `orchestrate` can run with the write access of that person.
   - **No delegated authority:** If one answer in the turn has no known browser saver, the full turn runs without the authority of a person. Such answers are answers from an agent (through MCP `answer_decision` or `orchestrate`), answers that Chopin delivers after a server restart, and answers older than 1 hour. For these, ask the Planner in Chat.

When the Planner writes a section again directly, `anchor_plan` links the existing decisions again, up to eight blocks for each passage. When an external agent replaces the document through MCP `update_document`, each card stays linked to its block, if the block is still there. If not, the card links to the nearest heading before it.

## Option previews and criteria

Choice cards can show visual previews and structured comparison tables:

- **Option previews:** A choice option can include a framed `preview` Markdown block below its label and description. The block can hold uploaded images, Mermaid diagrams, small tables, or short code snippets, up to 16,000 characters. The Planner uploads images through `upload_plan_image`. An image can be up to 1 MiB and must have alt text. Only readers of the document can see the images. When you click an image, it gets larger, and the option stays unselected.
- **Criteria table:** A choice decision can include up to five named **criteria**, with up to 40 characters for each. The criteria are the columns, and the options are the rows. These rules apply:
  - Any writer can add criteria while the decision is open. Two criteria cannot have the same name. You cannot edit or remove criteria after you add them.
  - Writers mark each cell **Yes**, **Partly**, or **No**.
  - Cell marks update live for all people. You can save the decision without cell marks. The Planner never sets the cell marks.
  - When a decision is settled, Chopin saves the table with the answer. When a decision is reopened, Chopin moves the table into the history.

## Explore a decision

Each open decision in a top-level document has a **Research** menu. The menu has three ways to get evidence before you settle the decision:

- **Research the web:** Starts background web research from an optional prompt.
- **Investigate the codebase:** Runs an investigation on the hosted runner pool. If no runner is available, Chopin disables this item and shows the reason.
- **Ask someone:** Sends a message in Chat to a teammate and asks for their opinion. The answer has the tag **Supports** or **Objects** under **Takes**. Only the person that you asked can submit it.

While research or an investigation runs, the button changes to a status badge with **Stop**. You can still use **Save**. Only the person who started a finding, or who asked a teammate, can stop it. A decision keeps up to 20 findings. When there are more, Chopin drops the oldest completed research or investigation first, and keeps the active work and the takes. Chopin uses the completed findings in later updates to the document text.

<a id="decision-pages-rationale-and-collapsing"></a>

## Decision pages, rationale, and collapsed cards

Use these views of the document to see details, record the reason for a decision, and manage long lists of decisions:

- **Expand decision:** Click **Expand decision** on a decision in a top-level document. The decision opens as a full-page child document. The page shows the status (**Open**, **Exploring**, **Waiting for**, **Settled**), the question and options, **Findings**, **Takes**, and shared **Notes**. You cannot expand a decision that is in a child document.
- **The why of a settled decision:** Each settled decision has a **why** of one sentence, up to 300 characters. Any writer can add, edit, or clear it. When an authorized Planner is available, Chopin drafts a **why** automatically. Chopin never overwrites an edit or a clear by a person. When a decision is reopened, Chopin moves the old **why** into the history.
- **Collapse cards:** You can collapse single cards in the **Decisions** tab, or use **Collapse all** and **Expand all**. Your browser saves this choice. Collapsed open cards show as a compact list. When you follow a direct link to a card, the card expands. Collapsed cards change only the view in your browser.

## Collaboration and persistence

When Chopin creates a decision, it first saves the record, the shared draft, and the link to the document. Then it sends the decision to other people. When you save, Chopin checks the revision of the current draft. Thus, an old tab cannot overwrite newer edits. When you connect again, Chopin restores the shared drafts. A reopened or discarded decision keeps its full history of answers.

## Decisions inbox

The global **Decisions** tab collects each open decision card from the projects in your sidebar. It includes child documents and excludes archived documents. The newest question is first. The inbox works like this:

- It counts cards, not questions.
- It checks your GitHub read access again on each request.
- It keeps track of the cards that each person saw. A reopened card becomes unread again.
- It updates live over `/ws/sidebar`.

The inbox has these actions:

- **Save from the inbox:** These rules apply:
  - Chopin enforces write access, an active document, and revision checks.
  - Chopin refuses to overwrite an unsaved draft that a person wrote in the document.
  - If two people save at the same time, the first save wins. The inbox card then clears and shows **Answered elsewhere**.
  - A save starts the same Planner turn, text update, and draft of the reason, with your sign-in. Chopin keeps the document loaded for up to 10 minutes while this work runs.
  - When you only read a card, no work starts. To discard a card or add an option, open the document.
- **Past decisions:** Past decisions show after the open decisions. To see more, click **Show more past decisions**. Each row shows the chosen answer, or **Discarded**, **Cancelled**, or **Expired**. A row opens as read-only with **Open in document**. `K` and `J` move only through the open decisions.
- **Search:** **Search decisions** filters open and past decisions live. It also asks the server for older settled decisions that match every word. You can search up to 10 words and 200 characters. The search looks at the title, question, answer, project, and document. To search documents, press `⌘K` (macOS) or `Ctrl+K` (Linux and Windows). See [Decisions inbox](channels.md#decisions-inbox).

## Read and answer over MCP

External agents on `/mcp` use the same rules as the browser. This also applies to the `decisions` and `answer` operations of `orchestrate`:

- **`read_document`:** Accepts `includeDecisions`, `decisionStatus` (`"all"`, one status, or a list), and `decisionOrigin` (`"planner"`, `"conversation"`, or `"human"`). It returns the cards that match, their revisions, draft flags, settled answers, and the counts for the full document.
- **`answer_decision`:** Takes a decision ID or question ID, the open revision, an `idempotencyKey`, and an answer (`optionIds`, `text`, or `answers`). These rules apply:
  - It refuses to overwrite an unsaved draft by a person (`draft-in-progress`).
  - It ignores repeated retries.
  - It starts the same Planner follow-up as **Save**.

  See [Answer decisions with `answer_decision`](mcp-tools.md#answer-decisions-with-answer_decision).

## Decisions raised from Chat (`CONVERSATION_PLAN`)

When an operator sets `CONVERSATION_PLAN=on`, Chopin analyzes Chat messages in the background. The default is `off`. Chopin raises decision cards with sources, and adds options, reasons, constraints, support, or objections. Chopin never settles a decision automatically.

At startup, `CONVERSATION_PLAN` needs a helper model. Use one of these:

- `DECISIONS_MODEL`.
- `JEV_API_KEY` or `TYPESAFE_API_KEY`, for `typesafe/jev-latest`.
- `OPENAI_API_KEY`, for `openai-decisions/gpt-6-luna`.

`DECISIONS_TIMEOUT_MS` has a default of `30000` ms and a range of `100`–`60000` ms. `CONVERSATION_PLAN` runs independently of `AGENT=off`, and separately from [research offers](chat.md#research-offers-from-chat).

`CONVERSATION_PLAN` has these boundaries and limits:

- **Records own decisions:** Classifier suggestions never settle a decision. A save always needs an authorized action. Option IDs and history stay stable after a reopen, a discard, and a retry.
- **Exact source quotes:** A quoted span refers to the exact saved Chat message. Chopin never shows a generated label as the words of a person.
- **Safe updates at the same time:** Before Chopin saves an old classification result, it checks the current state of the document again. Thus, a result never overwrites edits that a person made in the meantime.
- **Known limits:** A multi-step Planner refinement can have an interruption. It can then leave earlier saved edits behind. Useful discussion can also stay unused until a person acts on it.

<a id="whats-next"></a>

## Next steps

- To answer decisions from an external coding agent, see [Answer decisions with `answer_decision`](mcp-tools.md#answer-decisions-with-answer_decision).
- To learn how open decisions and builds work together, see [Open decisions never block a build](implementation-lifecycle.md#open-decisions-never-block-a-build).
- To see the HTTP endpoints of the Decisions inbox, see [Decisions inbox](channels.md#decisions-inbox).
