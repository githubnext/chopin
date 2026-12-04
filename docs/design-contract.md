# Working with the design contract

Chopin's design contract is a set of CI checks that keep the web UI consistent. Components use shared tokens from one theme file instead of raw hex colors, pixel sizes, or timings, and CI checks that those values match the design spec and WCAG 2.2 AA contrast rules.

Read [DESIGN.md](../apps/web/DESIGN.md) for visual intent and [the shared theme](../packages/visuals/theme.css) for token values. Pick tokens by role (petrol for primary actions, status color pairs, text roles, shadows), not because two tokens share a number.

## Change a value deliberately

1. **Reuse an existing role first.** Every color token works in light and dark modes; add a dark override under `:root[data-theme="dark"]` whenever the light value would fail in dark mode. Keep layout measurements, chart coordinates, and user content as data; keep shared dimensions, typography, colors, and spacing as tokens.
2. **Edit the shared theme.** Keep the fluid type scale, document title style, 3 px quote border, and sidebar slide behavior intact.
3. **Sync the design record.** Update matching values in [DESIGN.md](../apps/web/DESIGN.md) and `apps/web/.impeccable/design.json`. Add a mapping and drift test when expanding the checked set. Keep design rationale in prose; scripts check value equality, not design quality.
4. **Verify locally and visually.** Run `bun scripts/check-design-record.ts`, `bun scripts/check-design-contract.ts`, and `bun run ci`, then inspect the UI in a browser.

### Exceptions

When a component genuinely cannot use a shared role, record a scoped exception instead of suppressing checks broadly or adding a one-use token:

- Exceptions live in grouped manifests indexed by `scripts/design-contract/exceptions.json`.
- Each entry records `[family, property, value, context, count]`; its group names the file and why no shared token fits.
- Changing an exception count requires re-review. Inline disable comments are rejected (`--no-inline-ignores`).
- Dynamic style groups pin a SHA-256 hash of the reviewed owner file (and any dynamic typography producers). Inspect changes and renew hashes manually—never auto-refresh them in CI.

## Copied registry source

UI components copied via `shadcn add` (assistant-ui elements and shadcn primitives) use upstream Tailwind classes rather than Chopin tokens. [`scripts/design-contract/registry.mjs`](../scripts/design-contract/registry.mjs) verifies them as a recorded third-party set:

- Every copied file must appear in `apps/web/src/components/sources.json` with its registry, item name, upstream revision, and SHA-256 hash. Unlisted files under `apps/web/src/components/` fail CI.
- Editing a copied file directly breaks its hash check. Upgrade by re-running `shadcn add --overwrite` and re-recording.
- To add an extension point (hook, prop, slot, or `data-` attribute—never classes or sizes), apply a recorded `<file>.patch` with a reason per hunk. Reversing the patch must reproduce the exact upstream bytes. See [Patching a copy](assistant-ui.md#patching-a-copy).
- Copied files never receive per-finding exceptions; Chopin's own code keeps every rule intact.
- The generated Tailwind geometry layer (`tailwindcss/theme.css`) checks against the installed Tailwind version automatically.

See [Adding an assistant-ui element](assistant-ui.md) for the full workflow.

## Contrast

Chopin enforces WCAG 2.2 AA contrast in both light and dark themes: at least 4.5:1 for normal text and 3:1 for large text, controls, borders, status dots, and focus rings (disabled controls exempt).

- **Browser check (required in CI):** `bun run design:behavior` runs `e2e/design/contrast.e2e.ts`, testing every design-audit specimen in light and dark modes with real alpha compositing.
- **Fast unit check:** `packages/visuals/src/theme.test.ts` checks dark-theme token pairings without a browser.

Optional screenshot diffs and axe scans (`bun run design:browser`) expect zero contrast issues (see [rendered design checks](../e2e/design/README.md)). Document any unavoidable AA exception in `DESIGN.md` rather than skipping a page.

## What the record check proves

`bun scripts/check-design-record.ts` checks `DESIGN.md` and `apps/web/.impeccable/design.json` against the theme CSS (`@theme static` for light, `:root[data-theme="dark"]` for dark overrides). It resolves CSS `var(--token)` and `{colors.petrol}` aliases and fails on missing fields, unknown aliases, duplicates, cycles, or mismatches:

| Checked category                                              | Theme owner                                                                                              |
| ------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Fifteen named colors and `-dark` variants, plus JSON metadata | Semantic color tokens (`--color-divider` for Chat divider)                                               |
| Five border radii (`rounded`)                                 | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl`, `--radius-full`                              |
| Seven typography roles (size, font stack, line height)        | `--text-*`, `--font-sans`, paired line heights (`--document-line-height` for prose)                      |
| Eight spacing steps                                           | Multiples of `--spacing`                                                                                 |
| Five shadow levels                                            | `--shadow-resting`, `--shadow-resting-strong`, `--shadow-raised`, `--shadow-overlay`, `--shadow-stacked` |
| Seven motion timings and curves                               | Fast/base/linger durations, smooth-out/move curves, sidebar open/close durations                         |

The check also verifies two single-declaration component bindings:

- Chat panel divider: `border-color` on `.workspace-frame .workspace-chat-panel` in `apps/web/src/theme.css`.
- Document prose line height: `line-height` on `.plan .plan-content` in `packages/editor/src/styles.css` (1.6 vs. 1.5 for general UI).

Document heading weights check against `--font-weight-document-heading`. Prose descriptions, color ramps, breakpoints, and timestamps are not value-checked, though aliases inside recipes are resolved. Write values using canonical token spellings because the check does not run browser color-space math.

## Source coverage and dynamic values

The static scanner checks font sizes/shorthands/families, colors (including borders, outlines, `color-mix`), border radii, shadows, and motion durations/curves across CSS and JS/TSX style patterns.

- Literal `0`, `none`, `inherit`, percentages for circles, token-based `calc()`, and `linear` easing for continuous animations are allowed. Spacing is audited without banning layout numbers outright.
- Keep dynamic styles to explicit branches choosing shared tokens, and verify runtime visual states in a browser.
- **Understood:** static locals, conditionals, template strings, object styles/spreads, JSX `style`, direct DOM writes (`setProperty`, `cssText`, `Object.assign`), HTML/SVG attributes, `@apply`, Tailwind arbitrary/variant classes, exported style tables, Lexical themes, and local style helpers.
- **Flagged for review:** mutations, unresolved spreads, complex control flow, imported style builders, Web Animations API calls, third-party CSS-in-JS, runtime HTML strings, and JSX style/class pass-through props. Add a parser test fixture before adopting a new pattern.

CI runs the pinned `impeccable` CLI (`4.1.0`) from `package.json`; no global install is needed.
