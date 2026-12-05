# Design contract

This guide explains Chopin's continuous integration (CI) design contract checks, how to change shared theme values deliberately, how to record scoped exceptions or third-party registry copies, and how contrast and design-record validation work. It is for frontend contributors editing tokens, styles, or web components. For visual intent and interface copy rules, see [DESIGN.md](../apps/web/DESIGN.md); for adding copied components, see [Add an assistant-ui element](assistant-ui.md).

Chopin's design contract is a set of CI checks that keep the web UI consistent. Components use shared tokens from [`packages/visuals/theme.css`](../packages/visuals/theme.css) instead of raw hex colors, pixel sizes, or timings, and CI checks that those values match the design specification and Web Content Accessibility Guidelines (WCAG) 2.2 AA contrast rules. Pick tokens by role (petrol for primary actions, status color pairs, text roles, shadows), not because two tokens share a number.

## Change a token value deliberately

Before adding or modifying a visual token, confirm whether an existing semantic role already fits, then follow these steps:

1. **Reuse an existing role first:** Every color token works in light and dark modes; add a dark override under `:root[data-theme="dark"]` whenever the light value would fail in dark mode. Keep layout measurements, chart coordinates, and user content as data; keep shared dimensions, typography, colors, and spacing as tokens.
2. **Edit the shared theme:** Update [`packages/visuals/theme.css`](../packages/visuals/theme.css) while keeping the fluid type scale, document title style, 3 px quote border, and sidebar slide behavior intact.
3. **Sync the design record:** Update matching values in [DESIGN.md](../apps/web/DESIGN.md) and `apps/web/.impeccable/design.json`. Add a mapping and drift test when expanding the checked set. Keep design rationale in prose; scripts check value equality, not design quality.
4. **Verify locally and visually:** Run the design checks and full CI gate, then inspect the UI in a browser:

   ```bash
   bun scripts/check-design-record.ts
   bun scripts/check-design-contract.ts
   bun run ci
   ```

   All three commands must exit `0` with no new findings.

### Exceptions

When a component genuinely can't use a shared role, record a scoped exception instead of suppressing checks broadly or adding a one-use token:

- Exceptions live in grouped manifests indexed by `scripts/design-contract/exceptions.json`.
- Each entry records `[family, property, value, context, count]`; its group names the file and why no shared token fits.
- Changing an exception count requires re-review. Inline disable comments are rejected (`--no-inline-ignores`).
- Dynamic style groups pin a SHA-256 hash of the reviewed owner file and any dynamic typography producers. Inspect changes and renew hashes manually—never auto-refresh them in CI.

## Copied registry source

UI components copied with `shadcn add` (assistant-ui elements and shadcn primitives) use upstream Tailwind classes rather than Chopin tokens. [`scripts/design-contract/registry.mjs`](../scripts/design-contract/registry.mjs) verifies them as a recorded third-party set:

- Every copied file must appear in `apps/web/src/components/sources.json` with its registry, item name, upstream revision, and SHA-256 hash. Unlisted files under `apps/web/src/components/` fail CI.
- Editing a copied file directly breaks its hash check. Upgrade by re-running `shadcn add --overwrite` and re-recording.
- To add an extension point (hook, prop, slot, or `data-` attribute—never classes or sizes), apply a recorded `FILE_PATH.patch` (where `FILE_PATH` is the copied file path) with a reason per hunk. Reversing the patch must reproduce the exact upstream bytes. See [Patch a copy](assistant-ui.md#patch-a-copy).
- Copied files never receive per-finding exceptions; Chopin's own code keeps every rule intact.
- The generated Tailwind geometry layer (`tailwindcss/theme.css`) checks against the installed Tailwind version automatically.

For the full copy and patch workflow, see [Add an assistant-ui element](assistant-ui.md).

## Contrast

Chopin enforces WCAG 2.2 AA contrast in both light and dark themes: at least 4.5:1 for normal text and 3:1 for large text, controls, borders, status dots, and focus rings (disabled controls exempt). Two automated suites verify these thresholds:

- **Browser check (required in CI):** `bun run design:behavior` runs `e2e/design/contrast.e2e.ts`, testing every design-audit specimen in light and dark modes with real alpha compositing.
- **Fast unit check:** `packages/visuals/src/theme.test.ts` checks dark-theme token pairings without a browser.

Optional screenshot diffs and axe scans (`bun run design:browser`) expect zero contrast issues (see [Rendered design checks](../e2e/design/README.md)). Document any unavoidable AA exception in `DESIGN.md` rather than skipping a page.

## What the record check proves

`bun scripts/check-design-record.ts` checks `DESIGN.md` and `apps/web/.impeccable/design.json` against the theme CSS (`@theme static` for light and `:root[data-theme="dark"]` for dark overrides). It resolves CSS `var(--token)` and `{colors.petrol}` aliases and fails on missing fields, unknown aliases, duplicates, cycles, or mismatches. The following table lists every checked category:

| Checked category                                              | Theme owner                                                                                                                                     |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Fifteen named colors and `-dark` variants, plus JSON metadata | Semantic color tokens (`--color-divider` for Chat divider)                                                                                      |
| Five border radii (`rounded`)                                 | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl`, `--radius-full`                                                                     |
| Seven typography roles (size, font stack, line height)        | `--text-*`, `--font-document-heading` (heading roles) and `--font-sans` (other roles), paired line heights (`--document-line-height` for prose) |
| Eight spacing steps                                           | Multiples of `--spacing`                                                                                                                        |
| Five shadow levels                                            | `--shadow-resting`, `--shadow-resting-strong`, `--shadow-raised`, `--shadow-overlay`, `--shadow-stacked`                                        |
| Seven motion timings and curves                               | Fast, base, and linger durations; smooth-out and move curves; sidebar open and close durations                                                  |

The check also verifies two single-declaration component bindings:

- Chat panel divider: `border-color` on `.workspace-frame .workspace-chat-panel` in `apps/web/src/theme.css`.
- Document prose line height: `line-height` on `.plan .plan-content` in `packages/editor/src/styles.css` (`1.6` compared with `1.5` for general UI).

Document heading weights check against `--font-weight-document-heading`. Prose descriptions, color ramps, breakpoints, and timestamps aren't value-checked, though aliases inside recipes are resolved. Write values using canonical token spellings because the check doesn't run browser color-space math.

## Source coverage and dynamic values

The static scanner checks font sizes, shorthands, and families, colors (including borders, outlines, and `color-mix`), border radii, shadows, and motion durations and curves across CSS and JS/TSX style patterns:

- Literal `0`, `none`, `inherit`, percentages for circles, token-based `calc()`, and `linear` easing for continuous animations are allowed. Spacing is audited without banning layout numbers outright.
- Keep dynamic styles to explicit branches choosing shared tokens, and verify runtime visual states in a browser.
- **Understood:** Static locals, conditionals, template strings, object styles and spreads, JSX `style`, direct DOM writes (`setProperty`, `cssText`, `Object.assign`), HTML and SVG attributes, `@apply`, Tailwind arbitrary and variant classes, exported style tables, Lexical themes, and local style helpers.
- **Flagged for review:** Mutations, unresolved spreads, complex control flow, imported style builders, Web Animations API calls, third-party CSS-in-JS, runtime HTML strings, and JSX style or class pass-through props. Add a parser test fixture before adopting a new pattern.

CI runs the pinned `impeccable` CLI (`4.1.0`) from `package.json`; no global install is required.
