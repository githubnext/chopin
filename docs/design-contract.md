# Working with the design contract

Chopin's design contract is a set of automated checks that keep the web interface consistent. Instead of scattering raw hex colors, pixel sizes, or animations across components, UI code uses shared design tokens defined in one place, and CI verifies that those values match the written design spec and meet accessibility contrast standards.

Read [DESIGN.md](../apps/web/DESIGN.md) for visual intent and [the shared theme](../packages/visuals/theme.css) for exact token values. Pick a token by its role (such as petrol for primary actions, a status color pair, a named text role, or an elevation shadow), not just because two tokens happen to share the same number.

## Change a value deliberately

1. **Reuse an existing role before adding a new token.** Every color token works in both light and dark modes: add a dark override under `:root[data-theme="dark"]` whenever the light value would not read well in dark mode. Dynamic layout measurements, chart coordinates, and user-authored content stay data rather than tokens, while shared dimensions, typography, colors, and spacing belong in theme tokens.
2. **Place shared values in the theme file.** Keep the fluid type scale, document title style, 3 px quote border, and sidebar slide behavior intact.
3. **Keep the design record in sync.** Update matching values in [DESIGN.md](../apps/web/DESIGN.md) and its machine-readable companion file (`apps/web/.impeccable/design.json`). When expanding the checked set, add a mapping and a test that catches drift. Keep the reasoning behind design choices in prose, because automated checks verify matching values, not design quality.
4. **Verify locally and visually.** Run `bun scripts/check-design-record.ts`, `bun scripts/check-design-contract.ts`, and `bun run ci`, then inspect the rendered UI in a browser.

### Exceptions

Sometimes a specific component genuinely cannot use a shared role. Rather than suppressing checks broadly or inventing a single-use token just to satisfy the linter, record a scoped exception:

- Exceptions live in small grouped manifests indexed by `scripts/design-contract/exceptions.json`.
- Each entry records `[family, property, value, context, count]`, while its group specifies the exact file and the reason a shared token does not fit.
- Changing how many times an exception appears requires re-review. Inline disable comments do not work because the scanner runs with `--no-inline-ignores`.
- Dynamic style groups also pin a SHA-256 hash of the reviewed owner file (and for dynamic typography, the files producing those values). If the underlying file changes, a reviewer must inspect the change and renew the hash deliberately; never auto-refresh these hashes in CI.
- For new interface work, use shared semantic roles and explicit component variants rather than adding one-off aesthetic exceptions or context-specific CSS overrides.

## Copied registry source

UI components copied from external registries via `shadcn add` (such as assistant-ui elements and their shadcn primitives) use the upstream registry's Tailwind classes and cannot follow Chopin's custom token rules. Chopin allows them as recorded third-party files, verified as a set by [`scripts/design-contract/registry.mjs`](../scripts/design-contract/registry.mjs):

