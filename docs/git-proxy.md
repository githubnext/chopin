# The git proxy

This page is for people who run a Chopin deployment. It explains what Chopin's git proxy does, how to run it beside the server, and what a git client sees when the proxy refuses a request. It doesn't cover the launch relay on pool machines, which sends a launch's git to the proxy.

The proxy serves fetches (`git-upload-pack`), pushes (`git-receive-pack`) under Chopin's branch-ownership and workflow-edit policy, and read-only Git LFS batch downloads (`operation: "download"`); Git LFS uploads get `403`. Setting `GIT_PROXY_SECRET` turns on the proxy's internal routes; setting `GIT_PROXY_PUSH=on` on the server — after the push-capable proxy is deployed and serving — advertises `gitPush: true` on `GET /api/connector/version`, which switches declaring launch relays from pushing to GitHub directly to pushing through the proxy with an exchanged `APP_ORIGIN/git` token.

## How the proxy works

The git proxy is a separate process. It speaks git's smart HTTP protocol and Git LFS batch downloads at `<origin>/git/<owner>/<repo>`, so a launch on a pool machine can fetch and push its own repository without holding any GitHub write credential.

For each request, the proxy does the following:

1. Matches the request exactly: `GET …/info/refs?service=git-upload-pack`, `POST …/git-upload-pack` (`application/x-git-upload-pack-request`), `GET …/info/refs?service=git-receive-pack`, `POST …/git-receive-pack` (`application/x-git-receive-pack-request`), or `POST …/info/lfs/objects/batch` (`application/vnd.git-lfs+json` with `"operation": "download"` only). The repository path may end with nothing, `.git`, or `/`. Any other path is an unknown repository path.
2. Reads the launch's git token from the `Authorization` header, as a bearer token or as the password of Basic credentials, and verifies its signature with the git audience's public keys. The launch's machine gets that token by exchanging the launch's credential for `APP_ORIGIN/git` ([Launch tokens by token exchange](authentication.md#launch-tokens-by-token-exchange)).
3. Asks Chopin's server whether the token's launch is still live: its Planner or run, its machine and the machine's token, its document, the person it acts for, and that person's push access to the repository. The server answers from its own records on every request, names the launch's repository by its GitHub node ID, and reports whether the run is read-only (prototype `spike` runs can't push), its recorded base branch, and whether workflow edits are allowed (`GITHUB_APP_WORKFLOW_REPOSITORIES`).
4. Gets an installation token for that repository from Chopin's signer, the one part of Chopin that mints installation tokens for launches: read-only for fetches and LFS downloads, and write (`contents: write`, adding `workflows: write` only when the signer confirms the repository's current canonical GitHub name is listed in `GITHUB_APP_WORKFLOW_REPOSITORIES` and the installation grants it) for pushes. The signer mints a token of its own for each ask, for the repository's GitHub ID, and refuses a token whose answer from GitHub isn't exactly the one asked for. The proxy keeps it for that person until 5 minutes before it expires, or until GitHub stops taking it, and then asks for a new one. Once GitHub mints a token, Chopin's server reads the launch's records again. It revokes the token and refuses the request if they show that the launch, its machine, or its person ended, or if the same server process ended one of them after it first checked the launch.
5. For pushes (`git-receive-pack`), parses the pkt-line command list without buffering the packfile, enforces branch protection (`branches/{b}` + `rules/branches/{b}`, needing only `contents`/`metadata` read) and Chopin's compare-and-swap branch-ownership rules (`document_refs` and `prBranches`), acquires server-signed hold tokens, streams the pack to a generation-unique staging ref under `refs/chopin/staging/`, verifies `.github/workflows` through the non-recursive Git Trees API unless workflow edits are allowed, forwards compare-and-swap commands or `PATCH force: false` fast-forwards to GitHub, settles ownership strictly from GitHub's confirmed `report-status`, and deletes the staging ref. A startup and periodic sweep cleans up staging refs left behind by crashed pushes while skipping active holds.
6. Asks Chopin's server the same launch-access question again right before calling GitHub, so neither a kept token nor a slow request body stands in for the answer.
7. Sends requests to GitHub at the name GitHub gives that node ID now, never carrying the client's `Authorization` or `Cookie` headers, and never following redirects.
8. Streams GitHub's answer to the client without buffering large packs.

Each check reads Chopin's records as they are at that moment, within these bounds:

- A fetch that already streams when its launch ends finishes. The launch's next request is refused.
- A Git LFS batch download checks launch access again right before returning GitHub's object-scoped download URLs (and refuses any reply echoing an installation token); once returned, those pre-signed URLs stay valid until GitHub's own expiry.
- A person removed from Chopin's admission is refused within 30 seconds, as at `/mcp`.
- A person who can no longer push to the repository on GitHub is refused within 30 seconds: Chopin keeps GitHub's answer about their access for that long.

The proxy holds the git audience's public keys and the installation tokens it fetches with. It doesn't hold `SESSION_ENCRYPTION_KEY`, the database URL, the GitHub App's private key, the pool signing key, or any key that signs tokens. It refuses to start if any of these is in its environment.

## Before you begin

