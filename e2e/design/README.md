# Rendered design checks

This guide explains how Chopin tests its rendered web UI on the development `/design-audit` route with Playwright and Chromium, including required behavioral checks, optional visual baselines, and Web Content Accessibility Guidelines (WCAG) 2.2 AA contrast scans. It is for frontend contributors verifying visual changes or updating screenshot baselines. For token definitions and CI static checks, see [Design contract](../../docs/design-contract.md) and [DESIGN.md](../../apps/web/DESIGN.md).

This suite requires no database, GitHub sign-in, API key, or paid model calls. The `/design-audit` route is served from a production build of the development pages rather than the Vite dev server: `bun run --cwd apps/web build:design-audit` builds with `VITE_DESIGN_AUDIT=on` into `e2e/.scratch/design-audit-client`, and `vite preview` serves that build so each fresh browser loads bundled files instead of hundreds of unbundled modules. Playwright builds and starts it automatically; set `DESIGN_AUDIT_CLIENT_BUILT=1` to reuse an existing build as CI does. Production builds built without `VITE_DESIGN_AUDIT=on` omit the development pages.

## Required and optional checks

Chopin splits design verification across three commands:

- **Required in CI (`bun run design:behavior`):** Runs the 16 behavioral and contrast specs listed in [`behavior.config.ts`](behavior.config.ts) across desktop (`1440 × 1000`, `wide`) and mobile (`390 × 844`, `narrow`) viewports. They verify keyboard navigation, focus, form errors, reduced motion, text reflow, scrolling, Build view status cards at all widths, the machine light following the server's phase without moving anything, WCAG 2.2 AA contrast, and copied assistant-ui element geometry (see [Add an assistant-ui element](../../docs/assistant-ui.md)), with no screenshot diffs or axe scans.
- **Optional visual review (`bun run design:browser`):** Builds and runs a disposable Linux `amd64` container (Bun `1.4.5` with digest-pinned Playwright `1.62.1-noble`) for deterministic screenshot diffs and axe accessibility scans. Requires Docker.
- **Local visual run (`bun run design:test`):** Runs visual checks against your host Chromium and the audit build served on port `5422` (`DESIGN_PORT` overrides it). Host screenshots aren't canonical baselines; always use `bun run design:browser` to compare or update baselines.

Static token and design-record checks remain required through `bun run ci`.

## Coverage

[`coverage.ts`](coverage.ts) is the explicit screenshot manifest. `10` specimen plates (`14` specimen entries, with the button plate split into five short rows) are captured in light and dark themes at `1440 × 1000` (`wide`) and `390 × 844` (`narrow`), with `typography` split into header and stack on `narrow`, plus four interactive states (open menu, disabled dialog, error dialog, and open Select) at both widths: 66 baseline screenshots (32 `wide` and 34 `narrow`).

The visual and behavioral suites enforce these checks:

- Capture bounds fail if content clips.
- Each captured state runs an axe scan after rendering and attaches the full JSON report, including incomplete and manual-review results. Every accessibility scan must report zero violations.
- Keyboard assertions cover arrow navigation, `Escape`, initial focus, modal `Tab` wrapping, Select selection, and focus restoration.
- Responsive checks cover 200% root text size, an intentionally scrollable table, and keyboard access to code previews.
- Reduced-motion checks verify that menu and modal animations settle immediately.

The static editor, callouts, code previews, Transcript, Select, document action menu, and modal shell are production components, and controls use production classes. The composer and table toolbar or selection examples are illustrative markup rather than coverage of production editing behavior. This suite doesn't replace authenticated system end-to-end (E2E) tests, screen-reader testing, manual contrast review, or usability testing.

## Review baselines

Update screenshot baselines only when a visual change is intentional and matches [`apps/web/DESIGN.md`](../../apps/web/DESIGN.md).

### Before you begin

Make sure Docker is installed and running locally, and confirm your visual or token changes match `apps/web/DESIGN.md` and `packages/visuals/theme.css`.

### Inspect and update snapshots

1. Run the containerized visual suite:

   ```bash
   bun run design:browser
   ```

2. Open `e2e/playwright-report/design/index.html` to inspect expected, actual, and diff images alongside axe attachments.
3. Confirm each diff is intentional against `apps/web/DESIGN.md` and the shared theme; fix defects before updating baselines.
4. Update only the intentional snapshots (optionally scoped with `--grep` and `--project`):

   ```bash
   bun run design:browser --update-snapshots
   ```

5. Visually inspect every changed PNG in `e2e/design/snapshots/` at both widths, and commit only explained images. Never update images solely to turn CI green.
6. Re-run `bun run design:browser` without update flags and confirm all checks pass repeatably.

Screenshots wait for locally served Inter, use a fixed locale (`en-GB`), timezone (`UTC`), and fixture content, and replace external avatars with a deterministic image. Animation is disabled only for capture; reduced-motion behavior is asserted separately. There are no screenshot masks or allowed pixel-count differences (`maxDiffPixels: 0`); the `0.1` color threshold absorbs minute per-pixel raster noise while the container keeps rendering deterministic.

Behavior failures in the required E2E job publish the HTML report, diagnostic screenshots, and traces through the 7-day `playwright-report` artifact. Optional visual runs write expected, actual, and diff PNGs plus axe JSON locally to `e2e/test-results/design` and `e2e/playwright-report/design`. After the system suite builds the client, `scripts/check-design-production.ts` verifies that the `/design-audit` route stays excluded from production JS and CSS output.

## Contrast

Chopin enforces WCAG 2.2 AA contrast in both light and dark themes (see the Contrast Rule in `apps/web/DESIGN.md`). [`contrast.e2e.ts`](contrast.e2e.ts) (run by `bun run design:behavior`) walks every visible text node, icon, control edge, status dot, and keyboard focus ring through shadow roots and ancestor opacity, failing any non-disabled pair under 4.5:1 for normal text or 3:1 for large text and UI elements. Visual-suite axe scans also expect zero contrast findings.
