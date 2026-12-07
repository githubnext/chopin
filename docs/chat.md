# Chat, the Planner, and research

This guide explains how Chat, automatic Planner participation, web research (`/research`), and Chat research offers work in Chopin. It is for team members collaborating in Chat and operators tuning participation settings. For repository channel identity and HTTP routes, see [Repository channels](channels.md); for Decisions, see [Decisions](decisions.md); for contributor background-job internals and tests, see [Background jobs and workers](background-jobs.md).

Chat sits beside every top-level document so the team and the **Planner** can discuss changes together. Messages feed the Planner's context, keep untitled documents named, and can trigger background research.

Child documents (such as published research reports or expanded decisions) have no Chat of their own. Open the parent document's Chat to discuss a child document; the Planner reads child documents directly.

## Talk with the Planner

Write in Chat normally, or mention `@chopin` (or select the sparkle button) to call the Planner right away. Chat supports these controls:

- **Referencing content (`#` and `@`):** Type `#` to link same-repository documents, published research children, headings, Decisions, or repository files. Links survive document renames and never change which document the Planner edits. Type `@` to mention repository collaborators.
- **Document titles:** Chat messages update blank or auto-generated document titles automatically. After a person sets or edits the title, Chopin stops updating it.
- **Model and operating system (OS):** Writers choose the document's model and reasoning level in the Chat composer. Choices save per document, sync across collaborators, and apply to builds. On servers with a hosted runner pool, writers can also choose **Linux** or **Windows** until someone first asks Chopin to work on the document (through a message, comment, Decision answer, or build) or at the Planner's first turn, whichever comes first. After that, the OS is fixed and the menu offers **New document on Windows** (or **Linux**) instead. Documents created over MCP fix their OS at creation (see [Hosted runner pool](chopin-cli.md#the-pool)).

### Restore saved points

On servers that save Planner worktrees, Chopin saves files after each turn. After the Planner has started on Linux and saved a point, the Chat composer shows **Saved points** beside the OS menu within 30 seconds (no reload needed):

- **Restore a point:** Writers choose a numbered saved point (newest first) to restore the Planner's files to it. The Planner starts from those files at its next message, and Chat notes which saved point was restored.
- **Non-destructive:** Restoring saves the latest files first and keeps every later saved point, so you can switch back. Running programs don't carry over.
- **Menu labels and visibility:** The menu marks the **Latest** point, the point queued for the **Next message**, and which point any restore came from. Readers and archived documents don't see the menu. For the API, see [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works).

### Queue, steer, and wait for a machine

You can send messages before a machine is ready or while a turn is already running:

- **While the machine starts:** A message to the Planner waits in line marked **starting the machine**, survives restarts, and runs after the Planner starts. If startup fails, no machine takes it, or an hour passes, Chat explains why and offers **Retry** to the sender. If the machine is already offline or failed, Chopin refuses the message immediately.
- **Retrying while a machine starts or is offline:** Selecting **Retry** on a failed reply while the machine starts replaces the failed reply and starts a fresh one-hour wait from when you selected **Retry** (not from the original send). If the machine is offline, Chopin refuses the Retry immediately (for example, "This session's machine is offline, so the reply wasn't retried. Select Retry again once it's back.").
- **While the Planner works:** Under `HARNESS=atomic` or a connected machine that supports steering, the active turn's sender can steer it directly; everyone else's message queues (up to 50 per document, editable or removable until it starts, surviving restarts).
- **Unsaved queue slot or interrupted steer:** If Chopin can't save a message's place in line, Chat says "chopin did not read @NAME's message: its place in line couldn't be saved. Send it again." A steered message that a failed, stopped, or interrupted turn didn't finish reading shows "chopin may not have read this." and isn't re-run automatically; send it again if you still want it.

### Retries, disconnects, and server restarts

Chopin avoids running side effects twice and restricts retries to the original sender:

- **Who can retry:** **Retry** runs the message again only for the account that originally sent it, and only that account's browsers show the button. Retries are checked before requesting a machine and again before running. A reply that failed before a server restart (unless the restart itself cut it off) can't be retried; send the message again instead.
- **Machine disconnect during a reply:** The reply stops, Chat explains that the machine disconnected (noting if open questions were kept), and offers **Retry** to the sender after the Planner is running again. If the same machine reconnects, the Planner restarts on it automatically; while the machine is away, retries are refused and the message isn't re-run automatically.
- **Server restart during a reply:** After an unexpected server crash, the next server automatically picks up an interrupted message **at most once** (and only while its saved waiting record is present) when safe:
  - Replies Chopin knows only read (never a connected machine's reply, because the machine may have run tools Chopin can't see) re-run once from the start.
  - Under `HARNESS=atomic` in main Chat, a reply that may have made changes continues from saved progress only when part of the reply was already saved (otherwise it stops and offers **Retry**). Chopin saves a marker before the first non-read tool call and refuses the change if that save fails.
  - Under `HARNESS=remote` in main Chat, when the connected machine can reattach to its turn, the server reattaches to the running reply (see [A turn when the server stops without warning](agent-connection.md#a-turn-when-the-server-stops-without-warning)); if the machine doesn't reconnect in time, Chat offers **Retry**.
  - All other interrupted replies (including threads that may have made changes and any other connected-machine reply) stop and offer **Retry**.
  - Before any automatic replay, Chopin confirms the sender is still signed in and still has write access. While Chopin can't confirm GitHub sign-in yet, the message waits; Chopin checks sign-in once more right before the Planner receives the message, and if it can't confirm sign-in then (or the sender signed out or GitHub refused them), Chat reports the message wasn't read.
- **Document comments to the Planner:** If a comment's turn fails, the thread shows "chopin couldn't reply" and **Retry** (any writer can retry; it runs on that writer's AI account and adds no extra comment). Retry is refused while another turn runs, when no Planner is attached, or when the server runs no Planner; the failure clears after Chopin accepts a Retry or a new comment to the Planner on that thread. If the server begins stopping after accepting a comment but before its turn starts, the next server runs it after confirming sign-in and write access; a newer comment replaces it, and resolving the thread drops it.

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
- **Holds and cancellation:** Chopin checks repository write access before starting, waits for any active Planner turn, and holds back while a build locks the document or a Planner turn waits on a question. New human messages cancel scheduled checks and stop an in-flight automatic turn (keeping saved document edits). Pending checks expire after five minutes and don't survive server restarts. Very long group messages wait for an explicit `@chopin`.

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

Research analysis runs independently of decision analysis, so one Chat message can raise a decision and suggest research at the same time.

### Offer lifecycle

When Chopin detects a research opportunity, it drafts an initial brief in the background and shows a shared offer card in Chat with **Start research**, **Edit brief**, and **Dismiss** (falling back to a message excerpt if background drafting is unavailable):

- **Shared editing:** Any repository writer can edit, start, or dismiss an offer. Before anyone selects **Edit brief**, follow-up Chat messages refresh the brief automatically. After someone edits it, people own the wording and later messages suggest optional additions instead of overwriting edits. Multiple writers can edit the brief together in real time.
- **Moving and deduplicating:** Later context on the same topic moves the card beneath the newer message instead of creating duplicates. Dismissed topics stay dismissed unless someone makes a fresh explicit request or changes the scope.
- **Starting locks the brief:** Selecting **Start research** saves pending edits and seals the brief permanently before launching the job. Concurrent clicks create one job credited to the first click.
- **Completion and retries:** Finished reports publish as child documents linked from the card. Failed jobs show a plain error and **Retry research** using the same sealed brief (posting one quiet notice in Chat unless started from a decision card).

### Configuration

`CONVERSATION_PLAN=on` enables both Chat research offers and conversation-derived Decision cards, using `DECISIONS_MODEL` and `DECISIONS_TIMEOUT_MS`. Setting `AGENT=off` or `BACKGROUND_JOBS=off` stops background brief drafting while still allowing excerpt-based offers. Child documents never propose nested research offers.

For classifier thresholds, payload limits, and contributor verification commands, see [Background jobs and workers](background-jobs.md#chat-research-offers-and-group-turn-taking).
