# Decisions

Use a **Decision** for a choice people need to make, such as "How should onboarding work?" Use repository reading or `/research` for factual questions such as "When does onboarding run?"

A decision can be opened before anyone knows all the options. When someone or the Planner raises a decision, it appears as an open card in the **Decisions** tab and beside the relevant section of the document. Anyone with write access can collaborate on its working answer. Decisions come in two kinds:

- **Choice decisions** list selectable options (single-choice or multi-choice) and can optionally include a comparison table of criteria.
- **Written decisions** provide a shared text field for a free-form answer.

Click **Save** to settle a decision. On a phone, the shared **Save** bar submits every answer you edited. Chopin records who settled it and when. A draft answer, a Planner recommendation, or casual agreement in Chat never settles a decision on its own.

Click **Reopen** to reconsider a settled decision. The previous answer stays visible in the decision's history while the team works on a new one. Click **Discard** to set a decision aside while keeping its history intact. Questions keep their original wording so reconsidering an answer never quietly changes what was asked.

## Planner tools

The Planner has three tools for creating decisions:

- **`open_decisions`** opens a batch of up to 10 choice or written decisions beside provisional document passages and returns immediately. Each card has a stable key so retries reuse the existing card rather than creating duplicates. If the same key is reused with a different question, type, options, or passages, the batch is rejected so unrelated questions never collide. Discarded cards are never recreated under the same key. If the document changed since the Planner last read it and a target paragraph was rewritten or duplicated, Chopin asks the Planner to re-read the document rather than placing a card next to the wrong paragraph. Stopping the Planner never removes cards that were already saved.
- **`open_decision`** creates one open written decision and returns immediately. If it names a section heading or paragraph, the card anchors there; otherwise (or if that passage changed), it anchors next to the document's first section. It is meant for general questions that do not need an automated prose update.
- **`ask`** pauses the Planner turn and waits for a person to answer a choice or written question (`response: "text"` with empty `options` and `multiple: false`).

### What happens when you save a decision

Saving a decision can trigger two follow-up actions:

1. **Updating the document prose.** If the decision is tied to specific document passages, Chopin queues a background update to weave the saved answer into those passages while preserving answers from any other decisions sharing the same passage. If the passage was deleted or became ambiguous, the update fails cleanly instead of guessing where to write.
2. **Notifying the Planner.** When a decision the Planner left open is saved, Chopin hands the answer to a Planner turn so the Planner can act on it. Answers saved within 5 seconds of each other (up to 30 seconds after the first) are grouped into one Planner turn, and Chat displays a short notice such as "@ana answered 3 decisions". Answers wait safely in storage until an authorized Planner is available (for example, after a restart or once a remote Planner reconnects) and are never delivered twice. The turn is the request of the person who saved, just as if they had asked in Chat: the Planner can create documents and use `orchestrate` on the documents this one created for them, with their own write access checked when it does, without anyone sending a Chat message. When several people's Saves share a turn, it is the request of whoever saved the earliest of them, never of several, and only while that answer still stands. A turn that carries any answer an agent gave (through MCP `answer_decision` or another document's `orchestrate`) acts for no one, even beside people's Saves. So does one delivered after a restart, once no Planner could take it, or more than an hour after the Save, because who saved an answer is kept in memory only and only that long. In those cases, ask the Planner in Chat instead.

If the Planner rewrites a section directly, it uses `anchor_plan` to re-link existing decisions to the new passage (up to 8 blocks per passage) so future updates still know where to write. When an external coding agent replaces the whole document via MCP `update_document`, Planner cards automatically stay linked to their surviving block (or the nearest heading above it if deleted), and any answered decision still reaches the Planner as a turn.

## Options with their own visual

Choice options can include a `preview`: a visual Markdown block shown beneath the option's label and description. Previews support uploaded images, Mermaid diagrams, compact tables, or short code snippets (up to 16,000 characters). The Planner's `ask`, `open_decision`, and `open_decisions` tools all support option previews, as do remote Planners and Atomic's `ask_user_question`.

