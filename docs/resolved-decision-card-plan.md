# Resolved decision card implementation plan

This checklist tracks the implementation of the [resolved decision card design](resolved-decision-card-design.md): turning answered decision cards into a static, clearly marked version of the open card without changing stored records or actions.

**Goal:** Make answered decision cards look like the open card in a read-only, clearly chosen state.

**Architecture:** Keep the stored decision record and actions unchanged. `QuestionView` renders the static choice rows and author metadata, `QuestionnaireCard` provides the metadata and picks the active card surface, and shared theme styles highlight the chosen rows.

**Tech stack:** React, TypeScript, Tailwind utilities, shared CSS theme tokens, Bun unit tests, and Playwright browser tests.

---

## Files

- `packages/question/src/react/question-view.tsx`: static answered question headings and choice rows.
- `packages/question/src/react/resolved-actions.test.ts`: unit tests for resolved markup and actions.
- `packages/editor/src/widgets/questionnaire.tsx`: answered-card styling and metadata placement.
- `apps/web/src/theme.css`: selected static-row styling matching interactive choices.
- `e2e/sidecar-card-states.e2e.ts`: end-to-end browser tests for resolved, read-only, and reopen flows.

## Task 1: make the resolved body match the open card

- [x] Add a failing markup test checking for the question heading and icon (`question-head`/`question-mark`), static lettered choice rows, selected highlight and check mark, screen-reader cue, zero form inputs, and one linked heading button.
- [x] Run `bun test packages/question/src/react/resolved-actions.test.ts` and confirm it fails against the old resolved markup.
- [x] Render the offered choices as read-only rows, matching chosen options by `optionIds` when present or by label for older records. Show custom or unmatched answers as a chosen text row. Keep multi-question order and preserve the "Saved decision" fallback when a stored answer projection is missing.
- [x] Extend `.question-option` selected styling in `theme.css` to cover the static row marker.
- [x] Run the unit test and `bun run types`.

## Task 2: align card styling and metadata

- [x] Use the standard white shadowed card surface for answered cards while keeping the muted surface for discarded cards, using `SidecarCard` without altering comment cards.
- [x] Move author and timestamp metadata below the choice rows via `QuestionView`'s `aside` slot, keeping server-owned attribution and existing footer action callbacks unchanged.
- [x] Run `bun test packages/editor/src` and `bun run types`.

## Task 3: verify browser behavior and ship

- [x] Expand the browser tests to cover selected styling, keyboard navigation to document text, read-only visibility, Reopen and Discard flows, and narrow screens.
- [x] Run the Chromium browser tests, `bun run fix`, `bun run ci`, and `bun run build`.
- [x] Capture screenshots of open and answered cards in `/private/tmp`, review the diff independently, and open the pull request with screenshots.
