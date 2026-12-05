# Hosted runner pool and `chopin` CLI

Chopin runs remote Planners, codebase investigations, and builds on a server-owned pool of Linux and Windows virtual machines. People using Chopin do not install the `chopin` CLI or connect their own computers; operators build pool VM images and run `chopin` on each VM.

Every pool VM makes outbound HTTPS requests only—Chopin never connects inward to a VM.

## The pool

All pool VMs pull Planners, builds, and investigations from one line:

- **One VM per document (runner).** The first launch for a document claims an idle VM matching the document's OS (`os:linux` by default, or `os:windows`) and capability needs, leasing it as that document's **runner**. Every Planner turn, investigation, and build for that document runs there—each in its own isolated sandbox—and nothing of any other document runs there.
- **Runner lifecycle.** A runner releases after 30 minutes idle with its Planner saved (`POOL_RUNNER_RELEASE_MINUTES`, 5–120; or 4 hours if unsaved), or as soon as nothing of its document is left to do there once nobody has used the document for 30 minutes (a Planner with files it hasn't saved stays until it saves, or until the 4-hour bound releases it and tells its people what was dropped), closes 12 hours after its lease or when its document comes to need a capability the VM lacks, and becomes **spent** once all active work finishes. A closing runner only stops taking new work: a turn, build, or investigation under way there runs to its end however long, then its Planner saves and stops, and the document's next message or build wakes on another runner, which resumes the Planner from its saved state with nothing said in Chat. No timer cuts work under way: the idle release, the 4-hour unsaved bound, and a closing runner's time to save all count from the end of the last turn or run. This follows a [Devin](https://docs.devin.ai) session: it sleeps when idle ("Devin sleeps automatically after 5 minutes of inactivity by default. Some sessions, such as those on Windows or GPU machines, may sleep after 30 minutes of inactivity instead", with a timeout an enterprise sets "between 5 and 120 minutes"), "you can wake the session up at any time by sending another message", and it runs as long as its work does. Spent VMs never take work again; the autoscaler drains, retires, and replaces them. A runner whose VM's last connection ends before anything of its document started there (no build or investigation claimed, no Planner attached) is kept for 2 minutes for the same VM to connect again, as a VM's boot does when its one-shot `--install-service` connection hands over to the service; what it was given is offered again there, and past 2 minutes it is lost as any VM is. If a Planner fails to attach within 10 minutes (not counted while its VM is away)—or exits before attaching twice in a row due to a machine fault—the runner closes and the document moves to another machine (user AI-account faults keep the runner until the 10-minute deadline). After 2 misses in a row, the document stops taking new machines until someone asks again (opening the document isn't asking, however long it sat unused), an operator resets the start breaker, or the document is deleted.
- **Start breaker.** After 3 consecutive runner start failures across at least 2 documents (machine faults only, never user AI-account errors), the pool's start breaker opens: waiting Planners pause (`waiting`, `reason: "pool-start-paused"`) and stop requesting new VMs while builds and investigations continue. After 5 minutes it goes half-open and tests one Planner on one VM (backing off up to 1 hour on failure). Any attaching Planner or an operator calling `POST /api/pool/start-breaker/reset` closes the breaker, clears 2-miss stalls, and retries stalled documents with waiting messages.
- **One OS per document, and sizes.** Writers choose **Linux** or **Windows** in the Chat composer until the document's Planner starts: its first message to the Planner, or its first turn, whichever comes first. Agents choose it when they create a document (`os` on `create_document` and on each `orchestrate` `open` document, `linux` by default), and the OS of a document an agent creates is fixed from creation. Once fixed, the document's needs name its OS (`os:linux` or `os:windows`, the pool default where they named none), and a request to change it gets `409 os-fixed` (`PUT /api/documents/:id/needs`) or `os-fixed` (`set_document_needs`). To use the other OS, start a new document. On the **Runners** page (`/runners`), operators set each OS's runner size (default 8 vCPU and 32 GB RAM; Linux 2–32 cores, Windows 4–32 cores, at 4 GB per core) and monitor **Running**, **Idle**, and **Queued** counts. Chopin sends every pool VM the CPU and memory limits for its `size:<cores>` label on connect and `wait_for_work` (8 CPUs and 28 GiB for `size:8`, clamped to the host), so a VM with extra RAM from an instance-mix fallback gets the same cap. New sizes reach VMs on the next pool deploy; until then, the **Runners** page notes how many VMs still run at another size.
- **Fair turns.** When the pool is full, waiting work runs in turn by person (longest-since-served first, oldest per person first). Optional per-user concurrency caps (`POOL_PLANNERS_PER_USER`, `POOL_RUNS_PER_USER`) apply when set.
- **Per-requester identity.** A pool VM holds no personal GitHub login or AI keys. Every launch receives a 1-hour single-repository GitHub App token crediting the requester ([GitHub App identity](github-app-identity.md)) and scoped AI proxy stand-ins for the turn's payer ([AI credentials](hosted-agent.md#ai-credentials)).

