# Planner visual development acceptance

This overview describes the frozen cohorts, subsets, and native dialect catalog used by Chopin's Planner visual development acceptance suite. It is for contributors running or grading Planner visual authoring diagnostics. For live execution steps, isolated ports, and evidence files, see [Real Planner visual acceptance](../../e2e/planner-visual-acceptance.README.md); for grading criteria, see the [rubric](rubric.md).

## Cohorts and subsets

Neither this directory nor any normal test command sends live provider turns:

- **Ten-case development cohort:** The [frozen cohort](cohort-v2.json.freeze) and [loader adapter](cohort.ts) define 10 development cases. `cohort.test.ts` verifies every proposed document seed and case prompt against the committed [dataset loader](../datasets/v2.ts).
- **Native five-case subset:** The [native five-case subset](native-five-v1.json.freeze) fixes `R1`, `A1`, `E1`, `D1`, and `S1`, their exact source and prompt hashes, and the four rubric axes for a paired development diagnostic. It doesn't replace the 10-case cohort.
- **Jev three-case subset:** The [Jev three-case subset](jev-three-v1.json.freeze) selects `R1`, `E1`, and `D1` for a separately bounded same-room Planner authoring check. It doesn't change or supersede the five-case trial.

## Native authoring catalog

The native catalog comes from `packages/dialect/src/dialect.ts` and the Planner's `AUTHORABLE` list in `apps/server/src/agent/planner.ts`:

- **Markdown and media:** Headings, prose, lists, tables, links, images, math, and code.
- **Authorable components:** `Callout`, `Tabs`, `Tab`, `Underline`, `Image`, `Figure`, `Caption`, and `Details`.
- **Visual and diff fences:** `seecode`, `mermaid`, `wireframe`, and `diff`.
- **Questions:** The Planner creates team questions through `ask` and `open_decisions`. `Questionnaire`, `Decision`, and `Research` appear in the dialect as record-backed projections rather than freeform Planner components.

The runner records native tables, callouts, tabs, diagrams, and ordinary questions separately.

## Verify cohort hashes offline

Confirm all frozen seeds and prompts match the committed dataset without sending live turns:

```bash
bun test evals/planner-visual/cohort.test.ts
```
