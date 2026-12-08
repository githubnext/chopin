# Design contract

This guide explains the design contract checks of Chopin in continuous integration (CI). It tells how to change shared theme values on purpose, and how to record scoped exceptions or copies from third-party registries. It also tells how the contrast and design-record validation work. It is for frontend contributors who edit tokens, styles, or web components. For the visual intent and the rules for interface copy, see [DESIGN.md](../apps/web/DESIGN.md). To add copied components, see [Add an assistant-ui element](assistant-ui.md).

The design contract of Chopin is a set of CI checks that keep the web UI consistent. These rules apply:

- Components use shared tokens from [`packages/visuals/theme.css`](../packages/visuals/theme.css), not raw hex colors, pixel sizes, or timings.
- CI checks that those values match the design specification, and the contrast rules of the Web Content Accessibility Guidelines (WCAG) 2.2 AA.
- Choose tokens by their role (petrol for primary actions, status color pairs, text roles, shadows), not because two tokens have the same number.

## Change a token value deliberately

Before you add or change a visual token, make sure whether an existing semantic role already fits. Then do these steps:

1. **Use an existing role first:** Each color token works in light and dark modes. Add a dark override under `:root[data-theme="dark"]` when the light value would fail in dark mode. Keep layout measurements, chart coordinates, and user content as data. Keep shared dimensions, typography, colors, and spacing as tokens.
2. **Edit the shared theme:** Update [`packages/visuals/theme.css`](../packages/visuals/theme.css). Keep the fluid type scale, the document title style, and the 3 px quote border. Also keep the slide behavior of the sidebar.
3. **Synchronize the design record:** Update the matching values in [DESIGN.md](../apps/web/DESIGN.md) and `apps/web/.impeccable/design.json`. When you make the checked set larger, add a mapping and a drift test. Keep the design rationale in prose. Scripts check that values are equal, not the quality of the design.
4. **Verify locally and visually:** Run the design checks and the full CI gate. Then examine the UI in a browser:

   ```bash
   bun scripts/check-design-record.ts
   bun scripts/check-design-contract.ts
   bun run ci
   ```

   All three commands must exit with `0`, with no new findings.

### Exceptions

When a component really cannot use a shared role, record a scoped exception. Do not suppress checks broadly, and do not add a token for one use. These rules apply:

- Exceptions are in grouped manifests, indexed by `scripts/design-contract/exceptions.json`.
- Each entry records `[family, property, value, context, count]`. Its group names the file, and tells why no shared token fits.
- A change of an exception count needs a new review. Inline disable comments are refused (`--no-inline-ignores`).
- Dynamic style groups pin a SHA-256 hash of the reviewed owner file, and of each dynamic typography producer. Examine changes, and renew the hashes manually. Never refresh them automatically in CI.

## Copied registry source

UI components copied with `shadcn add` (assistant-ui elements and shadcn primitives) use upstream Tailwind classes, not Chopin tokens. [`scripts/design-contract/registry.mjs`](../scripts/design-contract/registry.mjs) verifies them as a recorded third-party set. These rules apply:

