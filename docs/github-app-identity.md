# GitHub App identity

Builds, investigations, and remote Planners on pool runners connect to GitHub as Chopin's GitHub App (`<slug>[bot]`), never as a person's personal account.

Before each launch, Chopin verifies that the requester is admitted and can push to the repository, mints a 1-hour GitHub App installation token scoped to that single repository, and revokes it at GitHub when the run ends, its Planner leaves, or its runner is retired. Pull requests and commits credit the requester.

This guide explains how to configure `GITHUB_APP_ID` and the App's private key. It assumes your GitHub App is already registered (see [Register the GitHub App](self-hosting.md#register-the-github-app)).

## Permissions

Every runner token requests only these repository permissions (required ones must be declared on the App and accepted on the installation; optional ones are omitted when absent):

| Permission      | Access         | Used for                                                                                                                                                          |
| --------------- | -------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Contents        | Read and write | Required. Fetches code and pushes branches.                                                                                                                       |
| Pull requests   | Read and write | Required. Opens and updates pull requests and requests reviewers.                                                                                                 |
| Metadata        | Read-only      | Automatic. Lets Chopin check user push access.                                                                                                                    |
| Workflows       | Read and write | Optional. Asked only for repositories in `GITHUB_APP_WORKFLOW_REPOSITORIES`, where it lets builds modify `.github/workflows` ([Workflow edits](#workflow-edits)). |
| Actions         | Read-only      | Optional. Lets builds read PR workflow runs (`gh run list` / `view`).                                                                                             |
| Checks          | Read-only      | Optional. Lets builds read PR check runs (`gh pr checks`).                                                                                                        |
| Commit statuses | Read-only      | Optional. Lets builds read PR commit statuses.                                                                                                                    |

Without **Actions**, **Checks**, and **Commit statuses**, GitHub refuses CI queries with `Resource not accessible by integration`. See [Repository permissions](authentication.md#repository-permissions) for browser permissions.

## Workflow edits

By default, no runner token gets **Workflows**, even where the App has it, so GitHub refuses a push from a build that brings a new commit adding or changing a file under `.github/workflows`. A workflow pushed that way would run with the repository's secrets and could raise its own `GITHUB_TOKEN` through `permissions:`, writing branches Chopin's own checks never would. Builds and rebuilds are told this before they start. A build blocks a task that needs a workflow change, and a rebuild reports it in `report_rebuild` (as an outstanding task's blocker, or in its summary), with these words: "Workflow edits are off for `<owner>/<repo>`, so Chopin's builds can't change files under .github/workflows. To allow them, a repository admin asks whoever runs this Chopin to add `<owner>/<repo>` to GITHUB_APP_WORKFLOW_REPOSITORIES."

To let builds edit workflows in a repository, such as for an agent wiring up CI, whoever runs Chopin adds it to `GITHUB_APP_WORKFLOW_REPOSITORIES` (comma-separated `owner/repo`, case-insensitive) and restarts Chopin. Do it only at the request of the repository's admins, and prefer [environment](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)-scoped secrets and a read-only default `GITHUB_TOKEN` there. The list names repositories, so remove an entry when its repository is renamed, transferred or deleted: a new repository that takes the name would gain workflow edits.

GitHub checks the Workflows permission only for commits new to it. So a launch can still point a branch at, or build on top of, a workflow commit the repository already holds, such as another branch's or a fork pull request's head, and that commit's `on: push` workflows then run with the repository's secrets. Until Chopin checks this itself, protect each repository Chopin builds in:

- **Scope secrets to [environments](https://docs.github.com/en/actions/managing-workflow-runs-and-deployments/managing-deployments/managing-environments-for-deployment)** with required reviewers or deployment branch rules, not to the whole repository.
- **Set the default `GITHUB_TOKEN` to read-only,** and raise it only in the workflows that need it ([`permissions`](https://docs.github.com/en/actions/writing-workflows/workflow-syntax-for-github-actions)).
- **Add a ruleset on the default branch that closes both of `GITHUB_TOKEN`'s paths,** its pushes and its merges. Either restrict updates to bypass actors that exclude GitHub Actions, or require at least one approving review with "Allow GitHub Actions to create and approve pull requests" turned off. A ruleset applies to everyone not on its bypass list.

## Set it up

Requires an organization owner, App manager, or personal App owner, plus access to edit Chopin's server config.

1. Open your GitHub App settings (`https://github.com/settings/apps/<slug>` or `https://github.com/organizations/<org>/settings/apps/<slug>`).
2. Under **Permissions & events**, confirm **Contents** and **Pull requests** are **Read and write** (and **Actions**, **Checks**, **Commit statuses** are **Read-only** for CI inspection). Save and accept updated permissions on installed accounts.
3. Under **General > About**, copy the numeric **App ID** (not the OAuth Client ID).
4. Under **Credentials > Key pairs**, generate a private key (downloads `<slug>.<date>.private-key.pem`) and verify its fingerprint:

   ```bash
   openssl rsa -in <downloaded>.pem -pubout -outform DER | openssl sha256 -binary | openssl base64
   ```

5. Install the `.pem` file on your Chopin server with mode `0600` (owned by UID `1000` for Chopin's Docker image) and delete temporary copies:

   ```bash
   sudo install -D -m 0600 -o <service-user> <uploaded>.pem /etc/chopin/github-app.pem
   rm <uploaded>.pem
   ```

6. Set `GITHUB_APP_ID` and either `GITHUB_APP_PRIVATE_KEY_FILE` or inline `GITHUB_APP_PRIVATE_KEY` (with `\n` line breaks—never both) in Chopin's env file:

   ```dotenv
   GITHUB_APP_ID=<numeric App ID>
   GITHUB_APP_PRIVATE_KEY_FILE=/etc/chopin/github-app.pem
   ```

   In Docker, mount `--volume /etc/chopin/github-app.pem:/run/secrets/github-app.pem:ro` and set `GITHUB_APP_PRIVATE_KEY_FILE=/run/secrets/github-app.pem`. Ensure `GITHUB_APP_SLUG` matches the App URL slug.
7. Restart Chopin. Both the server and `bun run migrate` validate key format at startup (failing fast on non-numeric `GITHUB_APP_ID`, missing/unreadable key, both key vars set, or non-RSA PEM).

**Verify in logs:** Each minted token logs one line without exposing the secret:

```text
chopin: GitHub App token (run build) for machine <machine-id> in octo-org/score, run <run-id>, document <document-id>, for mona
```

## Guest launches

Every Planner, build, and investigation on a pool VM runs as an isolated **guest launch** under its requester's identity:

- **Credited requester:** Builds and investigations credit whoever pressed **Build plan**, **Build**, **Retry**, or **Run**; Planners credit whoever opened or asked for the Planner while it had no host.
- **Rechecked on every mint and renewal:** Chopin rechecks instance admission and repository push access (via the App) on every token mint and renewal. For signed-out requesters, org/team admission is checked through the App (requiring **Members: Read-only**).
- **Live sign-in for Planners:** A pool Planner attaches through its requester's live Chopin sign-in and ends if they sign out or lose access. It requires per-turn AI launches (`ai-credentials` and `turn-launches`; see [Whose account each model call runs on](hosted-agent.md#whose-account-each-model-call-runs-on)).
- **Document-scoped and revoked on exit:** Pool runners receive tokens only while serving that document (`open` or `closing`). Tokens revoke at GitHub when work ends, moves, or the runner is spent/revoked.
- **Builds start from GitHub:** Every build clones from GitHub—the plan's recorded commit, or the default branch head. If the recorded commit is missing on GitHub, Chopin refuses with `plan-source-unavailable` (`"Push it, or rebuild the plan."`).

## Refusals

If Chopin cannot mint an App token, the launch never starts (no personal-token fallback):

| Code                   | Cause                                                                                      | Fix                                                                    |
| ---------------------- | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `no-grant`             | Missing `GITHUB_APP_ID` or private key on the server.                                      | Follow [Set it up](#set-it-up).                                        |
| `app-cannot-push`      | App not installed on the repo, suspended, missing permissions, or wrong `GITHUB_APP_SLUG`. | Install the App, approve permission updates, or fix `GITHUB_APP_SLUG`. |
| `starter-cannot-push`  | Requester lacks write access, their GitHub account changed, or they failed admission.      | Grant write access and retry.                                          |
| `repository-forbidden` | A legacy non-pool machine requested a repository check (`purpose: "check"`).               | Use a server-owned pool VM instead.                                    |
| `run-unknown`          | Run ended, moved, or targets another repository.                                           | Start the build or investigation again.                                |

Under `AUTH_MODE=local`, Chopin never mints machine GitHub tokens.

## Rotate the key

A GitHub App holds up to 25 keys at once. Always install the replacement before deleting the old key:

1. Generate and install the new `.pem` file (steps 4–5 of [Set it up](#set-it-up)), replacing `/etc/chopin/github-app.pem`.
2. Restart Chopin (recreate the Docker container to mount the new file).
3. Trigger a pool launch and confirm the token log line succeeds.
4. Delete the old key under **Credentials > Key pairs** on GitHub.

If a key leaks, follow the same steps immediately; deleting the old key blocks new tokens and existing tokens expire within 1 hour.

## Pull request attribution

- Commits and PRs are authored by `<slug>[bot]` (`<bot-id>+<slug>[bot]@users.noreply.github.com`).
- Chopin prompts the agent to end the PR body with `Requested by @<login> in <url>. Built by a coding agent with Chopin's GitHub App.`, request review from the requester, and add `Co-authored-by: <Name> <<id>+<login>@users.noreply.github.com>` to every commit.
