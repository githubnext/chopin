# Test GitHub Next PR previews with Playwright

This runbook shows maintainers how to let a coding agent verify authenticated GitHub Next pull request (PR) previews in Chrome without storing passwords in the repository or exposing them to the model. It is for maintainers testing Coolify PR previews, not for self-hosting Chopin (see [Self-hosting](self-hosting.md)).

GitHub Next uses Coolify to build a preview URL for each trusted pull request and post a bot comment when the deployment is ready.

## Security boundary

Signed-in previews receive a real GitHub App user token. Authenticate only against reviewed, trusted PRs from the main repository—never forks or unreviewed commits.

### Disposable test account

The security boundary is the test account's GitHub scope, not the repository selected in Chopin's UI. Use a dedicated low-privilege test account with these limits:

- A unique password and zero access to real repositories or organizations.
- Write access to one disposable sandbox repository only.
- No personal access tokens, SSH keys, GitHub Apps, billing access, or organization roles.
- A preview GitHub App installation scoped strictly to that single sandbox repository.

Never store a time-based one-time password (TOTP) seed, passkey, recovery code, email password, or session cookie in the Playwright secrets file; complete two-factor authentication (2FA) prompts interactively.

### Two isolated agent sessions

Keep untrusted preview pages separate from privileged repository tools by splitting work across two sessions:

- **Provenance coordinator:** Has `git`, read-only `gh` on `githubnext/chopin`, `jq`, and repository read access, with no browser tools and no login secrets. Checks the PR metadata, preview URL, and Coolify ready comment, while the operator confirms the deployed commit matches the reviewed head.
- **Browser worker:** Receives only the validated preview URL, expected commit markers, and test scope. Has only restricted Playwright browser tools backed by the secrets file and zero access to shells, files, `gh`, HTTP fetch, Chopin Model Context Protocol (MCP) tools, or code editing. Returns only pass or fail results, status codes, and screenshot paths.

Don't attach the secrets file if your harness can't lock down the browser worker's tools.

## Before you begin

Complete the following prerequisites:

- Confirm `git`, `gh` (authenticated), and `jq` are installed:

  ```bash
  git --version
  gh auth status
  jq --version
  ```

- Configure Coolify's **Preview deployments** environment with a dedicated preview GitHub App (installed only on the sandbox repository) and a preview-only `SESSION_ENCRYPTION_KEY`:

  ```dotenv
  APP_ORIGIN=https://${SERVICE_FQDN_APP}
  GITHUB_APP_SLUG=PREVIEW_APP_SLUG
  GITHUB_APP_CLIENT_ID=PREVIEW_APP_CLIENT_ID
  GITHUB_APP_CLIENT_SECRET=PREVIEW_APP_CLIENT_SECRET
  GITHUB_ALLOWED_USERS=TEST_ACCOUNT_LOGIN
  SESSION_ENCRYPTION_KEY=PREVIEW_SESSION_KEY_HEX
  ```

  Replace the following:
  - `PREVIEW_APP_SLUG`, `PREVIEW_APP_CLIENT_ID`, and `PREVIEW_APP_CLIENT_SECRET`: your preview GitHub App credentials.
  - `TEST_ACCOUNT_LOGIN`: the disposable test account's GitHub login.
  - `PREVIEW_SESSION_KEY_HEX`: a preview-only 64-character hex key (`openssl rand -hex 32`).

Set `GITHUB_ALLOWED_USERS` as a runtime variable (checked before organization and team lists) and confirm the startup log prints `auth: github (restricted: 1 users, ...)`. Because Coolify builds from the PR branch but expands `compose.yaml` from the production branch, keep preview-overridable entries in `compose.yaml` as bare `${NAME}` references (not `${NAME:-default}`).

## Configure Playwright MCP

This repository pins `@playwright/mcp@0.0.78` for consistent secret substitution and tool names.

1. Install Chrome once:

   ```bash
   bunx @playwright/mcp@0.0.78 install-browser chrome
   ```

2. Create the external secrets file outside every Git repository (for example, `~/.config/chopin/preview-playwright.env`):

   ```dotenv
   CHOPIN_PREVIEW_GITHUB_USERNAME="TEST_ACCOUNT_LOGIN"
   CHOPIN_PREVIEW_GITHUB_PASSWORD="TEST_ACCOUNT_PASSWORD"
   CHOPIN_PREVIEW_GITHUB_APP_NAME="PREVIEW_APP_NAME"
   CHOPIN_PREVIEW_REPOSITORY="OWNER/SANDBOX_REPO"
   ```

   Replace `TEST_ACCOUNT_LOGIN`, `TEST_ACCOUNT_PASSWORD`, `PREVIEW_APP_NAME`, and `OWNER/SANDBOX_REPO` with your test account and preview App values.
3. Restrict permissions on the secrets file to mode `0600`:

   ```bash
   chmod 600 ~/.config/chopin/preview-playwright.env
   ```

