# Test GitHub Next PR previews with Playwright

This runbook shows maintainers how to let a coding agent verify authenticated GitHub Next pull request (PR) previews in Chrome. The repository stores no passwords. Secret substitution and redaction keep passwords away from the model, but they are safeguards, not a guarantee. It is for maintainers who test Coolify PR previews, not for self-hosting Chopin (see [Self-hosting](self-hosting.md)).

GitHub Next uses Coolify to build a preview URL for each trusted pull request. Coolify posts a bot comment when the deployment is ready.

## Security boundary

Signed-in previews get a real GitHub App user token. Authenticate only against reviewed, trusted PRs from the main repository. Never authenticate against forks or commits that are not reviewed.

### Disposable test account

The security boundary is the GitHub scope of the test account, not the repository that you select in the UI of Chopin. Use a test account only for this purpose, with low privileges and these limits:

- A unique password, and no access to real repositories or organizations.
- Write access to only one disposable sandbox repository.
- No personal access tokens, SSH keys, GitHub Apps, billing access, or organization roles.
- A preview GitHub App installation for only that one sandbox repository.

Never store a time-based one-time password (TOTP) seed, a passkey, a recovery code, an email password, or a session cookie in the Playwright secrets file. Complete two-factor authentication (2FA) prompts interactively.

### Two isolated agent sessions

Keep all preview page content away from privileged repository tools, also the content from a reviewed commit. Treat each page as not trusted. Split the work across two sessions:

- **Provenance coordinator:** Has `git`, read-only `gh` on `githubnext/chopin`, `jq`, and repository read access. It has no browser tools and no login secrets. It checks the PR metadata, the preview URL, and the Coolify ready comment. The operator confirms that the deployed commit matches the reviewed head.
- **Browser worker:** Gets only the validated preview URL, the expected commit markers, and the test scope. These rules apply:
  - It has only restricted Playwright browser tools, backed by the secrets file.
  - It has no access to shells, files, `gh`, HTTP fetch, Chopin Model Context Protocol (MCP) tools, or code editing.
  - It returns only pass or fail results, status codes, and screenshot paths.

If your harness cannot lock down the tools of the browser worker, do not attach the secrets file.

## Before you begin

Complete the following prerequisites:

- Make sure that `git`, `gh` (authenticated), and `jq` are installed:

  ```bash
  git --version
  gh auth status
  jq --version
  ```

- Configure the **Preview deployments** environment of Coolify with a preview GitHub App only for this purpose, installed only on the sandbox repository. Also give it a `SESSION_ENCRYPTION_KEY` only for previews:

  ```dotenv
  APP_ORIGIN=https://${SERVICE_FQDN_APP}
  GITHUB_APP_SLUG=PREVIEW_APP_SLUG
  GITHUB_APP_CLIENT_ID=PREVIEW_APP_CLIENT_ID
  GITHUB_APP_CLIENT_SECRET=PREVIEW_APP_CLIENT_SECRET
  GITHUB_ALLOWED_USERS=TEST_ACCOUNT_LOGIN
  SESSION_ENCRYPTION_KEY=PREVIEW_SESSION_KEY_HEX
  ```

  Replace the following:
  - `PREVIEW_APP_SLUG`, `PREVIEW_APP_CLIENT_ID`, and `PREVIEW_APP_CLIENT_SECRET`: the credentials of your preview GitHub App.
  - `TEST_ACCOUNT_LOGIN`: the GitHub login of the disposable test account.
  - `PREVIEW_SESSION_KEY_HEX`: a hex key of 64 characters, only for previews (`openssl rand -hex 32`).

Set `GITHUB_ALLOWED_USERS` as a runtime variable. Chopin checks it before the organization and team lists. Make sure that the startup log prints `auth: github (restricted: 1 users, ...)`. Coolify builds from the PR branch, but expands `compose.yaml` from the production branch. As a result, in `compose.yaml`, keep the entries that previews can change as bare `${NAME}` references, not `${NAME:-default}`.

## Configure Playwright MCP

This repository pins `@playwright/mcp@0.0.78`, for consistent secret substitution and tool names.

1. Install Chrome one time:

   ```bash
   bunx @playwright/mcp@0.0.78 install-browser chrome
   ```

2. Create the external secrets file outside each Git repository, for example `~/.config/chopin/preview-playwright.env`:

   ```dotenv
   CHOPIN_PREVIEW_GITHUB_USERNAME="TEST_ACCOUNT_LOGIN"
   CHOPIN_PREVIEW_GITHUB_PASSWORD="TEST_ACCOUNT_PASSWORD"
   CHOPIN_PREVIEW_GITHUB_APP_NAME="PREVIEW_APP_NAME"
   CHOPIN_PREVIEW_REPOSITORY="OWNER/SANDBOX_REPO"
   ```

   Replace `TEST_ACCOUNT_LOGIN`, `TEST_ACCOUNT_PASSWORD`, `PREVIEW_APP_NAME`, and `OWNER/SANDBOX_REPO` with the values of your test account and preview App.
3. Restrict the permissions of the secrets file to mode `0600`:

   ```bash
   chmod 600 ~/.config/chopin/preview-playwright.env
   ```