- Each copied file must be in `apps/web/src/components/sources.json`, with its registry, item name, upstream revision, and SHA-256 hash. Files under `apps/web/src/components/` that are not listed fail CI.
- A direct edit of a copied file breaks its hash check. To upgrade, run `shadcn add --overwrite` again, and record again.
- An extension point is a hook, prop, slot, or `data-` attribute, never classes or sizes. To add one, apply a recorded `FILE_PATH.patch`, where `FILE_PATH` is the path of the copied file. Give a reason for each hunk. A reverse of the patch must make the exact upstream bytes again. See [Patch a copy](assistant-ui.md#patch-a-copy).
- Copied files never get exceptions for each finding. The own code of Chopin keeps each rule.
- The generated Tailwind geometry layer is `apps/web/src/components/geometry.css`, made from `tailwindcss/theme.css`. The registry check verifies the recorded hash of the generated file. It also compares its recorded Tailwind version with the installed version. CI does not make it again from `theme.css`.

For the full copy and patch workflow, see [Add an assistant-ui element](assistant-ui.md).

## Contrast

Chopin enforces the WCAG 2.2 AA contrast in both light and dark themes. These are the minimums:

- 4.5:1 for normal text.
- 3:1 for large text, controls, borders, status dots, and focus rings. Disabled controls are exempt.

Two automatic suites verify these thresholds:

- **Browser check (required in CI):** `bun run design:behavior` runs `e2e/design/contrast.e2e.ts`. It tests each design-audit specimen in light and dark modes, with real alpha compositing.
- **Fast unit check:** `packages/visuals/src/theme.test.ts` checks the pairs of dark-theme tokens without a browser.

Optional screenshot diffs and axe scans (`bun run design:browser`) expect zero contrast issues (see [Rendered design checks](../e2e/design/README.md)). Document each AA exception that you cannot prevent in `DESIGN.md`. Do not skip a page.

## What the record check proves

`bun scripts/check-design-record.ts` checks `DESIGN.md` and `apps/web/.impeccable/design.json` against the theme CSS: `@theme static` for light, and `:root[data-theme="dark"]` for dark overrides. These rules apply:

- It resolves CSS `var(--token)` and `{colors.petrol}` aliases.
- It fails on missing fields, unknown aliases, duplicates, cycles, or values that do not match.

The following table lists each checked category:

| Checked category                                             | Theme owner                                                                                                                                     |
| ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| Fifteen named colors and `-dark` variants, and JSON metadata | Semantic color tokens (`--color-divider` for the Chat divider)                                                                                  |
| Five border radii (`rounded`)                                | `--radius-sm`, `--radius-md`, `--radius-lg`, `--radius-xl`, `--radius-full`                                                                     |
| Seven typography roles (size, font stack, line height)       | `--text-*`, `--font-document-heading` (heading roles) and `--font-sans` (other roles), paired line heights (`--document-line-height` for prose) |
| Eight spacing steps                                          | Multiples of `--spacing`                                                                                                                        |
| Five shadow levels                                           | `--shadow-resting`, `--shadow-resting-strong`, `--shadow-raised`, `--shadow-overlay`, `--shadow-stacked`                                        |
| Seven motion timings and curves                              | Fast, base, and linger durations; smooth-out and move curves; open and close durations of the sidebar                                           |

The check also verifies two component bindings, each with one declaration:

- Chat panel divider: `border-color` on `.workspace-frame .workspace-chat-panel` in `apps/web/src/theme.css`.
- Document prose line height: `line-height` on `.plan .plan-content` in `packages/editor/src/styles.css` (`1.6`, compared with `1.5` for the general UI).

These rules also apply:

- Document heading weights are checked against `--font-weight-document-heading`.
- Prose descriptions, color ramps, breakpoints, and timestamps are not checked for values. Aliases in recipes are still resolved.
- The check does not do browser color-space math. As a result, write values with the canonical spellings of tokens.

## Source coverage and dynamic values

The static scanner checks values across CSS, and across JS/TSX style patterns. It checks these values:

- Font sizes, shorthands, and families.
- Colors, including borders, outlines, and `color-mix`.
- Border radii and shadows.
- Motion durations and curves.

These rules apply:

- These values are allowed: literal `0`, `none`, and `inherit`, percentages for circles, `calc()` based on tokens, and `linear` easing for continuous animations. The scanner audits spacing, but does not ban layout numbers.
- Keep dynamic styles to explicit branches that choose shared tokens. Verify runtime visual states in a browser.
- **Understood:** Static locals, conditionals, template strings, object styles and spreads, and JSX `style`. Also direct DOM writes (`setProperty`, `cssText`, `Object.assign`), HTML and SVG attributes, `@apply`, and Tailwind arbitrary and variant classes. Also exported style tables, Lexical themes, and local style helpers.
- **Flagged for review:** Mutations, spreads that are not resolved, complex control flow, and imported style builders. Also Web Animations API calls, third-party CSS-in-JS, runtime HTML strings, and JSX style or class props that a component gives to its children. Before you adopt a new pattern, add a parser test fixture.

CI runs the pinned `impeccable` CLI (`4.1.0`) from `package.json`. No global installation is necessary.
