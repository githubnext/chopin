# Hosted agent (Planner)

The **Planner** is Chopin's AI document collaborator. It reads the selected GitHub repository, co-authors the shared document, opens structured Decision cards for open questions, links answers back to document passages, and drafts implementation task graphs.

Chopin runs the Planner through `@ai-sdk/harness` using one of three configured backends (`HARNESS`):

| `HARNESS`     | Where the Planner runs                                           | Isolation and access                                                                   |
| ------------- | ---------------------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `copilot-sdk` | Inside the Chopin server via `@github/copilot-sdk` (default)     | Read-only GitHub/repo tools + Chopin doc tools; cannot edit code or push to GitHub     |
| `atomic`      | Inside the Chopin server via Atomic `0.10.27` headless SDK       | **Full host access:** runs shell commands and edits files as the server process's user |
| `remote`      | External client or paired machine connected over `/api/v1/agent` | Client runs the model and local tools; Chopin keeps docs, Decisions, and AI proxy keys |

> [!WARNING]
> **Choosing `HARNESS=atomic` gives every Planner session shell and filesystem access as the server process's user, on hosted instances as well as local ones.** Operators who want strict repository-only isolation should use `copilot-sdk`. See [Self-hosting](self-hosting.md#choose-and-trust-a-harness) for harness selection and trust rules.

Although the product role supports any repository-connected technical document, the current Planner prompt and tool names (`read_plan`, `edit_plan`) remain optimized for planning workflows.

## Choosing the model and reasoning level

Writers can pick the Planner's AI model and reasoning (thinking) level directly in the Chat composer. That choice belongs to the document (saved in PostgreSQL `planner_model_choices`), stays visible to everyone in the room, survives reloads and server restarts, and applies starting on the next turn. Until someone chooses, Chopin uses the harness or client default. Picking either a model or a reasoning level saves both together so a later default change does not silently alter existing documents. The document's builds run the same choice wherever the run's AI accounts offer it ([Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)).

The server owns what can be chosen, never the browser. It builds a catalog from the harness and
sends it to the room in `chat:model` (with the stored choice) when somebody joins and when either
changes:

