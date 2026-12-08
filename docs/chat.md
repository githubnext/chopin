# Chat, the Planner, and research

This guide explains how Chat, automatic Planner participation, web research (`/research`), and Chat research offers work in Chopin. It is for team members who collaborate in Chat, and for operators who tune the participation settings. For other topics, see these guides:

- For repository channel identity and HTTP routes, see [Repository channels](channels.md).
- For Decisions, see [Decisions](decisions.md).
- For the internals and tests of background jobs, see [Background jobs and workers](background-jobs.md).

Chat is next to each top-level document, so the team and the **Planner** can discuss changes together. Messages add to the context of the Planner and give names to untitled documents. Messages can also start background research.

Child documents do not have their own Chat. Child documents include published research reports and expanded decisions. To discuss a child document, open the Chat of its parent document. The Planner reads child documents directly.

## Talk with the Planner

Write your messages in Chat. To call the Planner immediately, mention `@chopin` or select the sparkle button. Chat has these controls:

- **References (`#` and `@`):** Type `#` to link documents in the same repository, published research children, headings, Decisions, or repository files. A link stays correct after you rename a document. A link never changes which document the Planner edits. Type `@` to mention repository collaborators.
- **Document titles:** Chat messages automatically update a document title that is blank or that Chopin made. After a person sets or edits the title, Chopin stops its updates to the title.
- **Model and operating system (OS):** Writers choose the model and the reasoning level of the document in the Chat composer. Chopin saves these choices for each document, shares them with all collaborators, and uses them for builds.
- **OS choice on a hosted runner pool:** On a server with a hosted runner pool, writers can choose **Linux** or **Windows**. They can change the OS until the first request for Chopin to work on the document, or until the first turn of the Planner. A request is a message, a comment, a Decision answer, or a build. After that, the OS does not change, and the menu shows **New document on Windows** (or **Linux**). A document that you create over MCP gets its OS when you create it (see [Hosted runner pool](chopin-cli.md#the-pool)).

### Restore saved points

If a server saves Planner worktrees, Chopin saves the files after each turn. After the Planner starts on Linux and saves a point, the Chat composer shows **Saved points** next to the OS menu. The menu shows within 30 seconds, and you do not have to reload the page. The menu works like this:

- **Restore a point:** A writer chooses a numbered saved point to restore the files of the Planner to that point. The newest point is first. At its next message, the Planner starts from those files. Chat shows which saved point the writer restored.
- **No loss of work:** Before a restore, Chopin saves the latest files. Chopin keeps every later saved point, so you can go back to a later point. Programs that were in operation do not continue after a restore.
- **Menu labels and visibility:** The menu marks the **Latest** point and the point for the **Next message**. It also shows the point that each restore came from. Readers do not see the menu, and archived documents do not show it. For the API, see [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works).

### Queue, steer, and wait for a machine

You can send messages before a machine is ready, or while a turn is in progress:

- **While the machine starts:** A message to the Planner waits in line with the mark **starting the machine**. The message stays after a server restart, and it runs after the Planner starts. If startup fails, if no machine takes the message, or if one hour passes, Chat tells you why. Chat then shows **Retry** to the sender. If the machine is already offline or failed, Chopin refuses the message immediately.
- **Retry while a machine starts or is offline:** If you select **Retry** on a failed reply while the machine starts, a new reply replaces the failed reply. A new wait of one hour starts when you select **Retry**, not from the original send. If the machine is offline, Chopin refuses the retry immediately. For example, Chat shows "This session's machine is offline, so the reply wasn't retried. Select Retry again once it's back."
- **While the Planner works:** Under `HARNESS=atomic`, or on a connected machine that can steer, the sender of the active turn can steer it directly. Messages from all other people go into a queue. The queue holds up to 50 messages for each document. You can edit or remove a queued message until it starts. Queued messages stay after a server restart.
- **Unsaved place in line or interrupted steer:** If Chopin cannot save the place of a message in the line, Chat shows "chopin did not read @NAME's message: its place in line couldn't be saved. Send it again." A turn can fail, stop, or have an interruption before it reads all of a steered message. Then Chat shows "chopin may not have read this." Chopin does not run that message again automatically. If you still want it, send it again.

### Retries, disconnects, and server restarts

Chopin does not run side effects two times, and only the original sender can retry:

- **Who can retry:** **Retry** runs the message again only for the account that sent it. Only the browsers of that account show the button. Chopin checks a retry before it requests a machine, and again before the message runs. You cannot retry a reply that failed before a server restart. The exception is a reply that the restart itself stopped. To try again, send the message again.
- **Machine disconnect during a reply:** The reply stops. Chat tells you that the machine disconnected, and also tells you if Chopin kept the open questions. After the Planner runs again, Chat shows **Retry** to the sender. If the same machine connects again, the Planner starts again on it automatically. While the machine is away, Chopin refuses retries and does not run the message again automatically.
- **Server restart during a reply:** After an unexpected server crash, the next server continues an interrupted message **one time at most**, and only when this is safe. The saved record of the message in the line must also be present. Chopin uses these rules:
  - A reply that Chopin knows only read data runs again one time from the start. A reply from a connected machine is never in this group, because the machine can run tools that Chopin cannot see.
  - Under `HARNESS=atomic` in main Chat, a reply that possibly made changes continues from its saved progress. It continues only when Chopin saved part of the reply. If not, the reply stops and Chat shows **Retry**. Chopin saves a marker before the first tool call that does more than read. If that save fails, Chopin refuses the change.
  - Under `HARNESS=remote` in main Chat, the connected machine can possibly attach again to its turn. In that case, the server attaches again to the reply in progress (see [A turn when the server stops without warning](agent-connection.md#a-turn-when-the-server-stops-without-warning)). If the machine does not connect again in time, Chat shows **Retry**.
  - All other interrupted replies stop, and Chat shows **Retry**. This includes threads that possibly made changes, and all other replies from a connected machine.
  - Before Chopin replays a message automatically, it makes sure that the sender is still signed in and still has write access. If Chopin cannot yet confirm the GitHub sign-in, the message waits. Chopin checks the sign-in one more time just before the Planner gets the message. If Chopin cannot confirm the sign-in then, Chat reports that the Planner did not read the message. Chopin also reports this if the sender signed out or GitHub refused the sender.
- **Document comments to the Planner:** If the turn for a comment fails, the thread shows "chopin couldn't reply" and **Retry**. Any writer can retry. The retry runs on the AI account of that writer and does not add a comment.
  - Chopin refuses the retry while a different turn runs, when no Planner is attached, or when the server runs no Planner.
  - The failure clears after Chopin accepts a retry, or a new comment to the Planner on that thread.
  - The server can start to stop after it accepts a comment but before the turn for that comment starts. Then the next server runs the turn, after it confirms the sign-in and the write access. A newer comment replaces the old comment. If a person resolves the thread, Chopin drops the turn.

## Files and dictation

Chat can attach files and record dictation:

- **Attachments:** Messages accept PNG, JPEG, WebP, and GIF images, and plain UTF-8 text files. Messages never accept HTML or SVG. By default, a message can have up to five files, 1 MiB for each file, and 4 MiB in total. Under `HARNESS=remote`, the total limit is 1 MiB. Images go to the Planner only when the active model accepts image input. If it does not, you can still post the images to the team.
- **Dictation:** Select **Dictate** (`Alt+Shift+M` / `⌥⇧M`) to record speech into the draft at your cursor. The recording stops when you press the button again, press `Escape`, send the message, or hide the tab.
  - When `TRANSCRIPTION_MODEL` has a value, the server transcribes audio up to `TRANSCRIPTION_MAX_BYTES` (default 5 MiB). An example value is `openai/gpt-transcribe`.
  - When `TRANSCRIPTION_MODEL=off` (the default), Chopin uses the speech recognition of the browser on your device. It does this only when the browser confirms local processing (`processLocally`). If the browser does not confirm it, Chopin hides the button. Thus, audio never leaves your device without a notice.

## Automatic participation

When `AGENT=on`, Chopin joins Chat conversations, and nobody has to write `@chopin`. There is no separate switch to stop automatic participation. In group conversations, the helper model of the server decides if Chopin speaks or waits. The helper model is `DECISIONS_MODEL`. If `DECISIONS_MODEL` has no value, Chopin selects it from `JEV_API_KEY` or `OPENAI_API_KEY`.

### Alone with Chopin

When you are the only writer in a document, each message goes directly to the Planner. There is no wait and no check by the helper model. Replies in a thread use the same rule. The empty composer shows _Message chopin_.

Chopin counts you as alone when no other writer does any of these things:

- Has the document open.
- Sent a message in the last two minutes, since the last reply of Chopin.
- Types in the document.

Two or more browser tabs count as one person. Chopin ignores viewers that can only read. After a second writer opens the document, the group rules apply. A solo reply that is in progress finishes normally.

### With other people

When another writer is present, Chopin gives people time to finish:

- **One person speaks:** Only one person has spoken since the last reply of Chopin. Chopin then waits 1.5 seconds, so that quick messages combine into one turn. Then Chopin replies without a check by the helper model. When a person types, the wait starts again.
- **Two or more people speak:** Two or more people have spoken since the last reply of Chopin. The helper model then checks if a person asked Chopin to speak:
  - A direct request gets a reply after the 1.5-second wait, even without `@`. An example is "Chopin, can you investigate this?".
  - If there is no direct request, Chopin waits for 15 seconds without new messages or typing. Then it checks again. If the conversation stopped, Chopin replies. It does not reply if a person asked it to stay quiet, if the topic ended, or if a person said that they will answer.
  - If the helper model has an error or is not sure, Chopin stays quiet until a new message arrives.

When a person types, automatic replies wait. The browser sends a small typing signal at most one time every two seconds while you edit. The signal never contains draft text that you did not send. The browser clears the signal when you send the message, leave the composer, or stop typing for five seconds. A mention of `@chopin` always starts the Planner immediately, even while a person types.

### Participation boundaries and configuration

Automatic participation has these boundaries:

- **Triggers:** Only new, saved messages from people start automatic replies. Chopin does one check for a group of quick messages. Agent messages, document edits, and finished background jobs never start automatic replies.
- **Child documents:** When you send a message while you look at a child document, Chopin cancels the pending checks of the parent. Chopin then replies only to direct requests, and the focus stays on that child.
- **Holds and cancellation:** These rules apply:
  - Chopin checks the repository write access before it starts.
  - Chopin waits for an active Planner turn. It also waits while a build locks the document, or while a Planner turn waits on a question.
  - A new message from a person cancels the scheduled checks and stops an automatic turn that is in progress. Chopin keeps the saved document edits.
  - Pending checks expire after five minutes, and they do not continue after a server restart.
  - A very long group message waits for an explicit `@chopin`.

The following table lists the environment variables that configure automatic participation:

| Setting                              | Default           | What it controls                                                                 |
| ------------------------------------ | ----------------- | -------------------------------------------------------------------------------- |
| `CONVERSATION_INITIATIVE_SILENCE_MS` | `15000`           | Quiet wait before Chopin checks a group conversation again (1,000 to 60,000 ms). |
| `CONVERSATION_INITIATIVE_MODEL`      | `DECISIONS_MODEL` | Classifier (`provider/id`) that decides the turns in a group.                    |
| `DECISIONS_TIMEOUT_MS`               | `30000`           | Timeout in milliseconds for each check of the turns.                             |

## Web research (`/research`)

To start background web research from a written brief, type `/research` in a top-level document. Chopin shows a live progress card in the document. Chopin publishes each finished report as a child document.

To keep private repository data safe, research runs in two isolated background stages (see [Background jobs and workers](background-jobs.md)):

1. **Public search:** This stage gets only the brief that you submit, and no document content. It calls `web_search` through the Copilot Model Context Protocol (MCP) endpoint of GitHub, with your GitHub App token.
2. **Private analysis and synthesis:** This stage has no web access. It combines the public sources with the parent document to write the report.

The sidebar does not show pending, failed, and cancelled research tasks. If public web search fails, the card tells you why. For example, GitHub can reject the token of an App that you registered yourself. For the checks that operators do, see [Self-hosting troubleshooting](self-hosting.md#troubleshooting).

## Research offers from Chat

When the server sets `CONVERSATION_PLAN=on`, Chopin finds Chat messages where external research can help. The default is `off`. Examples are an explicit request to find a standard, a tool, or a competitor, or an external question that nobody answered. Chopin ignores questions that need only the repository.

The research analysis is independent of the decision analysis. Thus, one Chat message can raise a decision and suggest research at the same time.

### Offer lifecycle

When Chopin finds a research opportunity, it writes a first brief in the background. Then it shows a shared offer card in Chat with **Start research**, **Edit brief**, and **Dismiss**. If Chopin cannot write a brief in the background, the card uses an excerpt of the message. The offer works like this:

- **Shared edits:** Any repository writer can edit, start, or dismiss an offer. Before a person selects **Edit brief**, new Chat messages update the brief automatically. After a person edits the brief, people own the wording. Later messages then suggest optional additions and do not overwrite the edits. Two or more writers can edit the brief together in real time.
- **Move without duplicates:** When more context on the same topic arrives, Chopin moves the card below the newer message and does not make a duplicate. Dismissed topics stay dismissed. A new explicit request or a change of scope can show the topic again.
- **Start locks the brief:** When a person selects **Start research**, Chopin saves the pending edits and seals the brief permanently. Then Chopin starts the job. Clicks at the same time make one job, and Chopin gives the credit to the first click.
- **Completion and retries:** Chopin publishes each finished report as a child document, with a link from the card. A failed job shows a plain error and **Retry research**, which uses the same sealed brief. A retry posts one quiet notice in Chat, unless it started from a decision card.

### Configuration

`CONVERSATION_PLAN=on` enables both Chat research offers and Decision cards from the conversation. Both use `DECISIONS_MODEL` and `DECISIONS_TIMEOUT_MS`. When you set `AGENT=off` or `BACKGROUND_JOBS=off`, Chopin does not write briefs in the background. It still shows offers that use a message excerpt. Child documents never propose nested research offers.

For classifier thresholds, payload limits, and verification commands for contributors, see [Background jobs and workers](background-jobs.md#chat-research-offers-and-group-turn-taking).
