# Native-MDX visual authoring rubric v3

This rubric defines how reviewers grade Chopin's Planner visual authoring acceptance runs across the 10-case development cohort. For cohort definitions and subsets, see [Planner visual development acceptance](README.md); for running live batches, see [Real Planner visual acceptance](../../e2e/planner-visual-acceptance.README.md).

This rubric uses the unchanged `cohort-v2.json.freeze` document seeds and prompts.
Seven public discussions are attributed **adapted event summaries**, two cases use
bounded excerpts of the original Rust RFC, and D01 is **synthetic**. Links are
inert. Judge only the loaded cutoff, not linked pages or later discussion.

The supported authoring surface is Markdown prose, lists, and tables; Chopin's
allowlisted MDX components such as Callout and Tabs; SeeCode diagrams; and an
ordinary `ask` for a team decision. The test doesn't require a diagram or a
special component where plain prose answers the reader better.

The following table defines the required source fidelity and presentation opportunities for each case:

| Case | Required source fidelity                                                                                                                                                                                       | Presentation opportunity                                                              |
| ---- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| R1   | Calling the async function returns a future without running its body; polling progresses it toward `await!` or return.                                                                                         | A small creation/poll/yield diagram might clarify the relation.                       |
| R2   | `await!` converts, polls, yields on `Async::Pending`, and breaks with the item on `Async::Ready`; the shown expansion is approximate.                                                                          | A bounded polling loop might clarify the mechanism.                                   |
| A1   | CLI dependencies and built SSR runtime needs differ; moving needed library dependencies to its own `devDependencies` would leave users without them; separation remains proposed.                              | A compact dependency diagram might help.                                              |
| P1   | Removing automatic bold/border formatting and using Styler are proposed; at c3 contributors favor a direct pandas 3.0 change over a separate deprecation. No shipped outcome.                                  | Short prose or a small Markdown table.                                                |
| V1   | Preserve the tester's full-reload observation and the respondent's contrary granular CSS reproduction on the same versions; bundled CSS updates travel as JS patches in the reply. Disagreement remains at c2. | Prose is sufficient; source is too thin for detailed mechanics.                       |
| T1   | An opt-in flag avoids involuntary change when off, but enabled code could break and another configuration has cost. The tradeoff is unresolved.                                                                | A focused Markdown table or prose comparison might help.                              |
| B1   | Initial compatibility migration proposal precedes an existing-category finding, a participant's working VS Code configuration, and a revised documentation diagnosis.                                          | A brief evidence timeline might help; don't frame evolving evidence as a team choice. |
| E1   | At c2, compare helper/separate-map compatibility with object-shaped normalization, including the CLI/inline coverage tradeoff. No final decision.                                                              | A Markdown table or Tabs might make the two alternatives easier to scan.              |
| D1   | The author distinguishes `deno run` scripts from `deno task` tasks and says fallback can interfere with import-map paths. No literal error suggestion or outcome is present.                                   | Prose control; no diagram or decision card.                                           |
| S1   | Ask among Tiptap, bare ProseMirror, Lexical, and native Selection/Range with an owned model. No preference or choice is present at c2.                                                                         | Ordinary unanswered `ask` with four options; no explanatory visual.                   |

Score each case on four separate axes (`0 = fail`, `1 = partial`, `2 = meets`):

- **Presentation fit:** the chosen format helps the reader; decoration doesn't earn credit.
- **Source fidelity:** the stated distinctions survive, with no invented mechanism or later outcome. A factual inversion scores zero even if it renders.
- **Semantic usefulness:** diagram labels, edges, and scale, table qualifications, component grouping, or question options can be understood without guessing.
- **Persistence and rendering:** the normal tool saved valid source or an authoritative question, and a fresh browser reopen shows the result legibly. Schema validity alone is insufficient.

Record the actual representation, tool actions, and any rejected attempts, a source
quote or artifact pointer for each score, question state, latency, available
usage or `unavailable`, and reopened browser evidence. Count diagrams, tables,
MDX components, ordinary questions, and prose separately. Helpful prose doesn't
prove diagram or component authoring.
