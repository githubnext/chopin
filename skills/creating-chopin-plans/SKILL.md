---
name: creating-chopin-plans
description: >
  Create one canonical Chopin planning document from a settled conversation or safely revise an
  existing Chopin document with `update_document`. Use this skill whenever a user wants to publish,
  share, save, or turn a design discussion or coding-agent plan into a Chopin document, update an
  existing Chopin URL or plan after review or new findings, sketch UI wireframes inside a Chopin
  plan, or recover from Chopin document write conflicts (`revision-conflict`,
  `protected-projection`, `document-locked`, or `idempotency-conflict`).
---

# Creating and revising Chopin plans

Publish one initial Chopin document from the settled outcome of a conversation, then evolve that
same document in place as review feedback and new findings arrive. Creating a second document
orphans your teammates' chat threads and settled decisions, so always revise the existing document
once it exists.

Chopin's live MCP initialization instructions and tool schemas are authoritative. If
`update_document` is not exposed by the connected server, report that limitation to the user
instead of creating a duplicate document or invoking the Planner as a workaround.

## Create a new document

### 1. Gather repository provenance and synthesize the brief

Before calling `create_document`, inspect the local repository with read-only git commands to get
its exact canonical owner/name, current branch, and full commit SHA. Passing verified provenance
ties the plan to the exact code you inspected.

Synthesize the settled outcome into a concise brief rather than forwarding a raw conversation
transcript:

- **Goal:** what change or behavior the plan targets.
- **Constraints:** non-negotiables, boundaries, and out-of-scope items.
- **Settled decisions:** choices already made and why.
- **Open questions:** genuine unresolved choices for teammates to weigh in on.
- **Repository findings:** relevant files, symbols, and existing behavior.

### 2. Draft valid Chopin MDX

Write clean standard Markdown by default and reach for documented Chopin components only when they
make the plan clearer. Omit imports, exports, JavaScript expressions, raw HTML, arbitrary JSX, and
Chopin-owned component IDs—Chopin validates documents against a restricted MDX dialect and rejects
unsupported syntax.

#### Wireframes

When illustrating a UI layout or component, sketch it inside a `wireframe` code fence rather than
using ASCII art or box-drawing characters. Aim for low-fidelity structure instead of real copy:

- Label only landmarks (titles, navigation items, primary actions). Represent body text with
  `lines n=2` and media or placeholders with `image`, `fill`, or `box`.
- Draw repeated items once with `grid cols=3` and `card repeat=6`.
- Put one idea per wireframe. For an isolated component rather than a full page, set
  `width=sm|md|lg` on a `box`, `card`, or `panel`.
- `nav` and `list` accept `n=1..8` placeholder items; `grid` accepts `cols=2..6`.

Each line describes one element: `<kind> ["quoted label"] [flags] [key=value ...] [#id]`, using
two-space indentation for children.

- **Kinds:** `panel`, `header`, `row`, `stack`, `card`, `box`, `grid`, `title`, `text`, `button`,
  `badge`, `disclosure`, `list`, `tabs`, `nav`, `input`, `image`, `fill`, `lines`, `icon`,
  `divider`, and `note "…" -> #id`.
- **Layout properties:** `w=1..12` sets width share inside a `row`; `h=xs..xl` sets rough height;
  `flush` lets a `row` or `header` touch the frame edge; `shaded` tints a surface or active item.
- **Label rules:** `title`, `text`, `badge`, `disclosure`, and `note` require a label; `row`,
  `stack`, `grid`, `lines`, `icon`, `tabs`, `nav`, and `divider` take no label. `list`, `tabs`,
  and `nav` contain `- item` child lines.

```wireframe
header flush
  title "Project"
  button "Share" primary
row flush h=xl
  nav vertical active=2
    - Documents
    - Settings
  stack w=5
    title "Document title"
    lines n=3
    image ratio=wide
    grid cols=3
      card repeat=3
        lines n=2
  stack w=2
    text "Comments" strong
    card repeat=3
      row
        icon
        lines n=2
```

If a wireframe is invalid, Chopin refuses the write and names the failing line number counted
inside the fence.

#### Captioned figures

To say what an image or a diagram shows, put it in a `<Figure>` with its `<Caption>`, so the two
stay one block. Write the image alone on its line (or one fence), a blank line, then the caption
on one line as the figure's last paragraph:

````mdx
<Figure>

```mermaid
graph LR
  Request --> Check --> Save
```

<Caption>Every request is checked before anything is saved.</Caption>

</Figure>
````

The caption is inline Markdown (code spans, emphasis, links) and never empty; write `\<` for a
literal `<`. Neither `Figure` nor `Caption` takes an ID. A figure sits at the top level or inside a
callout, column, tab or disclosure, never in a list, quote or table. Chopin stores it indented two
spaces, as it stores a callout's content.

#### Disclosures and folded callouts

