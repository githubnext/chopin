# Resolved decision card

When a team answers a decision card, the card should stay recognizable as the choice they just made. This design replaces the old plain-text gray summary with a static, read-only version of the open decision card.

## Problem

Previously, answering a decision turned the card into a gray box with a separate "Decision" header bar, plain question-and-answer text, and author metadata above the answer. It no longer looked like the card people had just answered. Because the Decisions tab already collapses resolved cards into a separate history group, the answered card itself can keep the layout and context of the original choices.

## Approaches considered

1. **Restyle the existing summary with CSS.** Smallest diff, but the extra header bar and plain-text summary still have the wrong visual hierarchy.
2. **Reuse the open card's visual parts in a read-only view (chosen).** Keep the question mark icon, heading, lettered choice rows, selected highlight, and footer actions without rendering disabled form inputs.
3. **Render the open form with inputs disabled.** Reuses more code, but disabled radio buttons and checkboxes look broken rather than settled and complicate linking back to document text.

## Design

- Answered cards keep the same white rounded card background and soft shadow as open cards. The separate "Decision" bar is removed. Discarded and expired cards keep their muted styling; this design applies only to answered decisions that can still be reviewed or reopened.
- Each answered question shows the green decision mark and clear question heading. All original options remain visible as static lettered rows.
- Every chosen option uses the selected highlight wash, filled letter badge, and check mark, plus visually hidden text so screen readers announce which options were selected. Multi-select questions highlight all chosen rows. Historical free-text or unmatched answers appear as a single selected text row.
- Author attribution (who answered and when) sits quietly below the options. **Reopen** and **Discard** stay in the card footer with their existing confirmation dialogs and error handling. Read-only viewers see neither action.
- A question linked to a passage in the document keeps its single keyboard-accessible "show in plan" button in the heading. Static choice rows do not add unnecessary tab stops or behave like interactive form inputs.
- Multi-question decisions render each answered question in order. If any projected answer is missing from the record, the card falls back to the existing "Saved decision" summary instead of showing a partial record as complete.

## Boundaries and verification

- The question view component (`QuestionView`) renders the read-only question headings and option rows.
- The questionnaire card wrapper (`QuestionnaireCard`) supplies the server-verified author metadata and footer action handlers.
- The shared sidecar card container (`SidecarCard`) provides the card frame and surface styling.
- Stored decision records, network messages, and the resolved-history disclosure do not change.

Verify rendering for single-select, multi-select, legacy free-text, and missing-answer fallback cases; Reopen, Discard, and read-only states; keyboard navigation to document text; and both 390 px mobile and desktop widths. Attach real screenshots of open and answered cards to the pull request.
