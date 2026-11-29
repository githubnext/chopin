# Native document layouts: first slice

9 October 2026. Design approved from the local preview in this task's artifact folder. The preview is a visual reference, not a test fixture.

Native layouts let authors arrange text and images side by side inside a Chopin document without leaving normal document editing. This first slice adds a borderless, two-column section so people can build image galleries and side-by-side comparisons using ordinary editable text and images.

## Direction and sequence

Chopin will introduce distinct native layout blocks in four slices:

1. A borderless, two-column section (`Columns` with two `Column` blocks). A side-by-side image gallery is simply two columns containing ordinary image blocks and editable caption paragraphs.
2. Three-column sections and responsive refinements.
3. A Grid block for repeated editable items, up to 4 by 4.
4. A stacked Deck of directly editable cards. Each viewer's active card position is proposed to stay local to their screen while card contents and order remain shared; that detail will be reviewed with the Deck design.

Using distinct layout blocks keeps every piece inside Chopin's single document pipeline: saved as restricted Markdown with JSX tags (MDX), edited in the Lexical rich-text editor, and synced live with Yjs. There is no embedded sub-editor, opaque gallery config, or separate renderer. Distinct container types keep validation and editing rules explicit instead of hiding behavior behind a generic layout mode, and unlike fixed gallery widgets, people can freely move blocks and mix text with images.

## Source model

This first slice allows a top-level `Columns` block containing exactly two top-level `Column` children. Each of the three elements carries a unique, sortable `id` attribute (ULID). A `Column` holds standard editable Markdown blocks, including image paragraphs.

Nested layouts and other custom block components are not allowed inside a column in this slice. Questions and decisions remain owned by their separate server records. Unsupported children or attributes fail document validation before being saved or published.

```mdx
<Columns id="01K0N4W3B7P27CBAEC7A8C8WEA">
<Column id="01K0N4W3B7P27CBAEC7A8C8WEB">

![Document outline](https://example.com/outline.png)

The working document keeps related material together.

</Column>
<Column id="01K0N4W3B7P27CBAEC7A8C8WEC">

![Spatial layout](https://example.com/layout.png)

Images and captions remain editable inside the document.

</Column>
</Columns>
```

This example shows the canonical spacing accepted by the parser. Image URLs must be absolute HTTPS URLs or Chopin-hosted `/images/` paths returned by [`upload_image`](local-agent-mcp.md#upload-an-image). Every `id` must be unique within the document.

A paragraph placed directly below an image paragraph automatically receives compact caption styling, while remaining an ordinary paragraph that can be selected, edited, moved, or deleted on its own. As a deliberate limitation of this first slice, any text placed directly after an image gets that compact caption styling. If authors need an explicit caption link later, we will add a dedicated `Figure` block instead of guessing relationships from adjacent paragraphs.

## Authoring and reading

- Typing `/columns` inserts two empty columns and puts the cursor in the first column. Each starts with a normal paragraph and shows a quiet placeholder while empty.
- Authors edit text, insert images, and write captions directly in either column. Selecting an image opens **Edit image** to update its URL or alt text. Broken images keep the existing repairable missing-image placeholder.
- Standard text selection, cut, paste, and undo work within and across columns. This first slice does not include drag-to-reorder or a column-count picker. An **Unwrap columns** action removes the column wrapper and returns every block to the main document flow in order.
- Keyboard navigation reads through the first column, then the second column, then the next block in the document. Arrow-key selection crosses those boundaries naturally, and Tab keeps its normal focus behavior. Pressing Enter on a trailing empty paragraph in the second column exits the columns block and creates a new paragraph below it (matching Chopin's callout exit behavior). Pressing Enter in the first column stays inside the first column instead of skipping the second.
- Columns have no resting border or background box. They span the document's wide lane with a clean gap and top-aligned content, stacking vertically in source order on narrow screens. Images keep their natural aspect ratio and fit inside their column.

## Data flow and failure behavior

`Columns` and `Column` are standard editor container nodes holding ordinary child blocks, following the same pattern as Chopin's Callout and Tab blocks. Both the browser editor and the server's headless editor register these nodes and their Markdown import/export converters through the shared dialect registry.

Live collaboration (Yjs) syncs edits inside columns like any other document edit. Before acknowledging a save, the server validates and writes canonical MDX. If a client sends an invalid structure, the server rejects it and triggers the standard document resync back to the last valid state.

The Planner can create or replace a complete `Columns` block using structural `edit_plan` operations, and untouched top-level blocks keep their IDs. The current `edit_plan` API cannot target one `Column` independently, so replacing part of a `Columns` block may recreate its nested editor nodes. This slice does not change Planner instructions or the frozen #415 trial; Planner authoring guidance will follow after this slice is built and verified.

## Acceptance

- Verify restricted MDX parsing and serialization, editor round-tripping, and server registration for all node types.
- Confirm validation rejects fewer or more than two columns, unknown attributes, nested layouts, and record-owned components.
- Test in a real browser: insert columns, edit both columns and both images' URLs and alt text, move and delete child blocks, unwrap, undo, and navigate across column boundaries with the keyboard.
- Confirm a second browser client sees edits live, and that reconnecting or reloading preserves structure and reading order.
- Capture wide and narrow screenshots with no horizontal overflow, and document the valid source example and adjacent-caption limit.

## Review slices

1. Two-column native layout in the document format and editor, image editing, gallery usage, and browser plus collaboration tests. Open a draft PR with real UI screenshots for design review.
2. Three-column controls and responsive refinements.
3. Native Grid with repeated editable items up to 4 by 4.
4. Native Deck with swipe, button, and keyboard browsing, focus management for inactive cards, and reduced-motion support.

None of these slices change the concurrent #415 assessment. New PRs remain drafts; merging, deploying, and force-pushing require separate approval.
