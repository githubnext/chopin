# Rendered design checks

This suite tests Chopin's rendered web UI on the development `/design-audit` route using Playwright and Chromium—with no database, GitHub login, API key, or paid model calls.

The route is served from a production build of the development pages, not by the Vite dev server: `bun run --cwd apps/web build:design-audit` builds them with `VITE_DESIGN_AUDIT=on` into `e2e/.scratch/design-audit-client`, and `vite preview` serves that build. Each test's fresh browser then loads about a hundred bundled files instead of compiling some nine hundred modules one by one. Playwright builds and starts it before the tests; set `DESIGN_AUDIT_CLIENT_BUILT=1` to serve a build already there, as CI does after building or restoring it. A build without the flag, as every production build is, leaves the development pages out.

## Required vs. optional checks

- **Required in CI (`bun run design:behavior`):** Runs the 15 behavioral and contrast specs listed in [`behavior.config.ts`](behavior.config.ts) across desktop (1440 × 1000) and mobile (390 × 844) widths. They check keyboard navigation, focus, form errors, reduced motion, text reflow, scrolling, that the Build view's status card holds its task segments at any width, WCAG 2.2 AA contrast, and copied assistant-ui element geometry (see [Adding an assistant-ui element](../../docs/assistant-ui.md)), with no screenshot diffs or axe scans.
- **Optional visual review (`bun run design:browser`):** Builds and runs a disposable Linux amd64 container (Bun 1.4.5 + digest-pinned Playwright 1.62.1 Noble) for deterministic screenshot diffs and axe accessibility scans. Requires Docker.
- **Local visual run (`bun run design:test`):** Runs visual checks against your host Chromium and the audit build served on port 5422 (`DESIGN_PORT` overrides it). Host screenshots are **not** canonical baselines; always use `bun run design:browser` to compare or update baselines.

Static token and design-record checks remain required via `bun run ci`.

## Coverage

[`coverage.ts`](coverage.ts) is the explicit manifest. Eight specimen plates (with the button plate split into five short rows) are
captured at 1440 × 1000 and 390 × 844, plus the open menu, disabled/error modal, and
open Select: 33 small screenshots. Capture bounds fail if content would be clipped. Tests scan each captured state with axe after it
is rendered, and attach the full JSON report including incomplete/manual-review
results. Keyboard assertions cover arrow navigation, Escape, initial focus, modal
Tab wrapping, Select selection and focus restoration. Responsive checks cover
200% root text size, an intentionally scrollable table, and keyboard access to code previews. Reduced-motion tests
check that menu/modal animations have settled.

The static editor, callouts, code previews, Transcript, Select, document action
menu and modal shell are production components. Controls use production classes.
The composer and table toolbar/selection examples are illustrative markup, not
coverage of production editing behavior. This suite does not replace authenticated
system E2E, screen-reader testing, manual contrast review, or usability testing.

## Reviewing baselines

1. Run `bun run design:browser`. Open `e2e/playwright-report/design/index.html`
   to inspect expected, actual and diff images plus axe attachments.
2. Establish why the change is intentional against `apps/web/DESIGN.md` and the
   shared theme. Fix defects before updating references.
3. Run `bun run design:browser --update-snapshots`, optionally with `--grep` and
   `--project` to constrain the change.
4. Visually inspect **every** changed PNG in `snapshots`, at both widths. Commit
   only explained images. Never update images merely
   because CI is red.
5. Run `bun run design:browser` again without update flags to verify repeatability.

Screenshots wait for locally served Inter, use a fixed locale/timezone and fixture
content, and replace external avatars with a deterministic image. Animation is
disabled only for capture; reduced-motion behavior is separately asserted. There
are no screenshot masks or allowed pixel-count differences. The 0.1 color threshold
handles minute per-pixel raster noise; the exact container keeps rendering stable.

Behaviour failures in the required e2e job publish the HTML report, diagnostic
screenshots and traces through its existing seven-day `playwright-report` artifact.
Optional visual runs write their expected/actual/diff PNGs and axe JSON locally to
`e2e/test-results/design` and `e2e/playwright-report/design`.
The route's development guard is also checked against production JS/CSS output by
`scripts/check-design-production.ts` after the system suite builds the client.

The optional visual suite runs 38 interface checks across the two viewport sizes. Each accessibility scan must find nothing.

## Contrast

Chopin enforces WCAG 2.2 AA contrast everywhere in both light and dark themes (see the Contrast Rule in `apps/web/DESIGN.md`). [`contrast.e2e.ts`](contrast.e2e.ts) (run by `bun run design:behavior`) walks every visible text node, icon, control edge, status dot, and keyboard focus ring through shadow roots and ancestor opacity, failing any non-disabled pair below 4.5:1 for normal text or 3:1 for large text and UI elements. Visual-suite axe scans also expect zero contrast findings.