- To attach an image, the Planner uploads it with `upload_plan_image` (up to 1 MiB, with required alternative text) and inserts the returned Markdown into the preview. Only people with read access to the document can view uploaded images.
- Previews render everywhere a decision appears: the Decisions tab, inline document cards, mobile sheets, settled cards, and decision pages. Clicking an image zooms it without accidentally selecting the option.
- Options remain accessible radio controls, with each preview grouped separately and preserving image alternative text.

## Collapsing cards in the Decisions tab

Each card in a document's Decisions tab collapses to its questions and the answer chosen for each, as the decision's hover card in the document shows one, or **Unanswered**, **Discarded** or **Expired** for a card with no answer. Press a collapsed card to open it again, or **Collapse decision** in an open card's head to collapse it, whatever became of the card. **Collapse all** and **Expand all**, above the cards, act on every card, and Chopin keeps that choice for you in this browser. Once every open card is collapsed, they are listed rather than stacked. A link to one decision, from the Decisions inbox's search for one, opens it even when the rest stay collapsed. Collapsing is your own view: nobody else's tab changes, and nothing in the document does.

## Collaboration and persistence

Written and choice decisions share the same real-time editing and persistence rules. Creating a decision saves the record, shared draft, and document link before showing it to collaborators. Saving checks that you are submitting the current revision so stale browser tabs cannot overwrite newer edits. Reconnecting restores the shared draft, and reopening or discarding preserves the full answer history.

## Exploring a decision

Every open decision in a top-level document has a **Research** menu with three ways to gather evidence before deciding:

- **Research the web**: starts a background web research task focused on an optional prompt you enter.
- **Investigate the codebase**: runs an investigation on your connected machine (disabled with a reason if no machine is online).
- **Ask someone**: pings another team member to share their take on the decision.

While research or an investigation is running, the button switches to a **Researching** or **Investigating** status badge with a **Stop** option while **Save** remains usable. Completed results are saved as **findings** on the decision (up to 20 per decision) and accessible from the **N findings** button in the card footer.

- Only the person who started a finding (or asked a teammate) can stop it.
- When a teammate is asked, the card footer shows "Waiting for <name>" and Chat notifies them. Only the asked person can submit their reply, optionally tagged as **Supports** or **Objects** under **Takes** on the decision page.
- Completed findings are automatically included as context when Chopin drafts the document update after the decision is settled.
- When a decision reaches 20 findings, the oldest completed research or investigation drops to make room while active work and teammate takes are always kept.

## A decision's page

Click **Expand decision** on any decision in a top-level document to open it as its own full-page child document for deeper discussion and notes. Re-clicking it or having a teammate expand the same decision always opens the same page.

The page displays, from top to bottom:

1. A status bar showing **Open**, **Exploring**, **Waiting for**, or **Settled** (with avatars and dates), along with **Research**, **Save** (or **Reopen**), and a **⋯** menu for copying the link or discarding the decision.
2. The question and full-width answer options or text field (read-only once settled).
3. **Findings** (shown once research or investigations exist), expanded with summaries, source links, and branches.
4. **Takes** (shown when teammates were asked).
5. **Notes**, a shared space for extra context or scratchpad thinking.

Decisions inside a child document cannot be expanded into another nested page.

## A settled decision's why

Every settled decision can record a short **why**: one plain sentence (up to 300 characters) explaining the rationale behind the choice. Any writer can add, edit, or clear it at any time after settling.

Chopin also drafts a **why** sentence automatically when a decision is settled, based on the question, chosen answer, findings, and teammate takes (whenever an authorized Planner is available). If a person edits or clears the **why**, Chopin never overwrites their choice with a later draft. Reopening the decision moves that **why** into the previous answer's history entry so the next settlement gets its own explanation.

## Criteria

Choice decisions can include **criteria**: up to five named qualities (such as "New device", "No new storage", or "Easy reset", up to 40 characters each) displayed as a comparison matrix. Criteria are columns, options are rows, and collaborators can mark each cell **Yes**, **Partly**, or **No** (or leave it blank).

