# Add an assistant-ui element

This guide shows frontend contributors how to add, patch, theme, and test standalone React components copied from the [assistant-ui](https://www.assistant-ui.com/) registry into `apps/web/src/components/`. For the rules enforced on third-party registry copies, see [The design contract](design-contract.md#copied-registry-source).

Chopin reuses standalone React components from the assistant-ui registry so Chat controls look consistent without adopting assistant-ui's state runtime. Components are copied verbatim with `shadcn add`, keep their Tailwind classes, and receive Chopin's collaborative Yjs-backed state through props.

Chopin never installs `@assistant-ui/react`, keeping Chat multiplayer and server-synced while copied components stay purely presentational.

## Which element to copy

Copy the **standalone (`elements-ELEMENT_NAME`)** variant, which accepts plain React props (where `ELEMENT_NAME` is the element slug in the registry). Avoid **connected (`ELEMENT_NAME`)** variants that depend on assistant-ui's runtime store; if only a connected variant exists, wrap or bridge it to props.

Chopin maps existing assistant-ui elements across these roles:

- **Model selector and composer:** `elements-model-selector` drives the model picker. `elements-composer` (with `surfaces` and `range`) provides the message box, `@` mentions (`ComposerPersonItem`), `/` commands (`ComposerCommandItem`), staged chips (`ComposerAttachments` and `ComposerAttachmentChip`), and dictation button (`ComposerVoice` and `ComposerVoiceButton`).
- **Files, images, and code blocks:** `elements-message-attachment` renders file attachments. Images use `image` (prop types in `src/chat/assistant-ui/part-types.d.ts`) and `elements-image-gallery`. Chopin styles Slack-like proportions from outside through unlayered CSS (`src/chat/image.css`, `src/chat/media/media.css`, and `src/chat/markdown.css`) without touching copied files. Syntax colors come from the `SyntaxHighlighter` slot in `markdown-primitive.tsx`.
- **Message actions and reactions:** `elements-message-actions` (`MessageActions`, styled from outside through `src/chat/actions/message-actions.css`) drives the Chat message toolbar, quick reactions, and overflow menu (`src/chat/actions/message-toolbar.tsx`).
- **Markdown text:** Because `markdown-text` is connected-only, `tsconfig.json` aliases `@assistant-ui/react` and `@assistant-ui/react-markdown` to Chopin's `react-markdown` bridge (`src/chat/assistant-ui/markdown-primitive.tsx`), which parses finished streamed blocks independently (`src/chat/streamed-blocks.ts`).
- **Research handoff:** `elements-agent-handoff` and `elements-subagent-list` render research cards unmodified.
- **Unused or custom:** `ComposerContext` stays unused (`elements-context-breakdown` appears only on the design audit page). Compaction dividers use Chopin's `Unfold` component.
- **Icons:** `tsconfig.json` aliases `lucide-react` to `src/chat/assistant-ui/lucide.tsx` (rendering `packages/icons`). `bun run types` fails if a copied element imports an unmapped icon until you add it there.

## Add an element

Copy an element from the registry and record its upstream provenance in one workflow.

### Before you begin

You need the following:

- A clean Git working tree at the repository root.
- The exact `@assistant-ui/elements-ELEMENT_NAME` slug for a standalone element.

### Copy and record the element

1. From the repository root, copy the element into `apps/web/src/components/`:

   ```bash
   bunx shadcn@latest add @assistant-ui/elements-ELEMENT_NAME --cwd apps/web
   ```

   Replace `ELEMENT_NAME` with the element slug. `shadcn add` uses [`apps/web/components.json`](../apps/web/components.json) (`base-nova` style) to write files under `apps/web/src/components/` (except `apps/web/src/lib/utils.ts`; run `@assistant-ui/utils` once if missing). Keep any `@import` lines added to `apps/web/src/assistant-ui.css`.
2. Record each copied file's registry, revision, and SHA-256 hash in `apps/web/src/components/sources.json` and regenerate `geometry.css`:

   ```bash
   bun scripts/record-registry-sources.ts @assistant-ui/elements-ELEMENT_NAME
   ```

3. Verify the design contract and typechecks pass:

   ```bash
   bun run ci
   bun run types
   ```

[The design contract](design-contract.md#copied-registry-source) enforces exact hashes: never edit copied files directly or put hand-written code in `apps/web/src/components/`. To upgrade an element, run `shadcn add --overwrite` and re-run `record-registry-sources.ts`. After upgrading Tailwind, run `bun scripts/record-registry-sources.ts` with no arguments to regenerate `geometry.css`.

## Patch a copy

Edit a copied file only through a **recorded patch** (`FILE_PATH.patch`, where `FILE_PATH` is the path of the copied file) when Chopin needs a hook, prop, slot, or `data-` attribute upstream lacks. Each hunk header carries a one-line reason, at least 8 characters, after its closing `@@`:

```diff
@@ -125,6 +125,8 @@ an owner prop so a row can say whose choice it is
```

[The design contract](design-contract.md#copied-registry-source) verifies that reversing `FILE_PATH.patch` reproduces exact upstream bytes. Patches must never change visual styling or sizing (no spaces in added strings, and no `className`, `class`, `style`, `cn(`, `cva(`, `clsx(`, or `twMerge(`).

To create or reapply a recorded patch:

1. Edit the upstream copy in `apps/web/src/components/assistant-ui/elements/FILE_NAME.tsx` (with `HEAD` holding the recorded upstream bytes), then generate and record the patch:

   ```bash
   bun scripts/record-registry-sources.ts \
     --patch apps/web/src/components/assistant-ui/elements/FILE_NAME.tsx \
     --reason "FIRST_HUNK_REASON" \
     --reason "SECOND_HUNK_REASON"
   ```

   Replace `FILE_NAME` with the copied component filename and each `*_REASON` with one concise reason per diff hunk.
2. After upgrading upstream with `bunx shadcn@latest add @assistant-ui/elements-ELEMENT_NAME --cwd apps/web --overwrite`, reapply and re-record the patch:

   ```bash
   bun scripts/record-registry-sources.ts @assistant-ui/elements-ELEMENT_NAME
   ```

## Sizes: assistant-ui's, not Chopin's

Chopin's theme customizes Tailwind defaults (for example, `rounded-xl` is 10 px and `text-sm` uses a fluid scale). Generated `apps/web/src/components/geometry.css` restores standard Tailwind variables inside copied roots (`[data-slot|="PREFIX"]`, where `PREFIX` is the component's `data-slot` root prefix, including portals under `<body>`):

- Never edit `geometry.css` by hand; CI checks it against Tailwind's `theme.css`.
- Chopin's own components never reuse a copied `data-slot` prefix (enforced by unit tests), and global Chopin button rules skip copied components.
- On coarse-pointer devices (`data-plan-coarse-pointer`), copied controls receive an invisible 44 px `::after` hit target (`--control-target-coarse`) without shifting visible boxes.
- Add `data-chopin-control=""` to any native Chopin control placed inside a patch slot so it keeps Chopin sizing, focus rings, and touch targets.
- Style tests (`focus.test.ts` and `tokens.test.ts`) skip recorded copies through `recorded-sources.test-fixtures.ts`.

## Colors: Chopin's

[`apps/web/src/assistant-ui.css`](../apps/web/src/assistant-ui.css) maps registry color variables to Chopin's semantic tokens, as listed in the following table:

| Registry role                                     | Chopin token                             |
| ------------------------------------------------- | ---------------------------------------- |
| `background`, `card`, `popover`                   | `--color-page`                           |
| `foreground` and `*-foreground` on light surfaces | `--color-text-primary`                   |
| `primary`, `primary-foreground`                   | `--color-brand` (petrol), `--color-page` |
| `secondary`, `accent`                             | `--color-hover`                          |
| `muted`, `muted-foreground`                       | `--color-inset`, `--color-text-tertiary` |
| `border`, `input`                                 | `--color-edge`                           |
| `ring`                                            | `--focus-ring-color`                     |
| `destructive`                                     | `--color-destructive`                    |

Shadows tint with `--shadow-color` (no pure black). `.dark` follows Chopin's active theme, not OS preference. Map any raw Tailwind color (such as `red-600`) in `assistant-ui.css`'s `@theme` block to an accessible Chopin token.

## Bridge state and add tests

Keep the bridge between Chopin and each copied element as a small unit-tested mapper (such as [`modelOptions`](../apps/web/src/chat/assistant-ui/model-options.ts)).

Before shipping an added element, add all variants and sizes to `apps/web/src/design-audit/plates/assistant-ui.tsx` and register it in both `bun run design:behavior` specs:

1. **Geometry (`e2e/design/assistant-ui-geometry.e2e.ts`):** Add roots to `ROOTS` and touch controls to `TARGETS` to verify Tailwind dimensions and coarse-pointer hit targets.
2. **Theme (`e2e/design/assistant-ui-theme.e2e.ts`):** Add roots to `ROOTS` and interactive states to `states` to verify every light and dark color matches `packages/visuals/theme.css` and uses Chopin's font family.
3. Run `bun run design:behavior` and confirm your tests catch regressions by breaking one class or token temporarily.

**Stylesheet performance:** `apps/web/src/assistant-ui.css` stays excluded from the main CSS bundle (`@source not "./components"`) and loads lazily in [`apps/web/vite.config.ts`](../apps/web/vite.config.ts). Keep `geometry.css` selectors explicit under `[data-slot|=PREFIX]`—avoid `*`, `[class*=]`, `:is(...)`, or `:where(...)`.
