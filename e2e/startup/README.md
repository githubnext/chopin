# Development startup checks

Playwright tests for Chopin's development-mode startup, code splitting, and route-loading behavior. These checks intercept HTTP API responses directly and require no database or GitHub credentials.

```bash
bun node_modules/@playwright/test/cli.js test --config e2e/startup/playwright.config.ts
```

Install Chromium once first (`bun run e2e:browsers`). The suite starts its own Vite server on port 5431 (override with `STARTUP_PORT`).

## What it checks

- Delayed or failed developer-feedback loading preserves interactive sign-in state.
- Navigating without an open document loads no collaborative editor modules.
- Document code loads ahead of delayed metadata and cannot reopen a route after Back.

CI runs this suite in the browser design job; the production `bun run e2e` suite excludes these dev-only tests.