4. Complete first-time GitHub sign-in visibly against the persistent browser profile (on headless Linux, run one headed session or Chrome extension mode) to finish any GitHub device check or 2FA prompt.
5. Register the Playwright MCP server in your client configuration:

   ```json
   {
   	"mcpServers": {
   		"playwright": {
   			"command": "bunx",
   			"args": ["@playwright/mcp@0.0.78", "--browser", "chrome"],
   			"env": {
   				"PLAYWRIGHT_MCP_SECRETS_FILE": "SECRETS_FILE_PATH"
   			}
   		}
   	}
   }
   ```

   Replace `SECRETS_FILE_PATH` with the absolute path to your `preview-playwright.env` file.

Later runs can reuse the saved GitHub session. Chopin sessions apply to one preview origin; sign in again if a redeploy loses access to its existing sessions. Never pass `--isolated`; give concurrent harnesses separate `--user-data-dir` folders outside the repository.

### Restrict browser worker tools

Start the browser worker from deny-all permissions (no shell, file, `gh`, fetch, code execution, subagent, or Chopin MCP tools) and block these Playwright tools (including harness prefixes such as `playwright_`):

```text
browser_drop
browser_evaluate
browser_file_upload
browser_network_request
browser_run_code_unsafe
```

Also block `browser_snapshot`, `browser_console_messages`, and `browser_network_requests` unless your harness blocks their `filename` parameter, which can write inside the workspace in `0.0.78`. Use `browser_find` and action summaries instead.

Allow screenshots only when requested, save them outside the checkout, and never take screenshots on GitHub sign-in pages. Inspect every screenshot before citing it. For local tests checking painted visibility over `opacity: 0`, use `element.checkVisibility({ checkOpacity: true })`.

### Operating skill and harness notes

Workflow checks live in `.agents/skills/testing-pr-previews/SKILL.md`. For Claude Code, symlink the skill instead of copying it:

```bash
mkdir -p "$HOME/.claude/skills"
ln -s "$PWD/.agents/skills/testing-pr-previews" "$HOME/.claude/skills/testing-pr-previews"
```

The checked-in `opencode.json` provides a complete OpenCode V2 setup: it sets `codemode: false` on Playwright, defines the deny-all `preview-browser` agent, and reads `CHOPIN_PREVIEW_SECRETS_FILE` from the OpenCode server's launch environment. Run `opencode reload` after editing `opencode.json`.

## Run a smoke test

1. Confirm that the test account and preview App expose only the single sandbox repository and that the PR commit is reviewed.
2. Run the provenance coordinator to check the preview URL and Coolify ready comment for the reviewed PR.
3. Confirm that the running deployment matches the reviewed head commit; the comment's timestamp doesn't identify the deployed commit.
4. Delegate to the restricted `preview-browser` worker with only that validated metadata.
5. After filling the password field, confirm that the generated Playwright action uses a `process.env` reference for `CHOPIN_PREVIEW_GITHUB_PASSWORD`. Stop without submitting if it uses the key as a quoted literal.
6. Confirm that the worker report lists the redacted username, the single sandbox repository, every check, and any failures.

## Troubleshoot preview runs

The following table lists common preview test failures and fixes:

| Symptom                                              | Cause                                                                                                | Fix                                                                                                                                                                                                    |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Browser worker sees no Playwright tools              | Playwright MCP runs behind codemode or hasn't reloaded.                                              | Set `codemode: false` on Playwright MCP, reload config, and wait for initialization.                                                                                                                   |
| Browser worker has non-browser tools                 | Permissions didn't start from deny-all.                                                              | Set default permissions to deny-all and allowlist only `testing-pr-previews` and safe tools.                                                                                                           |
| Callback reports organization membership unavailable | The login didn't match `GITHUB_ALLOWED_USERS`, and an organization or team membership lookup failed. | If the startup log shows zero allowed users, check the preview environment and the `${GITHUB_ALLOWED_USERS}` reference in production `compose.yaml`. Otherwise, verify the account and preview origin. |
| Preview asks to sign in again after redeploy         | Database, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, or Client ID changed.                              | Keep all four values identical across redeploys.                                                                                                                                                       |
| More than one repository appears                     | The test account or preview App gained access to extra repositories.                                 | Stop immediately and restrict the test account and App back to the single sandbox repository.                                                                                                          |
| Browser profile is locked                            | Another browser process holds the persistent profile directory.                                      | Close the other process or pass a separate `--user-data-dir` outside the repository.                                                                                                                   |
| Coolify comment is older than the latest push        | The new preview build hasn't finished deploying yet.                                                 | Wait for the updated Coolify bot comment, then confirm the running deployment matches the reviewed head commit before signing in.                                                                      |

## Related guides

See the following references for related MCP and authentication setup:

- [Playwright MCP](https://github.com/microsoft/playwright-mcp)
- [Authentication and authorization](authentication.md)
- [Develop Chopin remotely on exe.dev](exe-dev.md)
- [Claude Code MCP](https://docs.anthropic.com/en/docs/claude-code/mcp), [Codex CLI MCP](https://developers.openai.com/codex/mcp/), [GitHub Copilot CLI MCP](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), and [OpenCode MCP](https://opencode.ai/v2/docs/mcp-servers)
