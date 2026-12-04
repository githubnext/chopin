# Test GitHub Next PR previews with Playwright

This maintainer runbook lets a coding agent verify authenticated GitHub Next PR previews in Chrome without putting passwords in the repository or exposing them to the model.

GitHub Next runs Coolify to build a preview URL for each trusted pull request and post a bot comment when ready. This workflow is for maintainers testing previews, not for self-hosting Chopin.

## Security boundary

Signed-in previews receive a real GitHub App user token. Authenticate only against reviewed, trusted PRs from the main repository—never forks or unreviewed commits.

### Disposable test account

The real boundary is the test account's GitHub scope, not the repository picked in Chopin's UI. Use a dedicated low-privilege test account with:

- A unique password and zero access to real repositories or organizations.
- Write access to one disposable sandbox repository only.
- No personal tokens, SSH keys, Apps, billing access, or org roles.
- A preview GitHub App installation scoped strictly to that single sandbox repository.

Never put a TOTP seed, passkey, recovery code, email password, or session cookie in the Playwright secrets file; complete 2FA prompts interactively.

### Two isolated agent sessions

Keep untrusted preview pages separate from privileged repository tools:

1. **Provenance coordinator:** Has `git`, `gh` (read-only on `githubnext/chopin`), `jq`, and repo read access, with no browser tools and no login secrets. Verifies the PR, exact head commit, Coolify bot comment timestamp, and preview URL.
2. **Browser worker:** Receives only the validated preview URL, expected commit markers, and test scope. Has only restricted Playwright browser tools (backed by the secrets file) and zero access to shells, files, `gh`, HTTP fetch, Chopin MCP, or code editing. Returns only pass/fail results, status codes, and screenshot paths.

Do not attach the secrets file if your harness cannot lock down the browser worker's tools.

## Preview deployment prerequisites

Configure Coolify's **Preview deployments** environment with a dedicated preview GitHub App (installed only on the sandbox repo) and a preview-only `SESSION_ENCRYPTION_KEY`:

```dotenv
APP_ORIGIN=https://${SERVICE_FQDN_APP}
GITHUB_APP_SLUG=<preview-app-slug>
GITHUB_APP_CLIENT_ID=<preview-app-client-id>
GITHUB_APP_CLIENT_SECRET=<preview-app-client-secret>
GITHUB_ALLOWED_USERS=<test-account-login>
SESSION_ENCRYPTION_KEY=<preview-only-64-hex-character-key>
```

- Set `GITHUB_ALLOWED_USERS` as a runtime variable (checked before org/team lists) and confirm the startup log prints `auth: github (restricted: 1 users, ...)`.
- Coolify builds from the PR branch but expands `compose.yaml` from the production branch; keep preview-overridable entries in `compose.yaml` as direct `${NAME}` references (not `${NAME:-default}`).

## Configure Playwright MCP

This repository pins `@playwright/mcp@0.0.78` for consistent secret substitution and tool names.

1. **Verify operator tools:** `git --version`, `gh auth status`, `jq --version`.
2. **Install Chrome once:**

   ```bash
   bunx @playwright/mcp@0.0.78 install-browser chrome
   ```

3. **Create the external secrets file** outside every Git repo (mode `0600`), for example `~/.config/chopin/preview-playwright.env`:

   ```dotenv
   CHOPIN_PREVIEW_GITHUB_USERNAME="test-account-login"
   CHOPIN_PREVIEW_GITHUB_PASSWORD="unique-test-account-password"
   CHOPIN_PREVIEW_GITHUB_APP_NAME="expected-preview-app-name"
   CHOPIN_PREVIEW_REPOSITORY="owner/sandbox-repository"
   ```

   ```bash
   chmod 600 ~/.config/chopin/preview-playwright.env
   ```

