# Agent work progression

When Chopin's Planner works on a request in Chat, the interface shows a live status line describing what the agent is currently doing. This design replaces opaque tool names with plain activity phases driven strictly by real events, while keeping individual tool calls available to inspect on demand.

## Goal

Show Chopin's active work as a clear, live sequence of phases, while keeping the list of tool calls collapsed by default and openable whenever someone wants details. Every displayed phase must come from real events rather than fabricated reasoning text or fake timers.

## Reference review

We inspected the [Kobra Reasoning Steps demo](https://kobra.systems/components/reasoning-steps) in a browser across its source, reasoning, collapsed, and expanded states. It uses a steady 20 px animated indicator beside a short stage title that transitions with a brief fade, blur, and vertical shift, then collapses into a compact button once finished. Because its seven-second demo is scripted from fixed stages and paragraphs, its timing cannot be copied for a live Chopin turn.

## Approaches considered

| Approach                                        | Benefit                                                        | Cost                                                                                     |
| ----------------------------------------------- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| Derive phases from existing chat events         | Small, reviewable client change; stages stay tied to real work | Older entries group by message rather than by a separate persistent turn timeline        |
| Add durable turn IDs and a server-side timeline | Exact grouping across messages and reconnections               | Requires schema and storage changes across packages just for a visual update             |
| Animate the existing tool label and count       | Fastest to build                                               | Keeps technical tool names visible and does not let people inspect calls while work runs |

We chose to derive phases from the existing chat events. Add a dedicated turn ID only if a later feature needs exact cross-message turn history. The client already receives each tool's name, status, arguments, result, and duration, with reference content redacted and displayed results capped by the server.

## Progression and copy

The active status row stays in one fixed spot beneath Chopin's author line. While work runs, a small animated pen scribble writes and wipes itself next to a headline that updates only when the underlying activity changes:

1. Turn started, no tool or text events yet: **Getting oriented**
2. A read, list, or search tool is running: **Gathering context**
3. An `ask` tool is running: **Waiting for an answer**
4. An edit, create, or anchor tool is running: **Making changes**
5. Any other tool is running: **Working through the request**
6. Reply text is streaming: **Writing a response**
7. Tools finished, waiting for the next step or final reply: **Reviewing the next step**

Rules for status copy:

- Never advance phases on a timer, show a fake percentage, or invent reasoning text.
- A small secondary count may show how many actions have finished.
- Once a message with tool calls finishes, collapse the active headline into a one-line toggle such as **4 actions**.
- Label the sum of reported tool durations as **tool time**, not the total turn duration.
- If a reply makes no tool calls, show no empty work toggle.

## Tool inspection

The tool list starts collapsed both during and after a turn. The summary row is an accessible button with visible focus and a stable expandable panel:

- Expanding it shows a compact, scrollable list (at most 192 px tall) with each call's readable name, status (`Running`, `Done`, `Failed`, or `Interrupted`), and measured duration when available.
- Each tool row has its own toggle to inspect **Input** and **Result** text.
- Output preserves line breaks, wraps long strings, never renders tool data as HTML, and keeps redacted results redacted.
- Any stale `Running` entry left behind without an active turn displays as **Interrupted** instead of animating forever.
- Live updates preserve the user's open or closed choice rather than forcing the list to collapse or expand.

## Motion and layout

- The pen scribble draws and wipes every 2.4 seconds while active, and replaces the status icon on a running tool line. It stops as soon as the turn ends. With reduced motion enabled, it displays the finished stroke.
- Each new phase label fades in with a slight vertical shift over about 180 ms. Text never shimmers continuously.
- Phases change at a pace a person can read, and only to what the turn reports: a label stays at least 1.2 s, and **Reviewing the next step** or a wait for an answer is shown only once the turn has paused for 600 ms, so a burst of quick tool calls reads as one phase rather than flashing at every call. The turn starting, work resuming after an answer, and the turn ending clear or change the row at once. A tool line shows the scribble only once its call has run for 600 ms. See _chopin at work_ in [DESIGN.md](../apps/web/DESIGN.md).
- The expandable panel follows Chopin's shared motion timing and stays within the narrow chat pane without pushing the message composer offscreen or changing responsive breakpoints.
- Setting `prefers-reduced-motion: reduce` disables pulses and stage transitions. Status never relies on motion alone.

## Verification

- Unit tests cover phase mapping, completed and failed counts, and marking stale running entries as interrupted.
- Browser tests in Chromium verify the live phase sequence, collapsed default, opening tool details mid-run, keyboard navigation, accessibility attributes, completion, failure or stop handling, and reduced motion.
- Real screenshots of active, expanded, and completed states are attached to the pull request, and a second reviewer checks interaction, accessibility, and code quality before opening the PR.
