# Chat, the Planner, and research

This guide explains how Chat, automatic Planner participation, web research (`/research`), and Chat research offers work in Chopin. It is for team members collaborating in Chat and operators tuning participation settings. For repository channel identity and HTTP routes, see [Repository channels](channels.md); for Decisions, see [Decisions](decisions.md).

Chat sits beside every top-level document so the team and the **Planner** can discuss changes together. Messages feed the Planner's context, keep untitled documents named, and can trigger background research.

Child documents (such as published research reports or expanded decisions) have no Chat of their own. Open the parent document's Chat to discuss a child document; the Planner reads child documents directly.

## Talk with the Planner

Write in Chat normally, or mention `@chopin` (or select the sparkle button) to call the Planner right away. Chat supports these controls:

- **Referencing content (`#` and `@`):** Type `#` in Chat to link same-repository documents, published research children, headings, Decisions, or repository files. Links survive document renames and never change which document the Planner edits. Type `@` to mention repository collaborators.
- **Document titles:** Chat messages update blank or auto-generated document titles automatically. After a person sets or edits the title, Chopin stops updating it.
- **Choosing a model and operating system (OS):** Writers pick the document's model and reasoning level in the Chat composer. Choices save per document, sync across collaborators, and apply to builds of that document. On servers running a hosted runner pool, the composer also lets writers pick **Linux** or **Windows** for the document's runners until the document's Planner starts: when someone first asks chopin to work on the document (such as a message or comment to the Planner, an answer to a Planner decision, or a build) or at the Planner's first turn, whichever comes first. From then on, the OS can't change, and the same menu offers **New document on Windows** (or **Linux**) instead. A document that an agent creates over MCP has its OS fixed from creation (see [Hosted runner pool](chopin-cli.md#the-pool)).
- **Restoring chopin's files to a saved point:** On servers that keep Planners' saved files, chopin saves its files after each turn. Once chopin has started on Linux and has a saved point, the Chat composer shows **Saved points** beside the OS menu, within half a minute of the first save, with no reload. Writers choose a saved point there, newest first, to restore chopin's files to it. chopin starts again from that saved point's files at its next message, and Chat says which saved point it restored, by its number. Restoring keeps every file: chopin saves its latest files first, and every later saved point stays, so you can restore one of those too. Programs chopin had running don't carry over; it starts from the saved point's files. Each saved point is numbered, as Chat names it, with the time it was saved. The menu marks the **Latest** saved point, the one chopin restores at its **Next message**, and, on a saved point that was itself a restore, which saved point it restored. Readers don't see the menu, and neither does anyone in an archived document. A server can also list and restore saved points through its API (see [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works)).
- **A message while the session's machine starts:** A message to the Planner asks for the session's machine. If the machine is still being found or started when the message arrives, Chopin keeps it instead of refusing it. The message shows as sent, marked **starting the machine**, and waits in line like a queued message. It survives a restart, and it starts once the Planner runs. If the machine's start fails, no machine will take it, or the message has waited an hour, it ends unanswered, even if the Planner then starts: Chat says why, for example "This session can't start: its machine's sandbox couldn't start it, so @NAME's message wasn't answered.", and offers **Retry** to its sender. If the start has already failed, or the machine is offline, Chopin still refuses the message and keeps nothing. **Retry** on a failed reply works the same way: selected while the machine starts, which the Retry asks for, the failed reply goes, and the message waits in line, marked **starting the machine**, to run once as the Retry when the Planner runs, even after a restart, or to end unanswered again, with **Retry**, if the machine doesn't start or an hour after the Retry was selected. A Retry refused because no machine can take it says so in a Retry's words, for example "This session's machine is offline, so the reply wasn't retried. Select Retry again once it's back."
- **Messages while the Planner works:** You can keep sending messages while a turn runs. Under `HARNESS=atomic` or a `remote` client with `steer-turn`, the active turn's own person can steer it directly; anyone else's message waits in line (up to 50 queued messages per document). Queued messages survive restarts and can be edited or removed until they start. If Chopin can't save a message's place in line, it doesn't keep the message waiting: Chat says "chopin did not read @NAME's message: its place in line couldn't be saved. Send it again." A steered message that the turn didn't finish with, because the turn failed, was stopped, or was cut off by a restart, shows "chopin may not have read this." It isn't run again by itself, so nothing is read twice; send it again if you still want it.
- **When the server stops during a reply:** If the server process stops without warning (it crashes or is killed) while the Planner answers someone's message, in Chat or in a thread, the next server process picks the message up once, where that's safe:
  - **The reply only read:** Chat, or the thread, says "Chopin stopped during this reply, so @NAME's message waits to be answered again.", and the message runs again as at first.
  - **The reply changed something, under `HARNESS=atomic`, and part of it was saved, in Chat:** Chat says the same, and the reply goes on from where it stopped: the Planner is given the message and what it had written of the reply again, and told what each call came to. In a thread, the next case applies.
  - **The connected machine kept the reply running, under `HARNESS=remote`, in Chat:** when the machine offers `turn-reattach`, the reply goes on, and the next server process writes it once from what the machine sends again (see [A turn when the server stops without warning](agent-connection.md#a-turn-when-the-server-stops-without-warning)). If the machine doesn't reconnect in time, Chat says "Chopin restarted during this reply and @NAME's machine didn't reconnect, so it stopped here. Ask again if you still want it." and offers **Retry** on the message.
  - **Otherwise:** Chat, or the thread, says "A restart interrupted this reply, and it was not run again. Ask again if you still want it." and offers **Retry** on the message. That includes every other reply under `HARNESS=remote`, a thread's included, because the connected machine can run tools of its own that Chopin can't hold back.
  - **A message given to the reply while it ran** (steered, see above) that the reply hadn't finished with: the message shows "chopin may not have read this." It isn't run again by itself, so nothing is read twice; send it again if you still want it. On a reply the machine kept running, a message the machine took just before the server stopped can show this even though the reply read it: the next server process can't tell whether it did.

  `@NAME` is the sender's GitHub login. A call counts as a change unless it's one of the Planner's read-only tools: editing the plan, opening a Decision, and any tool Chopin doesn't know are all changes. Before the first change in a reply runs, Chopin saves that the reply may have changed something, so a message is never run again as at first after a change. If that save fails, the change isn't made, and the Planner is told "Chopin couldn't save its progress before this change, so the change wasn't made."

  Before a message sent back this way runs, Chopin checks that the sender can still edit the document and is still signed in to Chopin: from the browser they sent it from, or, for a message that didn't come from a browser, from any browser where their sign-in hasn't expired and they haven't signed out. If they've signed out, been signed out everywhere, or GitHub refused their sign-in since, Chat, or the thread, says the message wasn't read. While Chopin can't yet confirm whether GitHub refused them, the message waits. Chopin checks their sign-in once more just before the Planner gets the message; if it can't confirm it then, Chat, or the thread, says the message wasn't read.

- **A comment the Planner couldn't answer:** If the Planner's turn for a comment you sent it fails after Chopin accepted the comment (for example, because the model stopped answering, or the server stopped while the turn ran), the thread shows "chopin couldn't reply" and a **Retry** button. The thread keeps this, so anyone who opens it later sees it too. If you can edit the document, select **Retry** to send the thread's last note to the Planner again: Retry adds no note, and the turn runs on your AI account. Chopin refuses a Retry while another turn is running, when no Planner is attached, or when the server runs no Planner at all, and the thread stays failed. The failure clears once Chopin accepts a Retry or a new comment to the Planner on that thread.

- **A comment sent as the server stops:** If the server process begins stopping (for example, for a deploy) after Chopin accepted your comment to the Planner but before its turn started, the thread doesn't fail. Chopin keeps the comment, and the next server process sends it to the Planner once, as yours: on your AI account, once the document opens there and a Planner is attached. Before it does, Chopin checks that you can still edit the document and are still signed in, as it does for a Chat message a restart sent back. If you can't, or if the server that took the comment stopped before its turn finished, the thread shows "chopin couldn't reply" with **Retry**. A new comment to the Planner on the thread before then replaces the kept one, and resolving the thread drops it.
- **Who can retry a reply:** **Retry** on a failed reply runs its message again for the account that sent it, never for another account that holds the same GitHub login later. Only that account's own browsers show the button, under whatever login it has now, and Chopin names the account to nobody. A reply that failed before Chopin's server restarted, other than one the restart itself cut off, can't be retried after the restart: Chat says "Chopin restarted since this reply failed, so it can't be retried. Send the message again." Chopin checks who sent the message, and whether the reply can still be retried, before it asks for the session's machine: a Retry that fails either check when you select it starts no machine. Chopin checks again just before the reply runs, so if another reply runs while the machine starts, the Retry is still refused, after the machine was asked for.
- **When the Planner's machine disconnects during a reply:** The reply stops, and Chat says "This session's machine disconnected during this reply. Whoever sent the message can retry it once the machine is back." Where Chopin kept the Planner's session for it to come back, as it does while the Planner has a question open, Chat says "This session's machine disconnected during this reply. Its open questions are kept, and whoever sent the message can retry it once the machine is back." instead. Once the Planner is running again, Chat shows "The reply stopped because this session's machine disconnected." in that line's place, and offers **Retry** to the person who sent the message. When the same machine reconnects, as after its `chopin` service restarts, the Planner starts on it again by itself; if the machine doesn't come back, Retry appears once the Planner runs on another machine. Retry runs the same message again, and the stopped reply leaves Chat. While the machine is away, Chat offers no Retry and Chopin refuses one, and Chopin doesn't run the message again by itself. A reply that no message asked for, such as one an accepted comment started, has nothing to retry: its line says only that the machine disconnected, and that its open questions are kept where they are.

## Files and dictation

Chat supports file attachments and speech dictation:

- **Attachments:** Messages accept PNG, JPEG, WebP, and GIF images plus plain UTF-8 text files (never HTML or SVG). Defaults allow up to five files, 1 MiB per file, and 4 MiB total (capped at 1 MiB total under `HARNESS=remote`). Images reach the Planner only when the active model supports image input; otherwise they can still be posted to the team.
- **Dictation:** Select **Dictate** (`Alt+Shift+M` / `⌥⇧M`) to record speech into the draft at your cursor. Recording stops on a second press, `Escape`, send, or tab hide.
  - When `TRANSCRIPTION_MODEL` is set (such as `openai/gpt-transcribe`), the server transcribes audio up to `TRANSCRIPTION_MAX_BYTES` (default 5 MiB).
  - When `TRANSCRIPTION_MODEL=off` (default), Chopin uses the browser's on-device speech recognition only when the browser confirms local processing (`processLocally`), hiding the button otherwise so audio never leaves your device unannounced.

## Automatic participation

Whenever `AGENT=on`, Chopin joins Chat conversations without requiring `@chopin`. There is no separate switch to turn automatic participation off. In group conversations, the server's helper model (`DECISIONS_MODEL`, selected from `JEV_API_KEY` or `OPENAI_API_KEY` when unset) decides whether Chopin should speak or wait.

### Alone with Chopin

When you are the only writer in a document, every message goes straight to the Planner with no wait window and no helper-model check. Replies in a thread follow the same rule, and the empty composer reads _Message chopin_.

Chopin counts you as alone when no other writer has the document open, has sent a message in the last two minutes (since Chopin's last reply), or is typing. Multiple browser tabs count as one person, and read-only viewers are ignored. After a second writer opens the document, group rules take over while any in-flight solo reply finishes normally.

### With other people

When another writer is present, Chopin gives people space to finish:

- **One person speaking:** If only one person has spoken since Chopin's last reply, Chopin waits 1.5 seconds so quick messages combine into one turn, then replies without asking the helper model. Typing resets that wait.
- **Multiple people speaking:** When two or more people have spoken since Chopin's last reply, the helper model checks whether someone invited Chopin:
  - Direct requests (even without `@`, such as "Chopin, can you investigate this?") get a reply after the 1.5-second wait.
  - Otherwise, Chopin waits 15 seconds with no new messages or typing, then rechecks. If the exchange paused, Chopin replies unless someone asked it to stay quiet, the topic concluded, or a person reserved the answer.
  - If the helper model errors or stays unsure, Chopin stays quiet until a new message arrives.

Active typing delays automatic replies. The browser sends a lightweight typing signal (never unsent draft text) at most once every two seconds while editing, clearing it on send, blur, or a five-second pause. Mentioning `@chopin` always calls the Planner immediately, even while someone is typing.

### Participation boundaries and configuration

Automatic participation follows these boundaries:

- **Triggers:** Only newly saved human messages schedule automatic replies; bursts collapse into one check. Agent messages, document edits, and background job completions never trigger automatic replies.
- **Child documents:** Sending a message while viewing a child document cancels pending parent checks and replies only to direct requests while keeping focus on that child.
- **Holds and cancellation:** Chopin checks repository write access before starting, waits for any active Planner turn, and holds back while a build locks the document or a Planner turn waits on a question. New human messages cancel scheduled checks and stop an in-flight automatic turn (keeping saved document edits). Pending checks expire after five minutes and don't survive server restarts.
- **Group check payload:** Solo replies skip the helper model. Group checks send the latest message, up to 10 recent messages, a short document excerpt, and up to four open decision questions (24,000 characters max). Very long group messages wait for an explicit `@chopin`.

The following table lists the environment variables that configure automatic participation:

| Setting                              | Default           | What it controls                                                        |
| ------------------------------------ | ----------------- | ----------------------------------------------------------------------- |
| `CONVERSATION_INITIATIVE_SILENCE_MS` | `15000`           | Quiet wait before rechecking a group conversation (1,000 to 60,000 ms). |
| `CONVERSATION_INITIATIVE_MODEL`      | `DECISIONS_MODEL` | Classifier (`provider/id`) that judges group turn-taking.               |
| `DECISIONS_TIMEOUT_MS`               | `30000`           | Timeout in milliseconds for each turn-taking check.                     |

## Web research (`/research`)

Type `/research` inside a top-level document to start background web research from a written brief. Chopin shows a live progress card inline in the document and publishes finished reports as child documents.

To protect private repository data, research runs in two isolated background stages (see [Background jobs and workers](background-jobs.md)):

1. **Public search:** Receives only your submitted brief (zero document content) and calls `web_search` through GitHub's Copilot Model Context Protocol (MCP) endpoint using your GitHub App token.
2. **Private analysis and synthesis:** Runs with zero web access, combining the public sources with the parent document to write the report.

Pending, failed, and cancelled research tasks stay out of the sidebar. If public web search fails (for example, when GitHub rejects a self-registered App token), the card explains why, and [Self-hosting troubleshooting](self-hosting.md#troubleshooting) lists what operators should check.

## Research offers from Chat

When `CONVERSATION_PLAN=on` is set on the server (default `off`), Chopin watches Chat messages for moments where external research would help—such as an explicit request to look up a standard, tool, or competitor, or an unanswered external question. Questions that only need repository reading are ignored.

Research analysis runs on its own durable queue, independent of decision analysis. One Chat message can raise a decision and suggest research at the same time.

### Offer lifecycle

When Chopin detects a research opportunity, it drafts an initial brief in the background and shows a shared offer card in Chat with **Start research**, **Edit brief**, and **Dismiss** (falling back to a message excerpt if background drafting is unavailable):

- **Shared editing:** Any repository writer can edit, start, or dismiss an offer. Before anyone selects **Edit brief**, relevant follow-up Chat messages refresh the brief automatically. After someone edits it, people own the wording and later Chat messages suggest optional additions instead of overwriting human edits. Multiple writers can edit the brief together in real time.
- **Moving and deduplicating:** Later context on the same topic moves the card beneath the newer message instead of creating duplicates. Dismissed topics stay dismissed unless someone makes a fresh explicit request or changes the scope.
- **Starting locks the brief:** Selecting **Start research** saves pending edits and seals the brief permanently before launching the job. Concurrent clicks create one job credited to the first click.
- **Completion and retries:** Finished reports publish as child documents linked from the card. Failed jobs show a plain error and **Retry research** using the same sealed brief (posting one quiet notice in Chat unless started from a decision card).

### Thresholds, configuration, and verification

Research offers apply these admission thresholds and server switches:

- **Admission thresholds:** Explicit requests (≥90% explicit intent) require ≥70% external suitability; implied opportunities require ≥80% external suitability. Every offer also requires sufficient significance, clear subject, source evidence, and an unresolved question. Message diagnostics display exact scores, thresholds, and a retry control.
- **Configuration:** `CONVERSATION_PLAN=on` enables both Chat research offers and conversation-derived Decision cards, using `DECISIONS_MODEL` and `DECISIONS_TIMEOUT_MS`. Setting `AGENT=off` or `BACKGROUND_JOBS=off` stops background brief drafting while still allowing excerpt-based offers. Child documents never propose nested research offers.

Run these commands locally to verify research-offer mechanics:

```bash
bun test packages/draft apps/server/src/conversation-plan apps/server/src/jobs
bun run types
bun run ci
bun run build
bun --bun node_modules/@playwright/test/cli.js test --config e2e/source/playwright.config.ts research-offers.native.ts
E2E_RESEARCH_OFFERS=1 bun run e2e research-conversation.e2e.ts --project chromium --workers 1
```

Mock classifier fixtures test mechanics (sign-in, live sync, persistence, brief editing, and dismissal); live model checks are still needed to evaluate classification quality on real language.