## Server configuration and pool API

Set `CHOPIN_OPERATORS` to comma-separated GitHub logins of operators (each must have signed in to Chopin once). Operators authenticate with a browser session or `Authorization: Bearer <GitHub token>`.

| Variable                             | Default    | Purpose                                                                                  |
| ------------------------------------ | ---------- | ---------------------------------------------------------------------------------------- |
| `CHOPIN_OPERATORS`                   | unset      | Comma-separated GitHub logins managing the pool (unset disables the pool).               |
| `POOL_DEFAULT_NEEDS`                 | `os:linux` | Comma-separated capability labels added when a document names none of that kind.         |
| `POOL_PLANNERS_PER_USER`             | unset      | Optional max concurrent Planners per person (1–100).                                     |
| `POOL_RUNS_PER_USER`                 | unset      | Optional max concurrent builds and investigations per person (1–100).                    |
| `POOL_RUNNER_RELEASE_MINUTES`        | `30`       | Minutes a runner stays idle with its Planner saved before it is released (5–120).        |
| `CHOPIN_POOL_ATTESTATION_TENANT`     | unset      | Entra tenant ID for Azure VM managed-identity pairing (set with the next four, or none). |
| `CHOPIN_POOL_ATTESTATION_AUDIENCE`   | unset      | Token audience requested from IMDS (`https://management.azure.com/`).                    |
| `CHOPIN_POOL_ATTESTATION_RESOURCES`  | unset      | Comma-separated allowed Azure resource group or Flexible VMSS IDs.                       |
| `CHOPIN_POOL_ATTESTATION_PRINCIPALS` | unset      | Comma-separated allowed user-assigned managed identity object IDs (`oid`).               |
| `CHOPIN_POOL_ATTESTATION_IDENTITIES` | unset      | Comma-separated allowed managed identity resource IDs (`xms_mirid`).                     |

### Operator and scaler endpoints

| Endpoint                                          | Auth                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /api/pool/pairing-keys`                     | Operator                   | Mints a one-time `chopin_pk_…` key (`{ "label", "ttlMinutes" }`, up to 60 min, default 15) for non-Azure VMs.                                                                                                                                                                                                                                                                                                                              |
| `POST /api/pool/scaler-tokens` / `DELETE .../:id` | Operator                   | Mints or revokes a `chopin_sc_…` token scoped to demand, drain, retire, and fencing.                                                                                                                                                                                                                                                                                                                                                       |
| `POST /api/pool/status-tokens` / `DELETE .../:id` | Operator                   | Mints or revokes a read-only `chopin_ps_…` token for `GET /api/pool/machines` and `GET /api/pool/demand`.                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/pool/machines`                          | Operator / status          | Lists pool VMs, connection state, version, sandbox, capabilities, and active counts (no user identities).                                                                                                                                                                                                                                                                                                                                  |
| `GET /api/pool/demand`                            | Operator / scaler / status | Reports per-VM state (`leased`, `closing`, `spent`, `resourceId`, and `closeWhy` once a runner closes: `start-deadline` for a Planner that never attached, `idle`, `max-life`, `needs-change`, `drain` or `gone`), free room, `unplaceable` waits, `sizes`, per-OS counts, and `startBreaker` (`closed`, or `open`/`half-open` with `openedAt`, `retryAt`, `probing`; breaker-held Planners are omitted from `unplaceable` and `waiting`). |
| `POST /api/pool/start-breaker/reset`              | Operator                   | Closes the pool start breaker, clears 2-miss document stalls, and retries stalled documents with queued Chat messages.                                                                                                                                                                                                                                                                                                                     |
| `PUT /api/pool/sizes`                             | Operator                   | Sets per-OS runner core count (`{ "linux"?: 2\|4\|8\|16\|32, "windows"?: 4\|8\|16\|32 }`).                                                                                                                                                                                                                                                                                                                                                 |
| `PUT /api/pool/caps/:userId`                      | Operator                   | Sets per-user `{ "planners", "runs" }` caps.                                                                                                                                                                                                                                                                                                                                                                                               |
| `POST` / `DELETE /api/pool/machines/:id/drain`    | Operator / scaler          | Drains a spare or spent VM across restarts (refuses leased runners with `409 machine-leased`). `DELETE` undrains a current-size spare.                                                                                                                                                                                                                                                                                                     |
| `POST /api/pool/machines/:id/retire`              | Operator / scaler          | Revokes a drained, idle VM (`204`; delete VM only after `204`). Refuses busy (`409 machine-busy`), leased (`409 machine-leased`), or cleaning (`503`).                                                                                                                                                                                                                                                                                     |
| `POST /api/pool/machines/:id/revoke`              | Operator                   | Immediately revokes a pool VM, returning unclaimed work to the line and stopping active runs.                                                                                                                                                                                                                                                                                                                                              |
| `POST /api/pool/attestations/fence`               | Operator / scaler          | Permanently fences an Azure VM resource ID before deleting a VM that never paired (`204`, or `409 attestation-in-use` if live).                                                                                                                                                                                                                                                                                                            |

