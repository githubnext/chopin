# Adding an assistant-ui element

Chopin reuses standalone React components from the [assistant-ui](https://www.assistant-ui.com/) registry so Chat controls look consistent without adopting assistant-ui's state runtime. Components are copied verbatim with `shadcn add`, keep their Tailwind classes, and receive Chopin's collaborative Yjs-backed state through props.

Chopin never installs `@assistant-ui/react`, keeping Chat multiplayer and server-synced while copied components stay purely presentational.

## Which element to copy

Copy the **standalone (`elements-<name>`)** variant, which accepts plain React props. Avoid **connected (`<name>`)** variants that depend on assistant-ui's runtime store; if only a connected variant exists, wrap or bridge it to props.

Current mapping:

- **Model selector and composer:** `elements-model-selector` drives the model picker. `elements-composer` (with `surfaces` and `range`) provides the message box, `@` mentions (`ComposerPersonItem`), `/` commands (`ComposerCommandItem`), staged chips (`ComposerAttachments`, `ComposerAttachmentChip`), and dictation button (`ComposerVoice`, `ComposerVoiceButton`).
- **Files, images, and code blocks:** `elements-message-attachment` renders file attachments. Images use `image` (prop types in `src/chat/assistant-ui/part-types.d.ts`) and `elements-image-gallery`. Chopin styles Slack-like proportions from outside via unlayered CSS (`src/chat/image.css`, `src/chat/media/media.css`, `src/chat/markdown.css`) without touching copied files. Syntax colors come from the `SyntaxHighlighter` slot in `markdown-primitive.tsx`.
- **Markdown text:** Because `markdown-text` is connected-only, `tsconfig.json` aliases `@assistant-ui/react` and `@assistant-ui/react-markdown` to Chopin's `react-markdown` bridge (`src/chat/assistant-ui/markdown-primitive.tsx`), which parses finished streamed blocks independently (`src/chat/streamed-blocks.ts`).
- **Research handoff:** `elements-agent-handoff` and `elements-subagent-list` render research cards unmodified.
- **Unused or custom:** `ComposerContext` stays unused (`elements-context-breakdown` appears only on the design audit page). Compaction dividers use Chopin's `Unfold` component.
- **Icons:** `tsconfig.json` aliases `lucide-react` to `src/chat/assistant-ui/lucide.tsx` (rendering `packages/icons`). `bun run types` fails if a copied element imports an unmapped icon until you add it there.

## Add an element

Run both commands from the repository root:

```bash
bunx shadcn@latest add @assistant-ui/elements-<name> --cwd apps/web
bun scripts/record-registry-sources.ts @assistant-ui/elements-<name>
```

1. `shadcn add` copies files using [`apps/web/components.json`](../apps/web/components.json) (`base-nova` style) into `apps/web/src/components/` (except `apps/web/src/lib/utils.ts`; run `@assistant-ui/utils` once if missing). Keep any `@import` lines added to `apps/web/src/assistant-ui.css`.
2. `record-registry-sources.ts` records each file's registry, revision, and SHA-256 hash in `apps/web/src/components/sources.json` and regenerates `geometry.css`.

[The design contract](design-contract.md#copied-registry-source) enforces exact hashes: never edit copied files directly or put hand-written code in `apps/web/src/components/`. Upgrade with `shadcn add --overwrite`, then re-run `record-registry-sources.ts`. After upgrading Tailwind, run `bun scripts/record-registry-sources.ts` with no arguments.

## Patching a copy

Edit a copied file only via a **recorded patch** (`<file>.patch`) when Chopin needs a hook, prop, slot, or `data-` attribute upstream lacks. Each hunk header requires a reason:

```diff
@@ -125,6 +125,8 @@ Reason: an owner prop so a row can say whose choice it is
```

[The design contract](design-contract.md#copied-registry-source) verifies that reversing `<file>.patch` reproduces exact upstream bytes. Patches must never change visual styling or sizing (no spaces in added strings, and no `className`, `class`, `style`, `cn(`, `cva(`, `clsx(`, or `twMerge(`).

```bash
# 1. Edit the upstream copy, then generate and record the patch:
bun scripts/record-registry-sources.ts --patch apps/web/src/components/assistant-ui/elements/<file>.tsx \
  --reason "why the first hunk is needed" --reason "why the second hunk is needed"

# 2. After upgrading upstream with `shadcn add ... --overwrite`:
bun scripts/record-registry-sources.ts @assistant-ui/elements-<name>
```

## Sizes: assistant-ui's, not Chopin's

Chopin's theme customizes Tailwind defaults (for example, `rounded-xl` is 10 px and `text-sm` uses a fluid scale). Generated `apps/web/src/components/geometry.css` restores standard Tailwind variables inside copied roots (`[data-slot|="<prefix>"]`, including portals under `<body>`):

- Never edit `geometry.css` by hand; CI checks it against Tailwind's `theme.css`.
- Chopin's own components never reuse a copied `data-slot` prefix (enforced by unit tests), and global Chopin button rules skip copied components.
- On coarse-pointer devices (`data-plan-coarse-pointer`), copied controls get an invisible 44 px `::after` hit target (`--control-target-coarse`) without shifting visible boxes.
- Add `data-chopin-control=""` to any native Chopin control placed inside a patch slot so it keeps Chopin sizing, focus rings, and touch targets.
- Style tests (`focus.test.ts`, `tokens.test.ts`) skip recorded copies via `recorded-sources.test-fixtures.ts`.

## Colors: Chopin's

[`apps/web/src/assistant-ui.css`](../apps/web/src/assistant-ui.css) maps registry color variables to Chopin's semantic tokens:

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

## State bridge and tests

Keep the bridge between Chopin and each copied element as a small unit-tested mapper (such as [`modelOptions`](../apps/web/src/chat/assistant-ui/model-options.ts)).

Before shipping a new element, add all variants and sizes to `apps/web/src/design-audit/plates/assistant-ui.tsx` and register it in both `bun run design:behavior` specs:

1. **Geometry (`e2e/design/assistant-ui-geometry.e2e.ts`):** Add roots to `ROOTS` and touch controls to `TARGETS` to verify Tailwind dimensions and coarse-pointer hit targets.
2. **Theme (`e2e/design/assistant-ui-theme.e2e.ts`):** Add roots to `ROOTS` and interactive states to `states` to verify every light/dark color matches `packages/visuals/theme.css` and uses Chopin's font family.

Verify your tests catch regressions by breaking one class or token temporarily.

**Stylesheet performance:** `apps/web/src/assistant-ui.css` stays excluded from the main CSS bundle (`@source not "./components"`) and loads lazily in [`apps/web/vite.config.ts`](../apps/web/vite.config.ts). Keep `geometry.css` selectors explicit under `[data-slot|=word]`—avoid `*`, `[class*=]`, `:is(...)`, or `:where(...)`.
