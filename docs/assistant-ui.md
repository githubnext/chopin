# Adding an assistant-ui element

Chopin reuses UI building blocks from the [assistant-ui](https://www.assistant-ui.com/) registry so Chat controls look and behave consistently, without adopting assistant-ui's own state runtime. Instead, we copy the standalone React components verbatim using `shadcn add`, keep their Tailwind classes intact, and pass Chopin's collaborative Yjs-backed state into them through normal props.

Because Chopin never installs `@assistant-ui/react` or runs a separate chat store, Chat stays multiplayer and server-synced while the copied components act purely as presentational views.

## Which element to copy

Each assistant-ui component comes in two variants:

- **Standalone (`elements-<name>`):** accepts regular React props and callbacks. Copy this variant.
- **Connected (`<name>`):** reads from assistant-ui's own runtime store. Avoid this variant. If an element has only a connected form, note why in the pull request and wrap or adapt it to props instead of adding the assistant-ui runtime.

How Chopin maps existing elements today:

- **Model selector and composer:** `elements-model-selector` drives the model picker. `elements-composer` (along with its `surfaces` and `range` helpers) provides the message box, `@` mention menu (`ComposerPersonItem`), `/` command menu (`ComposerCommandItem`), staged file chips (`ComposerAttachments`, `ComposerAttachmentChip`), and voice dictation button (`ComposerVoice`, `ComposerVoiceButton`).
- **Message files, images, and code blocks:** `elements-message-attachment` draws non-image file attachments. Chat images use `image` (already props-driven, with its two prop types declared locally in `src/chat/assistant-ui/part-types.d.ts`) and `elements-image-gallery` (with its `href` helper and lightbox dialog). For images, files, staged chips, and code blocks, Chopin applies Slack-style proportions from outside via unlayered stylesheets (`src/chat/image.css`, `src/chat/media/media.css`, `src/chat/markdown.css`) while leaving the copied files untouched. Code block syntax colors come from the `SyntaxHighlighter` slot on `markdown-primitive.tsx`.
- **Markdown text:** `markdown-text` only exists as a connected component, so `tsconfig.json` aliases its `@assistant-ui/react` and `@assistant-ui/react-markdown` imports to Chopin's props-driven `react-markdown` bridge (`src/chat/assistant-ui/markdown-primitive.tsx`). The bridge also takes the text as `parts` that each parse alone and draw as one: a Chat message being written passes its finished top-level blocks that way (`src/chat/streamed-blocks.ts`), so each new piece of text parses only the block being written.
- **Research handoff:** `elements-agent-handoff` and `elements-subagent-list` render research delegation cards inside Chat messages without patches.
- **Items intentionally unused or custom:** `ComposerContext` stays unused because Chat does not draw a context meter (`elements-context-breakdown` appears only on the design audit page). Compaction dividers use Chopin's own `Unfold` component. The connected `attachment` tile is skipped in favor of props-driven chips.
- **Icons:** `tsconfig.json` maps `lucide-react` imports inside copied components to `src/chat/assistant-ui/lucide.tsx`, which renders Chopin's own icons from `packages/icons`. If a newly copied element imports an unmapped icon, `bun run types` fails until you add it there.

## Add an element

Run these two commands from the repository root:

```bash
bunx shadcn@latest add @assistant-ui/elements-<name> --cwd apps/web
bun scripts/record-registry-sources.ts @assistant-ui/elements-<name>
```

The first command copies the component and its dependencies using [`apps/web/components.json`](../apps/web/components.json) (Base UI style `base-nova`, plus the assistant-ui and shadcn registries):

- Files land under `apps/web/src/components/` (`ui/`, `assistant-ui/`, `hooks/`, `lib/`), except `apps/web/src/lib/utils.ts`. Run `@assistant-ui/utils` once if `utils.ts` is missing.
- Keep any `@import` lines that `shadcn` adds to `apps/web/src/assistant-ui.css`.

The second command records every copied file in `apps/web/src/components/sources.json` (registry, item name, upstream revision, and SHA-256 hash) and regenerates the geometry stylesheet. [The design contract](design-contract.md#copied-registry-source) enforces exact hashes: never edit a copied file directly, and never place hand-written code inside `apps/web/src/components/`. To upgrade an element, re-run `shadcn add` with `--overwrite` and re-run `record-registry-sources.ts`. After upgrading Tailwind, run `bun scripts/record-registry-sources.ts` with no arguments.

## Patching a copy

Only edit a copied file through a **recorded patch** when Chopin needs an extra hook, prop, slot (`ReactNode` prop), or `data-` attribute that upstream does not expose.

A recorded patch sits beside the copied file as `<file>.patch`. It is a unified diff from the upstream bytes to the checked-in file, with a one-line reason on every hunk header:

```diff
@@ -125,6 +125,8 @@ Reason: an owner prop so a row can say whose choice it is
```

[The design contract](design-contract.md#copied-registry-source) verifies that reversing `<file>.patch` produces the exact upstream bytes recorded in `sources.json`. Patches must never change visual styling or sizing: every hunk needs a reason, upstream strings must stay intact, and patches cannot introduce strings with spaces or `className`, `class`, `style`, `cn(`, `cva(`, `clsx(`, or `twMerge(`.

Workflow:

```bash
# 1. Start from the committed upstream copy, make your edit, then generate and record the patch:
bun scripts/record-registry-sources.ts --patch apps/web/src/components/assistant-ui/elements/<file>.tsx \
  --reason "why the first hunk is needed" --reason "why the second hunk is needed"

# 2. Later, after `shadcn add ... --overwrite` pulls a newer upstream version:
bun scripts/record-registry-sources.ts @assistant-ui/elements-<name>
```

Step 1 builds the patch from `git diff HEAD` and rejects any rule violation. Step 2 reapplies the patch onto the new upstream file and updates `sources.json`, or fails naming the exact hunk that no longer applies so you can update the patch cleanly.

## Sizes: assistant-ui's, not Chopin's

Chopin's main theme customizes Tailwind's defaults (for example, `rounded-xl` is 10 px, `text-sm` uses a fluid scale, and utilities like `rounded-2xl` or `shadow-md` are removed). Because copied components rely on standard Tailwind values, `apps/web/src/components/geometry.css` restores Tailwind's standard variables exclusively inside copied component roots (matched by `[data-slot|="<prefix>"]`, including popups portalled to `<body>`).

Key details:

- `geometry.css` is generated from Tailwind's `theme.css` and checked in CI; do not edit it by hand.
- Chopin's own components never use a copied element's `data-slot` prefix (enforced by unit tests), so Chopin's own scale stays unaffected.
- Global Chopin button rules (press scaling, transitions, focus rings) are excluded from copied components.
- On touch devices (`(pointer: coarse)`, mirrored via `data-plan-coarse-pointer`), copied controls receive an invisible 44 px `::after` hit target (`--control-target-coarse`) without changing their visible size. Elements that clip overflow or stack tightly follow the touch-target rules in [DESIGN.md](../apps/web/DESIGN.md).
- To render a native Chopin control inside a copied component's patch slot, add `data-chopin-control=""` so it regains Chopin's own sizing, focus ring, and touch behavior.
- Unit tests that check Chopin's own styles (`focus.test.ts`, `tokens.test.ts`) skip recorded third-party files via `recorded-sources.test-fixtures.ts`.

## Colours: Chopin's

[`apps/web/src/assistant-ui.css`](../apps/web/src/assistant-ui.css) maps assistant-ui and shadcn color variables to Chopin's semantic theme tokens:

| Registry role                                     | Chopin token                             |
| ------------------------------------------------- | ---------------------------------------- |
| `background`, `card`, `popover`                   | `--color-page`                           |
| `foreground` and `*-foreground` on light surfaces | `--color-text-primary`                   |
| `primary`, `primary-foreground`                   | `--color-brand` (petrol), `--color-page` |
| `secondary`, `accent`                             | `--color-hover`                          |
| `muted`, `muted-foreground`                       | `--color-inset`, `--color-text-tertiary` |
| `border`, `input`                                 | `--color-edge` (hairline border)         |
| `ring`                                            | `--focus-ring-color`                     |
| `destructive`                                     | `--color-destructive`                    |

Tailwind shadows are tinted using Chopin's `--shadow-color` so no pure black shadows appear. `.dark` classes follow Chopin's active theme tokens rather than querying the OS preference directly. If a copied component references a raw Tailwind color such as `blue-500` or `red-600`, map it in the `@theme` block of `assistant-ui.css` to the matching accessible Chopin token (for example, mapping `red-600` to Chopin's danger text token so contrast checks pass).

## Drive it from Chopin's state

Keep the bridge between Chopin and each copied element as a small, unit-tested mapping function. For example, [`modelOptions`](../apps/web/src/chat/assistant-ui/model-options.ts) converts a document's model catalog into selector options while preserving exact model IDs and reasoning levels. Application state stays in Chat, WebSockets, and the server.

## Tests and stylesheet performance

Before shipping a newly copied element, add it (in every variant and size) to the `assistant-ui` design audit page (`apps/web/src/design-audit/plates/assistant-ui.tsx`) and register it in both browser specs run by `bun run design:behavior`:

1. **Geometry spec (`e2e/design/assistant-ui-geometry.e2e.ts`):** Add the element's roots to `ROOTS` and touch controls to `TARGETS`. The test compares computed box sizes against Tailwind's expected pixel dimensions and verifies that coarse-pointer mode expands hit areas via `::after` without shifting visible boxes.
2. **Theme spec (`e2e/design/assistant-ui-theme.e2e.ts`):** Add the roots to `ROOTS` and interactive states (hover, focus, open, checked) to `states`. In both light and dark modes, every rendered color (text, fill, border, outline, icons, shadows) must match a token from `packages/visuals/theme.css`, and all text must use Chopin's font family.

To verify your tests catch regressions, temporarily break one class or color mapping and confirm the spec fails.

**Bundle and selector performance:** All copied utilities, animations, geometry resets, and color mappings live in one separate stylesheet (`apps/web/src/assistant-ui.css`), excluded from the main bundle (`@source not "./components"`) and loaded lazily by [`apps/web/vite.config.ts`](../apps/web/vite.config.ts) only when a copied component mounts. Keep selectors in `geometry.css` fast: target explicit tags, classes, attributes, or pseudo-classes under `[data-slot|=word]` rather than universal `*`, `[class*=]`, `:is(...)`, or `:where(...)` selectors, which slow down browser style recalculations across the whole page.