**Azure VM attestation:** Give pool VMs a user-assigned managed identity with **no Azure role**. Chopin verifies the IMDS JWT (`RS256`, Entra v1 issuer, audience, `oid`, `xms_mirid`, and Flexible VM `xms_az_rid`—never Uniform scale sets). Each VM pairs by attestation at most once (`409 attestation-in-use` afterward, preventing retired VMs from returning).

**Capability labels:** Every pool VM must report exactly one OS (`os:linux` or `os:windows`, added automatically) and exactly one `size:<cores>` on that OS's ladder (`422 pool-labels-invalid` otherwise).

## Built-in coding agents

`chopin` pre-installs pinned agent runtimes inside each VM's sandbox tools directory (no host agent sign-in required):

| Agent                                                                                               | In its sandboxes                               | Connect with      | Runs                               | Tested with Chopin |
| --------------------------------------------------------------------------------------------------- | ---------------------------------------------- | ----------------- | ---------------------------------- | ------------------ |
| [GitHub Copilot CLI](https://docs.github.com/en/copilot/reference/copilot-cli-reference/acp-server) | `@github/copilot@1.0.114`                      | `--agent copilot` | `copilot --acp --allow-all`        | Yes                |
| [Atomic](https://github.com/bastani-inc/atomic-acp)                                                 | `atomic@0.10.31`, `@bastani/atomic-acp@0.0.30` | `--agent atomic`  | `ATOMIC_ACP_HEADLESS=1 atomic-acp` | Yes                |

Extra arguments after `--` pass through to the agent (for example `chopin connect --agent atomic -- --model openai/gpt-5.5`). Builds use the document's Chat model choice wherever offered ([Which model a build runs](implementation-lifecycle.md#which-model-a-build-runs)).

To install a custom ACP agent or Planner backend, pass repeatable `--install '<cmd>'` / `--planner-install '<cmd>'` commands (each one complete command; Linux runs in POSIX `sh`, Windows in PowerShell 5.1) and optional `--install-from <dir>` (mounted read-only at `/install-from` during build only; symlinks refused).

## Install and prepare pool VM images

Pool VMs run a pinned `chopin` binary baked into their OS image—`chopin` never updates itself in place. To upgrade `chopin`, build a new image and let the scaler replace old VMs.

Install a specific version with the verified installer scripts (`install.sh` on Linux, `install.ps1` on Windows; both verify `checksums.txt` and `gh attestation verify` when `gh` is present, skippable with `CHOPIN_VERIFY_ATTESTATION=0`):

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | sh -s -- 0.0.71
```

```powershell
$env:CHOPIN_VERSION = '0.0.71'
irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1 | iex
```

### 1. Prepare OS prerequisites

- **Linux (x86_64):** Install `bubblewrap`, `slirp4netns`, `uidmap`, root-owned MXC `lxc-exec`, and the two AppArmor profiles (`mxc-lxc-exec`, `mxc-bwrap`). No hardware virtualization is required. See [Linux pool sandboxes](sessions/linux.md#what-a-pool-machines-image-needs).
- **Windows (x64, Windows 11 26H2+):** Create a dedicated non-admin local user with LSA-secret auto-logon, then run `chopin windows setup --for <user>` from an elevated shell (installs the session helper, ProjFS projection, `Containers-HNS`, `Client-ProjFS`, and blocks NTLM file shares by default; exits `3010` when Windows must restart). See [Windows pool sessions](sessions/windows.md#pool-machines).

### 2. Stage the image (`--prepare`)

Run `chopin connect --prepare` during image build with `CHOPIN_URL` and all agent, Planner, `--env`, `--install`, `--install-from`, `--sandbox-host`, and non-size `--capability` flags:

```sh
CHOPIN_URL=https://chopin.example chopin connect --prepare \
  --agent atomic \
  --planner-command "my-planner" \
  --capability tool:verus
```

`--prepare` installs MXC, runs the sandbox start check, builds every agent's tools directory, and saves settings without pairing or contacting the server.

### 3. Boot and join the pool

At VM boot, connect using the prepared settings, adding only the VM name, identity, `--install-service`, and the VM's size label:

```sh
# Azure VM with user-assigned managed identity:
chopin connect --attest https://management.azure.com/ --attest-client-id <client-id> \
  --name "$HOSTNAME" --capability size:8 --install-service

# Non-Azure VM with operator one-time key:
CHOPIN_POOL_KEY=chopin_pk_… chopin connect \
  --name "$HOSTNAME" --capability size:8 --install-service
```

- `--install-service` pairs the VM and connects once, asking for no work, so no runner is leased to a run that would leave with it. It then runs an agent startup check inside the sandbox and installs and starts the background service (delegated `systemd` user service on Linux; Task Scheduler sign-in task on Windows), which takes the work.
- `--pool` (on `connect`) and `--block-ntlm` (on `windows setup`) are always on by default and accepted as silent no-ops for one release while existing image scripts drop them.
- A revoked or retired pool VM stops its service and never re-pairs itself.

## Sandbox

Every launch on a pool VM runs isolated from the host and other launches with no unsandboxed fallback (see [Isolated agent sessions](sessions/README.md)):

- **Linux:** [MXC sandbox](sessions/linux.md) (`lxc-exec` + bubblewrap + AppArmor) with read-only OS/tools folders, private per-launch working folder, isolated network namespace, and cgroup v2 CPU/memory limits.
- **Windows:** [Windows isolation session](sessions/windows.md) (`wxc-exec.exe`) with temporary local agent account, private desktop, isolated network compartment, blocked host services/NTLM, and Windows job objects.
- **Allow-list proxy:** Outbound HTTP/HTTPS reaches only Chopin, GitHub, major AI providers, TLS revocation hosts, standard public package/toolchain registries, and `--sandbox-host` entries (`host`, `*.host`, or `host:port`). Cloud metadata (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) and loopback literals are always blocked; allow-listed host loopback services resolve only via `host.chopin.internal:<port>`.
- **AI accounts and session store:** Launches receive scoped AI proxy stand-ins (`CHOPIN_AI_PROVIDERS`, `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `COPILOT_GITHUB_TOKEN`) routed through the local relay—never host keys. When `MACHINE_STORE_URL` is configured on Chopin, each launch gets a temporary login to its repository's PostgreSQL session database (never a shared machine database).

## Which GitHub account pushes

All Git pushes and pull requests use Chopin's GitHub App bot (`<app>[bot]`), never a personal login. Each launch receives a 1-hour single-repository App token (`CHOPIN_GITHUB_TOKEN_FILE`, isolated `GH_CONFIG_DIR`), a scoped `/mcp` token (`CHOPIN_MCP_TOKEN_FILE`), and requester attribution (`CHOPIN_STARTER_LOGIN`, `CHOPIN_STARTER_NAME`, `CHOPIN_STARTER_EMAIL`). Personal GitHub env vars and SSH are stripped (`GIT_SSH_COMMAND=false`). Tokens renew automatically for long builds and revoke when work ends. See [GitHub App identity](github-app-identity.md#set-it-up).

## Commands and environment

| Command                                                                                                                         | What it does                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `chopin connect --prepare [OPTIONS]`                                                                                            | Stage MXC, run sandbox checks, build agent tools, and save settings for an image (pairs nothing).                                              |
| `chopin connect --attest AUDIENCE [--attest-client-id CLIENT_ID] --name MACHINE_NAME --capability size:CORES --install-service` | Pair an Azure pool VM by managed identity, connect, and install the background service.                                                        |
| `CHOPIN_POOL_KEY=… chopin connect --name MACHINE_NAME --capability size:CORES --install-service`                                | Pair a pool VM with an operator one-time key, connect, and install the background service.                                                     |
| `chopin connect … --agent AGENT_ID`                                                                                             | Use a built-in agent (`copilot` or `atomic`), or pass a custom ACP command after `--`.                                                         |
| `chopin connect … --planner-command COMMAND`                                                                                    | Set the Planner backend command for `HARNESS=remote` servers.                                                                                  |
| `chopin connect … --capability LABEL`                                                                                           | Advertise a capability label (`size:CORES`, `tool:verus`; repeatable).                                                                         |
| `chopin connect … --env KEY=VALUE`                                                                                              | Pass an extra non-secret env var to launches (`PATH` and `CHOPIN_*` forbidden; repeatable).                                                    |
| `chopin connect … --install COMMAND` / `--planner-install COMMAND`                                                              | Build commands for custom agents or Planners (repeatable).                                                                                     |
| `chopin connect … --install-from DIRECTORY`                                                                                     | Host folder mounted read-only at `/install-from` during tools build.                                                                           |
| `chopin connect … --sandbox-host HOST`                                                                                          | Allow an extra outbound host or `HOST:PORT` through the proxy (repeatable).                                                                    |
| `chopin status [--json]`                                                                                                        | Show server, pairing, connector, service, sandbox, capabilities, and log path.                                                                 |
| `chopin windows setup --for LOCAL_USER`                                                                                         | Windows: install the session helper and checkout projection for `LOCAL_USER`, turn on HNS and ProjFS, and refuse NTLM sign-ins to file shares. |
| `chopin version` / `chopin help`                                                                                                | Print version or CLI help.                                                                                                                     |

### Server URL and state folder

- **`CHOPIN_URL`:** Server origin without path (`https://chopin.example`; `http://` only for loopback). Saved to `config.json` on `connect` and copied into the service on `--install-service`.
- **`CHOPIN_HOME`:** Overrides the default state directory (`$XDG_STATE_HOME/chopin/connector` or `~/.local/state/chopin/connector`). On Windows, keep `CHOPIN_HOME` inside the pool user's `%USERPROFILE%`.
- **`CHOPIN_POOL_KEY`:** One-time `chopin_pk_…` pairing key (read from env only, never saved).

Key files in `CHOPIN_HOME`: `machine.json` (`0600` machine token), `config.json` (`0600` saved connect/prepared settings), `chopin.log`, `*.lock`, `mxc/` (pinned MXC, Linux tools, launch folders), `guests/` (`0700` per-launch clones/tokens/state, swept at exit and startup), `git/`, and `agent-store/`.

### `chopin status --json`

Outputs one stable JSON object (keys are never renamed; no tokens included):

| Key                          | Meaning                                                                                                                                                                                                                                                                                                           |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `version`, `protocol`        | Installed CLI version (`dev` from source) and connector protocol version (`8`).                                                                                                                                                                                                                                   |
| `server`                     | `{ origin, source }` (`CHOPIN_URL`, `config`, or `default`).                                                                                                                                                                                                                                                      |
| `machine`                    | `{ paired, label, check, accepted, login?, detail? }` (`check`: `accepted`, `revoked`, `reauthorize`, `update-required`, `unreachable`, `error`, or `not-paired`).                                                                                                                                                |
| `connectors`                 | Active connector or stale lock entries: `pid`, `running`, `service`, `version`, `started`, `canRunPlanners`, `failures`, `waiting`, `builds`, `pool`.                                                                                                                                                             |
| `connectors[].failures`      | Latest startup failure per agent or Planner: `kind`, `document`, `how`, `lines` (up to 5 recent `stderr` lines as `{ source, text }`: `launcher` for MXC `lxc-exec`/`bwrap` first, else `backend`; scrubbed of launch secrets and terminal controls, ≤300 chars each), `at`, `retryAt`, optional `stopped: true`. |
| `pool`                       | `true` (every machine is a pool machine).                                                                                                                                                                                                                                                                         |
| `capabilities`               | Advertised capabilities (`os:*`, `arch:*`, plus `--capability` labels).                                                                                                                                                                                                                                           |
| `service`                    | `{ state, manager, definition, log, notes, pid?, running?, installed? }` (or `{ state: "unknown", detail }`).                                                                                                                                                                                                     |
| `sandbox`                    | `{ engine, ... }` (`mxc`, `windows`, or `none` with `reason` and optional `fix`; includes `imageBuild` and Windows `guest: "windows"`).                                                                                                                                                                           |
| `windows`                    | Windows only: `helper`, `projection`, `projectedFileSystem`, `smbNtlm` (`blocked` / `allowed` with `exceptions`, `unsupported`, or `unreadable`), and `signIn` (`account`, `computer`, `session`, `autoLogon`, `plainPassword`).                                                                                  |
| `log`, `baseDir`             | Service log file path and active state directory.                                                                                                                                                                                                                                                                 |
| `serviceRuns`, `lastConnect` | Saved `ConnectSettings` for the service and most recent `connect`, or `null`.                                                                                                                                                                                                                                     |

## Can't connect to a machine

When a document's Planner fails to start repeatedly, Chat displays **Can't start on the pool** (or **Can't connect to the pool**) with the classified failure kind and exit code. `chopin status` on the VM shows up to 5 recent `stderr` lines—sandbox launcher errors (`bwrap:`, `lxc-exec`) first, scrubbed of launch secrets—and the connector reports them to Chopin when accepted (`takesLines`). Launch output never goes to the connector terminal or `chopin.log`. Check `chopin status` and the VM's `chopin.log`.

## Troubleshooting

| Message starts with                                           | What to do                                                                                                 |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `curl or wget is required`                                    | Install `curl`, then rerun the installer.                                                                  |
| `could not download`                                          | Check network access and `HTTPS_PROXY`, then retry.                                                        |
| `… isn't writable by you`                                     | Fix ownership on the install folder, then retry.                                                           |
| `… is not on your PATH`                                       | Add the printed directory to `PATH`.                                                                       |
| `… can't run Chopin's work`                                   | Read the printed reason. Linux pool VMs need x86_64 with MXC/AppArmor; Windows needs Windows 11 26H2+ x64. |
| `chopin runs … of its own and doesn't know how to install it` | Add `--install 'COMMAND'` (or `--planner-install 'COMMAND'`) during `--prepare`.                           |
| `Can't reach Chopin at …`                                     | Check `CHOPIN_URL`, network connectivity, and proxy settings.                                              |
| `… pool pairing key in CHOPIN_POOL_KEY, which isn't set`      | Set `CHOPIN_POOL_KEY` to an operator-minted key, or pass `--attest AUDIENCE` on Azure.                     |
| `Chopin refused the pool pairing key`                         | Key was spent, expired, or minted for another label; mint a new one.                                       |
| `… speaks connector protocol …`                               | Rebuild the pool VM image with the `chopin` version named in the message.                                  |
| `… didn't answer ACP initialize`                              | Agent failed to start inside its sandbox; check `--install` commands and `chopin.log`.                     |
| `Couldn't build …`                                            | Fix the failing `--install`, `--planner-install`, or `--install-from` folder and rebuild.                  |
| `… has no …`                                                  | Install command did not place the expected executable on `PATH` inside the tools folder.                   |
| `This machine is already paired with …`                       | `--name` applies only on first pairing; replace the VM or pair a new machine.                              |

Where an agent never started because its sandbox couldn't start it, `… didn't answer ACP initialize` gives MXC's error whole (up to 2,000 characters), not cut to 200: what failed, the call that failed and its code (a Windows HRESULT also with its Win32 error, as in `0x8007065f, Win32 error 1631 ERROR_CREATE_FAILED`), and what MXC says to do.