- Chopin's server runs with durable machine storage (`STORAGE_DRIVER=postgres`, where machines hold their own GitHub authorization) and the GitHub App's key (`GITHUB_APP_ID` and one of `GITHUB_APP_KEY_VAULT_KEY`, `GITHUB_APP_PRIVATE_KEY_FILE` or `GITHUB_APP_PRIVATE_KEY`), with which its signer mints the proxy's installation tokens.
- Your reverse proxy can send `/git/` paths to a different upstream from the rest of `APP_ORIGIN`.
- `openssl` is installed, or you have another way to generate 32 random bytes.

## Run the proxy

1. Generate a secret that the server and the proxy share:

   ```sh
   openssl rand -hex 32
   ```

2. Set these variables on Chopin's server, then restart it:

   ```sh
   GIT_PROXY_SECRET=SHARED_SECRET
   ```

   Replace `SHARED_SECRET` with the value from step 1. It must be at least 32 characters and must not equal `SESSION_ENCRYPTION_KEY`. If Chopin runs in Docker, remove its container and run it again with the new settings: `docker restart` keeps the environment the container started with. The server's startup log says `git proxy: on`.

3. Start the proxy from the same image, with only its own settings:

   ```sh
   APP_ORIGIN=https://chopin.example.com \
   GIT_PROXY_SERVER=http://CHOPIN_SERVER:8787 \
   GIT_PROXY_SECRET=SHARED_SECRET \
   GIT_PROXY_HOST=0.0.0.0 \
   bun apps/server/src/git-proxy/main.ts
   ```

   Replace `CHOPIN_SERVER` with the address the proxy reaches Chopin's server at. Under a zero-downtime deploy, use the reverse proxy's internal address, so the proxy always reaches the slot that holds the writer lease.

   To run the proxy in Docker from the server's image, run this command:

   ```sh
   docker run --detach --name chopin-git-proxy --restart unless-stopped \
     --network NETWORK --no-healthcheck --stop-timeout 300 \
     -e APP_ORIGIN=https://chopin.example.com \
     -e GIT_PROXY_SERVER=http://CHOPIN_SERVER:8787 \
     -e GIT_PROXY_SECRET=SHARED_SECRET \
     -e GIT_PROXY_HOST=0.0.0.0 \
     --publish 127.0.0.1:8788:8788 \
     IMAGE bun apps/server/src/git-proxy/main.ts
   ```

   Replace `IMAGE` with the server's image, and `NETWORK` with a Docker network the server's container is on, so `CHOPIN_SERVER` can be that container's name. Docker's default network gives containers no names to reach each other by, and `127.0.0.1` inside the proxy's container is the proxy itself. If the server's container is on no such network yet, create one and connect it: `docker network create chopin`, then `docker network connect chopin CHOPIN_SERVER`. `--no-healthcheck` turns off the image's health check, which asks the server's port, not the proxy's. `--stop-timeout 300` gives the proxy the 5 minutes it takes to finish the requests it accepted when it stops; Docker's default is 10 seconds.

   If the proxy can't start, its log says what to change: a server that doesn't serve the proxy's routes needs `GIT_PROXY_SECRET`, a refusal means the two `GIT_PROXY_SECRET` values differ, and an address it can't reach names `GIT_PROXY_SERVER`.

4. Route `/git/` to the proxy in your reverse proxy. In Caddy, add this before the server's `reverse_proxy` block:

   ```caddyfile
   handle /git/* {
       reverse_proxy GIT_PROXY_ADDRESS:8788
   }
   ```

   Replace `GIT_PROXY_ADDRESS` with the proxy's address.

5. Confirm that the proxy answers. Request a repository's refs without a token:

   ```sh
   curl -i 'https://chopin.example.com/git/OWNER/REPO/info/refs?service=git-upload-pack'
   ```

   Any `OWNER/REPO` works, because the proxy asks for the token before it reads the path's repository. The answer is `401` with the text `Chopin's git proxy needs this launch's git token.`

6. After the push-capable proxy is running and reachable at `/git/`, turn on proxy pushes by setting `GIT_PROXY_PUSH=on` on Chopin's server (alongside `GIT_PROXY_SECRET` and the GitHub App's key) and restarting it:

   ```sh
   GIT_PROXY_PUSH=on
   ```

   The server's startup log says `git proxy pushes: on`, and `GET /api/connector/version` includes `"gitPush": true` when durable machines are configured and `GIT_RELAY` isn't `off` (which drops `gitPush` along with `gitRelay`). New declaring launches then route fetches, pushes, and LFS downloads through `/git/OWNER/REPO` with an exchanged `APP_ORIGIN/git` token instead of holding a full GitHub App token on the VM.

   Don't set `GIT_PROXY_PUSH=on` while an older fetch-only proxy still serves `/git/`: declaring launches switch to the proxy and fail closed on pushes (`403` from the old proxy). To roll back, reverse the order: set `GIT_PROXY_PUSH=off` (or unset it; `GIT_RELAY=off` also drops `gitPush` with the relay) on Chopin's server and restart it first, wait for active launches to finish, and only then roll back or stop the push-capable proxy.

## Settings

