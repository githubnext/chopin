# Add an assistant-ui element

This guide shows frontend contributors how to add, patch, theme, and test standalone React components copied from the [assistant-ui](https://www.assistant-ui.com/) registry into `apps/web/src/components/`. For the rules that apply to copies from third-party registries, see [The design contract](design-contract.md#copied-registry-source).

Chopin uses standalone React components from the assistant-ui registry, so that Chat controls look consistent. It does not adopt the state runtime of assistant-ui. These rules apply:

- `shadcn add` copies the components exactly. They keep their Tailwind classes.
- They get the collaborative state of Chopin, backed by Yjs, through props.
- Chopin never installs `@assistant-ui/react`. As a result, Chat stays multiplayer and synchronized with the server, while the copied components only show content.

## Which element to copy

Copy the **standalone (`elements-ELEMENT_NAME`)** variant, which accepts plain React props. `ELEMENT_NAME` is the slug of the element in the registry. Do not use **connected (`ELEMENT_NAME`)** variants, which depend on the runtime store of assistant-ui. If only a connected variant exists, wrap it, or bridge it to props.

Chopin maps existing assistant-ui elements across these roles:

- **Model selector and composer:** `elements-model-selector` drives the model picker. `elements-composer` (with `surfaces` and `range`) supplies these parts:
  - The message box.
  - `@` mentions (`ComposerPersonItem`) and `/` commands (`ComposerCommandItem`).
  - Staged chips (`ComposerAttachments` and `ComposerAttachmentChip`).
  - The dictation button (`ComposerVoice` and `ComposerVoiceButton`).
- **Files, images, and code blocks:** These rules apply:
  - `elements-message-attachment` shows file attachments.
  - Images use `image` (prop types in `src/chat/assistant-ui/part-types.d.ts`) and `elements-image-gallery`.
  - Chopin styles proportions like those of Slack from outside, through unlayered CSS (`src/chat/image.css`, `src/chat/media/media.css`, and `src/chat/markdown.css`). It does not touch the copied files.
  - Syntax colors come from the `SyntaxHighlighter` slot in `markdown-primitive.tsx`.
- **Message actions and reactions:** `elements-message-actions` (`MessageActions`, styled from outside through `src/chat/actions/message-actions.css`) drives the Chat message toolbar, the quick reactions, and the overflow menu (`src/chat/actions/message-toolbar.tsx`).
- **Markdown text:** `markdown-text` is available only as a connected variant. As a result, `tsconfig.json` maps `@assistant-ui/react` and `@assistant-ui/react-markdown` to the `react-markdown` bridge of Chopin (`src/chat/assistant-ui/markdown-primitive.tsx`). This bridge parses each finished streamed block separately (`src/chat/streamed-blocks.ts`).
- **Research handoff:** `elements-agent-handoff` and `elements-subagent-list` show research cards, without changes.
- **Unused or custom:** `ComposerContext` stays unused. `elements-context-breakdown` shows only on the design audit page. Compaction dividers use the `Unfold` component of Chopin.
- **Icons:** `tsconfig.json` maps `lucide-react` to `src/chat/assistant-ui/lucide.tsx`, which shows `packages/icons`. If a copied element imports an icon that is not mapped, `bun run types` fails until you add the icon there.

## Add an element

Copy an element from the registry, and record its upstream provenance, in one workflow.

### Before you begin

Make sure that you have these items:

- A clean Git working tree at the root of the repository.
- The exact `@assistant-ui/elements-ELEMENT_NAME` slug of a standalone element.

### Copy and record the element

1. From the root of the repository, copy the element into `apps/web/src/components/`:

   ```bash
   bunx shadcn@latest add @assistant-ui/elements-ELEMENT_NAME --cwd apps/web
   ```

   Replace `ELEMENT_NAME` with the slug of the element. These rules apply:
   - `shadcn add` uses [`apps/web/components.json`](../apps/web/components.json) (`base-nova` style) to write files under `apps/web/src/components/`.
   - The exception is `apps/web/src/lib/utils.ts`. If it is missing, run `@assistant-ui/utils` one time.
   - Keep each `@import` line that it adds to `apps/web/src/assistant-ui.css`.
2. Record the registry, the revision, and the SHA-256 hash of each copied file in `apps/web/src/components/sources.json`, and make `geometry.css` again:

   ```bash
   bun scripts/record-registry-sources.ts @assistant-ui/elements-ELEMENT_NAME
   ```

3. Make sure that the design contract and the typechecks pass:

   ```bash
   bun run ci
   bun run types
   ```

[The design contract](design-contract.md#copied-registry-source) enforces exact hashes. These rules apply:

- Never edit copied files directly, and never put code that you wrote in `apps/web/src/components/`.
- To upgrade an element, run `shadcn add --overwrite`, and run `record-registry-sources.ts` again.
- After an upgrade of Tailwind, run `bun scripts/record-registry-sources.ts` with no arguments, to make `geometry.css` again.

## Patch a copy

Edit a copied file only through a **recorded patch** (`FILE_PATH.patch`, where `FILE_PATH` is the path of the copied file). Do this only when Chopin needs a hook, prop, slot, or `data-` attribute that the upstream does not have. Each hunk header carries a reason on one line, of at least 8 characters, after its closing `@@`:

```diff
@@ -125,6 +125,8 @@ an owner prop so a row can say whose choice it is
```

[The design contract](design-contract.md#copied-registry-source) verifies that a reverse of `FILE_PATH.patch` makes the exact upstream bytes again. Patches must never change the visual styling or sizing. These rules apply:

- A patch does not remove or change existing upstream string literals, even strings with no spaces.
- Added strings contain no whitespace.
- Patches add no `className`, `class`, `style`, `cn(`, `cva(`, `clsx(`, or `twMerge(`.

To create a recorded patch, or to apply one again, do these steps:

1. Edit the upstream copy in `apps/web/src/components/assistant-ui/elements/FILE_NAME.tsx`. `HEAD` must hold the recorded upstream bytes. Then make and record the patch:

   ```bash
   bun scripts/record-registry-sources.ts \
     --patch apps/web/src/components/assistant-ui/elements/FILE_NAME.tsx \
     --reason "FIRST_HUNK_REASON" \
     --reason "SECOND_HUNK_REASON"
   ```

   Replace `FILE_NAME` with the file name of the copied component. Replace each `*_REASON` with one short reason for each diff hunk.
2. After you upgrade the upstream with `bunx shadcn@latest add @assistant-ui/elements-ELEMENT_NAME --cwd apps/web --overwrite`, apply and record the patch again:

   ```bash
   bun scripts/record-registry-sources.ts @assistant-ui/elements-ELEMENT_NAME
   ```

<a id="sizes-assistant-uis-not-chopins"></a>

## Sizes: from assistant-ui, not from Chopin

The theme of Chopin changes Tailwind defaults. For example, `rounded-xl` is 10 px, and `text-sm` uses a fluid scale. The generated `apps/web/src/components/geometry.css` restores the standard Tailwind variables in copied roots (`[data-slot|="PREFIX"]`). `PREFIX` is the `data-slot` root prefix of the component, and the roots include portals under `<body>`. These rules apply:

- Never edit `geometry.css` by hand. Chopin makes it from the `theme.css` of Tailwind. CI checks its recorded hash, and compares its recorded Tailwind version with the installed version.
- The own components of Chopin never use a copied `data-slot` prefix again. Unit tests enforce this. Global button rules of Chopin skip copied components.
- On coarse-pointer devices (`data-plan-coarse-pointer`), copied controls get an invisible 44 px `::after` hit target (`--control-target-coarse`). The visible boxes do not move.
- Add `data-chopin-control=""` to each native Chopin control in a patch slot. It then keeps the sizing, the focus rings, and the touch targets of Chopin.
- Style tests (`focus.test.ts` and `tokens.test.ts`) skip recorded copies through `recorded-sources.test-fixtures.ts`.

<a id="colors-chopins"></a>

## Colors: from Chopin

[`apps/web/src/assistant-ui.css`](../apps/web/src/assistant-ui.css) maps the color variables of the registry to the semantic tokens of Chopin, as the following table shows:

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

These rules apply:

- Shadows get their tint from `--shadow-color`. There is no pure black.
- `.dark` follows the active theme of Chopin, not the preference of the OS.
- Map each raw Tailwind color (such as `red-600`) in the `@theme` block of `assistant-ui.css` to an accessible Chopin token.

## Bridge state and add tests

Keep the bridge between Chopin and each copied element as a small mapper with unit tests, such as [`modelOptions`](../apps/web/src/chat/assistant-ui/model-options.ts).

Before you ship an added element, add all its variants and sizes to `apps/web/src/design-audit/plates/assistant-ui.tsx`. Then register it in both `bun run design:behavior` specs:

1. **Geometry (`e2e/design/assistant-ui-geometry.e2e.ts`):** Add roots to `ROOTS`, and touch controls to `TARGETS`. This verifies the Tailwind dimensions and the coarse-pointer hit targets.
2. **Theme (`e2e/design/assistant-ui-theme.e2e.ts`):** Add roots to `ROOTS`, and interactive states to `states`. This verifies that each light and dark color matches `packages/visuals/theme.css`, and that the element uses the font family of Chopin.
3. Run `bun run design:behavior`. To make sure that your tests find regressions, break one class or token temporarily.

**Stylesheet performance:** These rules apply:

- `apps/web/src/assistant-ui.css` stays out of the main CSS bundle (`@source not "./components"`), and loads only when needed, in [`apps/web/vite.config.ts`](../apps/web/vite.config.ts).
- Keep the selectors of `geometry.css` explicit under `[data-slot|=PREFIX]`. Do not use `*`, `[class*=]`, `:is(...)`, or `:where(...)`.