- Every copied file must be listed in `apps/web/src/components/sources.json` with its source registry, item name, upstream revision, and SHA-256 hash. Any unlisted file under `apps/web/src/components/` fails CI so hand-written code cannot bypass design rules.
- Every recorded file must still match its recorded hash. Editing a copied file directly breaks the hash check; to upgrade it, re-copy it with `shadcn add --overwrite` and re-record it.
- If a copied component needs an extension point, apply a recorded patch (`<file>.patch`) with a reason for each change. Patches may add hooks or props, never alter classes or sizes. The manifest stores both the original file hash and the patch hash, and reversing the patch must reproduce the exact upstream bytes. See [Patching a copy](assistant-ui.md#patching-a-copy).
- Chopin's own code keeps every rule intact, and copied files never receive per-finding exceptions.
- The generated Tailwind geometry layer (`tailwindcss/theme.css`) is recorded against the installed Tailwind version and checked automatically.

See [Adding an assistant-ui element](assistant-ui.md) for step-by-step instructions.

## Contrast

Chopin meets WCAG 2.2 AA contrast in both light and dark themes: at least 4.5:1 for normal text and 3:1 for large text, UI controls, borders, status dots, and focus rings (disabled controls are exempt). As of 11 November 2026, all former exceptions (muted timestamps, loading and tool status labels, light code and diff colors, audit labels, and destructive red) meet AA. See the Contrast Rule in [DESIGN.md](../apps/web/DESIGN.md).

Two automated checks enforce contrast:

- **Browser check (required in CI):** `bun run design:behavior` runs `e2e/design/contrast.e2e.ts`, which inspects every design audit specimen in both light and dark themes, blends transparent colors over their real backgrounds, and fails if any pair falls below WCAG AA.
- **Fast unit check:** `packages/visuals/src/theme.test.ts` checks the dark theme's token pairings without launching a browser.

Screenshot diffs and axe accessibility scans (`bun run design:browser`) remain optional review tools and expect zero contrast issues. See [rendered design checks](../e2e/design/README.md).

If a role genuinely cannot meet AA, document that decision in `DESIGN.md` rather than skipping a page or silently adding a test exception.

## What the record check proves

`bun scripts/check-design-record.ts` compares the theme CSS against `DESIGN.md` and `apps/web/.impeccable/design.json`. The theme CSS is the single source of truth: light values live in `@theme static`, and dark overrides live in `:root[data-theme="dark"]` (a `-dark` color checks dark overrides first, then falls back to light). Both CSS `var(--token)` references and `{colors.petrol}`-style aliases are resolved before comparison. Missing fields, unknown aliases, duplicate names, alias cycles, malformed files, and mismatched values fail the check.

| Checked category                                                                     | Theme owner                                                                                              |
| ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| Fifteen named colors and their `-dark` variants, plus canonical metadata in the JSON | Semantic color tokens in the theme; `-dark` reads the dark block; Chat divider uses `--color-divider`    |
| Five border radii (`rounded`)                                                        | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl`, `--radius-full`                              |
| Seven typography roles (font size, full font stack, line height)                     | `--text-*`, `--font-sans`, and paired line heights; document prose uses `--document-line-height`         |
| Eight spacing steps                                                                  | Multiples of `--spacing`                                                                                 |
| Five shadow levels                                                                   | `--shadow-resting`, `--shadow-resting-strong`, `--shadow-raised`, `--shadow-overlay`, `--shadow-stacked` |
| Seven motion timings and curves                                                      | Fast, base, and linger durations; smooth-out and move curves; sidebar open and close durations           |

The check also confirms two specific component bindings resolve through shared tokens (each declared exactly once):

- Chat panel divider (`border-color` on `.workspace-frame .workspace-chat-panel` in `apps/web/src/theme.css`).
- Document prose line height (`line-height` on `.plan .plan-content` in `packages/editor/src/styles.css`), intentionally set to 1.6 for reading comfort versus 1.5 for general UI text.

Document heading weights are checked against `--font-weight-document-heading`, and other recorded weights must be valid numeric CSS weights. Prose descriptions, illustrative color ramps, breakpoints, and timestamps are not value-checked, though any aliases inside component recipes are still resolved so broken references cannot hide.

The check normalizes whitespace and quotes around font names, but does not run a browser to compare different CSS color spaces or unit math, so write values using the canonical token spelling or alias.

## Source coverage and dynamic values

The static scanner checks font sizes, font shorthands and families, colors (including borders, outlines, and color mixes), border radii, shadows, and motion durations and curves across CSS and supported JavaScript/TSX style patterns.

- Literal `0`, `none`, `inherit`, percentages for circular shapes, token-based calculations, and `linear` easing for continuous animations are allowed where appropriate.
- Spacing is audited without banning numeric layout dimensions altogether.
- Keep dynamic styling limited to explicit branches that choose between shared tokens. Passing static checks does not guarantee every runtime visual state is right, so verify generated or dynamic styles in a real browser.

**What the scanner understands:** static local variables, conditional branches, template strings, object styles and spreads, JSX style attributes, direct DOM style writes (`setProperty`, `cssText`, `Object.assign`), recognized stylesheet strings, HTML/SVG attributes, `@apply`, and Tailwind arbitrary or variant classes. Exported literal style tables and Lexical editor themes are checked separately from components that read them, and small local helper functions that return a style object are inspected property by property.

**What the scanner flags for review:** mutations, unresolved spreads, complex control flow, imported style-computing functions, Web Animations API calls, third-party CSS-in-JS libraries, arbitrary runtime HTML strings, and JSX style or class pass-through props. When adopting a new styling pattern, add a parser test fixture first rather than widening exceptions.

Typography checks focus on font size, shorthand, and family; weight and line height use shared roles where defined. Token checks alone do not prove readable contrast, so verify color pairings and opacity in rendered views too.

## Impeccable setup health

CI uses the repository's pinned `impeccable` CLI (`4.1.0`), and unit tests verify both the scanner and its `--no-inline-ignores` enforcement. A separate user-level skill launcher is not required for repository checks; if a local user launcher reports a missing engine version in its global cache, its owner can repair it separately without changing repository settings.
