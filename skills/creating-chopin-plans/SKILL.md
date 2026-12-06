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

# Create or revise a Chopin plan

Use this guide as a coding agent connected to Chopin through the Model Context Protocol (MCP).
Publish the settled outcome of a conversation as one Chopin document. To incorporate feedback or
new findings, revise that document in place. A replacement document doesn't carry over the original
Chat threads or decisions. To implement an approved graph instead, use `implementing-chopin-plans`.

Chopin's live MCP initialization instructions and tool schemas are authoritative. If the connected
server doesn't expose `update_document`, report that limitation to the user
instead of creating a duplicate document or invoking the Planner as a workaround.

## Create a new document

### 1. Gather repository provenance and synthesize the brief

Before calling `create_document`, use read-only Git commands to verify `repository` (the GitHub
`OWNER/REPOSITORY`), `baseBranch`, and `baseCommit` (the full commit hash). Use the branch and commit
the document should build on, and make sure the brief describes the code you inspected.

Synthesize the settled outcome into a concise brief rather than forwarding a raw conversation
transcript:

- `goal`: the change or behavior the plan targets.
- `constraints`: requirements, boundaries, and out-of-scope items.
- `settledDecisions`: choices already made and why.
- `openQuestions`: unresolved choices for teammates to weigh in on.
- `repositoryFindings`: relevant files, symbols, and existing behavior.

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

Each line describes one element: `KIND ["quoted label"] [flags] [key=value ...] [#id]`. Replace
`KIND` with an element name. Indent children by two spaces.

Wireframe lines use these elements and properties:

- **Kinds:** `panel`, `header`, `row`, `stack`, `card`, `box`, `grid`, `title`, `text`, `button`,
  `badge`, `disclosure`, `list`, `tabs`, `nav`, `input`, `image`, `fill`, `lines`, `icon`,
  `divider`, and `note "…" -> #id`.
- **Layout properties:** `w=1..12` sets width share inside a `row`; `h=xs..xl` sets rough height;
  `flush` lets a `row` or `header` touch the frame edge; `shaded` tints a surface or active item.
- **Label rules:** `title`, `text`, `badge`, `disclosure`, and `note` require a label; `row`,
  `stack`, `grid`, `lines`, `icon`, `tabs`, `nav`, and `divider` take no label. `list`, `tabs`,
  and `nav` contain `- item` child lines.

The following wireframe shows project navigation, a document, and comments:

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

Chopin checks each wireframe that a write adds or changes. If one is invalid, Chopin refuses the
whole write with an `issues` entry. Its `code` is `invalid-wireframe`, its `message` names the
failing lines, counted from inside the fence, and its `path` names the fence. A wireframe that the
document already holds unchanged isn't checked again, so an update can keep one a person left
broken.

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
callout, column, tab, or disclosure, never in a list, quote, or table. Chopin stores it indented two
spaces, as it stores a callout's content.

#### Disclosures and folded callouts

To keep blocks one click away, such as each test under the rule it checks, put them in a
`<Details>` with a `summary`. Readers see the summary line and open the rest themselves; whether it
is open is each reader's view, not the document's.

A callout's `fold` sets how many leading blocks stay in view when it's closed. Use `fold="0"` to
show only the title, or `fold="1"` to `fold="3"` to show that many blocks. Without `fold`, the callout
isn't collapsible. Moving the caret into a closed callout opens it.

The following callout closes to its title and contains a disclosure with one scenario:

````mdx
<Callout type="note" title="Only an editor can publish a page" fold="0">

<Details summary="Scenario: a viewer who publishes a page gets 403 and nothing changes">

```gherkin
Scenario: a viewer who publishes a page gets 403 and nothing changes
  Given a viewer
  When they publish a page
  Then they get 403
```

</Details>

</Callout>
````

The summary is plain text on one line, at most 200 characters. A disclosure takes no ID and no other
attribute. It sits at the top level or inside a callout, column, or tab, never inside another
disclosure, and holds anything a callout holds except a callout, figures included.

### 3. Create the document

Call `create_document` with a unique `idempotencyKey`, the `brief`, the verified repository fields,
`title`, and the full MDX in `plan`. Set `os` to `linux` (the default) or `windows` for the operating
system the Planner needs. This choice is fixed for the document created by this tool. When the plan
opens with a level-1 `#` heading, that heading is the document's title and `title` isn't used; otherwise
Chopin uses `title`.