The proxy reads these environment variables:

| Variable             | Default              | What it controls                                                                                          |
| -------------------- | -------------------- | --------------------------------------------------------------------------------------------------------- |
| `APP_ORIGIN`         | required             | Chopin's public origin, the same value the server has. A git token is valid for `APP_ORIGIN` plus `/git`. |
| `GIT_PROXY_SERVER`   | required             | The HTTP address the proxy reaches Chopin's server at, with no user name, password, query, or fragment.   |
| `GIT_PROXY_SECRET`   | required             | The secret the server also has, at least 32 characters.                                                   |
| `GIT_PROXY_SIGNER`   | `GIT_PROXY_SERVER`   | The address that mints installation tokens, if a separate signer runs, in the same form.                  |
| `GIT_PROXY_HOST`     | `127.0.0.1`          | The address the proxy listens on. Set `0.0.0.0` in a container.                                           |
| `GIT_PROXY_PORT`     | `8788`               | The port the proxy listens on.                                                                            |
| `GIT_PROXY_DRAIN_MS` | `300000` (5 minutes) | How long the proxy keeps serving requests it accepted after it gets `SIGTERM`.                            |

The proxy reads the public keys from Chopin's server when it starts and every 5 minutes after, so a rotated key verifies without a restart.

## What a git client sees

When the proxy refuses a request, it answers with plain text. git shows that text to its user when it sent credentials, as a launch's relay sends the git token as the password; with none, git asks for a user name instead. The following table lists the answers:

| Status | Text starts with                                                      | What to do                                                       |
| ------ | --------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `401`  | `Chopin's git proxy needs this launch's git token.`                   | Send the launch's git token.                                     |
| `401`  | `This git token isn't one Chopin gave, or it has expired.`            | Renew the token and try again.                                   |
| `403`  | `Chopin no longer runs the launch this git token is for.`             | Nothing: the launch ended.                                       |
| `403`  | `This launch's machine is no longer Chopin's.`                        | Nothing: the machine was revoked, spent, or paired again.        |
| `403`  | `This launch's document is archived`                                  | Restore the document to start its work again.                    |
| `403`  | The person's login, then why they aren't admitted                     | The person signs in to Chopin again, or an operator admits them. |
| `403`  | `A prototype run only reads its repository, so it can't push.`        | Start an implementation build or Planner to push branches.       |
| `403`  | `Chopin's git proxy serves Git LFS downloads only; LFS uploads`       | Push ordinary git objects instead; LFS uploads aren't allowed.   |
| `404`  | `unknown repository path`                                             | Fetch or push the launch's own repository, which the text names. |
| `405`  | `Only GET reads info/refs.`, or `Only POST reaches`                   | Use the method git uses for that path.                           |
| `413`  | `This push is larger than Chopin's git proxy allows.` (or LFS body)   | Push under 2 GiB (or keep LFS batch requests under 2 MiB).       |
| `415`  | `A fetch is sent as application/x-git-upload-pack-request.` (or push) | Send the smart HTTP content type git uses for fetch or push.     |
| `429`  | `This launch already has its most git requests in flight.`            | Wait for one of the launch's 4 requests to end.                  |
| `429`  | `This launch reached its push rate limit.`                            | Wait the seconds that `Retry-After` gives, then push again.      |
| `503`  | `GitHub is limiting or not answering requests`                        | Wait the seconds that `Retry-After` gives, then try again.       |
| `503`  | `Chopin's git proxy is restarting.`                                   | Try again after a second.                                        |

## Limits

The proxy applies the following limits:

- The proxy takes at most 256 requests at once, across every launch. It checks this before it asks Chopin's server or GitHub anything, and answers `503` past it.
- Once Chopin's server has admitted a request, its launch has at most 4 git requests in flight at once.
- GitHub has 60 seconds to answer a request's headers, and a whole request to GitHub ends after 60 minutes. Past either, the client gets `504`, or its answer stops where it is.
- A client that disconnects cancels its request to GitHub, whether or not GitHub has answered yet.
- A fetch request's body is at most 64 MiB once decoded, and at most 16 MiB as gzip.
- A push request's body is at most 2 GiB once decoded (512 MiB as gzip), with at most 30 pushes per minute and 50 branches created per launch.
- A Git LFS batch request is at most 2 MiB JSON and allows `"operation": "download"` only.
- A client has 2 minutes to send a fetch request's body.
- A protocol version 2 fetch request must start with one of the read-only commands `ls-refs`, `fetch`, `object-info`, or `bundle-uri`. The proxy checks the command before GitHub sees any of the request.

## Audit lines

The proxy logs one line for each fetch, push, or Git LFS batch download, with IDs only:

```text
chopin: git fetch for planner on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: sent, BYTES bytes
chopin: git push for run RUN_ID on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: OK/TOTAL refs updated
chopin: git lfs download for planner on machine MACHINE_ID in OWNER/REPO (repository NODE_ID), document DOCUMENT_ID, for user USER_ID: COUNT objects
```

It also logs one line for each request Chopin's server refuses, with the reason. Chopin's server logs each installation token it mints for the proxy, with the launch, machine, repository, document, and person.