4. Complete the first GitHub sign-in visibly, against the persistent browser profile. On headless Linux, run one headed session, or Chrome extension mode. This lets you complete each GitHub device check or 2FA prompt.
5. Register the Playwright MCP server in the configuration of your client:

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

These rules apply to later runs:

- Later runs can use the saved GitHub session again.
- Chopin sessions apply to one preview origin. If a redeploy loses access to its existing sessions, sign in again.
- Never give `--isolated`. Give harnesses that run at the same time separate `--user-data-dir` folders, outside the repository.

### Restrict browser worker tools

Start the browser worker from deny-all permissions: no shell, file, `gh`, fetch, code execution, subagent, or Chopin MCP tools. Block these Playwright tools, including harness prefixes such as `playwright_`:

```text
browser_drop
browser_evaluate
browser_file_upload
browser_network_request
browser_run_code_unsafe
```

Also block `browser_snapshot`, `browser_console_messages`, and `browser_network_requests`, unless your harness blocks their `filename` parameter. In `0.0.78`, this parameter can write in the workspace. Use `browser_find` and action summaries instead.

These rules apply to screenshots:

- Allow screenshots only when requested, and save them outside the checkout.
- Never take screenshots on GitHub sign-in pages.
- Examine each screenshot before you cite it.
- For local tests that check painted visibility over `opacity: 0`, use `element.checkVisibility({ checkOpacity: true })`.

### Operating skill and harness notes

The workflow checks are in `.agents/skills/testing-pr-previews/SKILL.md`. For Claude Code, make a symlink to the skill. Do not copy it:

```bash
mkdir -p "$HOME/.claude/skills"
ln -s "$PWD/.agents/skills/testing-pr-previews" "$HOME/.claude/skills/testing-pr-previews"
```

The `opencode.json` in the repository supplies a complete OpenCode V2 setup. It does these things:

- It sets `codemode: false` on Playwright.
- It defines the deny-all `preview-browser` agent.
- It reads `CHOPIN_PREVIEW_SECRETS_FILE` from the launch environment of the OpenCode server.

After you edit `opencode.json`, run `opencode reload`.

## Run a smoke test

1. Make sure that the test account and the preview App show only the one sandbox repository. Also make sure that the PR commit is reviewed.
2. Run the provenance coordinator to check the preview URL and the Coolify ready comment for the reviewed PR.
3. Make sure that the running deployment matches the reviewed head commit. The timestamp of the comment does not identify the deployed commit.
4. Give the work to the restricted `preview-browser` worker, with only that validated metadata.
5. The worker fills the two sign-in fields. Then make sure that the generated Playwright actions use `process.env` references for `CHOPIN_PREVIEW_GITHUB_USERNAME` and `CHOPIN_PREVIEW_GITHUB_PASSWORD`. If either action uses the key as a quoted literal, stop without a submission.
6. Make sure that the report of the worker tells whether the expected account and the one sandbox repository matched. It must also list each check and all failures. It must not include page content or identifiers.

## Troubleshoot preview runs

The following table lists common failures of preview tests, and their corrections:

| Symptom                                                                | Cause                                                                                                 | Correction                                                                                                                                                                                                    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The browser worker sees no Playwright tools                            | Playwright MCP runs behind codemode, or did not reload.                                               | Set `codemode: false` on Playwright MCP, reload the configuration, and wait for the initialization.                                                                                                           |
| The browser worker has tools that are not browser tools                | The permissions did not start from deny-all.                                                          | Set the default permissions to deny-all, and allow only `testing-pr-previews` and safe tools.                                                                                                                 |
| The callback reports that the organization membership is not available | The login did not match `GITHUB_ALLOWED_USERS`, and an organization or team membership lookup failed. | If the startup log shows zero allowed users, examine the preview environment and the `${GITHUB_ALLOWED_USERS}` reference in the production `compose.yaml`. If not, verify the account and the preview origin. |
| The preview asks you to sign in again after a redeploy                 | The database, `SESSION_ENCRYPTION_KEY`, `APP_ORIGIN`, or the Client ID changed.                       | Keep all four values the same across redeploys.                                                                                                                                                               |
| More than one repository shows                                         | The test account or the preview App got access to more repositories.                                  | Stop immediately. Restrict the test account and the App again to the one sandbox repository.                                                                                                                  |
| The browser profile is locked                                          | A different browser process holds the persistent profile directory.                                   | Close the other process, or give a separate `--user-data-dir` outside the repository.                                                                                                                         |
| The Coolify comment is older than the latest push                      | The new preview build did not finish its deployment yet.                                              | Wait for the updated Coolify bot comment. Before you sign in, make sure that the running deployment matches the reviewed head commit.                                                                         |

## Related guides

See the following references for the related MCP and authentication setup:

- [Playwright MCP](https://github.com/microsoft/playwright-mcp)
- [Authentication and authorization](authentication.md)
- [Develop Chopin remotely on exe.dev](exe-dev.md)
- [Claude Code MCP](https://docs.anthropic.com/en/docs/claude-code/mcp), [Codex CLI MCP](https://developers.openai.com/codex/mcp/), [GitHub Copilot CLI MCP](https://docs.github.com/en/copilot/how-tos/copilot-cli/customize-copilot/add-mcp-servers), and [OpenCode MCP](https://opencode.ai/v2/docs/mcp-servers)