4. **Bootstrap first-time login visibly:** On headless Linux, run one headed session against the persistent profile (or Chrome extension mode on a clean profile) to complete any GitHub device check or 2FA. Later runs reuse the saved GitHub session (`HttpOnly` Chopin sessions refresh per preview hostname/redeploy). Never pass `--isolated`; give concurrent harnesses separate `--user-data-dir` folders outside the repo.
5. **Register the MCP server:**

   ```json
   {
   	"mcpServers": {
   		"playwright": {
   			"command": "bunx",
   			"args": ["@playwright/mcp@0.0.78", "--browser", "chrome"],
   			"env": {
   				"PLAYWRIGHT_MCP_SECRETS_FILE": "/absolute/path/to/preview-playwright.env"
   			}
   		}
   	}
   }
   ```

### Restrict browser worker tools

Start the browser worker from deny-all permissions (zero shell, file, `gh`, fetch, code execution, subagent, or Chopin MCP tools) and block these Playwright tools (check for harness prefixes like `playwright_`):

```text
browser_drop
browser_evaluate
browser_file_upload
browser_network_request
browser_run_code_unsafe
```

Also block `browser_snapshot`, `browser_console_messages`, and `browser_network_requests` unless your harness blocks their `filename` parameter, which can write inside the workspace in `0.0.78`. Use `browser_find` and action summaries instead.

Allow screenshots only when requested, saved outside the checkout, and never on GitHub sign-in pages. Inspect every screenshot before citing it (for local tests checking painted visibility over `opacity: 0`, use `element.checkVisibility({ checkOpacity: true })`).

### Operating skill and harness notes

Workflow checks live in `.agents/skills/testing-pr-previews/SKILL.md`. For Claude Code, symlink it rather than copying:

```bash
mkdir -p "$HOME/.claude/skills"
ln -s "$PWD/.agents/skills/testing-pr-previews" "$HOME/.claude/skills/testing-pr-previews"
```

The checked-in `opencode.json` provides a complete OpenCode V2 setup: sets `codemode: false` on Playwright, defines the deny-all `preview-browser` agent, and reads `CHOPIN_PREVIEW_SECRETS_FILE` from the OpenCode server's launch environment (reload with `opencode reload` after edits).

## Run a smoke test

1. Confirm the test account and preview App expose only the single sandbox repository and the PR commit is reviewed.
2. Run the provenance coordinator to gather the validated preview URL, exact head commit, Coolify bot timestamp, and scope.
3. Delegate to the restricted `preview-browser` worker with only that metadata.
4. When filling the password field, verify Playwright emits `process.env["CHOPIN_PREVIEW_GITHUB_PASSWORD"]` (never a raw key name as a literal string—stop without submitting if it does).
5. Confirm the report lists the redacted username, single sandbox repo, every check, and any failures.

## Troubleshooting

- **Browser worker sees no Playwright tools:** Set `codemode: false` on Playwright MCP, reload config, and wait for initialization.
- **Browser worker has non-browser tools:** Ensure permissions start with deny-all and allowlist only `testing-pr-previews` and safe Playwright tools.
- **Callback reports organization membership unavailable:** `GITHUB_ALLOWED_USERS` did not reach the preview container (`0 users` in startup log). Check Coolify runtime env and production `compose.yaml` `${GITHUB_ALLOWED_USERS}` wiring.
- **Preview asks to sign in again after redeploy:** Sessions persist only while database, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, and App client ID stay unchanged.
- **More than one repository appears:** Stop immediately and restrict the test account/App back to the single sandbox repository.
- **Browser profile is locked:** Close the other browser process or use a separate `--user-data-dir`.
- **Coolify comment is older than latest push:** Wait for the new deploy comment before signing in.

## References

- [Playwright MCP](https://github.com/microsoft/playwright-mcp)
- [Authentication](authentication.md)
- [Remote development](exe-dev.md)
- [Claude Code MCP](https://docs.anthropic.com/en/docs/claude-code/mcp) · [Codex CLI MCP](https://developers.openai.com/codex/mcp/) · [GitHub Copilot CLI MCP](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers) · [OpenCode MCP](https://opencode.ai/v2/docs/mcp-servers)
