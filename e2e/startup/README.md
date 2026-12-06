# Development startup checks

This Playwright suite verifies Chopin's development-mode startup, code splitting, and route-loading behavior for frontend contributors. These checks intercept HTTP API responses directly and require no database or GitHub credentials.

## Before you begin

You need the following:

- Playwright Chromium installed locally (`bun run e2e:browsers`), and on Linux its system libraries (`bun node_modules/@playwright/test/cli.js install-deps chromium`, which asks for `sudo`).
- Port `5431` free on `127.0.0.1` (override with `STARTUP_PORT`).

## Run the startup checks

From the repository root, run the startup Playwright suite (it starts its own Vite server automatically):

```bash
bun node_modules/@playwright/test/cli.js test --config e2e/startup/playwright.config.ts
```

## What the suite verifies

The suite checks these behaviors:

- Delayed or failed developer-feedback loading preserves interactive sign-in state.
- Navigating without an open document loads no collaborative editor modules.
- Document code loads ahead of delayed metadata and can't reopen a route after navigating back.

CI runs this suite in the browser design job; the production `bun run e2e` suite excludes these development-only tests.