If the call returns an `issues` array, fix the reported content and retry with the same key. If you
don't know whether the request succeeded, retry with the same key and unchanged arguments. After
creation succeeds, use the revision workflow for later changes.

## Revise an existing document

1. **Read the complete current source.** Pass the canonical URL or document UUID as `id` to
   `read_document`. Use `structuredContent.source` and `structuredContent.revision` when your
   client exposes them. If your client only shows text, join the source after each `--- source`
   marker. The text response holds at most 16,000 bytes, including the header. Follow every `next:`
   call, including its `column` for a long line, until no `next:` remains. Confirm that all pages
   have the same `revision`; restart the read if it changes. `update_document` replaces the
   entire source, so a partial read can lose content.
2. **Preserve all server-owned projections verbatim.** Put the full replacement MDX in `plan`,
   keeping unchanged prose intact. Copy every `Questionnaire`, `Decision`, `Research`, and
   `Investigation` component unchanged, including IDs and recorded answers. Chopin owns those records
   and rejects edits that add, remove, or rewrite their components.
3. **Submit a revision-guarded update.** Call `update_document` with `id`, the exact `revision`
   just read, the complete `plan`, and a fresh nonblank `idempotencyKey` (at most 128 characters).
   Retain the exact request arguments until you observe the result. `update_document` requires
   repository push or administrator access and doesn't acquire Planner ownership.
4. **Retry uncertain outcomes safely.** If a response is dropped or timed out, retry with the
   exact same `idempotencyKey` and identical arguments (including the same URL or UUID). Switching
   identifiers or altering the plan under the same key causes `idempotency-conflict`. A replay
   returns the originally accepted source and revision, which might already be behind newer edits, so
   re-read before starting another change.

If the document already has an approved implementation task graph, editing the document makes that
graph's plan revision stale even before a build claims it. Updating the document neither updates
nor re-approves the graph; coordinate a graph update and approval before expecting a build to run.

### Resolve refusals

If the response contains an `issues` array, fix the reported content and submit the corrected
update with a new key. For responses with a `code`, use the recovery steps in this table:

| Refusal code           | Why it happened and how to respond                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `revision-conflict`    | Collaborators edited the document after your read. Re-read the full document, merge your edit with theirs, and submit with a new idempotency key.                                                                                                                                                                                                                                                                                                                  |
| `idempotency-conflict` | The key was reused with different arguments. Use identical arguments for an uncertain retry, or re-read and pick a new key for a new edit.                                                                                                                                                                                                                                                                                                                         |
| `protected-projection` | Chopin refused the rewrite without naming an issue, for example because a server-owned component was added, removed, or changed, a component's `id` appears twice (a copied component keeps the original's `id`), or Chopin refuses a new link without naming it, such as a relative link that leaves the repository. Re-read, copy server-owned components verbatim, and check what you added. If the refusal persists, report it instead of dropping components. |
| `document-locked`      | An active implementation run holds the lock. Stop document edits and use the implementation revision/graph-release workflow; never fork a copy.                                                                                                                                                                                                                                                                                                                    |
| `document-archived`    | The document is archived. Stop and ask the user whether to restore it rather than restoring or replacing it implicitly.                                                                                                                                                                                                                                                                                                                                            |
| `repository-forbidden` | The caller lacks push/admin access to the repository. Report the access issue rather than recreating elsewhere.                                                                                                                                                                                                                                                                                                                                                    |
| `document-unavailable` | Chopin couldn't find or load the document. Report the error instead of creating a replacement.                                                                                                                                                                                                                                                                                                                                                                     |

## Handoff format

Return the document's canonical human-readable `/documents/...` URL and title without opening it
automatically. Don't substitute a `/channels/ID` link, where `ID` is the document UUID. If the UUID
is helpful, list it separately. After an idempotent replay, call `read_document` once
more so you report the current title and URL (in case the document was renamed) and clearly
distinguish the replay's accepted revision from the latest revision.

For example, report a revised document as follows:

```text
Document: Add a project archive action
URL: https://chopin.example/documents/example/projects/archive-action
Revision: 12 (latest: 13)
ID: 29e72cea-e48f-4a4d-8c10-d39cfb4051c8
Summary: Defined who can archive a project and what appears after archiving.
```

Use [prompt.md](prompt.md) as a ready-to-fill starter prompt for creating or revising a document
with this skill.
