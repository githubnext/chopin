# Automatic participation in Chat

Whenever the Planner is enabled (`AGENT=on`), Chopin automatically joins Chat conversations without needing an `@chopin` mention. There is no separate switch to turn it on or off. In group conversations, Chopin uses the server's helper model (`DECISIONS_MODEL`, selected automatically from `OPENAI_API_KEY` or `JEV_API_KEY` when unset) to decide whether it should speak or wait. Automatic participation is separate from conversation-derived decision and research cards (`CONVERSATION_PLAN`).

## Alone with Chopin

When you are the only writer in a document, Chat works like a direct message with Chopin. Every message you send goes straight to the Planner as if you had written `@chopin`, with no wait window and no turn-taking check. Replies in a thread follow the same rule, and the empty message box reads _Message chopin_.

Chopin counts you as "alone" when no other writer has the document open, has sent a message in the last two minutes (before Chopin's next reply), or is currently typing. Opening multiple browser tabs counts as one person. Viewers with read-only access are not counted because they cannot send messages or type in Chat. As soon as a second writer opens or leaves the document, the message box hint updates automatically.

Once another writer joins or starts participating, the group rules below take over. A reply that started while you were alone finishes normally even if someone else opens the document mid-turn. When `AGENT=off`, or inside a child document, being alone does not trigger automatic replies.

## With other people

When another writer has the document open, Chopin gives people space to finish their thoughts:

- **One person speaking.** If only one person has spoken since Chopin's last reply, Chopin waits 1.5 seconds so quick back-to-back messages combine into one turn, then replies without asking the helper model. Typing resets the short wait.
- **Multiple people speaking.** When two or more people have exchanged messages since Chopin's last reply, the helper model checks whether someone asked Chopin to jump in or whether the team is still talking among themselves:
  - Direct requests (even without `@`, such as "Chopin, can you investigate this?") and clear invitations get a reply after the short 1.5-second wait.
  - Otherwise, Chopin stays quiet and checks again after 15 seconds with no new messages or typing. If the conversation has paused, Chopin usually responds, unless someone asked it to stay quiet, the exchange already concluded, or a person explicitly reserved the answer.
  - If the helper model errors or is unsure after the quiet window, Chopin stays quiet until a new message arrives.

Active typing delays automatic replies. The browser sends a lightweight typing signal (never your unsent draft text) at most once every two seconds while you edit, and clears it when you send, leave the field, or pause for 2.5 seconds. This pacing signal is separate from the visible "is typing" indicator in Chat.

Only the newest human message can trigger an automatic reply. Once Chopin replies, that turn is done, and Chopin's own messages never trigger follow-up turns.

Typing `@chopin` (or clicking the composer's sparkle button) always calls the Planner right away, even while someone else is typing. Automatic participation is always active when `AGENT=on` and cannot be paused.

## Configuration

| Setting                              | Default           | What it controls                                                                  |
| ------------------------------------ | ----------------- | --------------------------------------------------------------------------------- |
| `CONVERSATION_INITIATIVE_SILENCE_MS` | `15000`           | Quiet wait before Chopin rechecks a group conversation (1,000 to 60,000 ms).      |
| `CONVERSATION_INITIATIVE_MODEL`      | `DECISIONS_MODEL` | Model (`provider/id`) used to decide whether Chopin should speak in a group chat. |
| `DECISIONS_TIMEOUT_MS`               | `30000`           | Timeout in milliseconds for each turn-taking check.                               |

For group checks, Chopin sends the latest message, up to ten recent Chat messages, a short excerpt of the document, and up to four open decision questions (capped at 24,000 characters total) to the configured helper model. Solo replies skip this check entirely. Very long messages in a group chat are skipped for automatic replies and left for an explicit `@chopin` mention. All model credentials stay on the server.

## Execution boundaries

- **What triggers a turn.** Only newly saved human messages in Chat schedule automatic participation. Rapid bursts collapse into one pending check. Agent messages, document edits, and background job completions never schedule an automatic reply.
- **Child documents.** When a message is sent while viewing a child document, Chopin cancels any pending automatic reply on the parent and responds only to direct requests (explicit `@chopin` or clear natural-language requests) while keeping focus on that child.
- **Access and ownership.** Before dispatching a turn, Chopin verifies the sender is still present and still has write access to the repository. Automatic participation follows normal Planner ownership rules: an eligible browser user can claim ownership under the default harness, whereas a remote Planner (`HARNESS=remote`) must already be attached.
- **When Chopin holds back.** Chopin waits for any active Planner turn to finish before judging a new opportunity, and suppresses automatic participation while a build locks the document or while a Planner workflow is paused or waiting on a question.
- **Cancellation and expiry.** New human messages cancel scheduled checks and stop an in-flight automatic turn (without undoing document edits already saved). Typing cancels pending checks until the turn starts. Pending opportunities expire after five minutes and are not restored after a server restart.
- **Appearance.** Automatic replies look identical to normal `@chopin` replies, with no extra system banner.
