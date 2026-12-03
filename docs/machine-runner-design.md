# Machine runner: one-command install, sandboxed runs, and automatic updates

> **Status note:** This is the design record for paired machine automation. Isolation for runs and Planners has since shipped using **NVX microVMs** instead of the earlier Microsandbox and MXC process-sandbox plans described here (see [Agents in NVX microVMs](nvx-sandbox.md)). Connecting user AI accounts and repository-scoped GitHub App tokens have also shipped (see [Hosted agent](hosted-agent.md#ai-credentials) and [GitHub App identity](github-app-identity.md)). Keep this document for the remaining planned stages: automatic connector updates, one-command setup, repository blueprints/snapshots, and live VM desktop/browser views.

## Status at a glance

| Stage | Topic                                  | Current status                                                                                  |
| ----- | -------------------------------------- | ----------------------------------------------------------------------------------------------- |
| 1     | Automatic idle-gated connector updates | Planned (design below)                                                                          |
| 2     | One-command `chopin setup`             | Partially shipped (`install.sh` / `install.ps1` + `connect`; `setup` subcommand planned)        |
| 3 & 4 | Isolated runs (microVM / fallback)     | **Superseded and shipped via NVX microVMs** with no process-sandbox fallback (`nvx-sandbox.md`) |
| 5     | `.chopin/blueprint.yaml` and snapshots | Planned (design below)                                                                          |
| 6     | Desktop, Chrome, live view, recordings | Planned (design below)                                                                          |
| 7     | Pool machines the server owns          | Shipped (design below; see [The pool](chopin-cli.md#the-pool))                                  |

## Goal

Connecting a machine to Chopin should take one command with minimal choices. Work that Chopin runs on that machine must stay isolated from the owner's personal files, credentials, and network. Once connected, the background service should keep itself up to date automatically whenever idle, without interrupting active builds or Planners.

## Historical decision record (MXC process sandbox, now superseded)

Before Chopin adopted NVX microVMs, an earlier milestone shipped an OS process sandbox through MXC (`@microsoft/mxc-sdk`: Seatbelt on macOS, bubblewrap on Linux, ProcessContainer on Windows 11 24H2+) with a loopback allow-list proxy. That implementation replaced the earlier Microsandbox + Anthropic `sandbox-runtime` (`srt`) + Landlock proposal below, and was subsequently replaced entirely by [NVX microVMs](nvx-sandbox.md).

## Research and reference summary

This design draws on several reference systems (reviewed November 2026):

- **Devin (blueprints, Outposts, computer use):** dedicated VM per session; `.chopin/blueprint.yaml` with `initialize` (build-only), `maintenance` (build + surfaced to agent), `knowledge` (reference instructions), and `clone`; outbound-only worker connections; and full desktop/Chrome CDP (port 29229) with live view and test recordings.
- **Microsandbox and smolvm:** early microVM runtimes evaluated before NVX was adopted (a Microsandbox 0.7.13 spike verified sub-second VM boot, default-deny egress, and host-substituted GitHub secret placeholders on Ubuntu 24.04 KVM).
- **Anthropic sandbox runtime (`srt`), Landlock/seccomp, and MXC:** evaluated for process-sandbox fallbacks where hardware virtualization is unavailable (including a Linux Landlock + `seccomp_unotify` experiment on Ubuntu 24.04 where unprivileged user namespaces are restricted).
- **Computer-use tools and CLI attachments:** `agent-browser` (Chrome CDP), `agent-desktop` (Linux AT-SPI over Xvfb + openbox), and `gh pr comment --attach` for attaching verification screenshots and videos.

## Maintainer decisions

Eight baseline decisions shaped this roadmap:

1. **Follow Devin's environment model** including microVMs, blueprints, and optional VM desktop/browser workflows (Stages 3, 5, 6).
2. **Use `.chopin/blueprint.yaml`** with `initialize`, `maintenance`, `knowledge`, and `clone`, drafted by the agent and built into reusable snapshots (Stage 5).
3. **Open-source isolation backends:** originally Microsandbox with process-sandbox fallbacks; now implemented directly on [NVX microVMs](nvx-sandbox.md).
4. **Repository-scoped GitHub App tokens and default-deny egress:** implemented via [GitHub App identity](github-app-identity.md) and NVX's proxy-only network.
5. **One-command installation with a short-lived pairing key:** no AI or GitHub sign-in prompt during install; at most one optional OS virtualization setup step.
6. **Automatic updates enabled by default:** user-level self-updating binary gated on idle state, verified against a signed manifest, with automatic rollback through an unchanged launcher copy.
7. **Single-wave rollout:** ship to all machines under one release manifest (no phased percentage rollout or 30-day deprecation window), relying on the idle gate and launcher rollback to protect running work.
8. **AI accounts in Chopin:** originally out of scope, now shipped (users connect Copilot, ChatGPT, Claude, OpenAI, or Anthropic accounts in Chopin and runs receive proxied stand-ins).

## Chosen design

### Stage 1: automatic connector updates

**Outcome:** Every `chopin` background service updates itself automatically to the server's recommended release within ~1 hour whenever the machine is idle. If the server raises its minimum protocol above a running connector, that connector stops accepting new work, finishes any active work, and updates automatically once idle. Bad releases roll back automatically.

#### Signed release manifest

Each `cli-v*` release publishes `manifest.json` and `manifest.json.sig` alongside existing binaries and `checksums.txt`:

- Lists every artifact for the release (binary, runtime, base image digest) with file size and SHA-256 hash so machines never mix mismatched versions.
- Signed with an Ed25519 key stored only in the protected `chopin-cli-release` GitHub Actions environment.
- `chopin` compiles in the active public key plus a next rotation key so it verifies signatures in-process without requiring `gh` (`gh attestation verify` remains an optional extra check).

#### Update timing and the idle gate

- **When checks run:** on startup, every 60 minutes (plus up to 15 minutes of random jitter), on registration responses carrying a new recommended version, and immediately upon HTTP `409 connector-update-required`.
- **Who auto-updates:** background services only (enabled by default; disable with `chopin service install --no-auto-update`, except forced updates below the server's minimum protocol). Interactive terminal connectors print an update hint without replacing themselves.
- **Idle criteria:** a machine updates only when all three hold:
  1. Zero builds, investigations, or prototypes are running or claimed.
  2. Zero Planners running on the machine are actively replying or holding an open Decision question (checked via a server `machine_activity` endpoint; servers lacking it treat running Planners as busy).
  3. Zero viewers are attached to a live VM desktop or VS Code session (Stage 6).
- **Below minimum protocol (forced update):** the connector stops claiming new work, while the server continues answering calls, token renewals, and `machine_activity` for already-claimed runs and attached Planners until the machine reaches idle and updates.

#### Launcher and automatic rollback

Instead of pointing systemd, launchd, or Task Scheduler directly at `chopin`, the service invokes `chopin-launcher launch` (a separate copy of the last verified `chopin` binary that the updater never overwrites during a swap):

1. **Prepare:** download and verify the signed manifest and hashes, then run `--version` and `self-test --server <origin>` on the new binary before swapping.
2. **Swap:** save the current binary as `chopin.previous`, write `{ from, to, at, starts: 0 }` to `update.json`, swap the new binary into place, and exit so the service manager restarts `chopin-launcher`.
3. **Probation:** `chopin-launcher` increments `starts` in `update.json` before spawning the new binary. The new binary updates `update.json` as it connects (`waiting-for-server`, `refused`, `connected`). Reaching `connected` ends probation and refreshes `chopin-launcher` from the new binary.
4. **Automatic rollback:** if `starts` exceeds 3 (crash loop), or the binary stays `refused` or silent (hung) for 10 minutes while the server answers the launcher's own health checks, `chopin-launcher` restores `chopin.previous`, marks the failed version so it is not retried automatically, and reports the rollback to the Machines page. Server outages never trigger false rollbacks.

`chopin update` stays available for manual updates (`--now` skips the idle gate, `--allow-downgrade` permits older versions), and `chopin status --json` exposes an `update` object (`current`, `waiting-for-idle`, `required`, `downloading`, `probation`, `rolled-back`, or `off`).

### Stage 2: one-command install (`chopin setup`)

**Outcome:** **Add machine** presents one command with a 10-minute pairing key that installs `chopin`, pairs, downloads runtime assets from the signed manifest, configures the background service, and pre-pulls required images:

```sh
curl -fsSL https://github.com/githubnext/chopin/releases/latest/download/install.sh | \
  CHOPIN_URL=https://your-chopin-instance.example CHOPIN_PAIRING_KEY=chopin_k_… sh -s -- setup --agent copilot
```

```powershell
$env:CHOPIN_URL = 'https://your-chopin-instance.example'; $env:CHOPIN_PAIRING_KEY = ($token = 'chopin_k_…'); Remove-Variable token
& ([scriptblock]::Create((irm https://github.com/githubnext/chopin/releases/latest/download/install.ps1))) setup --agent copilot
```

With `CHOPIN_URL` set, the installers fetch the server's recommended release rather than blindly taking GitHub `latest`. `chopin connect --install-service` stays supported for scripts and wrappers. If hardware virtualization is disabled or `/dev/kvm` needs group access, `setup` prints the exact one-time elevation command before offering to run it (never running `chopin` itself as root).

### Stages 3 and 4: microVM isolation and fallback (superseded)

The original design placed the agent loop on the host inside a process sandbox and routed file/terminal tool calls over ACP and `chopin-machine` MCP into a Microsandbox VM (with `srt`, Landlock + `seccomp_unotify`, or MXC as fallbacks on hosts without virtualization).

**What actually shipped:** Chopin instead runs each agent directly inside an **NVX microVM** with its own read-only filesystem image, guest-local Git clone, and proxy-only networking (see [Agents in NVX microVMs](nvx-sandbox.md)). There is no process-sandbox fallback and no host-side agent execution.

### Stage 5: blueprints and snapshots

**Outcome:** Repositories define their build environment once in `.chopin/blueprint.yaml` on the default branch, compiled into reusable VM snapshots so runs start with toolchains and dependencies already installed:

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

- **Sections:** `initialize` runs only when building a snapshot; `maintenance` runs during snapshot builds and is surfaced to the agent at run start; `knowledge` is reference guidance included in agent prompts; `clone` configures submodules and LFS.
- **Drafting:** For repositories without a blueprint, an environment setup run inspects the repo (README, lockfiles, CI workflows, `devcontainer.json` hints), builds and verifies a blueprint, and opens a PR.
- **Safety and refresh:** Blueprints are always read from the default branch (never an untrusted feature branch). Snapshots rebuild when the blueprint or base image changes, every 24 hours while idle, or on manual rebuild. A failed build never overwrites the last good snapshot.
- **Sleep and wake:** Idle runs waiting on PR review can snapshot memory and disk (or disk-only fallback) and resume on rebuild, evicted least-recently-used under a per-machine disk cap (default ~20 GB) or discarded 7 days after PR close.

### Stage 6: desktop, browser, live view, and "Test the app"

**Outcome:** MicroVMs optionally include a lightweight Linux desktop (Xvfb + openbox at 1024x768, Chrome/Chromium with CDP, `ffmpeg`, D-Bus/AT-SPI, `x11vnc`, `openvscode-server`, `agent-browser`, and `agent-desktop`).

- **Computer tools:** `chopin-machine` exposes `computer`, `browser`, and `desktop` tools running inside the guest.
- **Live view and VS Code:** Using the connector's outbound connection (opening no inbound ports on the machine), Chopin relays a live **Desktop** VNC stream and **VS Code** tab into a **Machine** pane beside the run card. Clicking **Take over** pauses the agent's computer tool until control is handed back. Active viewers hold the machine non-idle for Stage 1 updates.
- **"Test the app":** After opening PRs, a verification turn starts the app using the blueprint's `knowledge` commands, exercises it in Chrome, records video/screenshots with `ffmpeg`, and attaches evidence to the PR (via `gh pr comment --attach` or Chopin-hosted run artifacts).

### Stage 7: pool machines and fair share

**Outcome:** A deployment can run Planners, builds and investigations for people who own no machine, on machines the server owns.

- **A machine kind the server owns.** A pool machine has no owner (`StoredMachine.owner` is `{ kind: "pool" }`) and no GitHub authorization or database login of its own. An operator (`CHOPIN_OPERATORS`) pairs each with a one-time key minted for its name; every admitted person may use the pool. Every launch on it is a guest launch, which runs as its requester with state of its own, as a teammate's does on a shared machine.
- **Placement.** Work goes to the pool when its requester chose it, favors it, or has no machine connected that takes it; people with a machine keep it as their default. A launch needs what its document needs (capability labels such as `os:windows` or `tool:verus`, the pool adding its default OS), and is refused at once when no pool machine has it.
- **One line, in turn.** The pool keeps one line for all its machines (`PoolQueue`), and a launch is bound to a machine only when one admits it, under the pool's lock, against the room its connector reports less what it holds itself. While there is room, everything that fits is admitted; order matters only once more waits than fits. People take turns, the one served longest ago first, and each person's own launches start oldest first. There is no cap unless the server sets one (`POOL_PLANNERS_PER_USER`, `POOL_RUNS_PER_USER`, or an operator's `pool_caps` for one person); then a person at their cap waits behind everyone who can start, and the line shows them so. Under weak fairness of admission, everyone with work waiting and under any cap runs, given that work ends and room is added (seeded tests check it with and without caps, as does the TLA+ model of the whole scheme).
- **On a person's own shared machine,** the same turns, and caps where set, apply to teammates, after the owner's own work. A slot that frees goes to the next teammate in the same step whenever the owner has nothing waiting, so teammates run under strong fairness of their admission.
- **Lost machines and moves.** A pool machine with no connection left is lost: what it hadn't started goes back in line at its place, a build it ran ends saying so, and its Planners move to another pool machine, each Planner on one host at a time. A Planner idle 5 minutes gives its room to work waiting for one.

## Security and observability summary

- **Signed updates and protected launcher:** The Ed25519 manifest signing key lives only in the human-approved release environment; the launcher binary is never modified during an update swap so a broken release cannot break rollback.
- **Structured connector logs:** Updates (checks, idle wait, probation, rollbacks), isolation status, denied network hosts, and blueprint build results emit structured connector logs with owner-visible summaries reported to the Machines page.

## Open questions (for unshipped stages)

1. **Signing key ownership (Stage 1):** Should we maintain a long-lived Ed25519 key in the release environment, or verify Sigstore attestations in-process?
2. **Never-idle forced updates (Stage 1):** Should an unaddressed Planner question hold a forced protocol update indefinitely, or should the Machines page let the owner stop that Planner after a grace window?
3. **Allow-list ownership (Stage 5):** Beyond default hosts, who may extend the network allow list: the repository's default-branch blueprint, the machine owner, or only the deployment?
4. **Base image hosting and snapshot disk budget (Stages 5 and 6):** Is GHCR the right registry for larger desktop base images, and should owners configure the snapshot disk cap per machine?
5. **Live view and takeover permissions (Stage 6):** Should anyone who can view a run card watch the desktop, while only the run starter and machine owner can take over or open VS Code?
6. **macOS signing (Stage 2):** Only relevant if macOS support is ever reintroduced for non-NVX workloads.

## Rough size estimates (original proposal)

| Stage                                   | Size | Estimate (engineer-weeks) | Notes                                  |
| --------------------------------------- | ---- | ------------------------- | -------------------------------------- |
| 1. Automatic connector updates          | M    | 4.5 to 6                  | Independent first milestone            |
| 2. One-command `chopin setup`           | M    | 4.5 to 6                  | Builds on existing `install.sh`/`.ps1` |
| 3 & 4. MicroVM isolation (superseded)   | L    | Shipped via NVX           | See `docs/nvx-sandbox.md`              |
| 5. Blueprints and snapshots             | L    | 6.5 to 9                  | Depends on VM snapshot support         |
| 6. Desktop, browser, live view, testing | L    | 9 to 11                   | Independent of Stage 5                 |