- The Planner can propose criteria when calling `ask`, and any writer can add new criteria while a choice decision is open (up to 5 total, no duplicate names). Editing or removing an existing criterion is not supported; open a new decision instead.
- Cell marks are shared live across collaborators just like draft answers, and are optional so a partially filled matrix can still be saved.
- The Planner never fills in or suggests cell marks; judging options against criteria is strictly a human decision.
- When the decision is settled, the marked table is saved permanently with the answer and included as context in the follow-up prose update. Reopening archives the old matrix in history and starts a fresh blank table.

## Reading and answering decisions over MCP

External coding agents using `/mcp` (and the `orchestrate` tool's `decisions` and `answer` actions) read and settle decisions using the same rules as the browser:

- **`read_document`** accepts `includeDecisions`, `decisionStatus` (`"all"`, one status, or a list of statuses), and `decisionOrigin` (`"planner"`, `"conversation"`, or `"human"`). It returns matching decisions (including current revision, whether someone has an unsaved draft, settled answers, and history count) alongside document-wide counts.
- **`answer_decision`** accepts a decision ID (or question ID), the open revision, a unique `idempotencyKey`, and the answer (`optionIds`, `text`, or per-question `answers`). It refuses to overwrite an unsaved human draft (`draft-in-progress`), prevents duplicate submissions when retried with the same key, and triggers the same Planner follow-up as clicking **Save** in the browser. See [Answering decisions with `answer_decision`](local-agent-mcp.md#answering-decisions-with-answer_decision).

## Answering from the Decisions inbox

The Decisions inbox gathers every open decision card, across every document of the projects in your sidebar (child documents included, archived documents left out), into one list, newest asked first. It counts cards, not questions: a card with two unanswered questions is one row. Only repositories you can read now are included, checked against GitHub on every read. Each card says when it was asked; cards asked before Chopin kept that time sort last. Which cards you have opened is kept per person on the server, and a reopened card counts as new again.

Saving from the inbox follows the same rules as **Save** in the document: you need write access, the document must not be archived, and the save names the card's revision, so an answer to a card that changed since you opened it is refused and shown again. While someone holds an unsaved answer on the card in the document, the inbox leaves it to them. If two people save the same card at once, from the document and the inbox, the first save wins and the other is not saved: in the document that card shows the winning answer and who gave it, and in the inbox the card leaves the list, with "Answered elsewhere" if it was the one on screen. A save to a card that changed since it was opened is refused with "This decision changed while you answered. Check your answer and save again." Saving in the inbox is your Save, with the same outcomes as **Save** in the document: the answer reaches the Planner as it does there, in a turn that is your request (so the Planner can create documents and use `orchestrate` for you, under the same rules), and the work it starts (a Planner card's passage update, a Chat-raised card's write-up, a settled decision's why) runs with your sign-in, as it would after a save in the document, while Chopin keeps the document loaded for it though nobody has it open (not when the work can't run now, and at most ten minutes). Opening or reading a card in the inbox joins nothing and starts nothing; only a save does what a save does. To discard a card or add an option, open it in its document.

The inbox updates live: the sidebar's socket says when a document's open cards change, and the inbox reads them again.

Under the open decisions, **Past decisions** lists every answered, discarded, cancelled and expired decision of the same documents, newest asked first, with **Show more past decisions** for the next page. Each says how it closed, with the answer chosen for an answered one, and opens in the inbox to read: its card as the document shows it settled, every option with the one chosen marked and who answered it when, with **Open in document** to see it in its document. Nothing there answers, discards or reopens it, and K and J step through open decisions only. A cancelled decision's card leaves its document, so the inbox shows its questions and who cancelled it, and opening it in its document says it is no longer there. A decision answered while the inbox is open moves from the open decisions to the past ones.

**Search decisions**, right under the switch (Decisions has no documents' search bar of its own; ⌘K or Ctrl+K still opens that), narrows the open and the past decisions as you type, and finds past ones the list has not read yet: those whose title, first question, the answer to it, project or document holds every word. Past decisions are searched with up to 10 words and 200 characters; a longer search says so. The same access rule applies: only documents you can read now. See [Repository channels](channels.md#decisions-inbox) for the routes.
