# Hosted runner pool and `chopin` CLI

This guide explains how Chopin's hosted runner pool works, how operators configure the server and pool API, and how to install and run the `chopin` command-line interface (CLI) on Linux and Windows pool virtual machines (VMs). It is for operators building pool VM images and running pool fleets. For per-operating-system sandbox internals, see [Isolated agent sessions](sessions/README.md); for server deployment, see [Self-hosting](self-hosting.md).

Chopin runs remote Planners, codebase investigations, and builds on a server-owned pool of Linux and Windows VMs. People using Chopin don't install the `chopin` CLI or connect their own computers; operators build pool VM images and run `chopin` on each VM. Every pool VM makes outbound HTTPS requests only—Chopin never connects inward to a VM.

## The pool

All pool VMs pull Planners, builds, and investigations from one line:

- **One VM per document (runner):** Each document's Planner, investigations, and builds share one leased pool VM matching its operating system (OS) and capability needs; other documents never share that runner.
  - **What requests a runner:** Sending a Chat message or comment to the Planner, retrying a failed Chat request (as its sender) or comment, saving an answer to a Planner decision, starting a build, clicking **Run** on an investigation, member-attributed MCP calls (see [Hand an instruction to the Planner](mcp-tools.md#hand-an-instruction-to-the-planner)), or waiting work surviving reopen/restart (including kept **Build plan** clicks for up to an hour).
  - **Typing wake:** Typing in Chat's composer while the Planner sleeps starts a speculative wake on at most one machine (no retries, no migration, no scaler demand); if no message arrives within 5 minutes, waiting requests cancel and leased runners sleep on normal idle timers.
  - **What doesn't request a runner:** Opening, reading, scrolling, reconnecting, creating a document, drafting comments/answers, background checks, scheduled work, or automatic follow-ups (`as: "system"`). Keeping a document window focused keeps an existing runner awake (reporting focus once per minute for up to 30 minutes after the last message, build, or turn) without requesting a new runner.
  - **Shared runner memory:** On connectors advertising `chopin-connector-shared-budget: 1`, builds and investigations run alongside the Planner by build slots alone (under OOM pressure, the kernel stops builds first unless a build lowered its own score, and reclaims Planner memory last). On older connectors, builds wait for the Planner's room (idle saved Planners yield immediately; see [Run builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)).
- **Runner lifecycle:**
  - **Idle sleep:** Runners sleep after sitting idle with a saved Planner for the OS idle timeout: with `SNAPSHOT_IMAGES=on`, 5 minutes on Linux and 30 minutes on Windows; with `SNAPSHOT_IMAGES=off`, 30 minutes on every OS (`POOL_RUNNER_RELEASE_MINUTES` overrides globally from 5 to 120 minutes). Planners with unsaved files wait up to 4 hours before release, posting what was dropped and why (see [Idle Planners and saved turns](agent-connection.md#idle-planners-and-saved-turns)); a waiting build or investigation suspends the 4-hour timer (see [Run builds on the pool](implementation-lifecycle.md#running-builds-on-the-pool)).
  - **Closing and max life:** Runners close 12 hours after lease or when document needs outgrow VM capabilities, becoming **spent** after active work completes (no timer stops in-flight turns, builds, or investigations; timers count from the last turn or run end, and unsent failed turns don't mark files unsaved). Next work resumes silently from saved state on another runner, and the autoscaler replaces spent VMs. This matches [Devin's](https://docs.devin.ai/admin/billing/usage) sleep-on-idle, wake-on-message model.
  - **Attach deadlines and two-miss stalls:** If a Planner fails to attach within 10 minutes (excluding VM disconnect time) or exits twice in a row from machine faults (not user AI-account faults), the runner closes and moves the document. After two misses in a row, the document stops claiming VMs until someone asks again (not mere page opens or another person's Retry), an operator resets the start breaker, or the document is deleted.
- **A VM that loses its connection:** Chopin holds a runner for 2 minutes for the same VM to reconnect in two cases: when nothing of its document has started yet (such as `--install-service` handing off to the service), or when its connector service restarts cleanly (for example, `systemctl --user restart chopin`) or crashes and reconnects within 90 seconds. On restart, running Planner turns, builds, and investigations end while Planner files stay on disk, builds/investigations re-queue or report machine loss, and Chat offers **Retry** to the interrupted message's sender (see [Chat](chat.md#talk-with-the-planner)). Otherwise, 90 seconds of silence or operator revocation marks the VM lost immediately; past 2 minutes any VM is lost and Chat reports dropped unsaved files.
- **Start breaker:** Each OS has its own start breaker so an image-wide fault pauses only that OS's Planners. Three consecutive machine-fault start failures across at least two documents open that OS's breaker (`waiting`, `reason: "pool-start-paused"`, stopping new VM demand while builds, investigations, and the other OS continue). After 5 minutes it probes half-open on one VM (backing off up to 1 hour); a successful attach closes it, and `POST /api/pool/start-breaker/reset` resets all OS breakers, clears two-miss stalls, and retries stalled documents with waiting messages.
- **One OS per document, and sizes:**
  - Writers choose **Linux** or **Windows** in the Chat composer until someone first asks Chopin to work on the document or at the Planner's first turn, whichever comes first; agents set `os` (`linux` default) at document creation, fixing it immediately. Afterwards, changing OS returns `409 os-fixed` (`PUT /api/documents/:id/needs`) or `os-fixed` (`set_document_needs`); create a new document for the other OS.
  - Operators set per-OS runner sizes on **Runners** (`/runners`: default 8 vCPU / 32 GB RAM; Linux 2–32 cores, Windows 4–32 cores at 4 GB/core) and monitor **Running**, **Idle**, and **Queued** counts. Chopin sends per-size CPU and memory caps (`8` CPUs / `28 GiB` for `size:8`, clamped to host) on connect and `wait_for_work` so larger fallback VMs keep the same cap; size changes roll out on the next pool deploy.
- **Fair turns.** When the pool is full, waiting work runs in turn by person (longest-since-served first, oldest per person first). Optional per-user concurrency caps (`POOL_PLANNERS_PER_USER`, `POOL_RUNS_PER_USER`) apply when set.
- **Per-requester identity.** A pool VM holds no personal GitHub login or AI keys. Every launch receives a one-hour single-repository GitHub App token crediting the requester (see [GitHub App identity](github-app-identity.md)) and scoped AI proxy stand-ins for the turn's payer (see [AI credentials](hosted-agent.md#ai-credentials)).
- **A slow database.** Before a VM takes a launch as its document's runner, the server records the lease in its database. If the database hasn't recorded it within 2 seconds, the server stops waiting: the launch keeps its place in line, and no VM is leased for the next 2 seconds. If the database was still writing that lease, the VM takes no work until the write ends and the server reads the VM's record again. Otherwise the VM's next request for work tries again. `GET /api/pool/demand` waits at most 2 seconds for the pool's state to update, then answers from what the server knows.

## Server configuration and pool API

Set `CHOPIN_OPERATORS` to comma-separated GitHub logins of operators (each must have signed in to Chopin once). Operators authenticate with a browser session or `Authorization: Bearer GITHUB_TOKEN` (where `GITHUB_TOKEN` is the operator's GitHub bearer token).

The server reads these pool settings from its environment:

| Variable                             | Default    | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| ------------------------------------ | ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CHOPIN_OPERATORS`                   | unset      | Comma-separated GitHub logins managing the pool (unset disables the pool).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POOL_DEFAULT_NEEDS`                 | `os:linux` | Comma-separated capability labels added when a document names none of that kind.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POOL_PLANNERS_PER_USER`             | unset      | Optional max concurrent Planners per person (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POOL_RUNS_PER_USER`                 | unset      | Optional max concurrent builds and investigations per person (1–100).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POOL_RUNNER_RELEASE_MINUTES`        | unset      | Idle minutes (5–120) before Chopin releases any runner with its Planner saved. Unset: Linux 5 and Windows 30 with `SNAPSHOT_IMAGES` on, or 30 for every OS with it off.                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POOL_CONNECTIONS_MAX`               | `4096`     | Most live pool connections one server process takes at once (32–100,000). Each pool VM holds at most 4.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `CHOPIN_POOL_ATTESTATION_TENANT`     | unset      | Microsoft Entra tenant ID for Azure VM managed-identity pairing (set with the next four, or none).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `CHOPIN_POOL_ATTESTATION_AUDIENCE`   | unset      | Token audience requested from the Azure Instance Metadata Service (IMDS), for example `https://management.azure.com/`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `CHOPIN_POOL_ATTESTATION_RESOURCES`  | unset      | Comma-separated allowed Azure resource group or Flexible Virtual Machine Scale Sets (VMSS) IDs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `CHOPIN_POOL_ATTESTATION_PRINCIPALS` | unset      | Comma-separated allowed user-assigned managed identity object IDs (`oid`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `CHOPIN_POOL_ATTESTATION_IDENTITIES` | unset      | Comma-separated allowed managed identity resource IDs (`xms_mirid`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `POOL_COPIER_SCALE_SET`              | unset      | The Flexible scale set whose machines copy a fork's sealed saved point, with snapshot encryption on: a machine is a copier only where the scaler mapped the VM it paired as with this set as its `scaleSet` (see [Scaler registration](pool-image-pairing.md#scaler-registration)). Unset while snapshot encryption is on: no document starts from a saved point (`409 fork-unavailable`, naming this setting). The server doesn't start where the value isn't a scale set's resource ID, lies outside `CHOPIN_POOL_ATTESTATION_RESOURCES`, or is set without the `CHOPIN_POOL_ATTESTATION_*` settings. |

### Operator and scaler endpoints

Operators and scalers manage the pool through these HTTP endpoints:

| Endpoint                                          | Auth                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ------------------------------------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/pool/pairing-keys`                     | Operator                   | Mints a one-time `chopin_pk_…` key (`{ "label", "ttlMinutes" }`, up to 60 minutes, default 15) for non-Azure VMs.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `POST /api/pool/scaler-tokens` / `DELETE .../:id` | Operator                   | Mints a `chopin_sc_…` token scoped to demand, drain, retire, and fencing (`{ "name" }`, 1–100 characters; answers `201 { "token", "id" }`). `DELETE` with its `id` revokes it (`200 { "revoked": true }`); an `id` that isn't a live token answers `404 not-found`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `POST /api/pool/status-tokens` / `DELETE .../:id` | Operator                   | Mints a read-only `chopin_ps_…` token for `GET /api/pool/machines`, `GET /api/pool/demand`, and `GET /api/pool/snapshot-storage` (`{ "name" }`, 1–100 characters; answers `201 { "token", "id" }`). `DELETE` with its `id` revokes it (`200 { "revoked": true }`); an `id` that isn't a live token answers `404 not-found`.                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `GET /api/pool/machines`                          | Operator / status          | Lists pool VMs, connection state, version, sandbox, capabilities, and active counts (no user identities).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `GET /api/pool/snapshot-storage`                  | Operator / status          | Reports what each document's saved Planner files take in the snapshot store after its last cleanup, largest first: `{ "store", "bytes", "documents": [{ "document", "repository", "bytes", "objects", "measuredAt" }] }`. With encryption on, it adds `"unreadable": { "keyUnavailable", "unopened", "measuredAt" }`: the IDs of the documents the last cleanup kept whole because it couldn't open their key or their manifests, and when it ran. See [How the snapshot store works](self-hosting.md#how-the-snapshot-store-works).                                                                                                                                                                                                                |
| `GET /api/pool/demand`                            | Operator / scaler / status | Reports per-VM state (`leased`, `builder` for a VM leased for a [base build](pool-image-bases.md), `closing`, `spent`, `resourceId`, and `closeWhy` after a runner closes: `start-deadline` for a Planner that never attached or a base build that made no base, `idle`, `max-life`, `needs-change`, `drain`, `gone`, or `built`), free room, `unplaceable` waits, `sizes`, per-OS counts, `startBreakers` (each OS's start breaker: `closed`, or `open`/`half-open` with `openedAt`, `retryAt`, `probing`), and `startBreaker`, which is `closed` while every OS's is, or else the held-back OS's (with `os`) that tries again first. Breaker-held Planners and typing wakes that may take no runner are omitted from `unplaceable` and `waiting`. |
| `POST /api/pool/start-breaker/reset`              | Operator                   | Closes every OS's start breaker, clears two-miss document stalls, and retries stalled documents with queued Chat messages.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PUT /api/pool/sizes`                             | Operator                   | Sets per-OS runner core count (`{ "linux"?: 2\|4\|8\|16\|32, "windows"?: 4\|8\|16\|32 }`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `PUT /api/pool/caps/:userId`                      | Operator                   | Sets per-user `{ "planners", "runs" }` caps.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `POST` / `DELETE /api/pool/machines/:id/drain`    | Operator / scaler          | Drains a spare or spent VM across restarts (refuses leased runners with `409 machine-leased`). `DELETE` undrains a current-size spare.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/pool/machines/:id/retire`              | Operator / scaler          | Revokes a drained, idle VM (`204`; delete VM only after `204`). Refuses busy (`409 machine-busy`), leased (`409 machine-leased`), or cleaning (`503`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/pool/machines/:id/deleted`             | Scaler                     | Says a retired or spent VM is gone, once Azure confirms that the VM and its disks are deleted: `204`, and `204` again when repeated. Refuses one in service (`409 machine-not-retired`), an operator's call (`403 scaler-required`), and an ID that isn't one of its pool machines (`404 pool-machine-not-found`). What the VM held counts as erased only from then. A server with this route answers `"poolMachineDeleted": true` from `GET /api/connector/version`. A `404` with any other code, or none, means this Chopin doesn't have the route yet: keep the report, and send it again once Chopin is upgraded.                                                                                                                               |
| `GET /api/pool/machines/:id/work`                 | Operator                   | Lists the work Chopin records on a live pool VM as `{ "work", "workHash" }` (see [Revoke a VM only if its work is unchanged](#revoke-a-vm-only-if-its-work-is-unchanged)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `POST /api/pool/machines/:id/revoke`              | Operator                   | Immediately revokes a pool VM, returning unclaimed work to the line and stopping active runs. With `{ "expectWorkHash" }` from `GET .../work`, it revokes only while the VM's work is still that list, and answers `{ "revoked": true, "work", "ended" }`; otherwise `409 work-changed` with the current `work` and `workHash`, and nothing is revoked.                                                                                                                                                                                                                                                                                                                                                                                             |
| `POST /api/pool/attestations/fence`               | Operator / scaler          | Permanently fences an Azure VM resource ID before deleting a VM that never paired (`204`, or `409 attestation-in-use` if live).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |

For example, to mint a scaler token, run this as an operator:

```sh
curl -fsS -X POST https://CHOPIN_HOST/api/pool/scaler-tokens \
  -H "Authorization: Bearer $GITHUB_TOKEN" -H "Content-Type: application/json" \
  -d '{ "name": "pool-scaler" }'
```

Replace `CHOPIN_HOST` with your Chopin server's host. `GITHUB_TOKEN` is your GitHub token as an operator. The answer is `{ "token": "chopin_sc_…", "id": "…" }`: keep `token` secret, and keep `id` to revoke it.

When Azure confirms that a retired pool VM and its disks are deleted, the scaler reports it gone:

```sh
curl -fsS -X POST https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/deleted \
  -H "Authorization: Bearer $SCALER_TOKEN" -H "Content-Type: application/json" -d '{}'
```

Replace `MACHINE_ID` with the machine's `id` from `GET /api/pool/demand`. `SCALER_TOKEN` is the scaler's `chopin_sc_…` token. The answer is `204`. No other request says that a VM is gone: retiring a machine stops its work while its VM may still exist, and removing its attestation mapping only keeps its UUID from pairing again. A server that answers `"poolMachineDeleted": true` from `GET /api/connector/version` has this route.

A pool status or scaler token used on an operator-only endpoint answers `403 operator-required`. An endpoint that can't answer now, such as while Chopin's database doesn't respond, answers `503 unavailable` with `Retry-After: 5`. A `503` doesn't say whether the request took effect, so wait that many seconds and then:

- Send a `GET`, `PUT`, or `DELETE`, or a drain, retire, deleted, revoke, or fence request, again as it was: each is safe to repeat. A repeat may answer that nothing is left to do, such as `404 not-found` for a token already revoked.
- Send a start-breaker reset again: it asks for the documents the first reset couldn't, as long as the same Chopin server process answers both. If Chopin restarted in between, it tries each waiting message again as it starts but can't promise every one, so a message that still waits may need its sender to send another.
- Mint a pairing key again: a new key for the same label replaces one not spent yet.
- Mint a scaler or status token again only if you still need one: the first request may have minted a token you never received, which nobody holds but stays active.

A request whose body isn't JSON, or whose fields don't fit the endpoint, answers `400` with `{ "error": "invalid-request", "message" }`. The `message` says up to three things that didn't fit, for example:

```text
The request doesn't fit this route: `name` needs a string; it has a field this route doesn't take (it takes only `name`).
```

- A field the endpoint declares is named in backticks, with what it needs, by a path of up to three names, such as `` `patch.mutationId` ``. Any other field, such as a key you chose in a map or one more than three levels down, is "a field".
- A field the endpoint doesn't take is never named: the message says where it is and names the fields taken there, such as ``it has a field this route doesn't take (it takes only `name`)`` or `` `patch` has a field it doesn't take (it takes only …) ``. It leaves out what's taken where the place isn't named (under a key you chose, or more than three levels down) or where the list is too long.
- An endpoint that takes more than one form of body says what didn't fit in the one form whose fields the body names. If the body names the fields of none of its forms, or of several, the message lists the forms, for example `` the body needs one of these forms: `{ needs }` or `{ os }` ``.
- The message never quotes a value the request sent.

An endpoint that takes a JSON body, such as `POST /api/pool/scaler-tokens`, answers a request with no body with `400` and `The request has no body: send its fields as JSON.` `GET` endpoints take no body.

**Azure VM attestation:** Give pool VMs a user-assigned managed identity with **no Azure role**. Chopin verifies the IMDS JSON Web Token (JWT) (`RS256`, Entra v1 issuer, audience, `oid`, `xms_mirid`, and Flexible VM `xms_az_rid`—never Uniform scale sets). Each VM pairs by attestation at most once (`409 attestation-in-use` afterward, preventing retired VMs from returning).

For Linux pool machines that use image snapshots, see [Pair Azure pool machines for snapshot images](pool-image-pairing.md).

**Capability labels:** Every pool VM must report exactly one OS (`os:linux` or `os:windows`, added automatically) and exactly one `size:CORES` label on that OS's ladder (`422 pool-labels-invalid` otherwise).

### Revoke a VM only if its work is unchanged

A revoke ends whatever work is on the VM. To end only work you've checked, read the VM's work first, then revoke it with the hash of what you read:

```sh
curl -fsS https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/work \
  -H "Authorization: Bearer $GITHUB_TOKEN"
curl -sS -X POST https://CHOPIN_HOST/api/pool/machines/MACHINE_ID/revoke \
  -H "Authorization: Bearer $GITHUB_TOKEN" -H "Content-Type: application/json" \
  -d '{ "expectWorkHash": "WORK_HASH" }'
```

Replace `MACHINE_ID` with the VM's machine ID, and `WORK_HASH` with the `workHash` the first request answered.

- **`work`** lists every piece of work Chopin records on the VM, in any state, sorted: `credential:DOCUMENT:DIGEST` (a Planner credential), `launch:LAUNCH:PROVIDER:DIGEST` (an AI launch), `investigation:INVESTIGATION@TIME`, `hold:DOCUMENT:GENERATION:FENCING:SESSIONS` (a Planner link hold), `build:DOCUMENT:BUILD`, and `lease:DOCUMENT@TIME` (its runner lease). `DIGEST` is the first 16 hex digits of the SHA-256 of the stored digest, and `SESSIONS` the same of the hold's sessions as PostgreSQL writes them as text, so a hold that takes on more work lists as a different item; `TIME` is UTC with six fractional digits and no zone, or `-` when none is stored.
- **`workHash`** is the SHA-256, in hex, of the `work` array as compact JSON.
- **The revoke** reads the work again in the same database transaction that revokes the VM. If it's no longer the list you read, it answers `409 work-changed` with the current `work` and `workHash` and revokes nothing; check the new list before you try again. Otherwise it answers `{ "revoked": true, "work", "ended" }`. `ended` is the part of `work` the revoke ended: everything except investigations and builds that had already finished.
- **A `503` that carries `ended`** means the VM is revoked, but Chopin couldn't finish ending what ran there, or turning off its database login, yet. Keep that answer's `work` and `ended`. Then send the revoke again to finish: the VM is already revoked, so the repeat ends nothing more and lists nothing. A `503` without `ended` doesn't say whether the VM was revoked, so read its work before you try again: `GET .../work` answers `404` after it's revoked.
- **A VM already revoked** answers `{ "revoked": true }` with no `ended`, as a revoke without a hash does, because this request ended nothing.

No work can be added to the VM between that read and the revoke. The revoke holds the writer lease exclusively and locks the VM's row, blocking concurrent credentials, AI launches, link holds, investigation claims, and runner leases until after revocation commits.

An already-in-flight build request placed after the revoke commits is stopped by post-revoke cleanup without appearing in `ended`. Work removed concurrently (such as an expired Planner credential) can still appear in `ended` from the revoke's read.

## Built-in coding agents

`chopin` pre-installs pinned Agent Client Protocol (ACP) agent runtimes inside each VM's sandbox tools directory (no host agent sign-in required):

| Agent                                                                                               | In its sandboxes                                              | Connect with      | Runs                               | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | ----------------- | ---------------------------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                                     | `--agent copilot` | `copilot --acp --allow-all`        | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.11.0-alpha.2`, `@bastani/atomic-acp@0.0.31-alpha.1` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

Extra arguments after `--` pass through to the agent (for example, `chopin connect --agent atomic -- --model openai/gpt-5.5`). Builds use the document's Chat model choice wherever offered (see [Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)).

To install a custom ACP agent or Planner backend, pass repeatable `--install 'COMMAND'` or `--planner-install 'COMMAND'` options (each one complete command; Linux runs in POSIX `sh`, Windows in PowerShell 5.1) and optional `--install-from DIRECTORY` (where `DIRECTORY` is a host folder mounted read-only at `/install-from` on Linux, or copied to `$env:CHOPIN_INSTALL_FROM` on Windows, during the tools build only; symlinks are refused).

Each install command runs once, while `chopin` builds the sandbox's tools:

- `chopin`'s pinned Node.js and npm are on `PATH`, and `npm_config_prefix` points at the tools, so `npm install -g PACKAGE` installs `PACKAGE` there.
- The program that `--agent`, the command after `--`, or `--planner-command` names must end up on the tools' `PATH`. `chopin` refuses a command whose program none of the install commands provides, before it pairs or builds anything.

## Install and prepare pool VM images

Pool VMs run a pinned `chopin` binary baked into their OS image—`chopin` never updates itself in place. To upgrade `chopin`, build a new image and let the scaler replace old VMs.

### Before you begin

Make sure you have the following:

- A Linux x86_64 VM or Windows 11 26H2+ x64 VM dedicated to the Chopin runner pool.
- Your Chopin server origin (`CHOPIN_URL`) and either Azure managed-identity attestation settings or an operator-minted `CHOPIN_POOL_KEY`.
- `curl` (Linux) or PowerShell (Windows) to run the verified installer.

### Install `chopin`

Install a specific version with the verified installer scripts (`install.sh` on Linux, `install.ps1` on Windows; both verify `checksums.txt` and `gh attestation verify` when `gh` is present, skippable with `CHOPIN_VERIFY_ATTESTATION=0`).

On Linux, run:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh -s -- 0.0.78
```

On Windows (PowerShell), run:

```powershell
$env:CHOPIN_VERSION = '0.0.78'
irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1 | iex
```

### 1. Prepare OS prerequisites

Complete the prerequisite setup for your VM's operating system:

- **Linux (x86_64):** Install `bubblewrap`, `slirp4netns`, `uidmap`, root-owned Microsoft eXecution Container (MXC) `lxc-exec`, and the two AppArmor profiles (`mxc-lxc-exec`, `mxc-bwrap`); no hardware virtualization is required (see [Linux pool sandboxes (MXC)](sessions/linux.md#what-a-pool-machines-image-needs)). With snapshot encryption on, also disable swap and send core dumps to files rather than programs (for example, `systemctl disable --now apport` and `kernel.core_pattern=core` under `/etc/sysctl.d/`); the service sets soft and hard core limits to `0` and withholds snapshot keys if swap is active, core dumps pipe to a program, or either core limit is non-zero.
- **Windows (x64, Windows 11 26H2+):** Create a dedicated non-administrator local user with Local Security Authority (LSA) secret auto-logon, then run `chopin windows setup --for LOCAL_USER` (where `LOCAL_USER` is that local username) from an elevated shell. Setup installs the session helper and Projected File System (ProjFS) checkout projection, turns on Host Networking Service (`Containers-HNS`) and `Client-ProjFS`, and refuses NT LAN Manager (NTLM) sign-ins to file shares machine-wide (exiting `3010` when Windows must restart). See [Windows pool sessions (MXC)](sessions/windows.md#pool-machines).

### 2. Stage the image (`chopin init`)

During the image build, run `chopin init` with `CHOPIN_URL` and the agent the pool runs:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic
```

Replace `CHOPIN_HOST` with your Chopin server's host.

`chopin init` installs MXC, runs the sandbox start check, builds every agent's tools directory, and saves the settings `chopin connect` runs at boot. It pairs nothing, installs no service, and doesn't contact the server. When it finishes, it prints the `chopin connect` command to run at boot.

To run a Planner backend of your own, or to label the machine for documents that need a tool, add those options. The Planner's program has to be installed into the tools, so give its install command too:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --planner-command PLANNER_COMMAND \
  --planner-install 'npm install -g PLANNER_PACKAGE' \
  --capability tool:cuda
```

Replace the following:

- `PLANNER_COMMAND`: the command that runs a document's Planner, such as the program `PLANNER_PACKAGE` installs.
- `PLANNER_PACKAGE`: the npm package that installs that program.

With snapshot images on, also add `--capability image:IMAGE_VERSION`, where `IMAGE_VERSION` is a version that's new for each image you build. Chopin builds each repository's base per pool image. See [Set up bases](pool-image-bases.md#set-up-bases).

On a Linux pool image with the image helper and the snapshot engine, also pass their paths and the base image size to `chopin init` alongside the preceding options:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --planner-command PLANNER_COMMAND \
  --planner-install 'npm install -g PLANNER_PACKAGE' \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --snapshot-image-size 64GiB
```

Replace the following:

- `PLANNER_COMMAND` and `PLANNER_PACKAGE`: as in the previous example.
- `SNAPSHOT_DISK`: the absolute path of the image's snapshot disk, such as `/var/lib/chopin-snapshots`, with the snapshot engine at `SNAPSHOT_DISK/engine/bin/atomic`.
- `HELPER_SOCKET`: the absolute path of the image helper's Unix socket, such as `/run/chopin-images.sock`.

Without `--planner-command`, the image's Planners don't run on the machine, so only its base builds and its pairing use these settings.

`chopin init` checks only that both paths are absolute and that the size is valid, because the disk and the socket may appear only at boot. The VM's first `chopin connect` checks the helper's socket before it pairs. When the service it installs starts, it checks the socket, and also the snapshot disk and engine if it runs Planners or builds bases. See [The snapshot disk](#the-snapshot-disk---snapshot-root).

Every option `chopin init` takes is in [Commands and environment](#commands-and-environment).

### 3. Boot and join the pool

At VM boot, connect using the prepared settings, adding only the VM name, identity, `--install-service`, and the VM's size label:

```sh
# Azure VM with user-assigned managed identity:
chopin connect --attest https://management.azure.com/ --attest-client-id CLIENT_ID \
  --name "$HOSTNAME" --capability size:8 --install-service

# Non-Azure VM with operator one-time key:
CHOPIN_POOL_KEY=PAIRING_KEY chopin connect \
  --name "$HOSTNAME" --capability size:8 --install-service
```

Replace `CLIENT_ID` with the user-assigned managed identity client ID and `PAIRING_KEY` with the operator-minted one-time `chopin_pk_…` key.

Boot registration follows these rules:

- `--install-service` checks that the agent answers within 30 seconds, pairs the VM, connects once asking for no work (so no runner is leased to a run that would leave with it), and installs and starts the background service (delegated `systemd` user service on Linux; Task Scheduler sign-in task on Windows), which takes the work.
- The VM connects to the Chopin that `CHOPIN_URL` names at boot, else to the one the image was prepared for, so one image serves any Chopin. When the two differ, `chopin` says which it connects to.
- A VM paired with one Chopin connects only to that one. Booting it with a `CHOPIN_URL` that names another is refused before anything starts; make a new VM for the other Chopin.
- A revoked or retired pool VM stops its service and never re-pairs itself.
- A pool VM holds at most 4 live connections to Chopin and opens at most 6 in any minute. Past either limit, or when the server already holds `POOL_CONNECTIONS_MAX` pool connections, Chopin answers `429` or `503` with `Retry-After`. `chopin` then waits that long, at most 10 minutes, and connects again without exiting. Without `Retry-After`, as for a person's machine at its limit of 32 connections, its waits double up to a minute, and it says Chopin's reason at each attempt.

If the server enables snapshot pairing for Linux, give `chopin init` the image helper's socket (`--image-helper`), and give `chopin connect` the VM's resource ID at boot (`--pool-resource-id`). See [Pair a Linux pool VM on first boot](pool-image-pairing.md#pair-a-linux-pool-vm-on-first-boot) for retry behavior.

## Sandbox

Every launch on a pool VM runs isolated from the host and other launches with no unsandboxed fallback (see [Isolated agent sessions](sessions/README.md)):

- **Linux:** [Linux pool sandboxes (MXC)](sessions/linux.md) (`lxc-exec`, `bubblewrap`, and AppArmor) with read-only OS and tools folders, private per-launch working folder, isolated network namespace, and cgroup v2 CPU and memory limits.
- **Windows:** [Windows pool sessions (MXC)](sessions/windows.md) (`wxc-exec.exe`) with temporary local agent account, private desktop, isolated network compartment, refused host services and NTLM sign-ins, and Windows job objects.
- **Allowlist proxy:** Outbound HTTP and HTTPS reach only Chopin, GitHub, major AI providers, Transport Layer Security (TLS) revocation hosts, standard public package and toolchain registries, and `--sandbox-host` entries (`HOST`, `*.HOST`, or `HOST:PORT`). Cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) and loopback literals are always blocked; allowlisted host loopback services resolve only through `host.chopin.internal:PORT` (where `PORT` is the host loopback port).
- **AI accounts and session store:** Launches receive scoped AI proxy stand-ins (`CHOPIN_AI_PROVIDERS`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`) routed through the local relay—never host keys. When `MACHINE_STORE_URL` is configured on Chopin, each launch gets a temporary login to its repository's PostgreSQL session database (never a shared machine database). If the machine can't set up that store, for example because npm can't install its storage adapter, its launches don't start until it can: each launch tries again, at most once a minute, and `chopin.log` and `chopin status` say why.

## Which GitHub account pushes

All Git pushes and pull requests use Chopin's GitHub App bot (`APP_SLUG[bot]`, where `APP_SLUG` is your GitHub App slug), never a personal login. Personal GitHub environment variables and Secure Shell (SSH) are stripped (`GIT_SSH_COMMAND=false`), tokens renew automatically for long builds and revoke when work ends, and every run's lifecycle bridge connects through the per-launch loopback relay with no `CHOPIN_BRIDGE_TOKEN` in the sandbox environment. See [GitHub App identity](github-app-identity.md#set-it-up).

Each launch receives a scoped Model Context Protocol (MCP) `/mcp` token (`CHOPIN_MCP_TOKEN_FILE`), requester attribution (`CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL`), and GitHub/credential handling based on its declared hosted services (`_meta["chopin/uses"]` or `--planner-uses`):

- **Default (no declarations):** Receives a 1-hour single-repository App token (`CHOPIN_GITHUB_TOKEN_FILE`, isolated `GH_CONFIG_DIR`).
- **`relay-git` (when the server advertises `gitRelay`):** Routes repository Git traffic through the per-launch loopback relay, clears any `github.com` credential helper, and provides only a narrowed App token (without `contents: write`).
- **`relay-git` + `github-tools` (when the relay pushes through Chopin's git proxy with `gitPush` and the server advertises `githubTools`):** Withholds the App token completely, omits `CHOPIN_GITHUB_TOKEN*` and `GH_CONFIG_DIR`, and sets `CHOPIN_GITHUB_TOOLS=1` so the launch uses Chopin's `/mcp` pull request tools instead of `gh`.
- **`relay-credentials`:** Keeps the real `/mcp` token and Planner credential in connector memory, omits `CHOPIN_PLANNER_TOKEN`, and writes per-launch stand-ins to `CHOPIN_MCP_TOKEN_FILE` and `CHOPIN_PLANNER_TOKEN_FILE`.

## Commands and environment

`chopin` has these commands:

| Command                                                                                                                         | What it does                                                                                                                                                                       |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `chopin init [OPTIONS]`                                                                                                         | Stages a pool image during the image build: installs MXC, runs the sandbox checks, builds the agents' tools, and saves the settings. It pairs nothing.                             |
| `chopin connect --attest AUDIENCE [--attest-client-id CLIENT_ID] --name MACHINE_NAME --capability size:CORES --install-service` | At an Azure VM's first boot: pairs it by managed identity, connects, and installs the background service.                                                                          |
| `chopin connect … --pool-resource-id RESOURCE_ID`                                                                               | At an Azure VM's first boot, when the server pairs Linux VMs through the image helper: sets the VM's full resource ID from provisioning.                                           |
| `CHOPIN_POOL_KEY=PAIRING_KEY chopin connect --name MACHINE_NAME --capability size:CORES --install-service`                      | At another VM's first boot: pairs it with an operator's one-time key, connects, and installs the background service.                                                               |
| `chopin status [--json]`                                                                                                        | Shows the server, pairing, connector, service, sandbox, capabilities, and log path.                                                                                                |
| `chopin windows setup --for LOCAL_USER`                                                                                         | On Windows, once, from an elevated shell: installs the session helper and checkout projection for `LOCAL_USER`, turns on HNS and ProjFS, and refuses NTLM sign-ins to file shares. |
| `chopin version`                                                                                                                | Prints the version.                                                                                                                                                                |
| `chopin help`                                                                                                                   | Prints the help for every command. `--help` or `-h` after a command prints that command's own help.                                                                                |

`chopin init` and `chopin connect` take the same options for what the machine runs:

| Option                                           | What it does                                                                                                                                                                                                                                                                                                                         |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `--agent AGENT_ID`                               | Runs a built-in agent: `copilot` or `atomic`. To run another ACP agent, put its command after `--` instead.                                                                                                                                                                                                                          |
| `--planner-command COMMAND`                      | Sets the command that runs document Planners on the machine, for `HARNESS=remote` servers.                                                                                                                                                                                                                                           |
| `--planner-uses SERVICE`                         | Repeatable. A hosted service the Planner command uses: `relay-git`, `github-tools` (needs `relay-git` and takes effect only where pushes route through Chopin's git proxy and the server offers pull request tools; otherwise the launch receives its GitHub token as before), or `relay-credentials`. Requires `--planner-command`. |
| `--capability LABEL`                             | Adds a capability label, such as `tool:cuda`. Repeatable. `chopin connect` also takes the machine's size, `size:CORES`; `chopin init` doesn't, because one image serves every size.                                                                                                                                                  |
| `--env KEY=VALUE`                                | Passes a non-secret environment variable to every launch. Repeatable. `PATH` and `CHOPIN_*` aren't allowed.                                                                                                                                                                                                                          |
| `--install COMMAND`, `--planner-install COMMAND` | Runs a command that installs a custom agent or Planner into the tools. Repeatable.                                                                                                                                                                                                                                                   |
| `--install-from DIRECTORY`                       | Lets the install commands read `DIRECTORY` (at `/install-from` on Linux).                                                                                                                                                                                                                                                            |
| `--sandbox-host HOST`                            | Lets launches reach `HOST`, `*.HOST`, or `HOST:PORT` through the proxy. Repeatable.                                                                                                                                                                                                                                                  |
| `--image-helper SOCKET`                          | Sets the absolute path of a Linux pool image's privileged helper socket. The VM pairs through it when Chopin has snapshot images on, and snapshots use it.                                                                                                                                                                           |
| `--snapshot-root DIRECTORY`                      | Sets the absolute path of a Linux pool image's snapshot disk, with the snapshot engine at `DIRECTORY/engine/bin/atomic`. Requires `--image-helper`.                                                                                                                                                                                  |
| `--snapshot-image-size SIZE`                     | Sets the size of a repository base image built on the machine, in bytes or GiB, such as `64GiB`: at least 1 GiB, in whole 4096-byte blocks. Requires `--snapshot-root`.                                                                                                                                                              |
| `--guest-size CPUS:MEMORY_MIB`                   | Sets each guest virtual machine's size on a Linux pool machine, such as `4:8192`. With it, repository bases are built in guest machines; see [Guest machines on a pool machine](#guest-machines-on-a-pool-machine). Requires `--snapshot-root`.                                                                                      |

A machine that `chopin init` staged runs on the settings it saved. At boot, give `chopin connect` only `--name`, `--attest`, `--attest-client-id`, `--pool-resource-id`, `--capability size:CORES`, and `--install-service`.

### Exit codes

`chopin` exits with one of these codes, as `chopin help` lists them:

| Code   | Meaning                                                                                                                                                                                                                                                                                    |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `0`    | The command succeeded.                                                                                                                                                                                                                                                                     |
| `1`    | The command ran and failed, or a value it was given can't be used, such as an `--env`, `--capability`, or `--install-from` folder that isn't valid. The message says why and what to do.                                                                                                   |
| `2`    | The command was called wrongly, for example with an unknown command, option, or built-in agent, a missing value, or no agent. The message says what to change and ends with ``Run `chopin help` for every command and option.``; with no command at all, `chopin` prints the help instead. |
| `3`    | The VM already used its pairing token, Chopin refused to pair it again after a lost answer, or the VM can't register its helper key any more. Stop retrying; the scaler replaces the VM.                                                                                                   |
| `130`  | A second Ctrl+C interrupted the command while it was stopping.                                                                                                                                                                                                                             |
| `3010` | `windows setup` enabled a Windows feature that needs a reboot. Restart, then run the same command again.                                                                                                                                                                                   |

### Server URL and state folder

These environment variables configure the `chopin` CLI:

- **`CHOPIN_URL`:** Server origin without path (`https://chopin.example`; `http://` only for loopback). Without it, `connect` uses the server saved in `config.json` (by `chopin init` or an earlier `connect`), else Chopin's own. Saved to `config.json` on `connect` and copied into the service on `--install-service`, which runs on that server.
- **`CHOPIN_HOME`:** Overrides the default state directory (`$XDG_STATE_HOME/chopin/connector` or `~/.local/state/chopin/connector`). On Windows, keep `CHOPIN_HOME` inside the pool user's `%USERPROFILE%`.
- **`CHOPIN_POOL_KEY`:** One-time `chopin_pk_…` pairing key (read from the environment only, never saved).

#### The snapshot disk (`--snapshot-root`)

When `chopin init` was given `--snapshot-root DIRECTORY`, the connector runs the snapshot engine, `DIRECTORY/engine/bin/atomic`, for Planners that receive a signed snapshot grant, and builds repository bases with that release's packages in `DIRECTORY/engine/node_modules`. Neither turns on snapshots at the server. See [Planner snapshot store](self-hosting.md#planner-snapshot-store-snapshot_store_url).

The disk's `images`, `base`, `staging`, `slots`, and `exports` folders hold image data, cache, temporary files, mount points, and guest shares. Make `images` owned by the pool user (mode `0700` or `0755`, unmodifiable by others; the image helper refuses any other owner, root included). The snapshot engine downloads bases into `images` only when every parent directory is owned by root or the pool user and no other user can rename entries in them.

When a Planner starts from its repository base (not its own saved files) with no local content changes (checked by file content, not index metadata), the connector advances it to the branch head before starting the agent:

- **Atomic copy-and-swap:** Builds a hard-linked copy in a random sibling directory recorded with the image, swapping it in only after branch, index, and files all match the new commit (so crashes leave a complete repository; failures delete the copy and start from the existing checkout, and later starts sweep any leftover copy directory).
- **Isolated Git invocation:** Runs Git with no launch credentials and an isolated git directory containing only the copy's objects, index, and files so restored repository configs, hooks, filters, file monitors, and credential helpers never execute. If the branch moved past the base commit, Chopin sends the Planner an automatic follow-up noting that repository setup didn't rerun for the newer commits.

The connector doesn't start when another user could have placed or changed these tools. Set up the pool image so that:

- The engine, `DIRECTORY/engine/bin/atomic`, is a regular file owned and executable by root, writable only by root.
- `DIRECTORY/engine/node_modules/@bastani/atomic` and every parent directory are root-owned and unmodifiable by group or other users.
- The helper socket is root-owned and accessible only to root and the socket's group. When Chopin advertises snapshot images for this OS (or can't be reached), first-boot `chopin connect` verifies the socket and its parent directories before pairing or starting, even without `--snapshot-root`. When snapshot images are off for this OS and the socket is absent or stopped, a prepared image pairs without the helper (recorded in `machine.json`) and keeps running without snapshots until the VM is replaced.
- The snapshot disk and all parent directories of the disk, engine, and helper socket are root-owned and unmodifiable by group or other users.
- `staging` on the snapshot disk belongs to the connector's user with mode `0700` (used for credential files).
- Every path is a real path (no symlinks) on a local ext4, XFS, Btrfs, or tmpfs filesystem (NFS, SMB, FUSE, and overlayfs are refused).

Key files in `CHOPIN_HOME` include `machine.json` (`0600` machine token), `config.json` (`0600` saved connect and prepared settings), `chopin.log`, `*.lock`, `mxc/` (pinned MXC, Linux tools, and launch folders), `guests/` (`0700` per-launch clones, tokens, and state, swept at exit and startup), `vm-launches/` (`0700` record of a Linux pool machine's guest machines), `git/`, and `agent-store/`.

#### Guest machines on a pool machine

When you make your Linux pool image with `chopin init --guest-size CPUS:MEMORY_MIB`, the connector builds repository bases in guest virtual machines of that size, which the image helper (`chopin init --image-helper`) starts, instead of on the host. Agents keep their sandbox. Without `--guest-size`, the connector starts no guest machine.

To build bases in guest machines, give `chopin init` the snapshot disk, the image helper, and the guest size:

```sh
CHOPIN_URL=https://CHOPIN_HOST chopin init --agent atomic \
  --capability image:IMAGE_VERSION \
  --snapshot-root SNAPSHOT_DISK \
  --image-helper HELPER_SOCKET \
  --guest-size 4:8192
```

Replace the following:

- `CHOPIN_HOST`, `IMAGE_VERSION`, `SNAPSHOT_DISK`, and `HELPER_SOCKET`: as in [Stage the image](#2-stage-the-image-chopin-init).
- `4:8192`: each guest machine's CPUs and memory in MiB. It must fit within the machine's `size:CORES`, its runners' CPU and memory budget, and the largest guest the image helper starts.

`chopin init` refuses `--guest-size` without `--snapshot-root`, because guest machines build bases under the snapshot disk.

At start, before it takes any work, the connector:

1. Stops, through the image helper, every guest machine that an earlier start recorded and didn't confirm down. It does this whether or not the image has a guest size.
2. Checks the size against the machine's `size:CORES` label and its runners' CPU and memory budget.
3. Asks the image helper whether it can start guest machines of that size.

The connector then says whether guest machines are on and, if they are off, why. To confirm, read the connector's log for the line that starts with `Guest VMs:`.

- **Per-guest proxy:** Each guest machine reaches the network only through its own connector-served proxy on its slot address, authenticated by a per-guest secret passed only in step environments and limited to agent-allowlisted hosts plus the machine's store. Every connection checks the secret (`CONNECT` for HTTPS; single-request plain HTTP with exact `Content-Length`, rejecting chunked bodies, upgrades, pipelining, and malformed request headers with lone CR/LF, folded lines, or control characters). Base-build saves scan for the secret in both raw and encoded client forms.
- A size over any bound is refused, never made smaller.
- When the guest size can't be used, or the helper's check fails, the machine builds no bases at all, rather than building them on the host.
- While a guest machine that an earlier start left isn't confirmed down, the machine builds no bases, on the host or in guests. The connector waits up to a minute for this at start, then tries again every minute for as long as it runs, and says when each is down. It stops trying, and ends any stop under way, before it lets go of its state folder.
- Before each base build, and again as its guest machine starts, the connector checks the size against the runners' budget as it is then. While the budget is smaller, no base build starts, and a build already taken ends without running.
- The record is the `vm-launches` folder in the connector's state folder. If it is a link, or a folder that another user can write, the connector reads and stops nothing it names, and builds no bases until you make it a folder that only the connector's user can write (mode `0700`).

### `chopin status --json`

`chopin status --json` outputs one stable JSON object (keys are never renamed and no tokens are included):

| Key                          | Meaning                                                                                                                                                                                                                                                                                                                 |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `protocol`        | Installed CLI version (`dev` from source) and connector protocol version (`9`).                                                                                                                                                                                                                                         |
| `server`                     | `{ origin, source }` (`CHOPIN_URL`, `config`, or `default`).                                                                                                                                                                                                                                                            |
| `machine`                    | `{ paired, label, check, accepted, login?, detail? }` (`check`: `accepted`, `revoked`, `reauthorize`, `update-required`, `unreachable`, `error`, or `not-paired`).                                                                                                                                                      |
| `connectors`                 | Active connector or stale lock entries: `pid`, `running`, `service`, `version`, `started`, `canRunPlanners`, `failures`, `waiting`, `builds`, `pool`.                                                                                                                                                                   |
| `connectors[].failures`      | Latest startup failure per agent or Planner: `kind`, `document`, `how`, `lines` (up to five recent `stderr` lines as `{ source, text }`: `launcher` for MXC `lxc-exec` or `bwrap` first, else `backend`; scrubbed of launch secrets and terminal controls, ≤300 chars each), `at`, `retryAt`, optional `stopped: true`. |
| `pool`                       | `true` (every machine is a pool machine).                                                                                                                                                                                                                                                                               |
| `capabilities`               | Advertised capabilities (`os:*`, `arch:*`, plus `--capability` labels).                                                                                                                                                                                                                                                 |
| `service`                    | `{ state, manager, definition, log, notes, pid?, running?, installed? }` (or `{ state: "unknown", detail }`).                                                                                                                                                                                                           |
| `sandbox`                    | `{ engine, ... }` (`mxc`, `windows`, or `none` with `reason` and optional `fix`; includes `imageBuild` and Windows `guest: "windows"`).                                                                                                                                                                                 |
| `windows`                    | Windows only: `helper`, `projection`, `projectedFileSystem`, `smbNtlm` (`blocked` / `allowed` with `exceptions`, `unsupported`, or `unreadable`), and `signIn` (`account`, `computer`, `session`, `autoLogon`, `plainPassword`).                                                                                        |
| `log`, `baseDir`             | Service log file path and active state directory.                                                                                                                                                                                                                                                                       |
| `serviceRuns`, `lastConnect` | Saved `ConnectSettings` for the service and most recent `connect`, or `null`.                                                                                                                                                                                                                                           |

## Troubleshoot

Use these sections when a document's Planner doesn't start on the pool, or a `chopin` command stops with an error.

### A Planner can't start

When a document's Planner fails to start repeatedly, Chat shows **This session can't start**, then Chopin's reason: the kind of failure and how the launch ended. The last line says **Waiting since TIME.** when no machine has answered yet, or **Last tried at TIME.** after a launch ended, where `TIME` is the local time, such as 6:29 PM. Beside the Planner's name, its presence reads **Can't start**. `chopin status` on the VM shows up to five recent `stderr` lines—sandbox launcher errors (`bwrap:`, `lxc-exec`) first, scrubbed of launch secrets—and the connector reports them to Chopin when Chopin accepts them. Launch output never goes to the connector terminal or `chopin.log`. Check `chopin status` and the VM's `chopin.log`.

When the pool image helper finds a Planner's saved image too large to check (whether called by the connector or Atomic), the Planner stops rather than retrying on a loop. Atomic 0.11.0 and later report `image-over-limit`; earlier releases report `image-too-large` (treated like a full disk and retried).

A stopped Planner starts again only when someone asks for it in Chopin. `chopin.log` and `chopin status` show `Stopped the Planner for DOCUMENT:` followed by the helper's plain one-line size/limit message — or, when the message isn't a single plain printable-ASCII line without file paths, a generic message stating the helper found the image too large to check (with its error code) and pointing to the helper's service logs — while Chopin receives only a generic start failure. Saves refused as too large report as too large to save.

A Planner also stops this way when Chopin refuses its GitHub token or its Planner credential. `chopin.log` and `chopin status` then show `Stopped the Planner for DOCUMENT:` followed by Chopin's reason. While stopped, the Planner stays on its machine but doesn't run there, and the machine tells Chopin so: a stopped Planner is never counted as running. Asking for it again in Chopin starts it once more, and it stops again if it's refused again.

### CLI error messages

The following table lists common `chopin` CLI errors and how to resolve them:

| Message starts with                                                     | What to do                                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `Unknown command: …`                                                    | Run `chopin help` to see the commands.                                                                                                                                                                                                                                                                                                       |
| `chopin init needs an agent` or `chopin connect needs an agent`         | Add `--agent copilot` or `--agent atomic`, or put your ACP agent's command after `--`.                                                                                                                                                                                                                                                       |
| `curl or wget is required`                                              | Install `curl`, then re-run the installer.                                                                                                                                                                                                                                                                                                   |
| `could not download`                                                    | Check network access and `HTTPS_PROXY`, then retry.                                                                                                                                                                                                                                                                                          |
| `… isn't writable by you`                                               | Fix ownership on the install folder, then retry.                                                                                                                                                                                                                                                                                             |
| `… is not on your PATH`                                                 | Add the printed directory to `PATH`.                                                                                                                                                                                                                                                                                                         |
| `… can't run Chopin's work`                                             | Read the printed reason. Linux pool VMs need x86_64 with MXC/AppArmor; Windows needs Windows 11 26H2+ x64.                                                                                                                                                                                                                                   |
| `chopin runs … of its own and doesn't know how to install it`           | Add `--install 'COMMAND'` (or `--planner-install 'COMMAND'`) to `chopin init`.                                                                                                                                                                                                                                                               |
| `Can't reach Chopin at …`                                               | Check `CHOPIN_URL`, network connectivity, and proxy settings.                                                                                                                                                                                                                                                                                |
| `… pool pairing key in CHOPIN_POOL_KEY, which isn't set`                | Set `CHOPIN_POOL_KEY` to an operator-minted key, or pass `--attest AUDIENCE` on Azure.                                                                                                                                                                                                                                                       |
| `Chopin refused the pool pairing key`                                   | Key was spent, expired, or minted for another label; mint a new one.                                                                                                                                                                                                                                                                         |
| `… speaks connector protocol …`                                         | Rebuild the pool VM image with the `chopin` version named in the message.                                                                                                                                                                                                                                                                    |
| `… didn't answer ACP initialize`                                        | Agent failed to start inside its sandbox; check `--install` commands and `chopin.log`.                                                                                                                                                                                                                                                       |
| `Couldn't build …`                                                      | Fix the failing `--install`, `--planner-install`, or `--install-from` folder and rebuild.                                                                                                                                                                                                                                                    |
| `… has no …`                                                            | Install command didn't place the expected executable on `PATH` inside the tools folder.                                                                                                                                                                                                                                                      |
| `This machine is already paired with …`                                 | `--name` applies only on first pairing; replace the VM or pair a new machine.                                                                                                                                                                                                                                                                |
| `This machine is paired with …, and this connect would connect it to …` | A pool VM stays with the Chopin it paired with. Boot it without `CHOPIN_URL`, or make a new VM for the other Chopin.                                                                                                                                                                                                                         |
| `The agent command saved in … can't run` (or `The Planner command …`)   | The saved settings were edited by hand. Run the command the message gives, which saves them again: on an image made by `chopin init`, `chopin connect --capability size:CORES --install-service` (or make the image again with `chopin init`); otherwise `chopin connect` with this machine's `--agent` and options and `--install-service`. |
| `… --planner-command has an empty word`                                 | Give `--planner-command` a command with no empty quoted word, such as `--planner-command 'my-planner --acp'`.                                                                                                                                                                                                                                |

When an agent never starts because its sandbox couldn't start it, `… didn't answer ACP initialize` gives MXC's error in full (up to 2,000 characters), not cut to 200: what failed, the call that failed and its code (a Windows HRESULT also includes its Win32 error, as in `0x8007065f, Win32 error 1631 ERROR_CREATE_FAILED`), and what MXC says to do.

## What's next

Continue with these guides:

- Configure Linux sandbox isolation in [Linux pool sandboxes (MXC)](sessions/linux.md).
- Configure Windows isolation sessions in [Windows pool sessions (MXC)](sessions/windows.md).
- Review server environment settings and deployment steps in [Self-hosting](self-hosting.md).