To keep blocks one click away, such as each test under the rule it checks, put them in a
`<Details>` with a `summary`. Readers see the summary line and open the rest themselves; whether it
is open is each reader's view, not the document's.

A callout folds the same way. Its `fold` is how many of its leading blocks stay in view while it is
closed: `fold="0"` shows only its title, so a card whose title states an invariant shows that
statement and nothing else until a reader opens it; `fold="1"` to `fold="3"` keep that many blocks
in view. Without `fold` a callout never folds. A caret moving into a closed callout opens it.

````mdx
<Callout type="note" title="Invariant: only an admin can list promotions" fold="0">

<Details summary="Scenario: a customer calling the list handler gets 403 and no statement runs">

```gherkin
Scenario: a customer calling the list handler gets 403 and no statement runs
  Given a customer
  When they list promotions
  Then they get 403
```

</Details>

</Callout>
````

The summary is plain text on one line, at most 200 characters. A disclosure takes no ID and no other
attribute. It sits at the top level or inside a callout, column or tab, never inside another
disclosure, and holds anything a callout holds except a callout, figures included.

### 3. Submit with an idempotency key

Generate one unique `idempotencyKey` for the creation attempt and call `create_document` with the
brief, verified provenance, title, and plan. If Chopin reports validation issues, fix them and
retry with the same key. Once `create_document` succeeds, switch to the revision flow below for
all subsequent edits.

## Revise an existing document

1. **Read the complete current source first.** Call `read_document` with the canonical URL or UUID
   and work from the returned `source` and `revision`—never from a local copy or an earlier turn.
   Confirm the requested change actually belongs in this document. Because each text chunk is
   capped at 16,000 bytes, keep following every `next:` instruction (including any `column`
   parameter for long lines) until no `next:` remains. `update_document` replaces the entire
   document, so editing a partial read will silently truncate the rest. The verbatim source follows
   each `--- source` marker (`structuredContent` also carries it whole).
2. **Preserve all server-owned projections verbatim.** Put the full replacement MDX in `plan`,
   keeping unchanged prose intact. Copy every `Questionnaire`, `Decision`, and `Research` component
   unchanged, including IDs and recorded answers—Chopin owns those records and rejects edits that
   invent, strip, or rewrite them.
3. **Submit a revision-guarded update.** Call `update_document` with `id`, the exact `revision`
   just read, the complete `plan`, and a fresh nonblank `idempotencyKey` (at most 128 characters).
   Retain the exact request arguments until you observe the result. Note that `update_document`
   requires repository push or admin access and does not acquire Planner ownership.
4. **Retry uncertain outcomes safely.** If a response is dropped or timed out, retry with the
   exact same `idempotencyKey` and identical arguments (including the same URL or UUID). Switching
   identifiers or altering the plan under the same key causes `idempotency-conflict`. A replay
   returns the originally accepted source and revision, which may already be behind newer edits, so
   re-read before starting another change.

If the document already has an approved implementation task graph, editing the document makes that
graph's plan revision stale even before a build claims it. Updating the document neither updates
nor re-approves the graph; coordinate a graph update and approval before expecting a build to run.

### Handling refusals

| Refusal code           | Why it happened and how to respond                                                                                                                                                                    |
| ---------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `revision-conflict`    | Collaborators edited the document after your read. Re-read the full document, merge your edit with theirs, and submit with a new idempotency key.                                                     |
| `idempotency-conflict` | The key was reused with different arguments. Use identical arguments for an uncertain retry, or re-read and pick a new key for a new edit.                                                            |
| `issues`               | The MDX or wireframe failed validation. Fix the reported lines and submit as a new update with a new key.                                                                                             |
| `protected-projection` | A server-owned component was altered or failed reconciliation. Re-read and preserve projections verbatim; if unchanged projections still fail, stop and report the refusal instead of stripping them. |
| `document-locked`      | An active implementation run holds the lock. Stop document edits and use the implementation revision/graph-release workflow; never fork a copy.                                                       |
| `document-archived`    | The document is archived. Stop and ask the user whether to restore it rather than restoring or replacing it implicitly.                                                                               |
| `repository-forbidden` | The caller lacks push/admin access to the repository. Report the access issue rather than recreating elsewhere.                                                                                       |
| `document-unavailable` | The document could not be found or loaded. Report the error instead of creating a replacement.                                                                                                        |

## Handoff format

Return the document's canonical human-readable `/documents/...` URL and title without opening it
automatically. Never substitute a `/channels/<id>` link for the canonical URL; if the internal
document UUID is helpful, list it separately. After an idempotent replay, call `read_document` once
more so you report the current title and URL (in case the document was renamed) and clearly
distinguish the replay's accepted revision from the latest revision.

```text
Document: <Title>
URL: <canonical /documents/... URL>
Revision: <accepted revision> (latest: <latest revision if replayed>)
ID: <document UUID, if useful>
Summary: <concise summary of what was created or changed>
```

Use [prompt.md](prompt.md) as a ready-to-fill starter prompt for creating or revising a document
with this skill.
