# GitHub App identity

This guide explains how to configure Chopin's GitHub App identity (`GITHUB_APP_ID` and private key) so pool runners authenticate to GitHub as Chopin's bot instead of personal accounts. It is for deployment operators who have already registered a GitHub App. To create the App first, see [Register the GitHub App](self-hosting.md#register-the-github-app); for browser user sign-in, see [Authentication and authorization](authentication.md).

Builds, investigations, and remote Planners on pool runners connect to GitHub as `APP_SLUG[bot]`. Before each launch, Chopin verifies that the requester is admitted and can push to the repository, mints a 1-hour GitHub App installation token scoped to that single repository, and revokes it at GitHub when the run ends, its Planner leaves, or its runner is retired. Pull requests (PRs) and commits credit the requester.

## Permissions

Every runner token requests only the following repository permissions. Required permissions must be declared on the App and accepted on the installation; optional permissions are omitted when absent:

| Permission      | Access         | Used for                                                                                                                                                                  |
| --------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents        | Read and write | Required. Fetches code and pushes branches.                                                                                                                               |
| Pull requests   | Read and write | Required. Opens and updates PRs and requests reviewers.                                                                                                                   |
| Metadata        | Read-only      | Automatic. Lets Chopin verify user push access.                                                                                                                           |
| Workflows       | Read and write | Optional. Requested only for repositories in `GITHUB_APP_WORKFLOW_REPOSITORIES`, where it lets builds modify `.github/workflows` (see [Workflow edits](#workflow-edits)). |
| Actions         | Read-only      | Optional. Lets builds read PR workflow runs (`gh run list` and `gh run view`).                                                                                            |
| Checks          | Read-only      | Optional. Lets builds read PR check runs (`gh pr checks`).                                                                                                                |
| Commit statuses | Read-only      | Optional. Lets builds read PR commit statuses.                                                                                                                            |

Without **Actions**, **Checks**, and **Commit statuses**, GitHub refuses CI queries with `Resource not accessible by integration`. For browser permissions, see [Repository permissions](authentication.md#repository-permissions).

## Workflow edits

By default, no runner token receives the **Workflows** permission—even when the App declares it—so GitHub refuses any build push containing a new commit that adds or changes files under `.github/workflows`. A workflow pushed that way would run with the repository's secrets and could elevate its own `GITHUB_TOKEN` through `permissions:`, writing branches Chopin's checks would not allow.

Builds and rebuilds receive this constraint before they start. A build blocks any task that requires a workflow change, and a rebuild reports it in `report_rebuild` (as an outstanding task's blocker, or in its summary) with the message: `Workflow edits are off for OWNER/REPO, so Chopin's builds can't change files under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add OWNER/REPO to GITHUB_APP_WORKFLOW_REPOSITORIES.`

To allow builds to edit workflows in a specific repository, add it to `GITHUB_APP_WORKFLOW_REPOSITORIES` (a comma-separated, case-insensitive list of `OWNER/REPO` names) and restart Chopin. Do this only at the request of the repository's administrators, and prefer [environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)-scoped secrets and a read-only default `GITHUB_TOKEN` in that repository. Because the list matches by repository name, remove an entry if the repository is renamed, transferred, or deleted so a new repository reusing that name doesn't inherit workflow edit permissions.

GitHub checks the **Workflows** permission only on commits new to the repository. A launch can still point a branch at—or build on top of—an existing workflow commit already in the repository (such as another branch or a fork PR head), causing its `on: push` workflows to run with repository secrets. Protect every repository Chopin builds in by applying these controls:

- **Scope secrets to [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment):** Require reviewers or deployment branch rules instead of repository-wide secrets.
- **Set the default `GITHUB_TOKEN` to read-only:** Grant write access only in the specific workflows that need it (see [`permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions)).
- **Protect the default branch with a ruleset closing both pushes and merges by `GITHUB_TOKEN`:** Either restrict updates to bypass actors that exclude GitHub Actions, or require at least one approving review with **Allow GitHub Actions to create and approve pull requests** turned off. A ruleset applies to everyone not on its bypass list.

## Set it up

Install a private key for your registered GitHub App and point Chopin's server environment at its numeric App ID and key file.

### Before you begin

You need the following:

- An organization owner, GitHub App manager, or personal App owner account.
- Access to edit Chopin's server environment and restart the service.
- A registered GitHub App (see [Register the GitHub App](self-hosting.md#register-the-github-app)).

### Configure the App ID and private key

1. Open your GitHub App settings at `https://github.com/settings/apps/APP_SLUG` (or `https://github.com/organizations/ORG/settings/apps/APP_SLUG` for an organization App).
2. Under **Permissions & events**, confirm **Contents** and **Pull requests** are set to **Read and write**, and **Actions**, **Checks**, and **Commit statuses** are set to **Read-only**. Save your changes and accept updated permissions on installed accounts.
3. Under **General > About**, copy the numeric **App ID** (not the OAuth Client ID).
4. Under **Credentials > Key pairs**, click **Generate a private key** to download `APP_SLUG.DATE.private-key.pem` (where `APP_SLUG` is your App URL slug and `DATE` is the generation date), then verify its fingerprint:

   ```bash
   openssl rsa -in DOWNLOADED_KEY.pem -pubout -outform DER \
     | openssl sha256 -binary \
     | openssl base64
   ```

   Replace `DOWNLOADED_KEY.pem` with the path to the downloaded private key file. Confirm the output matches the fingerprint shown on GitHub.
5. Install the `.pem` file on your Chopin server with mode `0600` (owned by UID `1000` for Chopin's Docker image) and remove temporary copies:

   ```bash
   sudo install -D -m 0600 -o SERVICE_USER UPLOADED_KEY.pem /etc/chopin/github-app.pem
   rm UPLOADED_KEY.pem
   ```

   Replace the following:
   - `SERVICE_USER`: the Linux user running Chopin (`1000` for the Docker image).
   - `UPLOADED_KEY.pem`: the temporary path where you copied the key file.
6. Add `GITHUB_APP_ID` and either `GITHUB_APP_PRIVATE_KEY_FILE` or inline `GITHUB_APP_PRIVATE_KEY` (with `\n` line breaks—never both) to Chopin's environment file, and confirm `GITHUB_APP_SLUG` matches the App URL slug:

   ```dotenv
   GITHUB_APP_ID=APP_ID
   GITHUB_APP_PRIVATE_KEY_FILE=/etc/chopin/github-app.pem
   ```

   Replace `APP_ID` with the numeric App ID from step 3. In Docker, mount `--volume /etc/chopin/github-app.pem:/run/secrets/github-app.pem:ro` and set `GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github-app.pem`.
7. Restart Chopin. Both the server and `bun run migrate` validate key format at startup, failing fast on non-numeric `GITHUB_APP_ID`, missing or unreadable keys, both key variables set at once, or non-RSA PEM data.

Confirm that token minting works by starting a pool launch and checking the server logs for one redacted line per minted token:

```text
chopin: GitHub App token (run build) for machine MACHINE_ID in octo-org/score, run RUN_ID, document DOCUMENT_ID, for mona
```

In this log line:

- `MACHINE_ID` is the pool runner's machine ID.
- `RUN_ID` is the build or investigation run ID.
- `DOCUMENT_ID` is the Chopin document's UUID.

## Guest launches

Every Planner, build, and investigation on a pool VM runs as an isolated **guest launch** under its requester's identity:

- **Credited requester:** Builds and investigations credit whoever clicks **Build plan**, **Build**, **Retry**, or **Run**. For a Planner without a machine, Chopin credits the person who first requested work from it. Opening the document doesn't request work.
- **Rechecked on every mint and renewal:** Chopin rechecks instance admission and repository push access through the App on every token mint and renewal. For signed-out requesters, Chopin checks organization and team admission through the App (requiring **Members: Read-only**).
- **Live sign-in for Planners:** A pool Planner attaches through its requester's live Chopin sign-in and ends if they sign out or lose access. It requires per-turn AI launches (`ai-credentials` and `turn-launches`; see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- **Document-scoped and revoked on exit:** Pool runners receive tokens only while serving that document (`open` or `closing`). Tokens revoke at GitHub when work ends, moves, or the runner becomes spent or revoked.
- **Only on the run's machine:** A build or investigation gets a token only on the machine its run's record names when the token is asked for and again when it goes out. A run waiting in the line, or moved to another machine while its token was minted, gets none. Chopin refuses the request at once and revokes any token it minted at GitHub, retrying in the background while GitHub doesn't answer.
- **Builds start from GitHub:** Every build clones from GitHub—either the plan's recorded commit or the default branch head. If the recorded commit is missing on GitHub, Chopin refuses with `plan-source-unavailable` (`"Push it, or rebuild the plan."`).

## Refusals

If Chopin can't mint an App token, the launch never starts and never falls back to a personal token. The following table lists the refusal codes:

| Code                   | Cause                                                                                         | Fix                                                                                                                           |
| ---------------------- | --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `no-grant`             | `GITHUB_APP_ID` or the private key is missing on the server.                                  | Complete [Set it up](#set-it-up).                                                                                             |
| `app-cannot-push`      | The App isn't installed on the repo, is suspended, lacks permissions, or has a wrong slug.    | Install the App, approve permission updates, or fix `GITHUB_APP_SLUG`.                                                        |
| `starter-cannot-push`  | The requester lacks write access, changed GitHub accounts, or failed admission.               | Grant repository write access and retry.                                                                                      |
| `repository-forbidden` | A legacy non-pool machine requested a repository check (`purpose: "check"`).                  | Use a server-owned pool VM instead.                                                                                           |
| `run-unknown`          | The run ended, waits in the line, moved to another runner, or targets a different repository. | If the run waits in the line, nothing: Chopin places it on a machine, which then gets its token. If it ended, start it again. |

Under `AUTH_MODE=local`, Chopin never mints machine GitHub tokens.

## Rotate the key

A GitHub App holds up to 25 private keys at once. Always install the replacement key before deleting the old key:

1. Generate and install the replacement `.pem` file (steps 4 and 5 of [Set it up](#set-it-up)), replacing `/etc/chopin/github-app.pem`.
2. Restart Chopin (recreate the Docker container to pick up the updated bind mount).
3. Start a pool launch and confirm the token mint log line succeeds.
4. Delete the old key under **Credentials > Key pairs** on GitHub.

If a key leaks, follow the same steps immediately. Deleting the leaked key blocks new tokens, and existing tokens expire within 1 hour.

## Pull request attribution

Chopin attributes pool-created commits and PRs as follows:

- Commits and PRs are authored by `APP_SLUG[bot]` (`BOT_ID+APP_SLUG[bot]@users.noreply.github.com`).
- Chopin instructs the agent to end the PR description with `Requested by @LOGIN in DOCUMENT_URL. Built by a coding agent with Chopin's GitHub App.` (using `a teammate` in place of `@LOGIN` when there's no requester login), request review from the requester, and add `Co-authored-by: NAME <USER_ID+LOGIN@users.noreply.github.com>` to every commit.

In these templates:

- `APP_SLUG` and `BOT_ID` are the GitHub App's URL slug and numeric bot user ID.
- `LOGIN`, `NAME`, and `USER_ID` are the requester's GitHub login, display name, and numeric GitHub user ID.
- `DOCUMENT_URL` is the Chopin document's URL.

## What's next

- Configure pool machines and runner limits in [Hosted runner pool and `chopin` CLI](chopin-cli.md).
- Review server environment variables in [Self-hosting](self-hosting.md).
