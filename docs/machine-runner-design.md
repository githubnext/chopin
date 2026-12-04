# Machine runner design

> **Status note:** This design record tracks planned machine features not yet shipped: `.chopin/blueprint.yaml` snapshots and live VM desktop/browser views. Automatic idle-gated connector updates and one-command `chopin setup` were planned for people's own machines, which Chopin no longer runs: every machine is a pool machine the server owns, made from an image and replaced rather than updated (see [Run a pool machine](chopin-cli.md#run-a-pool-machine)).
>
> Isolation for runs and Planners has shipped on **Linux MXC sandboxes** ([Agents in Linux MXC sandboxes](sessions/linux.md)) and **Windows isolation sessions via MXC** ([Agents in Windows sessions](sessions/windows.md))—see [Isolated agent sessions](sessions/README.md). An earlier release ran each launch on a person's own Linux machine in an NVX microVM. User AI accounts and repository-scoped GitHub App tokens have also shipped (see [Hosted agent](hosted-agent.md#ai-credentials) and [GitHub App identity](github-app-identity.md)).

## Status at a glance

| Stage | Topic                                  | Status                                                                                                                                       |
| ----- | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| 1     | Automatic idle-gated connector updates | Superseded: pool machines are replaced by a new image, never updated                                                                         |
| 2     | One-command `chopin setup`             | Superseded: an operator pairs pool machines, by key or by a VM's identity                                                                    |
| 3 & 4 | Isolated runs                          | **Shipped** via [Linux MXC sandboxes](sessions/linux.md) and [Windows isolation sessions](sessions/windows.md), with no unsandboxed fallback |
| 5     | `.chopin/blueprint.yaml` and snapshots | Planned (design below)                                                                                                                       |
| 6     | Desktop, Chrome, live view, recordings | Planned (design below)                                                                                                                       |
| 7     | Pool machines the server owns          | **Shipped** (design below; see [The pool](chopin-cli.md#the-pool))                                                                           |

## Goal

Connecting a machine to Chopin should take one command with minimal prompts. Work on that machine must stay isolated from the owner's personal files, credentials, and network. Once connected, the background service should update itself automatically while idle without interrupting active builds or Planners.

## Reference systems

This roadmap builds on ideas from four reference systems reviewed in November 2026:

- **Devin (blueprints, Outposts, computer use):** Dedicated VM per session; `.chopin/blueprint.yaml` with `initialize`, `maintenance`, `knowledge`, and `clone`; outbound-only worker connections; and VM desktop/Chrome CDP (port 29229) with live viewing and test recordings.
- **Microsandbox and smolvm:** Early microVM runtimes evaluated before NVX (a Microsandbox 0.7.13 spike tested sub-second boot, default-deny egress, and proxy secret substitution on Ubuntu 24.04 KVM).
- **Process sandboxes (`srt`, Landlock/`seccomp_unotify`, MXC process sandbox):** Evaluated as fallbacks where virtualization was absent. An earlier milestone shipped an OS process sandbox through MXC (`@microsoft/mxc-sdk`: Seatbelt on macOS, bubblewrap on Linux, ProcessContainer on Windows 11 24H2+) with a loopback allow-list proxy, replacing the earlier Microsandbox + `srt` + Landlock proposal; it was later replaced by NVX microVMs on Linux and Windows isolation sessions via MXC on Windows 11 26H2+, and NVX in turn by MXC sandboxes on Linux pool machines.
- **Computer-use tools and PR attachments:** `agent-browser` (Chrome CDP), `agent-desktop` (Linux AT-SPI over Xvfb + openbox), and `gh pr comment --attach` for attaching screenshots and videos.

## Baseline decisions

1. **Follow Devin's environment model:** Isolated runs, repository blueprints, and optional VM desktop/browser workflows (Stages 3, 5, 6).
2. **Use `.chopin/blueprint.yaml`:** Support `initialize`, `maintenance`, `knowledge`, and `clone`, drafted by an agent and compiled into reusable snapshots (Stage 5).
3. **Open-source isolation backends:** Originally Microsandbox with process-sandbox fallbacks; now shipped via [Linux MXC sandboxes](sessions/linux.md) and [Windows isolation sessions](sessions/windows.md) ([overview](sessions/README.md)).
4. **Repository-scoped GitHub App tokens and proxy-only egress:** Shipped via [GitHub App identity](github-app-identity.md) and `chopin`'s allow-list proxy.
5. **One-command setup with a short-lived pairing key:** No AI or GitHub login prompt during install, and at most one elevation prompt for OS setup.
6. **Automatic updates enabled by default:** User-level self-updating background binary gated on idle state, verified against a signed manifest, with automatic rollback via a separate launcher binary.
7. **Single-wave rollout:** Publish one release manifest for all machines (no phased rollout percentages or 30-day deprecation window), relying on the idle gate and launcher rollback to protect running work.
8. **AI accounts in Chopin:** Shipped—users connect Copilot, ChatGPT, Claude, OpenAI, or Anthropic accounts in Chopin and launches receive proxied stand-ins.

## Planned stages

### Stage 1: automatic connector updates

> **Superseded.** This stage was for people's own machines. Pool machines never update themselves: an image with the new release replaces them, and `chopin update` is gone.

**Goal:** Every `chopin` background service updates itself to the server's recommended release within ~1 hour whenever idle. If the server raises its minimum protocol, older connectors stop claiming new work, let active work finish, and update once idle. Broken releases roll back automatically.

#### Signed release manifest

Each `cli-v*` release publishes `manifest.json` and `manifest.json.sig` alongside binaries and `checksums.txt`:

- Lists every release artifact (binary, runtime, base image digest) with file size and SHA-256 so machines never mix mismatched versions.
- Signed with an Ed25519 key kept solely in the protected `chopin-cli-release` GitHub Actions environment.
- `chopin` embeds the active public key plus one rotation key to verify signatures in-process without needing `gh` (`gh attestation verify` remains optional).

#### Update checks and the idle gate

- **Check triggers:** Startup, every 60 minutes (plus up to 15 minutes random jitter), registration responses naming a newer recommended version, and immediately on HTTP `409 connector-update-required`.
- **Scope:** Background services only (on by default; disable with `chopin service install --no-auto-update`, except forced updates below minimum protocol). Interactive terminal sessions print an update hint without replacing themselves.
- **Idle criteria:** A machine updates only when all three hold:
  1. Zero builds, investigations, or prototypes are claimed or running.
  2. Zero Planners on the machine are replying or holding an open Decision (checked via a server `machine_activity` endpoint; older servers treat any running Planner as busy).
  3. Zero viewers are attached to a live VM desktop or VS Code session (Stage 6).
- **Forced updates below minimum protocol:** The connector stops claiming new work while the server keeps answering renewals and `machine_activity` for already-running work until idle.

#### Launcher and automatic rollback

The OS service starts `chopin-launcher launch` (an untouched copy of the last verified `chopin` binary) rather than invoking `chopin` directly:

1. **Prepare:** Download and verify the signed manifest and hashes, then run `--version` and `self-test --server <origin>` on the new binary.
2. **Swap:** Save the current binary as `chopin.previous`, write `{ from, to, at, starts: 0 }` to `update.json`, move the new binary into place, and exit so the service manager restarts `chopin-launcher`.
3. **Probation:** `chopin-launcher` increments `starts` before spawning the new binary. The new binary updates `update.json` as it connects (`waiting-for-server`, `refused`, `connected`). Reaching `connected` ends probation and refreshes `chopin-launcher`.
4. **Rollback:** If `starts` exceeds 3 (crash loop), or the binary stays `refused` or silent for 10 minutes while Chopin answers the launcher's own health checks, `chopin-launcher` restores `chopin.previous`, marks the bad version skipped, and reports the rollback to **Machines**. Server outages never trigger false rollbacks.

The design kept `chopin update` for manual updates (`--now` skipping the idle gate, `--allow-downgrade` allowing older versions), and had `chopin status --json` expose `update` (`current`, `waiting-for-idle`, `required`, `downloading`, `probation`, `rolled-back`, or `off`).

### Stage 2: one-command install (`chopin setup`)

> **Superseded.** This stage was for people's own machines. An operator pairs a pool machine with a pool pairing key or its VM's identity.

**Goal:** **Add machine** generates one command carrying a 10-minute pairing key that installs `chopin`, pairs, downloads runtime assets from the signed manifest, configures the background service, and pre-builds required runtimes:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | \
  CHOPIN_URL=https://your-chopin-instance.example CHOPIN_PAIRING_KEY=chopin_k_… sh -s -- setup --agent copilot
```

```powershell
$env:CHOPIN_URL = 'https://your-chopin-instance.example'; $env:CHOPIN_PAIRING_KEY = ($token = 'chopin_k_…'); Remove-Variable token
& ([scriptblock]::Create((irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1))) setup --agent copilot
```

When `CHOPIN_URL` is set, installers fetch the server's recommended release instead of GitHub `latest`. `chopin connect --install-service` stays supported for scripts. If Linux `/dev/kvm` access is missing, `setup` prints the exact elevation command before offering to run it (never running `chopin` itself as root).

### Stages 3 and 4: isolated runs (shipped)

The early proposal kept the agent loop on the host inside a process sandbox and forwarded file/terminal calls into a Microsandbox VM.

What shipped instead runs each agent directly inside an isolated environment with no host-side agent execution and no unsandboxed fallback:

- **Linux:** [MXC sandboxes](sessions/linux.md) on pool machines, with read-only tools, launch-local Git clones, and proxy-only networking. An earlier release ran NVX microVMs with read-only EROFS images on people's own machines.
- **Windows:** [Windows isolation sessions](sessions/windows.md) via MXC with temporary agent accounts, private desktops, read-only tools directories, ProjFS checkouts, and isolated network compartments.

### Stage 5: blueprints and snapshots

**Goal:** Repositories declare their build environment once in `.chopin/blueprint.yaml` on the default branch, compiled into reusable VM snapshots so runs start with toolchains and dependencies installed:

```yaml
initialize:
  - name: Rust toolchain
    run: curl -fsSL https://sh.rustup.rs | sh -s -- -y --profile minimal
  - run: apt-get install -y --no-install-recommends pkg-config libssl-dev
maintenance:
  - run: cargo fetch
knowledge:
  - name: test
    contents: cargo test --workspace
  - name: lint
    contents: cargo clippy --workspace -- -D warnings
clone:
  submodules: true
  lfs: false
```

- **Sections:** `initialize` runs only when building a snapshot; `maintenance` runs during snapshot builds and is surfaced to the agent at run start; `knowledge` adds reference guidance to agent prompts; `clone` configures submodules and Git LFS.
- **Auto-drafting:** For repositories without a blueprint, a setup run inspects the repo (README, lockfiles, CI workflows, `devcontainer.json`), builds and verifies a blueprint, and opens a PR.
- **Safety and refresh:** Blueprints load only from the default branch (never untrusted feature branches). Snapshots rebuild when the blueprint or base image changes, every 24 hours while idle, or on demand. A failed build never replaces the last good snapshot.
- **Sleep and wake:** Idle runs waiting on PR review can snapshot memory and disk (or disk only) and resume on rebuild, evicted least-recently-used under a per-machine disk cap (default ~20 GB) or deleted 7 days after PR close.

### Stage 6: desktop, browser, live view, and "Test the app"

**Goal:** MicroVMs can optionally include a lightweight Linux desktop (`Xvfb` + `openbox` at 1024×768, Chrome/Chromium with CDP, `ffmpeg`, D-Bus/AT-SPI, `x11vnc`, `openvscode-server`, `agent-browser`, and `agent-desktop`).

- **Computer tools:** `chopin-machine` exposes `computer`, `browser`, and `desktop` tools running inside the guest.
- **Live view and VS Code:** Over the connector's outbound connection (opening no inbound ports), Chopin relays a live **Desktop** VNC stream and **VS Code** tab into a **Machine** pane beside the run card. **Take over** pauses the agent's computer tool until control returns. Active viewers block Stage 1 updates.
- **"Test the app":** After opening PRs, a verification turn starts the app using blueprint `knowledge` commands, exercises it in Chrome, records screenshots or video with `ffmpeg`, and attaches evidence to the PR (`gh pr comment --attach` or Chopin-hosted artifacts).

### Stage 7: one pool and fair share

**Outcome:** Chopin's server-owned pool machines run Planners, builds, and investigations for every admitted user—with no sharing toggles, no favorites, and no manual machine picker. People's own machines take no work.

- **Server-owned machines:** A pool machine has no user owner (`StoredMachine.owner` is `{ kind: "pool" }`) and holds no GitHub authorization or machine database login of its own. Operators (`CHOPIN_OPERATORS`) pair each with a one-time key minted for its name, and every admitted user may use it. Every launch on a pool machine runs as an isolated guest launch with its requester's identity and state.
- **One line, in turn, no preferences:** Every Planner, build, and investigation waits in one line (`PoolQueue`) and binds to a machine only when admitted under the line's lock against reported room less held work. While room exists, everything that fits starts immediately; once full, people take turns (longest-since-served first, oldest per person first). There are no preferences beyond a document's runner (below). No per-user cap applies unless set (`POOL_PLANNERS_PER_USER`, `POOL_RUNS_PER_USER`, or per-user `pool_caps`), which applies across the pool. Under weak fairness of admission, every eligible waiting user runs (checked by seeded tests and TLA+ models).
- **Eligibility and safety only:** A pool machine takes an item only when its connector isolates guest launches (`chopin-connector-guests: 1`), the GitHub App can read the repository for the requester (for builds and investigations, which start from what the App reads: the plan's pushed commit, else the default branch head), its capabilities cover the document's needs (its default OS added unless named), it is not draining, and it has room within its own limits. Chopin starts nothing by itself: a rebuild runs only when someone presses Build.
- **One VM per document runner:** A pool machine serves one document in its life: the first launch of a document placed on a spare leases it as the document's runner (persisted before anything is offered), and every launch of that document runs there and nowhere else, while it runs nothing of any other. A runner is released after 10 minutes with nothing of its document to do and its Planner idle and saved, closes after 24 hours or when its document's needs change (starting nothing new, its Planner stopping once saved), and is spent once nothing of its document runs there, or, when its machine is lost or revoked, once every copy taken from it has ended. What a runner owes (ending a copy, revoking its credentials, writing its spend) stays in its state until it succeeds and is retried until then, so a runner counts as spent only once the database says so. Spent is final; the scaler replaces spent VMs, and spares are matched to the pool's per-OS size, runners never. A TLA+ model of the runner lifecycle checks that a VM serves at most one document, a document has at most one live runner, a Planner has at most one host, nothing is admitted to a closing or spent VM, a runner is never spent under a running launch except when lost, and every document with queued work eventually runs.
- **Lost machines, restarts, and moves:** When a pool machine drains, disconnects, or is revoked, unclaimed line work returns to the line at its place; a lost machine ends running builds saying so and moves its Planners to another pool machine (one host per Planner, ending the old copy first). After a server restart, a Planner that a machine was running starts nowhere else until that machine reconnects and keeps it, or until `POOL_RECOVERY_MS` (2 minutes) passes and Chopin ends its copy there. A Planner idle for 5 minutes whose last turn's files are saved yields its room to waiting work; one whose client can't say does so only after 4 hours idle, to work no other machine can take (see [Moving an idle Planner](agent-connection.md#moving-an-idle-planner)).

## Security and observability

- **Signed updates and immutable launcher:** The Ed25519 signing key lives only in the human-approved release environment, and the launcher never modifies itself during a swap so a broken release cannot break rollback.
- **Structured logs:** Update checks, idle waits, probation, rollbacks, isolation status, denied hosts, and blueprint builds emit structured connector logs with owner-visible summaries on **Machines**.

## Open questions (unshipped stages)

1. **Signing key ownership (Stage 1):** Use a long-lived Ed25519 key in the release environment, or verify Sigstore attestations in-process?
2. **Never-idle forced updates (Stage 1):** Should an unanswered Planner Decision block a forced protocol update indefinitely, or let the owner stop that Planner after a grace period?
3. **Allow-list ownership (Stage 5):** Beyond default hosts, who may add allowed network hosts—the default-branch blueprint, the machine owner, or only the deployment?
4. **Desktop image registry and disk budget (Stages 5 and 6):** Host larger desktop base images on GHCR, and let owners configure the snapshot disk cap per machine?
5. **Live view and takeover permissions (Stage 6):** Let anyone who can view a run card watch the desktop, while only the requester and machine owner can take over or open VS Code?
6. **macOS signing (Stage 2):** Relevant only if macOS support is added later.

## Original size estimates

| Stage                                   | Size | Estimate (engineer-weeks) | Notes                                                             |
| --------------------------------------- | ---- | ------------------------- | ----------------------------------------------------------------- |
| 1. Automatic connector updates          | M    | 4.5 to 6                  | Independent milestone                                             |
| 2. One-command `chopin setup`           | M    | 4.5 to 6                  | Builds on `install.sh` / `install.ps1` and `windows setup`        |
| 3 & 4. Isolated runs                    | L    | Shipped                   | See [Linux](sessions/linux.md) and [Windows](sessions/windows.md) |
| 5. Blueprints and snapshots             | L    | 6.5 to 9                  | Depends on VM snapshot support                                    |
| 6. Desktop, browser, live view, testing | L    | 9 to 11                   | Independent of Stage 5                                            |