| Harness       | Catalog                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | Applied by                                                                                                                                                                                                                                                                                                                     |
| ------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `atomic`      | The models of the Atomic model runtime the adapter builds: every chat model it has credentials for that `HARNESS_AUTH` would run, as `provider/model`, in the order the runtime reports them (the picker groups them by provider, in the order each first appears, and a model it reports twice is listed twice, a choice of that id being the first entry's), with each model's thinking levels as Atomic reads them (`xhigh` and `max` only where the model maps them) and its context size as the description. `MODEL` is the default.                                                                                                                                                                                                                                                                  | The turn's `model` and `thinkingLevel`, set on the session; with no level chosen the model runs its own (the level saved for it in the operator's Atomic settings, else their default level, else `medium`), never one an earlier turn set.                                                                                    |
| `remote`      | What the attached client reported in its [capability catalog](agent-connection.md#capability-catalog), with `MODEL` as the default when set. An older client, or one that reports no models, offers none. A client on people's AI accounts that offered `ai-catalog` reports the models of the account it runs on as soon as it attaches, before any turn ([Listing models before a session](agent-connection.md#listing-models-before-a-session)).                                                                                                                                                                                                                                                                                                                                                        | `model` and `thinkingLevel` in the `turn` message; the level only to a client that offered `capability-catalog`. With `session-choice` too, also in `start` and `fork`, so a session the client makes starts on them. Where nobody chose a model, `model` is `MODEL` when set; a field left out runs the client's own default. |
| `copilot-sdk` | The models Copilot lists for the document's Planner owner, whose token its turns run on: the runtime's per-account `models.list` given that token (the SDK's `listModels()` lists for the client's own login, and the harness starts its client without one). They are listed in Copilot's order, without a model the account's policy has not enabled, each with its reasoning efforts as its thinking levels, whether it reads images, and its context size as the description. `MODEL` (else the built-in default) is the default where the account lists it. There is none before anyone owns the Planner, or where the list can't be read. A list is held a minute per document and per account, and the room is told again when it changes, as when the turn that claims the Planner first lists it. | The turn's `model`, on the session it opens (a model Copilot then refuses falls back once, before the prompt, to the built-in default), and its thinking level as the session's `reasoningEffort`, only where Copilot lists that effort for the model the session runs; otherwise the model runs its own.                      |
| Any other     | None: the composer offers no control, because a choice nobody honors is not offered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Not applicable.                                                                                                                                                                                                                                                                                                                |

The thinking level is a field of the turn the harness is given, beside `model` (`PlannerTurn` in
`apps/server/src/harness/turn-level.ts`). `HarnessAgent` builds a turn from a fixed set of fields
that has none for it, so the call that starts a Planner turn carries the level and the harness
wrapper puts it on that turn; no turn can see another's.

`chat:model` checks a choice against the catalog reported now, stores it under the writer lease
and only then answers the sender and tells the room. It refuses a model or a level the catalog
does not list (whatever its spelling or length: only the catalog decides, and what it lists is
stored as written), a field that is not a string, a choice for a child document
(which uses its root's), and every choice where no catalog is offered; choosing nothing goes back
to the default. Every Planner turn resolves the stored choice again: one a person typed, one nobody
did (initiative, readiness, decision follow-ups, a finished run) and a background job's alike. A
Planner session that has to be made again (after a crash, a restart, a reset, or a link that could
not resume) is opened with it too, so its first turn runs the chosen model and level, never the
harness's default, and making it again never changes what is stored. A remote client that offered
`session-choice` is told it in [`start` and `fork`](agent-connection.md#server-to-client), so a
session it makes opens on it; each turn still carries its own, and one that names none, after a
person chose Default or cleared the level, runs the default (`MODEL` for the model where it is set,
else the client's own). A session opened, or a turn started, while an attached client has yet to
report its catalog, such as the first after a restart, waits up to 10 seconds for the report rather
than falling back for want of it. A model that has gone, or a level its model no longer lists, is not sent: the default runs, Chat says so once
while the reason stands (and again if it changes, or comes back after the choice was honored), and
the composer shows what will run. The stored choice is
kept, so it returns to force if the model does.

The composer says so even where nothing can be chosen any longer. When a client withdraws all its
models, or an older client takes its place, there is no catalog and the picker is gone, but the
stored choice is still sent in `chat:model` and the composer's notice says that the model is no longer
available and the default runs until a turn records that fallback in Chat. It does not repeat the
transcript line.
A document nobody chose for says nothing. The choice is held back while what a remote Planner
offers is unknown: with no client attached (a machine that is away, a server that has just restarted)
or one that offered the catalog and has yet to report it. The choice is then neither gone nor
honored, and the machine's own status speaks. It stops being unknown for a client that offered the
catalog and never reports it once a turn has run for want of it and fallen back on the saved
choice: that has happened, Chat says it, and the room is told the choice without repeating the
same fallback above the composer. A report that comes later, or
another client, starts again from what it reports. A person who can only read the document sees
none of it.

While what a remote Planner offers is unknown, each person is sent, in their own `chat:model`
only, the models of their own AI accounts, `accounts`, or where Chopin can list none of them,
`lastKnown`. `accounts` is what an Atomic agent on a launch for them would list, computed by Chopin
itself with no agent and no machine (`ai/account-models.ts`): Atomic's own model runtime, run in the
server with no network, given the public model catalog Chopin serves agents (held for ten minutes,
one copy for the proxy and these lists), Copilot's model list for their account and a stand-in in
place of every key, exactly as a Planner's runtime is given them through the proxy, so it keeps
Copilot's models to those the account's list enables and adds the ones only its list has.
Copilot's list is the body of the `GET /models` the access check already reads with the GitHub
token (read with the headers Atomic reads it with), kept with Copilot's answer and never sent to
the browser; a body that carries the token is dropped. Copilot is left out of the list until its list has been read, as a Planner
leaves it out. The list is computed when someone opens a document, held per person for two
minutes, computed again behind the one held for half an hour after that, and dropped when their
credentials change; a composer that would wait more than 400 ms for it is told it once it is
ready. Its default is the model of their list from last time, where it offers that model. The
composer shows it at once with a light note that the models are from their AI accounts.
`lastKnown` is the models a Planner of the document last reported for that person's own account,
else the last any Planner reported for that account on any document, and when (`planner_catalogs`,
one row per document and account, saved under the writer lease whenever an attached client
reports models that differ from the last saved). No one else is sent another account's list, and
nothing is sent once the offer is known, whatever it is. The composer shows that list at once,
marked as the list from last time, so its model pill does not wait on a machine that starts the
Planner, often after its 30 idle minutes, or on one that can't. The live catalog replaces either,
unmarked, as soon as it arrives. The server checks a choice against the catalog alone, never
against `accounts` or `lastKnown`: a choice made while
the offer is unknown waits for an attached client to report (as a turn does, at most ten
seconds), is saved only if what it reports offers it, and with nothing attached to
wait for is refused (_The machine's models are still loading, so this choice wasn't saved. Choose
again once they're in._). A turn checks the stored choice against the catalog it runs with, as it
always has.

A client on people's AI accounts lists its models through the link's catalog launch, so what it
reports is of the accounts that launch was prepared for. The moment its person's AI accounts change
(they connect, replace or remove a provider, a key is refused, GitHub confirms their Copilot seat lost
or back), the link stops counting it (`AgentLink.catalog`): what the client offers is unknown again,
each person is told their own accounts' list as above, the account's list is computed afresh for
the new credentials (never the one held for the old) and told to their open composers, a list kept
from before the change is not their `lastKnown` (in this process), and a choice waits for the
client's report as on attach. Its commands stay. Only a report made through a catalog launch
prepared since the change counts again: a client that offers `catalog-launches` names the launch
each report was listed through, and a late one through the old launch, or one naming none, changes
nothing (one that offers `account-ids` too may name a new launch for a list it read under an
earlier one, only for exactly the same accounts); for a client that doesn't, a report counts once
the new launch has been handed, and the room is told it needs an update (`waiting.outdated`: _The
machine needs an update to switch AI accounts._), with picks refused in those words and nothing
waiting for it. See
[When the person's accounts change](agent-connection.md#when-the-persons-accounts-change).

A turn that cannot read the choice at all (the catalog or the stored choice fails to load) never
runs the default silently. It runs the default, Chat says once, while that holds, that the
document's model choice couldn't be read, and the server tells the room with `chat:model-unreadable`
(`true`, and `false` when a later turn can read it again; a person who joins meanwhile is sent
`true` after the Chat history), so every open composer shows the same words in its notice until a
turn can read the choice again. Nothing stored is changed. These words are the composer's own
notice, a cause of their own: giving way, as the composer's other notices do, to the page's
offline bar, a refused send and a failed reply, then returning with the connection
([design guide](../apps/web/DESIGN.md)).

### Commands the Planner offers

The same `chat:model` carries `commands`: what `/` offers in Chat besides Chopin's own
(`/research`), each with a `name`, a `kind` and a one-line `description`. Only the document's own
Planner supplies them, read each time somebody joins or the state changes:

| Harness                     | Commands                                                                                                                                                                                                                                                                                                                                                                                                                                |
| --------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `atomic`                    | What an Atomic session in the Planner's working directory finds: its prompt templates (`prompt`) and its skills (`skill`, named `skill:name`, as Atomic invokes them). The session is built as a Planner's is, in the operator's agent directory and the checkout, and ended at once; nothing goes to a model. It is read once for 30 seconds per directory, however many people join. Atomic's own extension commands are not offered. |
| `remote`                    | What the attached client reported in its [capability catalog](agent-connection.md#capability-catalog), as written, and nothing once that client has left. An older client, or one that reports none, offers none, and so does a machine that is away.                                                                                                                                                                                   |
| `copilot-sdk` and any other | None.                                                                                                                                                                                                                                                                                                                                                                                                                                   |

The list is the document's Planner's alone. A remote Planner's commands are held with its attached
link, so another person's machine, or an earlier client of the same document, never shows its own.
A list that cannot be read leaves the field out and never fails the model state.

Choosing a command in the composer inserts it as a chip at the start of the draft, and the send
carries it as a `command` reference (`name` and `commandKind`, the `kind` the Planner reported, so a
name two kinds share is never run as the other) over the range of its `/name` token. The server
checks it against what the Planner reports at that moment and refuses what it does not offer, in
words the composer shows under the draft it keeps: `/name is not one of the commands the Planner
offers.`, `The Planner has not reported any commands, so /name cannot run.` (nothing attached, or
a client that reports none), `A command has to open the message.` and `A message can run one
command.` A command goes to the Planner; sent to the room it is refused. The reference is kept
with the message (the same persisted shape as a document reference, so a saved request keeps
it across a restart) and the Planner's turn is built from it:

| Kind                            | The turn's prompt                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `skill`, `prompt` and any other | Atomic's own invocation, `/name args`, alone: the room's earlier words and the focused child's line wait for the next turn (a fresh session has them in its instructions), so the prompt opens with the `/`. |

Chopin's own commands (`/research`) keep their behaviour: they are never sent to the Planner, and
the Planner's list never replaces them. A command in a queued message is not checked again when its
turn starts: if the Planner has since lost it, Atomic reads `/name` as text.

## Coaching in an invoked turn

The Planner is instructed to develop a small, provisional account of the problem
early, using the current document and relevant repository evidence. It distinguishes reported
experience, verified behavior, hypotheses, its own recommendations, and human
decisions. A suggested remedy, such as onboarding, does not become an agreed
requirement merely because someone mentioned it.

Every request for human input, including missing intent and clarification, uses
the `open_decisions` tool. The Planner drafts provisional prose, then batches the
known independent questions (up to ten) into separate cards beside the passages
they inform. Written answers capture intent, experience, constraints and unknown
alternatives; choice cards offer grounded alternatives where useful. Both forms
can appear in one batch. Cards stay open after the Planner finishes its turn,
and people can answer in any order. Only Save settles an answer. Repository facts need answers, not votes. Optional
exploration can remain provisional without becoming a Build blocker.

On every harness, Chat streams each Planner text message as it is written, then checks
it with the deployment's decisions classifier. A reply that asks for input in Chat
gets one continuation in the same session to move those questions into inline cards.
A continuation that repeats cards an earlier turn already created, by their stable
keys, counts as having created them only while those cards still hold their question:
open, reopened or answered. A key repeated for a different question or passage is
refused, and a card a person discarded, or that was cancelled or expired, counts for
nothing and is never recreated.
Completed tools and the original request are not replayed. A check that fails or runs
out of time leaves the reply standing and is only logged. This is a semantic check and
can misclassify language.
If the check still flags the continuation, Chat adds a fixed server-authored count of
the inline decisions the turn durably captured, or repeated while they still hold their
question. With no card to show for it, the continuation stands as the Planner's answer
and the server logs a warning: its words are already in Chat, and failing the turn over
their phrasing would report work it saved as lost. A stream error or a tool boundary
stop still fails the turn.

An answer, correction, or contradictory finding should change the affected
prose and its anchors, followed by the next useful authorized action. Disagreement
stays attributed rather than becoming artificial consensus. Pauses, dismissals,
and requests to continue exploring remain meaningful. An unanswered, cancelled,
or expired question is not consent.

The Planner can recommend a small first build and explain what it would teach,
while leaving broader questions open. This is advice about scope, not technical
readiness or approval. Graph preparation retains its separate read/edit workflow
and does not edit prose; only people approve and start implementation.

Saving an anchored Planner decision durably queues a scoped prose update, independently of
conversation-analysis flags. It uses the complete saved answers affecting that passage and
updates only its explicit target. Applied answer generations commit with the source, so an
interrupted retry cannot write them twice. Lost or ambiguous targets refuse safely. Edits
elsewhere in the document between the job's read of its passage and its write, such as an
attached client publishing its plan or another decision's update, do not refuse the write: it
lands when its passage, headings and saved answers are still the ones it read. A write-up that
still fails says why on its card in plain words, beside Retry. Work waits
for an existing authorized Planner owner; it never claims ownership from a viewer or saver.
The same Save also hands the answer to a Planner turn, so the Planner acts on what was decided
rather than only rewriting the passage; answers saved close together share one turn. That turn
is the request of the person who saved, as a turn their message starts is, so it may
[create documents](#creating-documents) and work with the ones this document created for them;
it still runs only under the existing Planner owner. A save from the Decisions inbox is that
person's save too, and does the same, with the same follow-up work, without anyone in the document.
See [Decisions](decisions.md) for the shared answer lifecycle.

This does not start background research without an explicit request. Blocking `ask` remains
available for an explicitly synchronous exchange and keeps that turn waiting for answers or
cancellation. Ordinary unaddressed Chat retains its addressing and title-maintenance behavior.

The [coaching evaluation suite](../evals/planner-coach/README.md) separates live
model transcripts and independent rubric review from deterministic tool-boundary
tests. Its synthetic repository is an evaluation fixture, not a description of
Chopin's current interface.

## Ownership

The first eligible editor whose saved Chat message starts title maintenance, who
invokes the Planner, or who starts a model-backed research request supplies the
GitHub App user access token for that channel and, under
the default `copilot-sdk` harness, the Copilot entitlement. Under
`HARNESS=atomic` the owner supplies only the GitHub token; model access
comes from the operator's `HARNESS_AUTH` mode. Under `HARNESS=remote` the owner
also supplies only the GitHub token, and the model runs in the client attached
to the document; only [attaching](#remote-planner) makes an account the owner
there. The user must pass instance
admission and have repository push or administration access. Ownership is
assigned atomically in storage and guarded by a generation token.

That login owns the channel's model usage in this process until it expires, logs
out, the server restarts, or the authenticated reset API releases it. The
current web application does not expose a reset control. Under `copilot-sdk`, a
user without Copilot entitlement sees the provider failure on the first
model-backed action and remains owner until one of those release conditions
occurs.

Title maintenance uses an isolated heading job after a member message is saved,
including ordinary coworker messages. It works with `CONVERSATION_PLAN=off`
without Jev and is disabled by `AGENT=off`. It preserves weak-context titles and
existing body prose. When the topic changes it may refine a blank title, the
generated name of a document created without one, or the title a Planner last
drafted (kept in the sidecar as `plannerTitle`). A title a person set, at
creation, by renaming or by editing the heading, is never replaced; the job may
still seed a goal beneath it. Once a person renames the document or edits its
heading, the sidecar records `titleChosen` and no later draft replaces their title,
even a blank, a generated-looking name or the Planner's own earlier draft.
A drafted title also waits for a person who is renaming: while anyone has the
header's title field open or the caret in the heading (`plan:titling`), while
anyone still connected has typed in either, and for a minute after the last of
them lets go, the job keeps the current title. The drafted title is not offered
elsewhere; the next saved message drafts again.
Missing credentials, an absent remote attachment and an implementation lock keep
new work pending. Closing or detaching interrupts live work; reconnecting never
replays an interrupted job. Under `remote`, title work uses only the attached owner
and cannot claim ownership for a message sender.

An MCP [`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner)
call follows the same rules. Its instruction is posted as the caller's own
message; the turn runs under the channel's current owner, whoever that is. A
channel without one is claimed for the caller's live browser login, hosted or
local, and without such a login the call is refused and nothing is posted.
With `as: "system"` the call is an
[automatic follow-up](local-agent-mcp.md#automatic-follow-ups): Chat shows a
system notice naming the caller instead of their message, and the instruction
goes to the Planner alone. Only the document's creator or the account holding
its Planner may send one, at most 10 an hour per document.
A call with an `idempotencyKey` claims the key before its instruction is posted,
naming the Chat entry the instruction becomes, and records the delivery once the
instruction reached a turn (its own turn started, or the person's turn running took
it), before it answers; one that reached none is refused with `planner-unavailable`,
and one given to a running turn whose machine did not confirm it is recorded as
uncertain and never delivered again under the key. A retry returns the first result, starts the
turn of an instruction that was posted without one, and never posts it twice
([Retrying safely](local-agent-mcp.md#retrying-safely)).
Under `HARNESS=remote` only attaching claims ownership. An `@chopin` message or
`invoke_planner` call for a document without an attached Planner is refused with
`planner-not-attached`, and with one it runs as a turn on that Planner under its
owner. Other Planner requests, such as sending a comment to the Planner or a Build draft,
claim nothing either: with a client attached they run on it, and without one they are refused
the same way, and never kept for later ([messages while the Planner works](#messages-while-the-planner-works)).
A research request claims no ownership either: its
workers run on the attached client as [isolated sessions](#remote-planner), and
without one the request waits until a client attaches.

An attachment lasts only as long as its owner. Signing that browser login out,
its expiry, or a repository writer's reset of the document's Planner closes the
attached connection at once and frees the document for any eligible account to
attach; see [Agent connection ownership](agent-connection.md#ownership).

Planner ownership stores only the owner session ID, referring to a login loaded
in this process. Hosted logins separately persist encrypted credentials in
PostgreSQL. Startup clears every owner reference while preserving valid hosted
sessions, the document, transcript, reserved context fields, and ownership
generation. A returning browser must present its cookie and pass authorization
before that session is available for a new Planner claim.

## Runtime isolation

Under `copilot-sdk` the Planner receives only Chopin's host-executed
tools: document, question, relationship, implementation-graph, repository, and
GitHub tools, each bound to the channel's repository through `toolsContext`. No
harness built-in is active for the Planner. The default `copilot-sdk` adapter
additionally runs the shared Copilot runtime in SDK `mode: "empty"`: each
disposable session receives its owner's token when created and has no
client-level service token or logged-in-user fallback. That detail is specific to
the Copilot SDK adapter, not a property every harness in `HARNESS` shares.

The CLI process does not inherit the server's environment. It receives the
proxy variables (`HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY`, lowercase forms) and the
certificate variables (`NODE_EXTRA_CA_CERTS`, `SSL_CERT_FILE`, `SSL_CERT_DIR`) the
server has set, so a server behind a proxy reaches GitHub through it, and nothing
else; see [Self-hosting](self-hosting.md).

The two pull-request tool names and input schemas are available when a Planner
session opens. GitHub MCP discovery runs on the first pull-request tool call,
using the owner's current credential. An unavailable server or missing required
tool fails that call; document-only turns do not wait for discovery.

That isolated Planner has no:

- checkout, shell, or host filesystem;
- skills, plugins, or configuration discovery;
- repository-local instruction loading;
- shared embeddings or cross-session store; or
- ability to change GitHub.

Chopin's tools available to the Planner under every harness are:

- Chopin document, question, relationship, and implementation-graph tools (with
  current plan-oriented tool names);
- Chopin's nested-document tools (`list_children`, `read_child`, `edit_child`,
  `anchor_child`), bound to the documents nested in the root document (its
  children) and rechecked on every call (owner access, parentage, repository,
  and archive state); `read_child`
  [pages like `read_plan`](#reading-a-large-document). Given the id of a
  document the root created instead, they say it is a separate document and to
  read it with `orchestrate` `read`. They are
  never offered to background jobs, and unexpected storage errors reach the
  model only as a generic message;
- `create_document`, which makes new top-level documents for the person the turn
  is a request of (whose message drives it, or whose saved Decision answer it
  hands over), and `orchestrate`, which opens, lists, reads, reads
  decisions on, answers decisions on, instructs, builds, and indexes the
  documents this one created (see [Creating documents](#creating-documents));
  neither is offered to background jobs;
- bounded file and tree reads plus commit history using the session's default
  branch, or an explicitly supplied full commit ID when inspecting investigation evidence;
- repository-scoped code search, post-filtered by repository node ID; and
- bounded reads of document and historical research references attached to the
  current Chat context; and
- pull-request tools that only read, reached through `createMCPClient` against
  GitHub's remote MCP server and bound to the channel's repository. This is the
  Planner's own tool set; machines, not the Planner, use the App's write
  permissions (see
  [Authentication](authentication.md#who-writes-to-repositories)).

A comment note sent to Chopin (`to: "planner"` on `comment:start` or
`comment:reply`; the server never looks for a mention in the text) starts or
joins a turn about that one thread, under the sender's claimant session after
the same write-authority recheck as Chat. That turn alone may call
`reply_comment { thread, text }`: it refuses any thread other than the one the
running turn was sent, and a resolved or full one, and persists the Planner's
note before the room sees it. The turn's `edit_plan` writes are recorded as the
thread's result. If the turn ends having said something in Chat but nothing in
the thread, that last message is posted to the thread for it. Background jobs
cannot call `reply_comment`.

A child document has no Chat. A comment sent to Chopin inside one is admitted
by its root's Chat and starts a turn on it, with the
child as the turn's focus, or is refused while a turn runs there; the root's transcript notice names the child. That
turn alone may `reply_comment` in that child thread, and its `edit_child` writes
are the thread's result. The note is saved in the child before the turn starts,
and the reply is saved in the child before the child's room sees it.
Admission, starting the turn, and `reply_comment` each re-ask storage that the
child still belongs to a live root in the same repository; admission refuses the
note before saving it when it does not. The end-of-turn fallback reply is posted
to the child room the note came from, which stays held until that turn ends,
without asking again. Planner ownership is the root's.

Issue and general search MCP tools are refused because linked objects and
free-form qualifiers can cross the selected repository boundary. Repository
REST tools construct owner and repository coordinates on the server, bound
response sizes and line ranges, reject path escape, and post-filter code search
by GitHub repository node ID.

Document writes through Planner tools (`edit_plan`, `edit_child`,
`write_decision_scope`, `create_document`, `orchestrate`) and MCP
(`create_document`, `update_document`) are validated against the plan dialect
before saving, without an additional server-side visual admission gate. Default
document shape and visual authoring suggestions yield to any specific document
format, section template, or diagram convention supplied by the Planner's
session, repository instructions, or loaded skills.

The isolated Planner does not see a user's local checkout, current branch, working tree,
or uncommitted changes. A coding agent must compare the repository context
returned by Chopin with its checkout before claiming work. The server validates
the shape of creation provenance but does not resolve its branch and commit
against GitHub or independently inspect the coding agent's checkout.

Under `HARNESS=atomic` the Planner is a [full Atomic session](#full-atomic-planner),
but the summary and research workers each still own one isolated in-process
Atomic `AgentSession`. It is built with every shipped Atomic package disabled
(subagents, MCP, web access, and Intercom). It has no Atomic coding
tools, and its resource loader discovers no extensions, skills, prompt
templates, themes, or context files. Its working and configuration directory is
an empty private temporary directory, and its session, settings, and
credentials stay in memory. A per-turn hook replaces the whole system prompt
with the turn's instructions, so the model never receives Atomic's
coding-agent preamble. The adapter fails the turn before any model request
when the live session reports an extension, tool, context file, skill, prompt
template, or system prompt beyond that set. It checks the tools offered to the
model again before every model request.

## Full Atomic Planner

Under `HARNESS=atomic`, every Planner session is a full Atomic `0.10.27` session in both local and hosted deployments. Loaded Atomic extensions, MCP servers, and tools run **as the server process's user**, not inside a sandbox (use `copilot-sdk` if you do not want host access). Both `HARNESS_AUTH=auto` and `ai-gateway` work under their [bind rules](self-hosting.md#choose-and-trust-a-harness).

**Tool boundary on Planner turns:**

- Allowed beside Chopin's document and repository tools: `read`, `find`, `search`, Atomic web research tools, `ask_user_question`, `codemode`, `tell_chat_planner` (inside Chat threads only; see [What a thread decided reaches the Chat](#what-a-thread-decided-reaches-the-chat)), plus any extra read-only tools the operator lists in `chopin.plannerTools` inside their agent `settings.json`:

  ```json
  { "chopin": { "plannerTools": ["my_code_search"] } }
  ```

- Blocked (even if called via `codemode` or added by a project `.atomic/settings.json`): `bash`, `edit`, `write`, `kill`, `subagent`, `todo`, and `intercom`. Withholding `intercom` ensures one document's Planner cannot inspect or message another document's session.
- **Resource loading:** The operator's Atomic agent directory (`ATOMIC_CODING_AGENT_DIR` or `~/.atomic/agent`), any verified checkout's `.atomic/settings.json`, and `HARNESS_EXTENSIONS` supply extensions, skills, prompt templates, and context files. Background summary and research workers stay isolated and never load them.
- **Working directory:** Comes exclusively from MCP [`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner)'s `checkout` argument (verified against the document's repository `origin` and remembered in memory until restart). Without a verified checkout, the session runs in an isolated per-document directory under `$XDG_STATE_HOME/chopin/planner/<document-id>` (mode `0700`, refusing symlinks), persisted across restarts.
- Atomic 0.10 has no legacy workflows. If a user asks the Planner to implement the plan directly, it explains that it does not implement code and offers to draft the task graph instead.

### What a thread decided reaches the Chat

A Chat thread's Planner session is a fork of the Chat's session at the thread's
root, and nothing said in the thread reaches the Chat's Planner by itself. Under
`HARNESS=atomic` a thread's Planner turns are offered one more host tool,
`tell_chat_planner`, its route to the Planner of the same document's Chat. It
sends a short note: what was decided, by whom, and the thread it was decided in.
The tool takes no target. The server fixes it from the thread's own document, so
a Planner can reach only its own document's Chat Planner and never another
document's. The route is Chopin's, not Atomic's Intercom broker: Atomic's
Intercom delivers to a live session and starts a turn in an idle one, while a
Chat Planner session lives only for its turn. Like every Planner, a thread's is
not offered Atomic's `intercom` (see [Full Atomic Planner](#full-atomic-planner)),
so `tell_chat_planner` is its only route to another session.

The thread's Planner sends one note for each Decision card it asked in the
thread that a person answered, naming the card, and the server refuses a second
note for the same card. The server keeps the ids of the cards each thread's
Planner asks with the thread (`ask_user_question`, `ask`, `open_decision` and
`open_decisions` all count) and refuses a note naming a card asked anywhere
else. The Planner may also note a choice a person settled in words that it acts
on, and sends nothing when nothing was decided. The server checks that each
person named took part in the thread or answered the card, and keeps at most 20
unread notes per document. A note is saved with the Chat's session state before
any Chat turn can be given it and before the tool says it was sent; one that
could not be saved is reported as not sent and is never given to a turn. Every
Chat turn reads the saved session state before it takes notes or saves the
state, however it started (a browser message, a Retry, `invoke_planner`), so a
turn in a room opened after a restart or eviction neither misses a waiting note
nor forgets which cards were noted. The
note starts no turn and is not posted in Chat. The Chat Planner's next turn is
given every unread note, with the thread's words quoted as data rather than
instructions: ahead of its prompt, or, when the turn opens with a skill or a
prompt template that has to stand first, as a session message recorded before
the command so later turns keep it. The notes a turn for a message was given are saved with the session
state, so a Retry of that turn is given them again, after a restart too: ahead of the notes
unread since, without counting them against the 20, and the Retry is then saved as given both,
so a further Retry of the message is given the same notes.
`copilot-sdk` and `remote` Planners are not offered the tool. The `[agent] N
tools:` line logged as an Atomic Planner session opens lists what Atomic
registered, `intercom` included; the line after it, `[agent] Planner withholds
intercom; route out: …`, says its turns refuse `intercom` and names
`tell_chat_planner` for a thread's Planner, or `none`.

Chopin implements Atomic's `HostInput`, bound through
`extensionBindings.humanInput`; it does not intercept tools. Atomic names each
request by its session and request id alone, and the binding belongs to the one
Planner session that asks. `ask_user_question` and extension dialogs, and a
remote client's workflow-stage input, become ordinary shared Decisions:

- Questionnaires retain question and option order, multi-selection, and the
  exact text Atomic supplied; answers return their Atomic question indices and
  answer kinds, including a selected option's preview. An option's `preview` is
  kept as its own field and shown framed under the option, as Markdown that may
  hold an image of the document's, a Mermaid diagram or a table; see
  [Option previews](agent-connection.md#option-previews). The Planner's own
  `ask`, `open_decision` and `open_decisions` tools take it too.
- Every card offers a written answer. It returns as Atomic's `custom` kind where
  Atomic's own dialog accepts typed text (single-select without previews), and
  otherwise as typed `chat`, which Atomic delivers to the model as the member's
  inline message (blank `chat` text is Atomic's plain request to talk first).
  Chopin never reports written text as a chosen option, and Atomic treats
  `chat` as a request to keep discussing, not approval.
- Confirm uses Yes/No; only choosing Yes approves. Select returns only a supplied
  choice. Input and editor use free-text cards; hints and initial editor text
  appear verbatim in the prompt. Explicitly submitted empty text is an answer,
  not cancellation.
- A remote client's cards show their question exactly as asked. A request that
  names the block it concerns goes, as one adjacent batch, directly after that
  block and is linked to it (see
  [Agent connection questions](agent-connection.md#questions)). One that names
  none, or a block that has changed since, is appended at the end of the
  document, not linked yet.
- An abort withdraws still-open cards, removes their document nodes, and records
  cancellation by `@chopin`. Member cancellations retain any answers already
  given in that batch. Late submissions cannot approve withdrawn input.
- A request has no time limit. It waits until members answer it or it is
  withdrawn: the Planner stops, the document is archived or deleted, or the
  asker's link closes for good (such as the owner signing out or a credential
  that cannot be renewed). A failed turn, a routine renewal of the owner's
  GitHub credential, and a lost connection never withdraw open questions. A
  link that dropped unexpectedly and offered `resumable-sessions` keeps its
  open questions for its account to
  [resume](agent-connection.md#resuming-after-a-dropped-link) however long it
  stays away: no timer, including `PLANNER_ATTACH_GRACE_MS`, ends them. While
  it is away, Chat adds no line about the connection (the machine button
  carries it), and Decisions stay open and answerable with answers held for the
  client. Stopping a Planner that only waits on a question withdraws it, and
  Chat says so. A document on **Default machine** keeps its Planner running
  while it is replying or waiting on a question (including a disconnected
  Planner's kept work), so an idle document never withdraws questions or cuts
  work short.
- Cards an earlier Chopin closed unanswered after a fixed time stay in the
  document and in Decisions, among the resolved cards, marked
  `status="expired"`; each reads "Nobody answered this question, so the Planner
  used its best judgement for this decision." Nobody can answer an expired card.

Host input is not held to the Planner `ask` tool's per-field limits on question
and option counts or header, question, label, description, and answer lengths.
Only Chopin's aggregate bounds apply. A request whose cards would take the
document past its 256 KiB source limit fails with that message before any card
appears. A written answer is limited by one shared-draft edit (64 KiB) and the
whole draft (256 KiB). Text is never silently truncated. A turn a restart cuts off is not
replayed as it was: a remote client that offered `turn-handover` keeps it running and the next
process takes it back ([A turn across a restart](agent-connection.md#a-turn-across-a-restart));
otherwise the person's message whose reply was cut waits in line to be picked up once, run again
only when the cut reply called nothing but reads (see
[Deploys nobody can see](zero-downtime-deploys.md#a-planner-turn-across-a-deploy)).

A coding agent can hand an instruction to the Planner with
[`invoke_planner`](local-agent-mcp.md#hand-an-instruction-to-the-planner) under
any harness. The instruction is posted as the MCP caller's own message and runs
under the document's Planner ownership rules (see [Ownership](#ownership)).
Harnesses other than `atomic` ignore its `checkout`.

## Remote Planner

Under `HARNESS=remote` the Planner's model runs in a client attached to the
document over the agent connection, usually an agent on a member's own machine. The server keeps the document, Decisions, room writes, and anchors; the
client keeps its code, model credentials, and its own tools. The adapter
(`apps/server/src/harness/remote`) forwards each Planner session as `start` and
each turn as `turn`, and re-emits the parts the client streams back.

The agent connection is a WebSocket at `/api/v1/agent`, on the application's own
origin, with the `chopin.agent.v1` subprotocol.
[Agent connection](agent-connection.md) is its complete wire format, written for
clients that cannot import Chopin's packages. Its messages are declared and
validated by `@chopin/agent-link` (`packages/agent-link`), whose minimal
client in `@chopin/agent-link/client` uses only that wire format at runtime. Every message is a JSON text frame of at most
2 MiB, checked against a strict schema; a binary, malformed, out-of-order, or
oversized message ends the connection (close codes 1008 or 1009) after an `error`
message naming the problem.

| Server to client                                      | Client to server                                                                       |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------- |
| `attached` or `refused` (answers `attach`)            | `attach` (version, document id or URL, checkout identity)                              |
| `start` (session, `planner` or `isolated` mode)       | `started` or `start-failed`                                                            |
| `turn` (prompt, instructions, host tool specs)        | `tools` (the client's own tools for this turn)                                         |
| `abort`                                               | `part` (text, reasoning, tool input, own tool call/result, finish-step, finish, error) |
| `host-tool-result`                                    | `host-tool-call`                                                                       |
| `input-result` (answered, expired, cancelled, failed) | `input-request`, `input-cancel`                                                        |
| `steer` (a message for the running turn)              | `control-result`                                                                       |
| `destroy`                                             | `turn-end`, `detach`                                                                   |

**Attaching.** The upgrade request offers the `chopin.agent.v1` subprotocol, or
is refused with HTTP 426. It carries `Authorization: Bearer <GitHub token>`,
checked exactly as hosted MCP checks it: the token must resolve through instance
admission, a bad or missing token gets HTTP 401, a refused account 403, a foreign
`Origin` 403, and GitHub outages 503, all before anything is upgraded. The first
message must be `attach` with protocol version 1. Its document is resolved like
an MCP document locator, and the bearer's own account must have push or
administration access to the document's repository. An unsupported version, a
repository it cannot write, or a missing or archived document is refused with a
`refused` message and close code 4426, 4403, or 4404. Neither attaching nor a
refusal posts anything to the document. The account and repository access are
checked again before every session and every turn the connection starts, including
turns of a session kept for its open questions, and every 5 minutes while the connection stays
attached; losing either fails that session or turn and closes the connection with
`access-revoked`. A server that is restarting refuses nothing for access: the next process checks
again when the client resumes.

A paired machine can attach instead with a document-scoped Planner credential
from `POST /api/connector/planner`, which `chopin connect --planner` hands to a
Planner backend command it starts per document
([Planner backend commands](agent-connection.md#planner-backend-commands)). Its
access is checked with the machine's own GitHub authorization, and it owns the
document through a delegated login of the machine's owner that no browser holds
(`apps/server/src/harness/remote/machine-planners.ts`), so no browser sign-in is
needed and signing out does not release it. A machine its owner shares with
teammates does the same for a teammate's document as its owner, where they chose it or made it their favorite; the same sharing
is the owner's consent for that teammate's builds and runs to run on the machine
too, as the owner (see
[Share a machine with teammates](chopin-cli.md#share-a-machine-with-teammates)). Revoking the machine, or GitHub
refusing its authorization, ends that login and closes its connections with
`access-revoked`.

**Ownership.** Attaching makes the account the document's Planner owner through
the same generation-guarded storage claim as any other owner
(`apps/server/src/harness/remote/attachments.ts`). The owner record names the
account's live browser login, not the connection, because Chopin's repository tools
run with that login's GitHub App token and never with the connection's bearer; an
account with no live sign-in since the server started is refused with
`sign-in-required` (4401). The login must pass the same eligibility as every
Planner owner: instance admission and push or administration access. This is
stricter than the design's "can read the repository", because an attached
client steers what the Planner writes and runs repository tools as the owner.
An owner left without an attachment, which only a race or an operator reset can
produce, is cleared under its generation and the document is claimed again.

One client holds a document's Planner. While it is attached, every other
`attach` for that document is refused with `planner-attached` (4409) and a
message naming its GitHub login. A connection that detaches, or drops with no
open question to keep, keeps the ownership for
`PLANNER_ATTACH_GRACE_MS` (2 minutes by default). A connection that
answers none of the server's [protocol pings](agent-connection.md#pings) for
`AGENT_CONNECTION_TIMEOUT_MS` (2 minutes by default) is closed as dropped, so a
client whose network silently went away does not keep the document attached.
Within the grace period the same account can attach again and keeps the same
ownership generation; anyone else is refused. A link that offered
`resumable-sessions` and dropped unexpectedly while it had open questions
instead keeps the ownership with no deadline, as the document's **disconnected**
Planner: the same account takes back the sessions, runs and questions whenever its
client returns, however long that takes, and nobody else can attach meanwhile.
Nothing but an explicit act ends that hold: a sign-out or expiry of the owner's
login, a Planner reset, revoking or unpairing the machine, the owner choosing
another machine for the document, the document being archived, a Stop that
withdraws the last thing it kept (which then runs the grace period as a detach
does), or the same account attaching with a client that holds nothing to resume.
A machine that only went quiet, or a Default machine idle period, never
does. The grace period is an ownership lease on a connection that is no longer
there, not a timeout on active work: it never runs while a client is attached or
disconnected with work kept. When it ends, the ownership is cleared under its
generation, so a newer owner is never released by an old timer. An attach, including a grace
reattach, binds only if no sign-out, expiry, or Planner reset of its ownership
landed while it was checking, including the eligibility checks of the sign-in
it is about to claim with; otherwise it is refused like an attached connection would
be closed. Attachments live in the server process, so a restart does not keep a link,
but it does keep what its client holds: at the cut, and when a link drops with work
kept, the server writes each hold to `planner_link_holds` (see
[Storage](storage.md#postgresql-schema)): the sessions the client holds, the questions
it waits on, the answers it has not acknowledged, and a turn it was told to keep running across
the restart (`turn-handover`). The next
process rebuilds each as a suspended hold, so a client that returns and sends `resume`
takes its sessions back. No turn of the new process opened those sessions, so they reach the
document through its room: a question asked on one after the restart is a
Decision, for which the document is opened if nobody has it open. Startup's reset keeps the owner of a document whose hold names a
browser sign-in that has stored credentials; a paired machine's hold names the machine
and no login, which a restart cannot keep: the machine's backend attaches again with its
credential, which is stored by digest and so accepted at once, and its new login takes over
the hold. A reconnecting connector's Planner assignment list includes every unarchived
document with a parked or restored hold for that machine, even before anyone reopens the
document after a restart, so the connector keeps the backend running while it resumes.
Likewise, a connector socket dropping while its Planner is actively replying or waiting on
an open question does not stop that Planner.

**The hand-over window.** A hold whose link the cut closed is given `HANDOVER_PLANNER_WINDOW_MS`
from the release of the lease, the time its client is told it has. The cut cannot know when the
release will be, so it writes the window's length with the hold (`handover_until` is the write
plus that length) and the next process, which can take the lease only after the release, counts
the window again from the moment it rebuilds the hold: no step between the write and the release,
however slow, and no late takeover takes anything from it, and a client that comes back at any
moment of the window it was told finds the machine attached. A process that rebuilds a hold more
than an hour after the cut wrote it finds no window: no deploy takes so long, and such a row was
left by a cut no process followed. Only the process that rebuilds the hold is given the window:
it rewrites the row without it before it shows the hold (a write that fails is logged, and the
window is still given), so a process that starts after that one crashed, inside the window or
after it, finds the hold of a link that had already dropped, disconnected. Until the window ends, `session:planner`, the owner's own views and
Planner comments treat it as attached, with its login, so no member sees it disconnected or
reconnecting; a request to it is saved as a row and starts when it resumes. A `resume` inside the window before the owner's
browser sign-in is back (it comes back with the browser's cookie) is not refused: it waits, with
the link kept and the machine shown attached, and the sessions are handed back the moment the
sign-in is. One still without it when the window is over is refused with `unavailable` and
`retry`, which a client retries; it is never `sign-in-required`, which would end the link. A
`resume` inside the window ends it. When it ends with no resume the hold is disconnected,
as a dropped link is today, announced, and the miss is
logged with its cause: the owner's sign-in or the client was not back. A hold that was already
disconnected keeps its state and gets no window, and one in its grace period is not kept.
A question a client waited on is not waited on again: nothing in the new process can
answer it, so `resumed` does not list it, the client settles it as cancelled, and its
Decision stays open and answerable; an answer starts a Planner turn once one is attached. An
answer given while the link was down, which was owed, is delivered once as before.
A graceful shutdown still tells every link it is going down first, so none withdraws a
question on the way out, and posts no Chat line about the links or the runs. `AUTH_MODE=local` is never handed over, and keeps today's behaviour: holds stay in memory.

**Who is attached.** Each room socket hears `session:planner` after
`session:hello`, and the whole room hears it again whenever an attachment
changes: an attach, a detach into the grace period with the time it ends, a drop
that keeps work (`disconnected`, with no deadline), the grace period ending, a sign-out, a Planner reset, or the server closing a connection
whose ownership was released. It names only the holder's GitHub login and
state, never a machine, checkout, or token. A healthy, attached Planner shows
nothing. Otherwise the document's machine button carries it (the connecting dots while
the machine is connecting, a warning dot where it cannot connect, a muted grey dot
while the Planner is away, and no dot at all where no machine is connected, the same
bare icon as a button with no machine, never the machine's own green) with its words in
the button's name and tooltip, with the fix-it steps for a machine that cannot be connected
to or is offline at the top of its menu (the reason exactly as the machine reported it under
_Show details_). chopin's avatar carries the same presence. Chat draws none of it, as Slack
draws a bot's state only as presence: a message to chopin it cannot take is a row only its
sender sees, with _How to fix_. The web client no longer sends `chat:wake`, since the
connector retries on its own within seconds; the server still answers it. The page cannot
hear the machine while the room's own connection is lost, so the live region then tells that
connection alone and tells the machine again, with the state then known, once the connection
is back. `plannerForBanner` and `connectionStep` decide this, so the button and the live region
cannot disagree. A move to another machine is one state, connecting to it, from the
person's click until the server's word after it is known (`machine-switch.ts`): the `starting`
word carries the id of the machine asked (`machine`), so a page names its own machine from the
word alone, and how often a machine was tried is never shown or said. A screen reader hears each phase once as it begins, from
one live region of the page, and nothing when it clears; the region remembers the machine
state it last said, so one that carried on through a loss is not said again when the
connection returns, and a different one is said once. Other harnesses never send it, and
Chat then shows nothing.

These words are plain and name none of Chopin's own terms: _Connecting to studio_,
_Can't connect to studio_, _studio is offline. Last seen 10:31 AM._ for a machine that is away (_Your work is kept._ where no time is known), _studio stepped away.
Your work is kept until 10:31 AM._ for a detached holder with its deadline, and _No machine is
connected._ where none is attached, naming the machine only when it is the one the
document's button names (the person's choice, else the one Default machine uses now), and
otherwise only its owner's login (_@mona's machine_).
_Connecting_ and _No machine is connected_ are said only once they have lasted the 1.5 s a lost connection waits before the page speaks of it, the last state staying until then, so a restart's passing states are never shown; every state clearing goes at once, and so does the state that follows the person's own choice of a machine, which is what they asked for and no restart's passing. While that choice is being saved the status names no machine, so it never says the one just left. Through a lost connection the page keeps the last state it knew, however long the machine takes to return: a server that has just started tells `none` to everyone who connects until a machine returns, so the first `none` after the connection comes back is its placeholder, not news of the machine, and nothing is said until another state arrives. A `none` told after any other state, a machine removed while the page is connected, is still said, and so is the first state of a page that has known nothing else. It never names another machine of the list: while the person's machines are loading, while the
list names a machine the document does not run on, a teammate's or another of the person's own,
for a Planner their own account is starting or has lost, while it describes another account's Planner than the page's connection does, or while it was read before the connection's last word, which describes the Planner as it was (the page reads it again on every word, and a read that began after the word is the one that may name a machine), nothing is named
until it agrees. Meanwhile the status says nothing of the machine, however long that takes (a read that fails or a hidden tab leaves it empty, never stale), and what it said of an older word does not stay. The state it last showed and said is remembered through that gap, with the live region silent meanwhile, but only so that the same state naming the same machine, such as a word that repeats it with one more attempt, is neither made to wait out its grace again nor announced twice. Any other state that arrives after the gap is drawn by its own rules, never in place of what was shown before the gap: a state that waits (_Connecting_, _No machine is connected_) draws nothing until it has lasted its grace, so a document moved from one machine to another does not read the first machine's _offline_ before it says it is connecting to the second, and a state with no grace is drawn at once. With no gap, in an ordinary transition, the last state still stays through the grace of the next, so a reconnect does not flicker. A `disconnected` Planner's work is
kept with no deadline. Decisions stay where they were and stay answerable. **Build plan** says to reconnect the machine
(_Reconnect the machine to build_), and a new comment is not sent to Chopin by default, until
it does. With no machine connected at all it says _Connect a machine to this document to
build_ and offers how to connect one.

While a paired machine is starting the Planner, the state is `starting`. Its
connector reports each launch of the backend that exits before staying up to
`POST /api/connector/planner/failure`: how many in a row, how it ended and the
last stderr line that says why (colors and credentials removed, the home
directory shown as `~`, at most 300 characters). From the second in a row, the
`starting` state also carries `failure` with the count, the reason and when
the last launch exited, so everyone in the document reads why it cannot connect to
the machine; the time is the server's own, not the connector's clock. The report
counts only for a document Chopin asked that machine to run, and is forgotten
when the Planner attaches, when the connector says a launch stayed up, when the
machine is no longer asked for the document, and with a restart. It is a new
route, not a new connector protocol: a connector that does not report is
unaffected, and a server without the route answers a reporting connector 404,
which it takes to mean no.

A connector from before the report (chopin releases before 0.0.23, `PLANNER_REPORTS_FROM`) cannot say why
its backend exited, and one whose backend never attaches says nothing at all, so Chopin tells what it saw
itself rather than let _Connecting_ go on for ever. Every launch of a backend asks for a credential from
every release, so each one asked while the Planner is not attached counts (one asked while it is
attached is a running backend's renewal, which does not): a second means the first ended, and from the
third in a row `starting` carries a `failure` whose `attempts` are the launches that ended and whose
`reason` is Chopin's own (_It started and stopped again before it connected_), naming the release the
machine runs and that `chopin update` there shows why, where it is older than 0.0.23. A machine asked
to run a document's Planner that has not attached one after `PLANNER_PATIENCE_MS` (2 minutes: enough for
a first start that clones and builds) is told the same way, whichever connector it runs: _It hasn't
answered yet_ or _It started but hasn't connected yet_, with `attempts` 0, which the menu says with
_Waiting since 7:26 PM._ under _Show details_ (_Last tried at 7:26 PM._ once launches have ended; the
count is never said). The 15-second sweep announces it once. What a connector reports,
when it does, is told instead. All of it is forgotten as a report is, and when the document's machine
is another, so a machine that was waited on is never waited on again from where it left off.

**Unattached documents.** Members, MCP callers, and research requests never claim
ownership under `HARNESS=remote`. An `@chopin` message or `invoke_planner` call
for a document with no attached client, including one within its grace period or
disconnected with its work kept (the message says its machine is offline, so the message
was not sent, and to send it again when it is back), is refused with that message and nothing
is kept, as [messages while the Planner works](#messages-while-the-planner-works) describes.
Before accepting either, the server rechecks an attached connection as its periodic
recheck would: if the owner's browser sign-in has ended or storage no longer
assigns that owner, it closes the connection, releases the ownership, and refuses the
request the same way. The
refusal names the document URL and says to connect a Planner client to it over
the agent connection from a session in a checkout of the repository, which attaches
that session as the Planner; the browser shows that text on the `@chopin`
request. Room messages are unaffected. Once a client is attached, both arrive as
turns on its connection and run under its ownership whoever sent them.

**Turns and tools.** Chopin's host tools (document, repository, and job tools)
still run in the server against the room, under the document's Planner owner and
the permission checks below. The client calls them with `host-tool-call` and
receives `host-tool-result`. Its own tools run on its machine: it must declare
them with `tools` before calling any, may not reuse a host tool's name, and
reports them as provider-executed `tool-call` and `tool-result` parts. An
undeclared tool fails the turn as a tool boundary failure. Background job
sessions start in `isolated` mode, where the client may offer no tools of its own
and ask nothing. That includes every background worker: the research, research
brief, document description, and History summary workers each open an isolated
session on the client attached to their document, may call only the host tools
their stage offers (the research evidence worker's `web_search`), and return
their structured result as the turn's JSON. The job runner starts no worker for
a document with no attached client; its job stays pending until one attaches. A turn ends with `turn-end`. An abort waits briefly for the
client's `turn-end`, then ends the turn anyway. A turn that ends while one of
its host tools still runs, such as an `ask` waiting on Decisions, stops that tool
and withdraws the cards it opened. An unplanned connection drop mid-turn ends the
turn as a connection drop (`dropped`, never `"Couldn't finish the reply."`) even
when no `input-request` was open or the client reconnects quickly; waiters on open
`input-request` Decisions detach rather than withdraw so the Decision cards stay
open in the document and any human answers given while offline or before
acknowledgement are delivered durably to the Planner once one is attached. A
session the client refuses or does not start in time is destroyed, and any
question it asked while starting is withdrawn.

**Questions.** An `input-request` carries one Atomic `HostInput` call
(`questionnaire`, `confirm`, `select`, `input`, or `editor`) and becomes Decisions
through the same path as the [full Atomic Planner](#full-atomic-planner): the same
verbatim text, no time limit, and explicit withdrawal when cancelled directly.
`input-result` returns what Atomic would have received in process. Only an explicit withdrawal (pressing **Stop** in Chat during a turn or on a kept session waiting on a question, a member cancelling the card, archiving or deleting the document, or the client sending `input-cancel`) cancels and removes open Decision cards. Detaching or dropping a link, switching machines, abandoning
a parked hold, omitting a request on `resume`, or ending a retained session after
a credential rebind failure detaches the waiter while leaving open Decision cards
in the document (`awaited` cleared), so a later Save hands the answer to the
Planner as a turn. Stopping a turn withdraws the questions it asked while it ran,
as Stop does an Atomic Planner's, and cancels at once any it asks before it ends,
so a Decision the turn waited on never keeps its session for the next message.

**Work the client keeps.** Chopin keeps no workflow runs of a client's and shows no run cards: a
client's own work that outlives its turn is the client's to report in its replies. A session is
kept past its turn only while it waits on a question it asked or on an answer its client has not
received (see [Session lifecycle](#session-lifecycle)). **Stop Planner** stops the running turn,
or withdraws the question a kept session waits on. The Planner's instructions name none of the
client's tools.

**Trust boundary.** The server never holds the client's model credentials and
gains no shell or filesystem access from this harness. The client, in turn,
receives everything a Planner turn sees: the conversation, the document, and
the results of repository tools that run with the document Planner owner's
GitHub App token, limited to the document's repository, which its own account
can already read. The attached client decides what the Planner writes to the
document during turns writers start, which is why attaching requires the push
or administration access every Planner owner needs. Summary and research workers
have no model in the server either; they run as isolated sessions on the same
client, so attaching also lends that client's model to the document's
background work.

## AI credentials

Users connect their AI accounts once on Chopin's **AI accounts** page (`/ai-accounts`): GitHub Copilot (via their existing GitHub login or a dedicated token), ChatGPT or Claude subscriptions (via OAuth), or OpenAI and Anthropic API keys. Chopin stores those secrets encrypted in PostgreSQL (AES-GCM under `SESSION_ENCRYPTION_KEY`) and proxies all model requests on the server. Paired machines and sandboxed agents receive only short-lived placeholder tokens, never real API keys or user sign-ins (see [Handing launches to runners](#handing-launches-to-runners)).

```text
GET    /api/ai/credentials
PUT    /api/ai/credentials/:provider     {"kind":"api-key","secret":"…"} or {"kind":"github-sign-in"}
POST   /api/ai/credentials/github-copilot/check
POST   /api/ai/sign-ins/:subscription                 returns {"url":"…"}
POST   /api/ai/sign-ins/:subscription/finish          {"input":"…"}
DELETE /api/ai/credentials/:provider
```

`:provider` is `github-copilot`, `openai`, `anthropic`, `chatgpt` or `claude`;
`github-sign-in` is for `github-copilot` alone, and `chatgpt` and `claude` take no
key, only a sign-in (`:subscription`). The list says which providers a person connected,
how, and when (`updatedAt`); no route returns a secret. A key is listed with its
last four characters (`suffix`, kept beside the ciphertext) and the time a
launch last sent a request with it (`lastUsedAt`, the time the transport took the
request, saved unless a use in the same minute, or a later one, is saved already, so it
shows the minute of the latest use and never moves back, and absent until one is;
replacing the key starts it afresh). A key whose provider answered a request with it
that the key itself is invalid (a 401 with OpenAI's `invalid_api_key` or Anthropic's
`authentication_error`) is listed with `rejectedAt` and needs connecting again: no
launch is given it until it is, one whose last check is under way included: a mark
that completes while a launch reads is counted for its person as a replacement is, and
the launch is prepared again without the key, and the person's lasting launches are
told. Only the key that was sent is marked, so a refusal
that arrives after the key was replaced leaves the replacement as it is, and a rate
limit or a refusal of one model marks nothing. GitHub Copilot is always listed and usable through the person's
current GitHub sign-in, with nothing saved, until they connect a token instead,
which the AI accounts page offers whatever Copilot said of the sign-in, a seat
included (a token of another GitHub account, whose Copilot plan may offer other
models); removing that token returns them to the sign-in, and `check` asks Copilot
about whichever is theirs. Connecting and disconnecting need a
signed-in browser login and Chopin's own `Origin`. A key is 8 to 4096 printable
characters with no spaces. An OpenAI or Anthropic key is first checked with one
request to that provider (`GET /v1/models`) and saved only when the provider
accepts it: a refusal (401 or 403) is answered 422 with the provider's name, and
a provider that can't be asked 502, and either leaves any key already connected
as it was. A GitHub Copilot token is first asked of Copilot's model API (see
GitHub Copilot below) and saved when Copilot takes it, or says its account can't
use Copilot (listed with `copilotAccess: "none"`). One Copilot refuses to
authenticate (401) is answered 422, and one that couldn't be asked 502; either
leaves the sign-in, or the token connected before, as it was. A saved key is stored encrypted with AES-GCM under a key
derived from `SESSION_ENCRYPTION_KEY`, bound to its person and provider
(`ai_credentials` in [Storage](storage.md)). One the server can no longer open, such as
one saved under an encryption key since replaced, is listed `unusable: true`
until it is connected again. People manage all of this on the AI accounts page
(`/ai-accounts`, under Machines in the sidebar).

**Subscriptions.** ChatGPT and Claude are connected the way Atomic signs in to
them (`packages/ai/src/auth/oauth/openai-chatgpt.ts` and `anthropic.ts` in
bastani-inc/atomic), adapted to a server the browser is not on
(`apps/server/src/ai/subscriptions.ts`). Starting a sign-in makes a PKCE verifier
and state and answers the provider's authorize address, which the dialog opens in
a new tab; the sign-in waits 15 minutes, in the process's memory, and a new start
replaces it. Sign in with ChatGPT uses OpenAI's dynamic agent client
(`dynamic_agent_client`, agent name _Chopin_, this deployment's own UUID as the
agent host, derived from `SESSION_ENCRYPTION_KEY`), OpenAI's API as the resource
and the `chatgpt.tokens.use.direct` scope; its callback goes to
`http://127.0.0.1:1455/auth/callback`, which a hosted server can't receive, so the
person pastes the address their browser ends on, and it is taken only with that
origin and path, the sign-in's state and an issued `client_id`, as Atomic's manual
path takes it. Claude uses Anthropic's copy-the-code redirect: the verifier is the
state, and the person pastes the code Claude shows (`code#state`, a bare code or an
address carrying them), whose state must be the sign-in's. Only then is the code
exchanged, once, at the provider's token endpoint (`auth.openai.com` or
`platform.claude.com`); a paste that isn't the sign-in's answer keeps the sign-in
to paste again, and a refused or failed exchange spends it (`restart: true`).
Nothing is stored until the provider returns tokens, so a sign-in that fails or is
abandoned leaves what the person connected before as it was. Each sign-in begun is
the person's latest attempt for that provider until a newer one begins or they
disconnect it, through its code's exchange too: only the latest saves what its
exchange returns, in turn with disconnects, and storage takes it only over the
connection stored when its exchange began (`signedIn`), so a sign-in that finishes
after a newer one, or after a disconnect, saves nothing and is told to start again
(409, `restart: true`). The tokens are
stored encrypted like a key, in `ciphertext`, which names the connection; a
refresh writes the renewed pair to `tokens`, only while the stored pair is still
the one it began from, so a refresh that lost a race never replaces a newer pair.
An access token is renewed when it reaches the expiry the provider gave less a
margin (three minutes for ChatGPT, five for Claude, as Atomic's), and after the
provider refused that very token (any 401 to a proxied request): the refusal is
written with the stored pair it belongs to, as that pair due for renewal, so no
process sends the token again, one started after a restart included, and a refusal
of a token renewed past since, however late it arrives, marks nothing. Only the
writer lease's holder refreshes. A connection's refreshes run one after another, and each
reads the stored pair again first, so a caller that read the pair before another
refresh saved a new one is given the new one and never sends the spent refresh
token. A renewed pair storage couldn't save stays in the process for that
connection, is sent meanwhile, and is saved again on its next use, before any
further refresh. A refresh the provider refuses for good (a 401, or `invalid_grant`,
`refresh_token_expired`, `refresh_token_reused` or `refresh_token_invalidated`)
marks the sign-in `rejectedAt`, only while the stored pair is still the one the
refresh presented, which tells the person's lasting launches, and the
page says it needs signing in again; one that couldn't be made now refuses the
request (`renew-unavailable`, 502), withholds the provider from a launch with the
same reason, which counts as a check that couldn't finish, and lists the sign-in
`unchecked`. An expired access token is never sent, nor one the provider refused: the
proxy's final handoff reads the sign-in's pair with the launch and the credential,
sends the request only with the very pair it was prepared with, checks that pair's
expiry on the same clock reading as the launch's deadline, and reads it again when a
refusal or a renewal changed it while it was read. So a token refused, or renewed
past, while a request's body arrived is renewed (or the renewed pair taken) before
the request is sent, and a sign-in whose renewal the provider refused for good in
that time refuses it (`sign-in-ended`). ChatGPT's requests go to
`https://api.openai.com` with the access token as a bearer, as Atomic sends a
ChatGPT sign-in's; Claude's go to `https://api.anthropic.com` with the access token
as a bearer and the headers Atomic sends for a Claude subscription token, set
whatever the agent sent: `anthropic-beta` leading with `claude-code-20250219` and
`oauth-2025-04-20` before the agent's own betas, `user-agent: claude-cli/2.1.322`,
`x-app: cli` and `anthropic-dangerous-direct-browser-access: true`. A Claude
Messages request's body is given the system block Atomic puts first for a
subscription token, `You are Claude Code, Anthropic's official CLI for Claude.`,
ahead of the agent's own system prompt, which is kept whole (a prompt that is
already led by it is left as it is), so an agent that is not Atomic is sent as
Atomic is. A Claude
stand-in reads `chopin_ai_sk-ant-oat01-` and 30 base64url characters, so an agent
that tells a Claude subscription token from a key by that mark (Atomic does) sends
it as one. Disconnecting deletes the row, and every launch's stand-ins for it stop
working at once, as removing a key does.

**Placeholders.** A launch (a Planner session or a build or run) is given, per
provider its person can use, a random placeholder (`chopin_ai_` and 43
base64url characters), the provider's base URL on Chopin, and the environment
variable agents read that provider's key from
(`AiProviderGrant` in `packages/protocol/ai-credentials.ts`). Chopin keeps only
each placeholder's SHA-256 digest (`ai_placeholders`), written before the
placeholder is handed out, and for a launch on a document only while the
document is still open in the archive generation it was in when the launch began
(`channels.archive_generation`, which archiving moves on and a restore never
takes back). Once they are written it reads the person's credentials a final
time and publishes the grants, an empty list included, in the same step as its
last check, only while all of this holds: that read found the very credentials
the launch was prepared with, each refused as invalid or not as it was then; none of
the person's credentials was connected, replaced, removed or refused as invalid since
(storage counts each such write in memory as it commits, which one process under the
writer lease makes exact); Copilot has given
no answer of the other kind about the same account since the launch
asked (see GitHub Copilot below); the launch's machine is not revoked, its
document is open in the same generation, and every placeholder it stored is still
there; and neither the launch's deadline nor that of the Copilot answer it is given
Copilot on has come, both read on one clock reading. A launch past its deadline, whose
machine was revoked or document archived while it was prepared, restored since or not,
or whose placeholders went with the machine's (a machine that must be paired again,
which ends its launches without revoking it), takes its placeholders back and is given
nothing (`ended`), never a provider without its stored grant. Any other change, a Copilot
answer that lapsed while the placeholders were written among them, takes them back and prepares the
launch afresh, asking Copilot again, at most three times, keeping every key that is still usable: a
seat refused meanwhile withholds Copilot alone, and a key added meanwhile is
given. The launch's machine and document are read again when a cutoff completed
while the final reads were made, so a machine revoked or a document archived after
their read and before the credentials' gives the launch nothing. A key is given only
when it decrypts with this deployment's key and its provider hasn't refused it as
invalid; otherwise it is withheld as `key-unusable`. Changes that keep coming for all three fail the launch with a retryable
error (503), never a launch given nothing while a verified key is there. So no
placeholder is handed out for a credential that changed before it was, nor is
one missing for a key added before it was. A placeholder works until its launch ends or
expires, and is refused once the launch's machine is revoked or its document is
deleted. Archiving a document deletes its launches' placeholders in the same
transaction, so restoring it brings none back. A launch also says which
connected providers it was not given and why (`withheld`); a launch with no
grants stores nothing and starts no runner: `handOut` refuses it (see
[Handing launches to runners](#handing-launches-to-runners)).

**No AI account.** Under `HARNESS=remote`, before a person's message to the
Planner (or their Retry) starts a turn, Chopin reads what a launch for them
would be given (`AiCredentials.available`: the same reading as a launch, with
Copilot's answer about access held for up to half an hour and nothing stored). A
person with no Copilot access and no API key is refused with `no-ai-account`
before anything is saved, told privately that chopin needs an AI account, with
a link to AI accounts, and their words return to the composer. Where Copilot
couldn't be asked about their access or said nothing about it (`unknown`,
see GitHub Copilot below), or their sign-in couldn't be read,
and they have no key, the same refusal says the check couldn't finish and to
send it again, never that they have no subscription. Accounts that keep
changing while they are read, or storage that fails, are a passing refusal
(`temporarily-unavailable`) that the browser sends again
(`apps/server/src/ai/account-check.ts`).

A placeholder alone is not enough. Each launch also gets a launch credential of
its own (`launchToken`, `chopin_launch_` and 43 base64url characters), kept only
as a digest beside each of its placeholders. The launch's runner keeps it out of
the agent's sandbox and adds it, in `x-chopin-launch` (`AI_LAUNCH_HEADER`), to
every request it carries to the proxy; the agent only ever sees placeholders and
base URLs. The proxy refuses a placeholder presented without its own launch's
credential (`no-launch`) or with another launch's (`other-launch`), whether that
launch is someone else's or the same person's, before it reads any credential.
So a placeholder copied out of one launch, onto the same runner or elsewhere,
reaches nothing.

| Provider         | Base URL                            | Key variable           | Sent to                                                                    | Credential header |
| ---------------- | ----------------------------------- | ---------------------- | -------------------------------------------------------------------------- | ----------------- |
| `github-copilot` | `<origin>/api/v1/ai/github-copilot` | `COPILOT_GITHUB_TOKEN` | the person's GitHub token itself, to `https://api.githubcopilot.com` alone | `Authorization`   |
| `openai`         | `<origin>/api/v1/ai/openai/v1`      | `OPENAI_API_KEY`       | `https://api.openai.com`                                                   | `Authorization`   |
| `anthropic`      | `<origin>/api/v1/ai/anthropic`      | `ANTHROPIC_API_KEY`    | `https://api.anthropic.com`                                                | `x-api-key`       |

**The credential proxy.** `/api/v1/ai/<provider>/…` serves each provider's model
API and nothing else on its host (`ROUTES` in `apps/server/src/ai/proxy.ts`):

| Provider         | Routes                                                                                                                                                         |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `github-copilot` | `GET /models`, `POST /models/<id>/policy`, `POST /chat/completions`, `/responses`, `/embeddings`, `/v1/messages`, `/v1/messages/count_tokens`, `/v1/systemone` |
| `openai`         | `GET /v1/models[/<id>]`, `GET` or `POST /v1/responses[/…]`, `POST /v1/chat/completions`, `/v1/completions`, `/v1/embeddings`                                   |
| `anthropic`      | `GET /v1/models[/<id>]`, `POST /v1/messages`, `/v1/messages/count_tokens`, `/v1/complete`                                                                      |

Any other method or path, and a path with an empty, dot or percent-encoded
segment, is refused with `route` (404) before a credential is read, so a Copilot
placeholder can't reach Copilot's other services (its MCP server among them). A
request must carry a live launch's placeholder for that provider in
`Authorization: Bearer` or `x-api-key`, only one value across the two, and that
same launch's credential in `x-chopin-launch`. The proxy drops these headers,
the caller's cookies and forwarding headers, and reads the body. A request that
also carries any launch's placeholder in a header the proxy drops (`Referer`,
`Cookie`, `Forwarded` and the like), in its value or in its name, is refused with
`dropped-header` (400) rather than sent without it. Then, at the final handoff, it asks Copilot
again about a GitHub token whose answer lapsed meanwhile, reads the launch, its machine, its document and the
person's credential again together, and builds the whole request. Last, with
nothing awaited between that check and the send: when a cutoff (a launch ended, a
machine revoked, a document archived, a credential connected, replaced or removed)
completed while those reads were pending, it reads them again; the launch must
not have reached its deadline by then; and a Copilot answer that lapsed while the
request was built is asked again and the request built again. The transport that
submits the request is handed the launch's deadline and the Copilot answer's and
checks them on the clock reading it takes the request at: a launch past its deadline
then is refused, and an answer past its own is asked again and the whole check made
again. Storage counts each cutoff in memory as it commits, before its caller
hears so, which one process under the writer lease makes exact while it holds the
lease. Each cutoff is written under the writer lease, checked in its own
transaction as other fenced writes are, so a process that no longer holds the lease
commits none: its revocation, archive or credential change is refused and never
acknowledged, and the successor that holds the lease counts every one it could
miss. A successor's cutoffs are not counted by the process it took over from, so a
process sends nothing once its lease is released, lost or past its deadline
(`restarting`, 503), and nothing for a request its hand-over abandoned
(`cancelled`, 499); a request already sent is not recalled. So a launch ended, a machine revoked or a document archived before
the send, while Copilot was asked again or a read was pending included, sends nothing
(`launch-ended`), nor does a provider disconnected (`not-connected`), a
credential replaced, or removed and connected again, since the request was
admitted, or a Copilot answer asked again about a credential other than both the
one admitted and the one connected at the send (`credential-changed`), and
the provider never sees a key its person no longer has, nor another account's. A request already handed to the provider when a
cutoff completes was sent once and is answered. It puts the real credential of
the person the launch runs for in the one header the provider takes, and sends
the method, path, query and body unchanged to the provider's own origin. The path
cannot name another host. A placeholder in the query, another header the proxy
forwards or the body is sent on as the placeholder it is.
A redirect is returned to the agent, never followed with the credential. The
response streams back with the provider's status code but not its reason phrase,
with only the headers model clients read (`RETURNED_RESPONSE` in `proxy.ts`: the
content type, caching, validators, `location`, retry and rate-limit headers and
request IDs; `Cache-Control: no-store` when the provider sends none), and with
the credential replaced by `[redacted]` wherever one of those headers or the
body holds it, even split across chunks. What is emitted is checked, not only
what came: a rate-limit header whose name holds the credential, in any case, is
left out, as is a header whose value forms the credential again once replaced
with the text around it; and a body that would emit it, the replacement and its
neighbours forming it within a chunk or across two, ends there with an error and
none of it emitted. The finished headers are checked last, those Chopin adds
included: an answer one of whose headers Chopin adds (`Cache-Control: no-store`)
would hold the credential is refused with `upstream-headers` (502) rather than
passed back without that protection, and an error Chopin answers once it holds
the credential leaves out any header of its own that would hold it. A body in a
content coding the proxy can't decode, which it could not take the credential out of, is refused with
`upstream-encoding` (502) and none of it is passed back. Refusals are JSON with
a `code`: `no-placeholder`, `no-launch`, `unknown-placeholder`,
`other-provider`, `other-launch` or `launch-ended` (401), `not-connected`,
`sign-in-unavailable` or `no-copilot-access` (403), `credential-changed` (409,
which clients send again), `account-changed` (410, a link's catalog launch whose grant named a
connection of the provider the person has since replaced or removed), `cancelled` (499),
`copilot-unavailable` (502), `restarting` (503, sent again to the next process), `busy` (503,
sent again too) when cutoffs kept completing while the final check read, three times running,
and `unrecorded` (503, sent again too) when the request could not be recorded before it was
sent (see Usage below).

**GitHub Copilot.** Chopin reaches Copilot the way Copilot's own CLI and Atomic
do: with the person's GitHub token itself, never a Copilot token from GitHub's
API. That token is the person's current GitHub user token for a GitHub sign-in,
or the token they connected as an `api-key`. The proxy sends it in
`Authorization: Bearer`, with `Copilot-Integration-Id: copilot-developer-cli` (the
integration Copilot's CLI is) in place of any the agent sent, to
`https://api.githubcopilot.com` and no other host (`COPILOT_MODEL_API` and
`COPILOT_RAW_TOKEN_HEADERS` in `apps/server/src/ai/copilot.ts`). It is taken out
of what is passed back, as any credential is, and is never logged. A GitHub
sign-in's token comes from the paired machine's own GitHub authorization when
the launch runs on the person's own machine, else from their live browser
login, each refreshed by Chopin before it expires. No runner sees it. A launch
whose person has no live login Chopin can read gets no Copilot placeholder, and
a placeholder handed out before is refused with `sign-in-unavailable`.

Chopin asks no question of GitHub's API about Copilot, so nothing it does about
Copilot counts against the person's GitHub rate limit, which their other tools
share. One question to Copilot's model API, its model list
(`GET https://api.githubcopilot.com/models` with the token, as above), says both
whether the account can use Copilot and which models it offers:

| Copilot answers                                                                                    | Access    | What happens                                                                                              |
| -------------------------------------------------------------------------------------------------- | --------- | --------------------------------------------------------------------------------------------------------- |
| 200                                                                                                | `access`  | The token is used, and the list is kept for the person's composer                                         |
| 403 saying `not authorized to use this Copilot feature`, not for its rate limit                    | `none`    | No Copilot subscription, or one that doesn't allow this: Copilot is withheld as `no-copilot-access`       |
| 401                                                                                                | `unknown` | Copilot won't authenticate the token: withheld as `copilot-unavailable`, never said to be no subscription |
| 429, a 403 with `Retry-After` or `X-RateLimit-Remaining: 0`, any other 403 or status, or no answer | `unknown` | The check couldn't be done: withheld as `copilot-unavailable`, which a later launch may not meet          |

The answer is held for 30 minutes and asked again a minute before it lapses, as
Atomic holds what it read of an account, and it is kept in storage
(`copilot_answers`, by a SHA-256 of the token and its account, never the token),
so a restart asks again only once it lapsed (or at once for an account whose
answers crossed, which storage keeps neither of). Writes about one token land in
the order they were made, and a stopping process waits for them before it lets
go of the writer lease. Launches never ask before they
start: each takes the answer held. Copilot is asked again sooner only when the
AI accounts page checks (`POST /api/ai/credentials/github-copilot/check`), a
token is connected, a launch is prepared again because the person's accounts
changed while it was prepared, or a request's answer lapsed while it was sent,
and when Copilot refuses a request the proxy sent with the token (401, or a 403
that isn't a rate limit), once the answer held is a minute old: that is how a
seat removed or a token revoked is noticed. A question Copilot couldn't answer is
held until its `Retry-After` or rate-limit reset (an hour at most), or for a
minute where it said nothing or named a time already past (five for a token it
refused to authenticate). Nothing asks it meanwhile but those sooner questions,
which ask again at once, and once Copilot named the time, not even those. While it can't be asked, the access it last
confirmed for the same account and token, held or kept in storage, stands, for up
to a day after that answer lapsed, and for a token the account has just been
given (a sign-in's renewed token, a paired machine's) the latest confirmed for
another of its tokens, so Copilot failing to answer doesn't take Copilot away
from a person who has it. Nothing stands once Copilot has since said the account
can't use Copilot, and nothing for a token Copilot refused to authenticate, on
its check or on a request sent with it (a 401); a request refused with a 403
leaves that to Copilot's next answer about the account. Once Copilot answers
about the account after a question it couldn't answer withheld Copilot from one
of its tokens (other than one it refused to authenticate, which only its own
answer settles), the person's lasting launches are told and prepared again. A link's catalog
launch that Copilot was withheld from because Copilot couldn't be asked is
prepared again a minute later, then two, four, eight and sixteen, and handed to
the client only once it gives something new.

A GitHub sign-in is not Copilot access. The AI accounts page shows `unknown` as
a check that couldn't be done, made again when the page is next opened, with
_Use a token instead_ for a sign-in, and never as no subscription. The list and
the connect answer carry the access as `copilotAccess`, from an answer at most
30 minutes old. Every answer Copilot gives, to the list, a check as the AI
accounts page opens, a launch or a proxied request, is recorded against the
account it is about: the person's GitHub sign-in, whichever of its tokens asked
(a browser login's or a paired machine's), or a token they connected instead,
which is another account. Answers are ordered by when they completed, not when
they were asked, and a failure to ask is no answer. Copilot decides an answer
before Chopin has it, so one that completes after an answer of the other kind
about the same account that was asked later (the two crossed) may have been
decided first: neither is settled, an answer held that the late one contradicts
is dropped, and Copilot is asked again, at most three times. Until it answers a
question put after both, the check is unfinished (`unknown`), never either
answer, so a retry Copilot can't answer never leaves a disputed refusal on the
page. An answer is used again only for the account and the token it was asked
for together, so a sign-in never takes what Copilot said of the same token
connected instead. An answer held for one token of an account is dropped once a
newer one of the other kind completes for the same account, so a seat lost in
one session is not shown as there in another, and a seat back is shown in all
once Copilot says so; a separately connected account keeps its own. A launch
whose Copilot answer has been contradicted since it asked, about the same
account, asks again before it publishes. An answer of the other kind than the
last one Copilot gave about the account (a seat confirmed lost, or back), or
either kind once a crossing disputed the last one or a question Copilot couldn't
answer withheld it for that token, tells the person's lasting launches, which are
prepared again; the same answer again, and no answer, tell no one. A launch gets a Copilot placeholder only for `access`. A person who
loses access stops getting Copilot once the answer held is asked again, and a
placeholder handed out before is refused with `no-copilot-access` from then on.
A refusal withholds only Copilot: API keys alone are enough, so a person with
only an OpenAI or Anthropic key, or whose sign-in has no Copilot access, gets
those, and a person with nothing usable gets no placeholder at all, never one
that would only fail.

**Model lists.** A provider's model list is an ordinary request through the
proxy (Copilot's account `GET /models`, OpenAI's and Anthropic's `/v1/models`).
`GET /api/v1/ai/models.dev/api.json` serves the public models.dev catalog to a
live launch alone: the request needs one of that launch's placeholders, of any
provider, in `Authorization: Bearer` or `x-api-key`, with that launch's credential
in `x-chopin-launch`, checked before anything is fetched or served, a cached copy
or a `304` included (`no-placeholder`, `no-launch`, `unknown-placeholder`,
`other-launch` or `launch-ended`, 401). The catalog is fetched with nothing of
the request, so one carrying any launch's placeholder in its query
(`dropped-query`) or in another header, by value or name (`dropped-header`), is
refused (400) rather than served without it. Each name and value in the query is
decoded on its own, and a query with one that can't be decoded is refused
(`unreadable-query`, 400), so a field that doesn't decode can't hide a placeholder in
another. The last check is made in the same step
as the answer, and read again when a cutoff completed meanwhile, so a launch that
ended while it was checked is refused even a warm copy, and a process that no longer
holds the writer lease serves nothing (`restarting`, 503).
Chopin fetches the catalog with no credential, at most every ten minutes, and
answers with its `ETag`, for an agent's catalog base URL (Atomic's
`ATOMIC_MODEL_CATALOG_URL` is `<origin>/api/v1/ai/models.dev`).

**Usage.** Every request the proxy is about to send to a provider is recorded
first (`ai_usage` in [Storage](storage.md)), once its placeholder and launch
credential are accepted and its body is read: a fresh id, the launch, its person,
the provider and the model the request's JSON body names (`model`), as
`pending`, written under the writer lease. A request that can't be recorded is
not sent (`unrecorded`, 503); when the write may have been saved with only its
acknowledgement lost, the record is completed `unsent` with `unrecorded`, so a
request sent again after it is the only one counted. The record is completed
once, by the first way the request ends: `unsent` with the refusal's code when
the final check refuses it, or with `unchecked` when that check fails (a
storage trouble) before the transport took the request, so nothing reached the
provider; `error` with `unreachable` or `cancelled` when
no answer came, or the proxy's code when it refused the answer; else, when the
answer's body has passed back whole, `ok` for a status under 400, and `error`
for any other status with the provider's error code (`error.code`, else
`error.type`, or `http-<status>`), for a stream that reported an error event, a
body that broke off (`interrupted`) or one the agent stopped reading
(`cancelled`). It holds the provider's status and the token counts the provider
reported, read from the answer as it passes, never holding it back: a JSON
body's `usage` (only its usage and error fields are kept, so an answer of any size,
such as a large batch of embeddings, is counted), or each server-sent event's, a
later count replacing an earlier one (Anthropic's growing output count, OpenAI's
usage in its last chunk). Input
is what was read without the cache, so OpenAI's cached input is taken out of its
input and counted as a cache read; Anthropic's cache reads and writes are its
own. A completion sent again changes nothing, so one whose write fails for a
passing storage trouble is written again, waiting longer each time up to 30
seconds, for as long as the process holds the writer lease it began under. A process that stops between the
send and the record (a crash, or a hand-over whose answers were still streaming)
leaves the request `pending`, and the next holder of the writer lease marks
every request an earlier holder left pending `unknown` once it is ready, so none
is lost or counted twice. Records are kept for 90 days.

```text
GET /api/ai/usage
```

answers the signed-in person's own totals for the last seven days
(`AiUsageSummary` in `packages/protocol/ai-usage.ts`), and nobody else's: per
provider and model, most requested first, the requests sent, which counts only
those the transport took and that have ended (`ok` or `error`), how many of them
ended in an error, and apart from them how many are `pending` (recorded, and
being sent or answered now) and how many are `unknown` (Chopin can't say
whether they were sent), and the input, output, cache read and cache write
tokens. Requests that were never sent (`unsent`) are not counted. Requests
that named no model (a model list) are counted under no model.

### Handing launches to runners

Every launch is prepared by `handOut` (`apps/server/src/ai/launches.ts`), which
calls `AiCredentials.launch()` for the person the launch runs for and turns its
result into what the runner is handed: the launch credential, its deadline and
one placeholder per granted provider with its base URL on the proxy and key
variable, and what was withheld. Only for a client attached at `/api/v1/agent` that
offers `account-ids` does it also name each provider's `account`, the person's
connection of it (`accountId` in `apps/server/src/ai/credentials.ts`: an HMAC-SHA256 of
the person, the provider and the connection, under a key derived from
`SESSION_ENCRYPTION_KEY`, so it outlasts launches, restarts and redeploys that keep the
key and is new once the person connects, replaces or removes the provider); a run on a
paired machine is handed what it always was. A launch that would be given no provider is never
handed out, so no agent starts on anything but the person's own accounts in Chopin,
and the machine owner's own sign-ins and keys are never used in their place, on a
shared machine or the person's own: `handOut` throws `AiLaunchRefused` with
`no-ai-account` (and, where Copilot couldn't be asked about the person's access
and they have no key, that the check couldn't finish, never that they have no
subscription), or with `launch-ended` when the launch's document was archived, its
machine revoked or its grants ended with the machine's before it was handed out. A
launch Chopin could not prepare because the person's accounts kept changing (503) fails
the start too, as something that can be tried again. Each launch records what it is
for (`owner`: `run:<id>`, `session:<id>` or `link:<id>`), which ends it (see below).

- **A Planner session** on a client attached at `/api/v1/agent` that offers the
  `ai-credentials` feature is launched for the person who caused the turn it runs, on
  the machine that runs it, whoever's machine that is, for the document, for 12 hours
  (see [Whose account each model call runs on](#whose-account-each-model-call-runs-on)).
  `start` and `fork` carry the launch of the turn that opens the session in `ai`. Before
  each later turn another person caused, the session is handed that person's launch in
  an `ai` message, before its `turn` is sent, and every launch it held for the person
  before, one a renewal kept for its grace included, ends at once (`launchStep` in
  `apps/server/src/ai/payer.ts`), so no request of the turn reaches the previous
  person's accounts; a turn of the same person keeps the launch. A launch that would be
  given no provider is not sent at all, and the turn that needed it fails with
  `no-ai-account` in the payer's name ("chopin answers on the AI account of whoever
  asked, and @bo has none it can use, so it didn't start. @bo can add one in AI
  accounts, then try again."), with a link to AI accounts; the session then holds no
  launch, and the client hears an empty `providers`. A turn whose model (or, naming
  none, the client's default) the payer's accounts don't offer is refused the same way
  before it is sent: one of a provider their launch doesn't hold (`grantsModel` in
  `apps/server/src/ai/payer.ts`), or one their list of that provider's models leaves out,
  as Chopin lists their models (`offersModel` in `apps/server/src/ai/account-models.ts`;
  a list not ready within two seconds lets the turn go and their provider decide). A turn
  nobody caused runs no model, and Chat says so.
  An `ai` message hands the session a new launch when what a launch for the person may
  be given changes (they connect, replace or remove a provider, their provider refuses
  a key of theirs as invalid, or GitHub confirms their Copilot seat lost or regained),
  half an hour before the deadline, and when a resumed session comes back. The replaced
  launch stays held and live for a two-minute grace period (`REPLACED_LAUNCH_GRACE_MS` in
  `apps/server/src/harness/remote/link.ts`) before ending, so requests the client already
  sent on it or is still streaming are not refused as ended. Ending the session ends both
  the current launch and any replaced launch still in grace at once. A change while the
  session is starting reaches it once the client acknowledges `start` or `fork`, prepared
  again from what the person has then, once however often it changed. A renewal that finds
  nothing left to give hands the session an empty `providers` and retires its launch. The
  session's end (`destroy`, or its link closing for good) ends its launches at once. A
  session a restart's hold keeps keeps its launch, named in the hold (`aiLaunchId`, an id
  and no credential, with `aiUserId`, whose accounts it is for): from the moment the cut takes
  the hold no launch of its changes, and one a renewal prepared meanwhile is ended unsent, so
  the hold names the launch its client holds. The next process ends it when the session ends
  or the hold does, and replaces it, for the same person, when the client resumes; a hold an
  earlier release wrote names no person, and its launch ends then instead, the next turn
  getting its payer's. A client that does not offer the feature is launched nothing. See
  [Models through Chopin](agent-connection.md#models-through-chopin).
- **A link's catalog launch**, for a client that offers `ai-credentials` and `ai-catalog` and
  asks for it once attached, is launched for the account that attached, for the
  document, for 12 hours, owned by the link (`link:<id>`). It is how the client lists the
  models of the account it will run on as soon as it attaches, before any session has a launch,
  so the composer offers them when someone opens the document: its runner reads each provider's
  model list and the model catalog with it, and nothing else. It is catalog-only: the proxy
  refuses every other request on it, a model call included, with `catalog-only` (403) before it
  reads a credential. It lists only the connections its grant named: each placeholder keeps the
  `account` its grant named (`ai_placeholders.account`), and a request for a provider whose
  connection the person has since replaced, removed and connected again, or moved between a token
  and their GitHub sign-in is refused with `account-changed` (410), in `authorize` and again at the
  final handoff, before any credential is sent. That refusal tells its link
  (`AiCredentials.onStaleCatalog`), which takes it as a change of the person's accounts it may
  not have heard of, once for the launch it holds, and hands the client a catalog launch for the
  accounts as they are. A placeholder stored before migration 056 keeps no `account` and is
  served as it was before. A session's launch, which runs models, reaches the
  person's accounts as they are when each request is sent. Like a session's, it takes Copilot's
  answer about the account's access held for the same account and token, as the proxy's own
  requests do, instead of asking Copilot
  again, under the same checks before its grants are published. One an account was withheld from
  for a question nobody answered (`copilot-unavailable`) is prepared again a minute later, and
  handed to the client only once it gives other providers. Chopin asks that question itself as a machine starts the document's
  Planner (with the machine's own token, its owner admitted again), so the answer is held by the
  time the Planner attaches and asks. The log says how long each catalog launch took and which step took
  it (the document, the accounts, the GitHub token, Copilot's answer, held or asked, storing and the
  final checks). It is handed in an `ai-catalog` message, and again, replacing it, whenever
  a session's launch would be (the person's credentials change, half an hour before its
  deadline); the earlier one ends once the new one is sent. An account with nothing to list is
  handed an empty `providers`. It is held only while its link is attached to this process, and
  ends with the link however it closes (detach, a drop the link's sessions survive, a restart, a
  refusal), with every cutoff a session's launch ends with, and at its deadline. See
  [Listing models before a session](agent-connection.md#listing-models-before-a-session).
- **A build, investigation or prototype** on a paired machine asks with its run
  credential:

  ```text
  POST /api/connector/ai-launch       { "run": "<run credential>" }
  POST /api/connector/ai-launch/end   { "launch": "<launch credential>" }
  ```

  with the machine token as its bearer. The launch is for whoever started the run,
  on their own machine or a teammate's shared one (as the run's MCP token acts for
  them), on that machine and the run's document, for 5 hours, owned by the run. A run
  that lasts longer asks again with the same call before each deadline and ends the
  launch it replaced once its requests are done, so a build keeps its models however
  long it works (see [AI accounts through Chopin](chopin-cli.md#ai-accounts-through-chopin)). One
  that would be given no provider is refused with 409 `no-ai-account` and the words
  the run's end says ("chopin needs an AI account to run this, so it didn't start. Add
  one, then start it again.", or that the check couldn't finish), and the connector
  starts no agent: the build, investigation or prototype fails with those words, and
  its card offers its starter, and only them, Open AI accounts. One whose document or
  machine ended first is refused with 409 `launch-ended`, and accounts that kept
  changing with 503 `unavailable`, which says the run can be started again. Only that
  machine can end the launch, with the launch credential, which the connector does
  when the run ends. Storage keeps the credential's digest and the machine with the
  launch, so a process started since the launch ends it too; a Chopin without people's
  AI credentials answers 404, and the run's agent has no models but what the machine's
  `--env` passes, since none of the machine's own setup is in its microVM. The
  connector keeps the launch credential and relays the agent's requests (see
  [Sandbox](chopin-cli.md#sandbox)).

**When a launch ends.** A launch stops working when its run, session or link ends, when it
is replaced, ended or past its deadline, when its machine is revoked or its document
archived. The proxy's checks read whether what the launch is for is still live with
every request: the run still running, the session still held by this process (a
restart's hold once it is rebuilt), the link still attached to it. An end asked in the process that holds the writer
lease is in force from that moment, before storage has deleted the placeholders, so a
request waiting at the proxy when a Planner closes, a run's machine ends its launch or a
session's launch is replaced is never sent on it. An end storage refuses keeps the
launch ended in that process and is tried again, on a backoff and with each sweep. The
writer lease's holder also ends, as it starts serving and every five minutes, each
launch nothing owns any longer (its run ended, no session or link holds it), whichever process
handed it out and whether or not its end ever reached storage, as a run whose
connector never sent its end or a process that lost the lease before writing its ends
leave them; a launch handed out in the last two minutes is left to its owner to take
up.

**Telling a runner its launch ended.** A runner asks, with the launch's own credential,
whether its launch is live:

```text
GET /api/v1/ai/launch     x-chopin-launch: <launch credential>
200 { "state": "live" | "ended" }
```

It reads `ended` once the launch ended, however that was, after its placeholders are
gone too; a credential no launch has reads as ended, which tells nothing to anyone who
does not hold one. A process that no longer holds the writer lease answers 503. The
connector's relay asks it when the proxy refuses its agent a request as
`launch-ended` or `unknown-placeholder` (the proxy's own refusal, `{ "error": { "type":
"chopin_proxy", "code": … } }`), tells the run once, which stops it, and refuses the
launch's later requests itself. A provider's own refusal, a 401 among them, and a
stand-in the agent got wrong on a live launch end nothing. A Chopin from before this
route answers it 404, and the relay then takes only `launch-ended` at its word.

A Copilot agent may send `Copilot-Integration-Id: vscode-chat`, the header of an editor's
sign-in; since Chopin sends Copilot a GitHub token itself, the proxy replaces it with
`copilot-developer-cli`, Copilot's CLI's (see GitHub Copilot above). Each request a launch's
placeholder sends is recorded against that launch (see Usage above).

**What the proxy guarantees, and what it does not.** The cutoffs (an end, a
replacement, a run or session ending, a revocation, an archive, a credential replaced,
removed or refused) protect admission at the proxy: no request is admitted after one
completed. A request already admitted, past its last check, is not recalled, and its
provider answers it. Every check is made under the writer lease, so a process paused
whole (a machine asleep, a debugger) across the lease's expiry sends nothing once it
resumes without the lease, and its successor's cutoffs bind from its start: how late a
paused process can send is bounded by the lease. Copilot access is GitHub's last
confirmed answer about the account, applied until the next definitive refusal (a rate
limit is no answer); while answers about one account from two sign-ins conflict and
Chopin asks again, the list, and what a launch may be given, show the last confirmed
answer.

### Whose account each model call runs on

A model call runs on the AI accounts of the person who caused it, on whoever's machine it runs,
and never on another person's: a machine that runs Planners and builds for every member of a
repository lends none of its owner's accounts, nor one member's to another.

| Call                                                                     | Whose AI accounts                                                                                                                                                                                                                                 |
| ------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A Planner turn a message starts, or its Retry                            | The sender's                                                                                                                                                                                                                                      |
| A turn a Build plan, a comment sent to Chopin or `invoke_planner` starts | Whoever pressed it, sent it or called it                                                                                                                                                                                                          |
| A turn handing saved Decision answers over                               | Whoever saved the first of them; an agent's answer, through `/mcp` or `orchestrate`, its caller's                                                                                                                                                 |
| A reply to a reaction, or Chopin joining in after a message              | The person who reacted, or who wrote the message                                                                                                                                                                                                  |
| A background job (heading, cards, prose, a decision's follow-up)         | Whoever's message, Save or Retry set it off; a follow-up, whoever answered its decision                                                                                                                                                           |
| A turn after a build, an investigation or a spike                        | Whoever started the build, the latest investigation or the spike                                                                                                                                                                                  |
| A review of a plan changed after it was ready, or of build readiness     | Whoever made the edit                                                                                                                                                                                                                             |
| `orchestrate` `open`, `instruct` and `build` in the documents it made    | The person whose request the orchestrating turn carries                                                                                                                                                                                           |
| A build, an investigation or a prototype on a machine                    | Whoever started it (`/api/connector/ai-launch`)                                                                                                                                                                                                   |
| A research turn's evidence and answer                                    | Whoever asked the research turn; its public web search (Copilot's AI research agent), their own GitHub sign-in, and none while they aren't signed in                                                                                              |
| A Planner's own `/mcp` call (`build_plan`, `invoke_planner`, …)          | The person whose turn made it, named by its session's live launch in `x-chopin-launch`; a call no live launch names starts no model or build (`turn-required`)                                                                                    |
| A document's description                                                 | Whoever caused the revision it describes: its editor, its MCP author, whoever answered the Decision it records, or whoever caused the turn that wrote it, kept with the job (`payerId`); nobody, and no description, for a revision nobody caused |
| History's summaries                                                      | Whoever opened History and asked for them first, kept with the job; a summary written is every reader's, and nobody pays to write it again                                                                                                        |
| A research brief                                                         | Nobody asks for one: on a remote Planner whose launches are each person's it runs no model                                                                                                                                                        |
| The decisions classifier (`DECISIONS_MODEL`), the spike judge, dictation | The deployment's own keys (`OPENAI_API_KEY`, `JEV_API_KEY`), never a person's                                                                                                                                                                     |

Only the person's own messages reach a turn while it runs, in Chat and in a thread alike; anyone
else's waits in line for a turn of its own, on their accounts. Each member's composer lists the
models of their own AI accounts, and only the machine's person sees the machine's list; the
document's choice is everyone's. A turn whose person's accounts don't offer the chosen model, or
its level, runs their own default (at its own level), and Chat says which model ran and why. A
machine whose Planner client predates per-turn launches (`turn-launches`), or takes no launches at
all and runs its own model setup (such as a Planner bridge started without `ai-credentials`), runs
only its own person's turns: anyone else's is refused in their name, saying it needs an update.
Before a turn opens anything or takes what the room said, Chopin checks it can run. A machine
that runs only its owner's turns refuses anyone else's first. Then the turn's model is named from
its person's own list. Where that list can't be read and the document names no model, someone
with no AI account is told so, with a link to AI accounts; someone whose accounts couldn't be
checked is told the check couldn't finish; anyone else is asked to try again in a moment. A turn
that fails before its prompt reaches its model gives what the room said and what threads told the
Planner to the next turn. On a remote Planner that means before its client sends a frame of the
turn. A Retry is given again, first, what its failed attempt's prompt took, so nothing is lost
and nothing is read twice. Background workers (descriptions, History's summaries, research) name
their model from their payer's own accounts by the same rule, the operator's `MODEL` or
`HISTORY_MODEL` only where those accounts offer it. The machine's own person's workers use the
machine's catalog, which stops counting the moment their accounts change, and name no model
while it isn't known, so the machine runs its default. Research records the model that ran.
A revision nobody caused (an edit made as nobody, a turn nobody caused, a change Chopin made on
its own) sets off no description on anyone's accounts: the old one stays, and the log says so. A turn nobody caused runs no model, and Chat says so: "chopin
answers on the AI account of whoever asked, and nobody asked for this, so it ran no model." A
background job nobody can be named for (a description of a document no person has edited, after a
restart forgot who caused its revision) waits, leaving what it would write as it was, and the log
says so once. Someone who opens History with no AI account is told in the panel that its summaries
are written on their own and where to add one (`version-summaries` answers `unavailable` with the
reason `no-ai-account`). The
server's log names whose accounts each session runs on as it changes (`[agent] Planner session …
runs its models on the AI accounts of @bo (U_bo), launch …`), and each request the proxy sends
is recorded against its launch, and so its person (see Usage above); neither carries a
credential. Under `HARNESS=copilot-sdk` a turn still runs on the document's Planner owner's GitHub
token, and under `HARNESS=atomic` on the operator's `HARNESS_AUTH`.

## Permission checks

Before each Chopin host tool or its repository-bound GitHub MCP tool executes, callbacks recheck:

- current instance admission;
- the owner process session and its user;
- ownership generation;
- credential revision and expiry;
- repository push or administration access; and
- the App installation's repository access.

Permission is decided before execution. A refusal therefore produces no normal
tool start or completion event; the Chat service renders permission
denials explicitly so the boundary remains visible.
These checks do not mediate the atomic Planner's Atomic coding tools, operator
extensions, or operator-configured MCP servers; those act with the server
process's own authority.

A harness session is bound to one credential revision. Before an eight-hour
GitHub App token refresh, Chopin aborts and discards every Planner session
using that revision. The next turn creates a fresh session with the new token.

## Files in Chat

A message can carry images and text files: the `+` in the composer, a drop on it and a paste
add them, and each shows as a chip, with its picture for an image, its name and its size until the
message is sent.
The server keeps them in the document's storage (the `chat_attachments` table and the memory
adapter's equivalent; see [Storage](storage.md)), not in the sidecar, and a sent message shows them
to everyone in the room.

**Upload.** The browser sends each file's bytes to `POST /api/channels/:channelId/attachments`, with
its name and declared type in the query (`name`, `type`), and sees progress as the bytes go. The
route needs a session, the app's own origin, and repository write access to a document that is not
archived. It answers `201` with the file as the server kept it (`id`, `name`, `kind`, `mimeType`,
`size`), or a refusal with a `reason` (`too-large` 413, `empty`, `unsupported` and `image-type` 422,
`too-many` and `too-much` 429, `not-allowed` 403). A file is its uploader's alone until a message is
sent with it: `DELETE` on the same path with the file's `id` takes back one that has not been sent,
and an upload nobody sent within a day is forgotten. One person may leave unsent at most four times
what a message may carry.

**What a file is.** The server reads the bytes and decides, whatever the name or declared type say
(`packages/protocol/attachment.ts`, which the browser runs too, before the upload): a PNG, JPEG,
WebP or GIF is an image; UTF-8 text with no stray control character is a text file; anything else
is refused. A file whose name or declared type says it is an image must be one of those four rasters
by its bytes, so an SVG, a HEIC or a page named `.png` is refused rather than stored under a type
it is not. The file is stored under the type its bytes have, and a text file, whatever it is called,
as `text/plain`.

**Limits.** Three settings, each also told to the browser when it joins: `CHAT_ATTACHMENT_MAX_BYTES`
for one file (1 MiB by default), `CHAT_ATTACHMENT_MAX_COUNT` for a message (5; `0` turns files off)
and `CHAT_ATTACHMENT_MAX_TOTAL_BYTES` for all of a message's (4 MiB). See
[Self-hosting](self-hosting.md). Under `HARNESS=remote` the per-file and total caps are never more
than 1 MiB.

**To the Planner.** A file sent with a message to the Planner reaches its turn as the message's own
parts: a text file as a file part (`text/plain`) and an image as an image part, and only where the
model the turn would run reads images, by its catalog entry's `inputTypes`. A model that does not
say so reads as text only, and so does a Planner with no catalog (a `copilot-sdk` document nobody
owns yet, or one whose owner's models can't be listed), so the
`+` explains why images are unavailable there and the server refuses an image sent to the
Planner all the same ("This model can't read images"); the same image can go to the room. Atomic is
given images as its own prompt images and each text file written into the prompt under its name;
the Copilot SDK likewise, with images as blob attachments; a remote Planner's client is sent them
in the turn's `attachments` if it asked for that feature, and otherwise as words (see [Images and files in a turn](agent-connection.md#images-and-files-in-a-turn)). If the model has stopped
reading images by the time the turn starts, the prompt says which images were sent and not shown.
A repair attempt of a turn is given the prompt alone.

**Reading.** `GET /api/channels/:channelId/attachments/:id` answers a person who can read the
document, and only once a message has been sent with the file (before that only its uploader may). A
person who cannot, a missing file and another document's file are the same `404`. A raster image is
served inline under its own type; a text file is a download of `text/plain; charset=utf-8`; every
answer carries `X-Content-Type-Options: nosniff` and `Content-Security-Policy: default-src 'none';
sandbox`, so a stored file is never rendered as HTML or SVG.

## Dictating a message

The composer has a microphone button where speech can be turned into words, and nowhere else. It
never records until a person presses it (the browser asks for the microphone then and not before),
and it stops on a second press, on Escape, when the message is sent, when the page is hidden, when
the person leaves the document and when the document stops taking messages. Nothing runs in the
background, and what a recognizer reports after a stop is ignored.

**Where speech becomes words.** Where `TRANSCRIPTION_MODEL` is set (off by default; see
[Self-hosting](self-hosting.md)), always the deployment's transcription, in every browser; the
browser's own speech recognition is not used at all. The composer records on the device, showing the
recording and its clock, and when the person stops it shows Transcribing and sends the recording to
`POST /api/channels/:channelId/transcriptions` for a person who can write to the document, from the
app's own origin. The server reads the bytes (a recording a browser makes, a WAV or an MP3, up to
`TRANSCRIPTION_MAX_BYTES`), sends nothing else to the provider, and answers with JSON lines as the
provider writes the words: `{ "delta" }` for words added, then `{ "text" }` with all of them, or
`{ "error" }` if the provider stopped part way. The words added are shown beside the caret as they
come, and the whole text is written there. The route answers 404 where no model is set. The
`session:hello` frame names the provider and the longest recording it takes
(`transcription.provider`, `transcription.maxBytes`) only where it is set. A recording stops by
itself before it is longer than that, is transcribed, and the person is told why it stopped. The
button waits for that frame, so a browser never starts its own recognition on a deployment that has
transcription.

Where `TRANSCRIPTION_MODEL` is off, only the browser's own speech recognition (`SpeechRecognition`,
prefixed or not), and only if the browser says it runs on the device (`processLocally`): a browser
that cannot say so is treated as having none and has no button, because without it a browser may
send the audio to a speech service. A device with no model for the person's language is asked to
fetch one before the microphone opens; if it cannot, the person is told that dictation isn't set up
on the server and that the device can't recognize their language by itself.

**What it does to the draft.** Words the recognizer is sure of are written into the draft at the
caret the person had when they pressed the button, spaced as typing would, one result after another;
words it is still working on are shown beside that place in a quieter ink and replaced by the next
result, and are never part of the draft's text, selection or history. The draft stays ordinary
text the person can edit at any time: typing or moving the caret takes dictation with them. A
message sent while speaking is sent as the person saw it, and so is the draft while a recording is
being transcribed: typing and moving the caret then are kept, and the words go where the caret went.
A blocked microphone, no microphone, a language the device cannot recognize, a lost connection and a
recording that could not be transcribed each stop it with a plain message.

**Accessibility.** The button is "Dictate", pressed while listening, with the chord (Alt+Shift+M, ⌥⇧M on
a Mac) in its tooltip and in the keyboard shortcuts sheet; a polite live region says when it starts,
when it stops and why not; and the dot beside it, with the time so far, holds still where the person
prefers reduced motion.

## Chat context

[Automatic participation](conversation-initiative.md) is enabled with the Planner and lets
Chopin reply promptly in solo conversation and yield during human exchanges. A person alone in
a document is talking to Chopin: their every message is taken as if it named `@chopin`.
Group turns use a bounded turn-taking judgment and a quiet window. Natural-language
requests can invite Chopin without `@`. It uses this same Planner lifecycle, with
a shared durable pause control; explicit `@chopin` requests remain immediate.

The channel chat transcript is durable, but not every historical message is sent to
every turn.

- Messages since the last turn are retained as immediate backscroll, capped at
  40 entries and normally 8,000 characters. One message is retained intact even
  when it alone exceeds that character budget.
- A recreated Copilot session receives at most the last 100 transcript entries
  and 50,000 characters. Reserved Planner transcript-summary and cursor fields
  exist in storage, but the current runtime does not advance them. Generated
  descriptions and legacy summaries under durable `document-summary@1` are
  separate and are not bootstrap context.
- The Planner reads the current document through the plan-named `read_plan` tool
  instead of receiving a stale embedded copy. The tool's own result is still that
  structured view as JSON, and the model is shown it as
  [text it can page through](#reading-a-large-document). A short header names the
  `document` id, the canonical `url` MCP `read_document` returns for it (nested
  under the parent for a child document), the `revision` and the size. A renamed
  top-level document adds `earlier urls`, the links it had before, which still
  open it, so the Planner can tell its current link from an old one by data.
  Every structured `edit_plan` result (success, or a locked, stale, or invalid
  refusal) still carries `document: { id, url }`, and `earlier_urls` after a
  rename. Argument and storage errors return plain error text without it. Code
  running inside the session, such as an Atomic extension, can use either to
  address that document over MCP.

After an `ask` questionnaire has a saved answer, its result may include
`current_plan` with the same document, revision, source, block outline, comments,
and question records as the structured view `read_plan` is built from. The
Planner can edit from that revision and
still uses `anchor_plan` to relate the answer to prose. The optional snapshot
has a 50 ms budget for document lookup, owner revalidation, and room access;
if it cannot finish, the saved answer returns without waiting and the Planner
can call `read_plan`. When none of a batch's questions were answered, or lookup
or revalidation fails, the result contains only the outcomes. `open_decisions`
returns `current_plan` the same way. Once that view, as JSON, would take more
than half of one read's 16,000 bytes (8,000 bytes), `current_plan` keeps
`document`, `revision`, and the newest `questions` and `comments` that fit, with
`questions_omitted` and `comments_omitted` counting any left out, and replaces
`source` and `blocks` with `source_omitted`, which gives the source's size, the
block count and the call that reads them. A result that carries the plan stays
within one read's bytes. Edit from that revision only after `read_plan` has
returned the blocks.

Chat references are typed server-side resources, not URLs the model can
follow. `#` selects another ordinary document in the current repository.
References persist with their message, but `read_reference` accepts only the
bounded set retained by the active Planner session. A document reference reads
latest canonical source and reports whether it changed since selection. Typing `%`
no longer opens anything; a research card of this document is chosen from `@` (below),
and persisted references from the removed Research Workspace interface still return a
bounded compatibility projection. Both forms are untrusted evidence, and neither changes
the room-fixed target of `read_plan` or editing tools.

The composer's `#` and its Mention docs button also point at the document's own parts and at
its repository (`@` is for people), as references the Planner receives as identities and not as
words; their chips are written `@Section` and `%Research card`, as before. A request names the part and never
its text; the server resolves it against the document as it stands when the message
is sent, writes the label the person saw from it, and refuses one that has gone, in
words the composer shows (`That heading is no longer in the document.`,
`That Decision is no longer in the document.`, `That file is not in the repository.`,
`This repository's files cannot be listed right now, so a file cannot be mentioned.`,
`That path is too long to mention.`):

| Kind       | Request       | What the Planner is told beside the words                                                                                                                                                                   |
| ---------- | ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `heading`  | `anchor`      | `[heading anchor "overview", level 1, line 1 of this document]`. The anchor is the heading's text as GitHub slugs it, `-1`, `-2` after a repeat, in document order, over the document's top-level headings. |
| `decision` | `decisionId`  | `[Decision id "<id>" of this document]`. The label is the Decision's header (its prompt where it has none).                                                                                                 |
| `file`     | `path`        | `[file path "src/index.ts" in the repository]`. A plain path from the root: no `..`, `.`, empty part, backslash or control character.                                                                       |
| `research` | `workspaceId` | As before: a reference read by id with `read_reference`, drawn `%Title`. Only a workspace of this document is accepted.                                                                                     |

The composer asks for what it can offer with `GET /api/channels/:channelId/mentions?query=&limit=`
(`limit`, 1 to 20 of each kind, is 6 by default; a query is at most 64 characters). A person who
can read the document gets its headings (`anchor`, `text`, `level`), its Decisions (`id`,
`title`), its research cards (`workspaceId`, `title`: the workspaces the document holds a card
for) and its repository's files (`files`, paths), each narrowed by the query (a title or name
that starts with it first, then a word, then any part) and read from the same source a message's
mentions are resolved against. Anybody else is told the document does not exist. Files are those
of the Planner's checkout where the document has one (`HARNESS=atomic`, what `git` tracks and has
not ignored, kept 10 seconds) and else what GitHub lists for the default branch, read with the
asking person's own session and kept a minute per repository, up to 50,000 paths; with neither,
`files` is left out and a file mention is refused.

For `@`, the composer asks `GET /api/channels/:channelId/people` once per document for the people
who can read it: the repository's collaborators with pull access and their GitHub pictures (bots
left out, at most three pages of 100), read with the asking person's own session and kept a
minute per session and repository, with `authoritative: true`. Where GitHub will not list them
(a reader without push access, or a deployment whose GitHub has no such call) it answers with the
document's creator and the authors of its recent edits, with `authoritative: false`. Anybody who
cannot read the document is told it does not exist, as for `mentions`.

None but a document or a research reference can be read by id: a heading, a Decision and a file
are places the prompt already says how to find (`read_plan` shows the document with its Decisions,
the repository tools read a file), and are quoted so a name with a quote or a line break stays one
value. Each is kept with its message, in the same persisted shape, strictly checked on restore.

Messages from people retain their GitHub handles so disagreement is not merged
into one anonymous user voice.

### Reading a large document

A host tool result reaches the model as one string, and a harness may keep only
the head and tail of a long one: Atomic's MCP adapter keeps the first and last
10 KiB of a result over 20 KiB of UTF-8 and drops the middle without a word.
`read_plan`, `read_child`, `orchestrate` `read` and MCP `read_document` therefore return Markdown with
real newlines, and one result never carries more than **16,000 UTF-8 bytes in
all** (`READ_BYTES` in `apps/server/src/document-reading.ts`). The budget covers
the header, the outline, the lists, the block listing, the source and the lines
that say how to continue; nothing sits outside it. It is well under the 20 KiB
Atomic keeps and the 50,000 characters a harness reads at once.

`read_plan`, `read_child` and `orchestrate` `read` still return their structured view as JSON, so a
caller that runs the tool itself, or reads the result of a tool-run in the
server, sees the whole document unchanged. The Copilot SDK, Atomic and the
attached client show their model whatever a host tool returned, and the agent
harness applies a tool's `toModelOutput` only to the messages it returns when a
turn ends. `withModelOutput` (`apps/server/src/harness/model-output.ts`) wraps
each real harness, so the result it hands the runtime for these reads is the
text below, made from the same view. The harness the end-to-end suite fakes, and
`HARNESS` values added later, see the JSON until they are wrapped. The `remote`
harness sends the attached client the same text as `host-tool-result.output`.

```text
document: <id>
url: /documents/<owner>/<repository>/<slug>
revision: 7
size: 168421 characters, 5566 lines, 2214 blocks
lines: 1-120 of 5566
next: read_plan {"offset":121}
This document is larger than one result holds (16000 bytes), so this is its outline and first part. ...

Outline (line, heading):
L1 # Quarterly field notes
L3 ## Site 1: harbour survey

Decisions (their text, options and answers are in the source):
- <id>: open: Which quay?

Blocks starting on lines 1-120 (index type lines digest):
0 heading L1-1 sha256:...

--- source lines 1-120 of 5566 ---
# Quarterly field notes
...
```

- The source is last, after a `--- source lines A-B of N ---` line, and is
  verbatim: the source sections of the results `next:` leads through, joined,
  are the document exactly, with its final newline, CRLF and blank lines. Lines
  are separated by `\n`; a final newline does not start another line, so `lines`
  is the count of lines, not of newlines.
- Without arguments, a document whose whole text fits in 16,000 bytes is
  returned whole (`lines: all N`). A larger one returns its outline (shallow
  headings first, with the line each starts on, in at most 2,500 bytes and with
  a count of any left out) and its first part, and says `next:` with the exact
  call that continues. That is the threshold: `read_document` returns a document of
  up to about 15,000 characters whole, and `read_plan`, whose block listing takes
  about 90 bytes a block, about 6,000 characters of short blocks or more of long
  ones.
- `offset` (a 1-based line) and `limit` (lines) return that slice and the total
  line count. Where the slice fits in the budget it is exact. **`limit` is a
  maximum:** a result that would pass 16,000 bytes stops sooner, and its header
  says so (`limit: asked for 4000 lines from line 1, but one result holds at
  most 16000 bytes, so this one stops at line 521`) with a `next:` for the rest.
  The cap is what keeps a harness from silently cutting the middle of a result,
  so it wins over an exact slice. An `offset` outside the document is an error
  that names the line count.
- A line too long for one result is read in pieces. `column` is a 1-based
  position in line `offset`, counted in Unicode code points (a line's characters
  and then its newline, if it has one), so a piece never splits an emoji or a CJK
  character. A result that ends inside a line says `ends mid-line: line 3 after
  character 30703 of 50001` and its `next:` names `offset` and `column`; the
  result that continues says `starts mid-line`. A `column` needs its `offset`
  and must lie inside that line. Following `next:` covers every character
  exactly once.
- Lists that come with the first part are trimmed to their own budgets, and the
  last line of each says what was left out: the decisions (1,500 bytes; every
  decision, with its options and answers, is in the source), the accepted
  comments (1,500 bytes) and, for MCP, the brief (2,000 bytes; the whole brief is
  in `structuredContent.brief`). A header value is one line of at most 300
  characters.
- A part lists the top-level blocks that start on its lines, with their index,
  type, line range and digest, so a Planner can aim `edit_plan` and `anchor_plan`
  at a block it has read. `read_plan` on a small document lists every block.
- `read_child` has the same text, with `child` and `title` in the header, the
  same `offset`, `limit` and `column`, and a `next:` that names the child. MCP
  `read_document` has the same shape with the document's `id`, `title` and `url`,
  and no blocks. Its `structuredContent` is the whole document as before,
  whatever slice the text carries.

## Messages while the Planner works

A person can always send to the Planner while it works, as in Claude Code, Cursor or ChatGPT: the
message is never refused, or dropped, because a turn is running. It does one of three things.

- **The Planner is idle, nothing waits, and a machine can take it:** the message starts a turn.
- **A turn is running, its harness takes input mid-run, and nothing waits in line:** the message is
  posted to the transcript and acknowledged at once, and given to the running turn, which reads it
  at its next step, after the tool calls of the step it is in and before its next call to the
  model, as `@handle: text` in the same turn. `PlannerSession.steer` uses the harness's own mid-run
  input: Atomic's `steer`, and a `steer` frame to a `HARNESS=remote` client that offered the
  `steer-turn` feature ([Agent connection](agent-connection.md#features)). A message sent before the
  turn's first model call is given to it as soon as that call is made, and two people can steer one
  turn, each message read once in the order it was sent. A message with references carries them,
  and one sent from a child carries the child as focus.
- **Otherwise it waits in line:** with a harness that takes no input mid-run (the Copilot SDK, or a
  remote client without `steer-turn`), while a turn is being stopped or finishing, while a background
  job runs or one of Chopin's own turns is being handed the Chat, and whenever messages already wait.
  It is posted and acknowledged at once, and starts a turn of its own once the turns ahead of it have
  ended, as its sender's request: what it lets `create_document` and `orchestrate` do is its
  sender's, and an orchestrated instruction never cuts it short. A message given to a running turn
  that ends before it could be handed over goes into line where it was sent, and nothing sent after
  it starts first. One handed to the machine whose answer is lost, or that the machine refuses, may
  have been read: it is never given or started again, so nothing is read twice, and it says
  "chopin may not have read this." under it, with **Send again** for its sender, which sends the
  same words as a new message.

**The line.** People's messages wait in the order they were sent. Instructions another document's
`orchestrate instruct` sent for a person wait behind every person's message, in the order they were
sent ([Creating documents](#creating-documents)). Chopin's own scheduling waits behind both:
background jobs (keeping a title, writing up a decision), the turns the server writes for itself
(answers to open decisions, relinking after a build, settling a prototyped passage, a readiness
check, an initiative proposal) and a turn handing saved Decision answers over, which is still its
saver's request when it runs. A background job holding the Chat gives way to the line: its turn is
stopped and the line's first turn starts as soon as it has ended. A write the job's own tool has
under way finishes first and is the job's result; with none, the job goes back to pending with its
attempts unspent. One job (its kind and target) gives way at most three times in a row, so a job
that keeps meeting messages still completes. A turn a person started, and one Chopin started for
something a person did (a Build, a comment), are never preempted. At most 50 messages wait in one
Chat; one more is refused with `queue-full`: "50 messages are already waiting for chopin, so this
one wasn't added. Send it again once it has answered some."

**What keeps it.** The line is saved: each waiting entry carries its place (`Chat.Entry.queued`),
and what its turn needs (its sender, their login session, the child in focus, the orchestrating
document, the repository) is kept on the server only, in a store of its own (`chat_queue`), never
on the entry, so no client and no earlier release reads it. The start of its turn is saved before
the turn runs, so nothing starts twice. A restart or a deploy's hand-over keeps it: a stopping
process starts nothing from the line and says nothing of it, and the process that takes over opens
every document with a waiting message, in Chat or in one of its threads, and starts it. A Chat or
thread closed for any other reason, and opened again, starts its line. A thread's reply also sent
to Chat waits, and starts, only in its thread. Its sender's write access is asked again as its turn
would start: with their own login where this process has one, else with the Chopin App's
installation token. A machine that is away holds the line until one attaches again, and nothing starts ahead of
it meanwhile. The line keeps its document loaded until its last turn has ended.

**What lets a message go.** Only a message that can no longer be read leaves the line unstarted,
and Chat says why, for each sender: archiving the document ("chopin did not read @bo's message:
this document was archived."), and a sender who can no longer edit the document, whose write access
is checked again as their message's turn would start ("chopin did not read @bo's message: its
sender can no longer edit this document."). That is asked with their own login where this process
has one, and otherwise with the Chopin App's installation token, as just after a restart or for an
MCP caller. When neither can say, only that sender's messages are held, in their own order, shown
as **Queued** then _checking access_, and asked about again after 30 seconds, then twice as long each
time up to 10 minutes; everyone else's messages, instructions and Chopin's own turns go on
meanwhile, so a held message no longer orders the others, and any writer may take one out. After a
day still unknown, they are let go: "chopin did not read @bo's message: whether its sender can
still edit this document couldn't be checked." A document archived while its Chat was closed lets
its line go, saying so, when it is next opened. Deleting the document deletes the line with it. Its sender can also take their message out themselves (below).

**What is still refused.** With no machine attached, or one that is away, a new message is refused
with the connection's own words (`planner-not-attached`), mid-turn or not: "@mona's machine is
offline, so this message wasn't sent. Send it again when it's back.", or inside a deploy's hand-over
window before the machine's client has resumed "Still connecting to @mona's machine, so this message
wasn't sent. Send it again in a moment." A sender with no AI account the Planner can use is refused
with `no-ai-account`. Neither saves anything. A process that is stopping keeps no new message that
a running turn cannot take: it answers nothing, and the browser sends it again, with the same
request id, to the next process. Sends are admitted one at a time, and at most 20 are processed at
once (past that a send is answered `temporarily-unavailable`).

A comment note sent to Chopin, an automatic follow-up (`invoke_planner` with `as: "system"`) and a
task draft from Build need a turn of their own, which a running turn cannot give them. While a turn
runs, or messages wait, they are refused before anything is saved: "Chopin is working on something
else. Try again when it has finished." (`planner-busy` for MCP). An `invoke_planner` call that is a
message is given to the running turn or waits in line like one sent in Chat; its caller is answered
once it reached a turn or was saved in line, and its `settled` hook runs once its own turn has
ended. A comment note sent to Chopin in a child document is admitted by the root's Chat in the same
way.

**What a person sees.** The composer stays live while the Planner works, and a message leaves it at
once. While only the browser has it, in an outbox that sends it by itself, in order and once, when
the page's connection is back, it says **Sending**. Once the server has it, it carries no mark, unless
it waits in line: then it says **Queued** and its place (_2nd in line_), for everyone in the room,
and once its turn starts, **Started** and the time. Its sender's message menu offers **Edit**, which
opens its words in place (Enter or Save keeps its place in line; Escape or Cancel leaves it as it
was; the words are plain, and the files sent with it stay), and **Remove from queue**, which takes
it out of the line and the transcript for everyone, both until its turn starts. When the server
refuses it because no machine took it (`planner-not-attached`) or for want of an AI account, and the
composer holds no newer draft, the message's words (with its mention, references and staged files)
return to the composer draft, and chopin says why in a row only that person sees, at the time it
was said (with _How to fix_ where the machine has something to fix), so nothing typed is lost. When
a newer draft was already typed, or another refusal turned the message down, it says **Couldn't
send** on itself, with the reason, **Try again** and **Delete**, which act on the outbox alone since
the server kept nothing. While the page's offline bar shows, both give way to it and return with the
connection. Stop with an empty draft ends the running turn; what waits in line then starts.

**Rows an earlier release kept.** An earlier release saved a Planner request that waited as a row in
`planner_deferred_turns` and marked its Chat entry `deliveryState`. Nothing writes or reads those rows
now, and the table, its columns and its rows are kept, so a rollback finds them as they were. When
the process is ready, the holder of the writer lease closes the rows still open
(`deferredTurns.retire`: `waiting` becomes `cancelled`, `started` becomes `interrupted`, once a
start, logged with a count). A message that had waited stays in its Chat as an ordinary message
no Planner took; the entry's stored `deliveryState` and `deliveryFailure` are dropped as the
Chat is restored, so it shows no mark. See [Storage](storage.md#a-live-database-from-an-earlier-release).

## Session lifecycle

A harness session is disposable unless it holds an open question or an
unacknowledged answer. Logout, an unrenewable credential, a process restart
(without a remote Planner handover hold), or an ownership reset discards it; a
later turn bootstraps from the bounded transcript and reads the current
document.

- **Credential renewal.** A routine renewal of the owner's GitHub credential
  does not abort a running turn or discard a retained session on harnesses that
  support rebinding (`remote`). The session takes the renewed credential and
  keeps going, even if the renewal lands just as the turn closes. A turn
  running on a retained session shares that session's rebind so the session
  holds one binding at a time. Only signing out, a credential that cannot be
  renewed, or a harness that cannot rebind ends the session.
- **Kept sessions and failed turns.** When a turn finishes or fails while its
  session still holds an open question (such as `ask_user_question`) or an
  answer its client has not received, Chopin keeps the session, its owner
  binding, and the loaded document. A failing reply never withdraws open
  Decisions. The next turn reuses the session, and Chopin lets it go once no
  question is open and every answer has reached its client, when its owner
  binding ends for good, or when the document closes.
- **Stop Planner.** Clicking **Stop Planner** stops a running turn. With no
  turn running, it releases a kept session that only waits on a question,
  withdrawing that question and posting a note in Chat.
- **A stop and the edit under way.** A turn stopped by Stop, an orchestrated
  instruction or a restart lets a document edit it already asked for
  (`edit_plan`, `edit_child`) finish: it is applied whole or refused on its own
  terms, never half made, and given up only if it has not reached the
  document's write 5 seconds (`EDIT_SETTLE_MS`) after the stop. One asked for
  after the stop is not made. The turn ends once its host tools have settled.
  Each call's line in Chat says what came of it: a write that settled after
  the stop reads "Applied before @ana stopped the turn." or "Not applied: @ana
  stopped the turn.", and a call the turn ended before it reported reads "Not
  applied: a restart interrupted the turn before the call was made." when its
  input was still being written, or "No result: … before this call reported
  one." ("It may have been applied." for a write) once it was made
  (`cutOff` in `apps/server/src/chat/service.ts`); a transcript a restart left
  with calls running is read back the same way.
- **No workflow run cards.** Chopin keeps no workflow runs and shows no run
  cards: a remote client's own work that outlives its turn is the client's to
  report in its replies.
- **Atomic sessions.** The Atomic adapter stops any turn Atomic starts on its
  own (such as lifecycle notices or messages queued while idle) because Chopin
  would neither show nor record it; the Planner's next turn still starts
  normally. An Atomic Planner session keeps its history in memory and Chopin
  saves every entry with the document for forks and threads, so Atomic's
  top-level `storage` setting and `ATOMIC_STORAGE` / `ATOMIC_SESSIONS_STORAGE`
  do not move it. Atomic still validates those variables on session creation,
  so an invalid value fails every Atomic turn with `StorageConfigError`.
- **Builds.** A Build's tasks, state, and pull requests appear under **Build**,
  whichever machine runs it; the Planner's instructions tell it not to point
  people to Chat for a Build.

An interrupted turn is visible and is never replayed automatically because it
may already have made durable document or question changes. `HarnessAgent.stream()`
returns an AI SDK stream that `chat/service.ts` consumes part by part; the Chat
handler remains active until that stream finishes.

The runtime starts lazily on the first Planner turn or model-backed worker
attempt. `AGENT=off` prevents those turns and disables the background-job
runner. For the `copilot-sdk` adapter this also avoids starting Copilot CLI.
`AGENT=off` does not disable `/mcp`, and the prototype UI may still contain
Planner-oriented explanatory copy.

## Creating documents

When a request splits into separate pieces of work (several features, or one
change across the whole app), the Planner can open one new document per piece
with `create_document` instead of writing one document too large to review. Its
instructions prefer separate documents unless the person asks for one.

The tool takes an `idempotencyKey`, a `title`, a `brief` (MCP's
`create_document` brief), the whole first `document` in the dialect, and an
optional `instruction`. It is a host tool, so it is offered under every harness
(`copilot-sdk`, `atomic` and `remote`), and it is among the Planner's tools the
Copilot SDK adapter checks a session against. `apps/server/src/agent/new-documents.ts`
holds its rules:

- **Who creates it.** Only a turn a person asked for may create documents: one
  their Chat message, thread reply or `invoke_planner` message drives, or one
  that hands their saved Decision answer to the Planner
  ([Decisions](decisions.md#what-happens-when-you-save-a-decision)). That person
  is the creator. A turn carrying several people's Saves is the request of
  whoever saved the earliest of them, never of several, and only while that
  answer is still the decision's (not reopened or saved again). The creator's
  own live browser login is asked again for push or administration access to
  the repository when the tool runs, as `chat:send` is; the Planner owner's
  credential never authorizes a new document. A person with no live login is
  refused. So are a turn nobody typed, a comment turn, a background job, a
  stopped or replaced turn, and a turn carrying any answer no person saved in a
  browser: one an agent gave through `/mcp` `answer_decision` or another
  document's `orchestrate`, even beside people's Saves, so an agent's answer
  never acts with a person's rights. Who saved an answer is kept in memory only,
  and only until a turn takes it, its delivery finds no Planner, or an hour
  after the Save (`SAVER_TTL_MS`), so an answer a restart hands over, or one
  delivered later, acts for no one either. The person can still ask in Chat. A
  message a person typed to the Planner, waiting in line, is unlike a Save: it is
  an explicit request, as mail waiting in an outbox is, so it never expires and
  stays its sender's request when it starts, however long it waited; their write
  access is checked again then, and one that waited more than a day says when it
  was sent ([Messages while the Planner works](#messages-while-the-planner-works)).
- **What it makes.** A top-level document in the creating document's repository,
  with its own Chat, Decisions and Planner session, sharing no transcript with the
  creating one. Its recorded base is the creating document's own (from its MCP
  creation), or else the repository's default branch at its current commit. The
  draft goes through MCP's `prepare` validation
  (`createDocument` in `apps/server/src/mcp/hosted.ts` serves both). It is given
  the creating document's model and thinking level, stored with the creator as
  its chooser in the same transaction that creates the document, fenced by the
  writer lease (`CreateChannel.modelChoice`). A choice that can't be stored
  creates nothing, so a retry creates the document with it; a retry of a
  document already made never writes a choice, and so keeps any chosen since.
- **Idempotency.** There is no per-turn or hourly cap on how many documents a
  turn can create. The idempotency key is scoped to the creating document, so a
  retried call returns the document the first made and creates and starts
  nothing again; the same key with a different draft is a conflict. A retry is
  looked up in storage first and compared against the base the first call
  recorded, so a default branch that moved since is no conflict.
- **Order.** The document is stored first. Then the sidebar hears of it through
  `/ws/sidebar`, the Chat or thread whose turn asked gets one system line naming
  it with a link (`Chat.Entry.document`), saved before it is shown, and, if an
  `instruction` was given, it is posted in the new document's Chat as the
  creator's message, exactly as `invoke_planner` posts one, starting that
  document's Planner under the same machine rules as any other document. A
  refused instruction (no machine attached, for one) leaves the document in place
  and is reported to the model. A line that could not be saved is reported too
  (`announced: false`), and the same call again posts it; one the Chat already
  holds is never posted twice, so a retry after a crash between the two posts
  the missing line and nothing else.

The result gives each new document's `id` and absolute `url`, so the model, or a
workflow it started, can follow up on it.

Each document the Planner creates records the document it was created from
(`ChannelRecord.createdFrom`, migration 054). It is cleared, and the document
kept, when the creating document is deleted.

### Working with created documents

`orchestrate` (`apps/server/src/agent/orchestrate.ts`) lets a document's Planner
(and external `/mcp` callers via the matching MCP `orchestrate` tool) open,
inspect, answer decisions on, instruct, build, and index the documents this
document created. As a Planner host tool it is offered alongside
`create_document` under the same rules: only a turn a person asked for, by a
message or by saving a Decision answer, may call it, that person's live browser
login is rechecked for write access, and it is never offered to background jobs
or child rooms. It reaches only
unarchived top-level documents in the same repository whose stored `createdFrom`
link (migration 054) points directly to this document (non-transitive). These are
separate documents with their own Chat and Planner, not documents nested in this
one, so the child tools never reach them: a child tool given one's id says to
read it with `orchestrate` `read` and to change it through `instruct`, and says
nothing more for any other id.

Each call takes one `operation`:

- **`open`** creates up to 20 documents at once (`documents`), each with the
  same schema, idempotency key, and creation rules as `create_document`.
  Results come back in the order given.
- **`list`** returns each created document's `id`, `title`, `url`, Planner
  state (`working` while a turn runs, `idle` while a session or attached
  machine holds it, otherwise `stopped`), open Decisions count, and build state
  (`building`, `built`, `failed`, `stopped`, or `not built`).
- **`read`** reads one created `target` (by `id` or `url`) exactly as
  `read_plan` reads this document: its `revision`, addressable blocks,
  decisions, accepted comments and source, with `target` naming it, paged with
  `offset`, `limit` and `column` ([Reading a large document](#reading-a-large-document)).
  It holds the document under the same hold its archive takes and refuses one
  archived or deleted (`target-not-created`). It never writes: a created
  document's own Planner and members edit it, so a change is asked for with
  `instruct`.
- **`decisions`** reads decisions across all or named (`targets`) created
  documents with optional `status` (`all`, a single status, or a non-empty list)
  and `origin` (`planner`, `conversation`, `human`) filters, returning each
  document's filtered snapshots and document-wide `decisionCounts`.
- **`answer`** settles one open or reopened decision on a created `target`
  document (`decisionId` card or question ID, open `revision`,
  `idempotencyKey`, and `optionIds`/`text`/`answers`) through the shared
  atomic decision core with full Planner handoff parity.
- **`instruct`** posts one `instruction` (up to 64 KiB) to every created
  document's Chat (or only to `targets` matched by `id` or `url`) as the person's
  message, as `invoke_planner` does, and interrupts and sends rather than
  steering: an idle or stopped Planner starts on it at once; a running turn no
  person asked for in that document (one Chopin started itself, an
  `invoke_planner as: "system"` follow-up, a background job, or one another
  document's orchestrated or `create_document` instruction started) is stopped
  exactly as Stop stops it, keeping what it wrote, with a Chat line saying the
  instruction from this document stopped it, and the instruction starts as the
  next turn (`started: true, interrupted: true`). A person's own request there
  (their message, a person's `invoke_planner` call, Retry, comment note or
  Build, or a turn a person's message was given to) is never cut short, nor is a
  turn handing saved Decision answers to the Planner, whoever answered: the
  instruction waits right behind it, or behind a person's turn or earlier
  instruction already waiting, and starts when that ends (`started: false,
  queued: true`); a person's message sent while an instruction waits to start
  goes ahead of it. Instructions from one document run in the order sent: one
  never stops the turn an earlier one from the same document started, nor
  starts ahead of an earlier one waiting. Chopin's own turns are stopped at most
  three times in a row; the next is let finish, with the instruction right after
  it. Chopin waits up to 30 seconds (`INTERRUPT_MS`) for the turn ahead of an
  instruction to end; one that has not keeps the instruction in place to start
  the moment it does (`started: false, pending: true, reason:
  "interrupt-pending"`). None of these needs instructing again: an instruction
  that waits does so in that Chat's saved line ([Messages while the Planner works](#messages-while-the-planner-works)), so a closing Chat, a failed save
  or a stopping process keeps it, and the process that takes over starts it.
  Only archiving that document lets it go, and its Chat says so. Any target not
  created from this document is returned in `unknown`.
- **`build`** starts builds across all or named (`targets`) created documents
  through the shared `build_plan` core (`draftIfNeeded` default `true`,
  `requireSettledDecisions` default `false`, `retry`, `rebuild`), returning
  per-document status (`started`, `queued` with its `position` in line and the
  `machine`, `drafting`, `already-building`, `rebuilding`, or `refused`) and
  refreshing an existing index table. A machine runs as many builds at once as
  its owner allows; the rest wait in line on it and start by themselves.
- **`index`** writes or updates a table of the created documents under the
  heading `## Documents created from this one` (`orchestrate-index.ts`). Chopin
  owns only that heading and the one block after it; the rest of the document
  is left alone. `open`, `list`, `answer`, and `build` refresh an existing
  table, and nothing is written when the table would not change.

A paired machine's **Planner** MCP launch token (`experiments/routes.ts`) can
also reach its document's direct same-repository top-level `createdFrom`
documents (non-transitive) in addition to the document itself and its direct
children; **run** launch tokens remain restricted strictly to their own
document.

**Limits:**

- Documents created before `createdFrom` (migration 054) have no parent link,
  so `orchestrate` cannot list, read, inspect, answer, instruct, build, or index them.
- The index table refreshes only when `open`, `list`, `answer`, `build`, or
  `index` runs; Chopin does not push status changes into the parent document
  automatically.
- `open` accepts at most 20 documents per call; `list`, `decisions`, `instruct`,
  `build`, and `index` cover up to 200 created documents.

## Background jobs

Background jobs are durable Chopin requests, not child Planner turns. Registered
definitions control their input and artifact codecs, enqueue origins, credential
mode, timeout, failure budget, declared progress, and artifact settlement. Every
model-backed stage uses a fresh disposable harness session with a structured
`output` schema. Job output is not
automatically injected into Chat or recreated Planner context, although
the Planner may explicitly read an artifact in a later turn.

An inline `/research` submission persists the exact brief and starts work
immediately. During an explicit member turn, the Planner can call the
plan-named `create_research_workspace` tool with that same exact brief; it may
not refine, broaden, or replace it. The public worker's structured `output`
binds a host `web_search` tool reached through GitHub MCP; the public worker
receives only the brief.
Parent-document context goes to a separate no-web worker after evidence
completes. A validated initial report publishes as an ordinary child document;
it never edits the parent's collaborative prose automatically.

Jobs with `credential: "active-planner"` use the channel's process-local Planner
owner and entitlement, while fenced claims store no token. Full definition
registration, lifecycle, isolation, disclosure, retry, configuration, and
testing guidance is in [Background jobs and workers](background-jobs.md).

Generated document descriptions use this active owner in a private disposable
worker. The durable definition remains `document-summary@1`; marked V1 requests
produce one-line type, purpose, and subject metadata, while markerless legacy V1
artifacts remain readable only as summaries. The generated value is untrusted
model output and is neither the structured MCP creation `brief` nor the reserved
Planner transcript `summary`.

Open, edit, restore, and MCP creation paths schedule descriptions lazily. They do
not establish Planner ownership, and there is no unattended scan of every
document. Without an active owner, model-backed work cannot run; the last
completed description, if any, remains visible while work is pending or failed.

## Diagrams and wireframes

The prompt documents three diagram and layout fence languages alongside Markdown
tables and uploaded images: `seecode` (a JSON spec for registered SeeCode
diagrams and numerical charts, with the full catalog including bar, line,
scatter, radar, polar, waterfall, treemap, heatmap, and Sankey plus labelled
synthetic bar, Marimekko, and dumbbell examples checked against the renderer),
`mermaid` (diagrams and numerical charts such as `pie` and `xychart-beta`
bar/line charts), and `wireframe` (an indented outline of low-fidelity interface
parts for layouts and mockups, using short labels on key areas, `lines`, `image`,
and `grid` with `repeat` for content, `w=` and `flush` for proportions and app
chrome, instead of box-drawing or ASCII art in text fences). The Planner is free
to pick whichever supported representation best fits the document's format and
conventions; there is no server-side visual admission gate forcing a specific
fence type. `edit_plan` and MCP `update_document` refuse a batch that introduces
or changes an invalid `seecode` or `wireframe` fence; a wireframe refusal names
the failing lines, counted inside the fence. An unchanged malformed fence, such
as one a person left mid-edit, is carried through unrelated edits and moves
rather than blocking them.

## Implementation graph status

The Planner can draft and revise a graph with `read_implementation_graph` and
`edit_implementation_graph`. It cannot approve, lock, or start implementation.
Those are explicitly human and coding-agent responsibilities.

The graph tools remain technically available in any channel, but the child
browser surface exposes no implementation or task destination. Child
implementation is therefore outside the supported product workflow. The
supported MCP handoff can read only graphs on MCP-created documents, and no
current production interface lets a person approve the draft. See
[Experimental implementation lifecycle](implementation-lifecycle.md).

A remote Planner's backend that writes files for a revision in its own worktree
pushes them and records where with `record_plan_source` at `/mcp`; a build of that
revision starts from the recorded commit rather than the builder's checkout, and
`read_implementation_graph` returns it as `plan_source`. See
[Plan sources](agent-connection.md#plan-sources).

The Planner marks its plan a draft or ready to build with `set_plan_state` (`state`,
`reason`, `revision`, an `idempotencyKey` on every call and, for a ready, `basedOn`);
a draft, or a plan edited since it was marked ready, holds every build. A member's
Convert to draft stands until a member marks it ready or asks the Planner to: the
Planner's ready is refused with `member-draft` unless its turn is a member's request
(a Chat message or saved Decision answer) made at or after that draft. While a build of
the plan is queued, starting or running, a draft is refused with `building` and the plan
stays as it is until the build ends; a ready is never held by a build. `read_plan`
and `read_implementation_graph` return the mark as `plan_state`, with the `seq` a
ready names as `basedOn`. When a person's edit makes a ready plan a draft again,
Chopin starts one Planner turn for that revision once the edits stop (never while
the Planner works) asking it to check the plan and mark it ready again or say what
must change (`apps/server/src/tasks/plan-state-wake.ts`). See
[Draft or ready to build](implementation-lifecycle.md#draft-or-ready-to-build).

## Main implementation points

- Harness selection, adapter factory map, and startup checks:
  `apps/server/src/harness/harnesses.ts`
- Planner, summary, and research `HarnessAgent` configurations:
  `apps/server/src/harness/agents.ts`
- Planner session lifecycle: `apps/server/src/harness/session.ts`
- Host-executed GitHub MCP tools: `apps/server/src/harness/github-tools.ts`
- Copilot SDK adapter: `apps/server/src/harness/copilot-sdk/adapter.ts`
- Atomic SDK adapter: `apps/server/src/harness/atomic/adapter.ts`
- Planner prompt and document tools: `apps/server/src/agent/planner.ts` and
  `apps/server/src/agent/tools.ts`
- Repository-fixed tools: `apps/server/src/agent/repository.ts`
- Ownership and Chat lifecycle: `apps/server/src/chat/service.ts`
- GitHub App session lifecycle: `apps/server/src/auth/session.ts`
- Background job registry and runner: `apps/server/src/jobs/registry.ts` and
  `apps/server/src/jobs/runner.ts`
