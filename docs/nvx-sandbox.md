# Agents in NVX microVMs

On a Linux machine, every coding agent and Planner process started by the `chopin` CLI runs inside its own lightweight Linux virtual machine (microVM) powered by [NVX](https://github.com/microsoft/nvx) and OpenVMM. A Windows machine runs each in a Windows session of its own instead, never a microVM: see [Agents in Windows sessions](windows-sessions.md). That includes Builds, Runs, Retries, investigations, prototypes, cold and spare Planner backends, agent health checks, and agent image builds.

**How it works in plain words:** Instead of running agents directly on your OS with a fragile allow/deny filter, `chopin` boots an isolated x86_64 Linux microVM using your machine's hardware virtualization (KVM or MSHV). The microVM can see only the exact folders shared with it and can reach the internet only through `chopin`'s allow-listed HTTP proxy.

There is no fallback to an unsandboxed mode or an older process sandbox. Machines that cannot run NVX cannot be paired or connected, and `chopin` tells you why before changing anything. For day-to-day CLI setup and usage, see [Use your own machine](chopin-cli.md).

## Why a microVM

Process sandboxes (Seatbelt, bubblewrap, ProcessContainer) share the host OS kernel and filesystem, forcing a fragile list of hide rules to protect home folders, credentials, and Git internals. Any overlooked path becomes a leak, and the host still had to run Git inside directories an untrusted agent had modified.

A microVM reverses the security model:

- **Default-deny filesystem:** The guest sees nothing on the host except explicitly mounted shares.
- **Separate kernel:** A Linux kernel bug inside the guest stays inside the microVM.
- **No host Git on untrusted trees:** Each agent clones and commits inside its own guest filesystem; your local checkout is never written to.
- **Single controlled network exit:** All outbound connections pass through the connector's allow-listed proxy.

## Machines that can run it

| Host                         | Requirement                                                                     | Guest          |
| ---------------------------- | ------------------------------------------------------------------------------- | -------------- |
| Linux (x86_64)               | Read and write access to `/dev/kvm` (KVM) or `/dev/mshv` (Microsoft Hypervisor) | Linux (x86_64) |
| Windows                      | Runs no microVMs: see [Agents in Windows sessions](windows-sessions.md)         | None           |
| macOS, Arm64 hosts, or other | Not supported (refused during `chopin pair` and `chopin connect`)               | None           |

NVX boots x86_64 Linux guests only (and has no macOS hypervisor backend). `nvxSupport` (`apps/connector/src/nvx.ts`) checks OS, CPU architecture, and device permissions up front.

### Refusing unsupported machines

- **Up-front refusal:** `chopin pair` and `chopin connect` check virtualization support before opening a browser or consuming a pairing key, printing the exact fix:

  ```text
  This machine can't run Chopin's work: Chopin runs each agent apart, which needs
  Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. Your
  user can't read and write /dev/kvm.
  Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
  restart the machine). Or have an administrator add a udev rule, such as
  KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
  (logind may drop that ACL)
  ```

  If you already added yourself to `kvm` after your current login or systemd user session started, `chopin` detects that via `id -G` and tells you to log out and back in (or reboot for the background service) without ever recommending `systemctl restart user@$(id -u)` (which kills all user sessions). `chopin status` displays the same message in its `Agents` row.
- **Reporting capability to Chopin:** If a previously paired machine can no longer run microVMs, `chopin connect` reports the reason once to `POST /api/connector/capability` so the **Machines** page displays it (`machines.vm_problem`, migration 051) until a valid microVM connection clears it.
- **Server enforcement (protocol 8):** Chopin servers issue work, Planner credentials, GitHub tokens, MCP tokens, AI launches, and database logins only to protocol 8 connectors that say they run each agent apart: `chopin-connector-sandbox: nvx` (a microVM each) or `windows` (a Windows session each). Older connectors receive `connector-update-required` with the recommended `chopin update` release (at least `0.0.32`), while still allowing pairing and update checks.
- **Losing access at runtime:** If a machine loses `/dev/kvm` or `/dev/mshv` access while connected (for instance after a desktop logind session change), OpenVMM logs `Permission denied`, the connector reports the failure to Chopin, stops Planners and disconnects once active runs finish, and polls every 30 seconds until access returns before reconnecting automatically.

## The launch seam

Every agent launch passes through one interface: `Sandbox.spawn(launch)` in `apps/connector/src/sandbox.ts`. Callers pass a `Launch` spec and get back standard `stdin`, `stdout`, and `stderr` pipes, keeping ACP over stdio and the spare Planner protocol unchanged:

```ts
type Launch = {
	command: string[]; // executable name inside the guest image
	cwd: string; // working path inside the guest
	env: NodeJS.ProcessEnv; // launch environment variables
	stdin: "pipe" | "ignore";
	own?: string[]; // token folder and agent state in the connector state dir
	agentHome?: string; // writable agent state (for Chopin AI accounts)
	writable?: string[]; // extra writable state folders
	reads?: string[]; // read-only host folders (such as a Planner checkout)
	repository?: GuestRepository; // repository cloned inside the guest
	disk?: string; // persistent scratch disk path (a Planner's; an image build gets one of its own)
};
```

`vmSpec()` (`apps/connector/src/nvx.ts`) translates a `Launch` into an `nvx sandbox run` invocation:

```text
nvx sandbox run --hypervisor=<kvm|mshv>
  --layer=distro,<image layer>,<uuid>
  --upper=ram   or   --upper=scratch --scratch=<disk>
  --memory-mib=<agent RAM> [--processors=<vCPUs>] --hostname=chopin-<hash>
  --workload-user=<uid>:<gid>
  --mount=<guest>,<host>,<ro|rw> [--mount-deny=<path>]...      (each share)
  --net=10.0.0.2/24 --network-profile=portable
  --network-egress=deny --host-loopback=deny --network-proxy=10.0.0.1:<proxy port>
  --environment-file=<0600 file> --cwd=<guest path>
  --entrypoint=/bin/sh --arg=-c --arg=<launcher> --arg=chopin-launch --arg=<word>...
  --timeout=31536000 --exec-timeout-ms=0
```

Environment variables pass through a private `0600` file under `<base>/nvx/launches/<id>/` (removed when the launch ends) so secrets never appear on host command lines. The seam strips both `nvx`'s OpenVMM startup line and the guest's `>> chopin: the workload starts` marker from stdout before handing the stream to ACP.

No production code path runs agents outside NVX on Linux, or outside a Windows session of its own on Windows. Host-execution stand-ins (`host-sandbox.ts`, `chopin-on-host.ts`) exist strictly for automated tests and are excluded from the compiled `chopin` binary.

## Images

Agents never run executables installed on the host machine. Instead, `chopin` builds a reusable read-only Linux filesystem layer (**image**, stored as an EROFS file in `<base>/images/`) for each unique recipe (`apps/connector/src/images.ts`). Baking the runtime into an image layer makes startup ~20x faster than reading tens of thousands of files across a shared host folder (see [Measurements](#measurements)).

Each image recipe combines:

- The NVX release's base Ubuntu 26.04 layer.
- Node.js 24, pinned by exact version and SHA-256 (`NODE_RELEASE`).
- Pinned Ubuntu packages (`GUEST_PACKAGES` in `guest-packages.ts`): `git`, `curl`, `libcurl4t64`, `libldap-common`, and their TLS libraries, SHA-256 verified (fetched from `archive.ubuntu.com`, falling back to Launchpad and `snapshot.ubuntu.com`).
- A pinned C/C++ toolchain (`TOOLCHAIN_PACKAGES`: `gcc`, `g++`, `binutils`, `libc6-dev`, `make`, `pkg-config`, adding ~270 MB unpacked) unpacked into the target image root and registered in its `dpkg` database so agents can compile native code at runtime (Rust crates, `node-gyp`, Python wheels). Python is not included. Because the toolchain is installed into the image being built rather than the build guest's own root, `--install` commands cannot compile with it.
- Mozilla root certificates extracted from Node into `/opt/chopin/agent/ca-certificates.crt` (`SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `CURL_CA_BUNDLE`).
- Agent install commands:
  - **Built-in Copilot CLI:** `npm install -g @github/copilot@1.0.114`.
  - **Built-in Atomic:** installs native `atomic@0.10.28` via Atomic's standalone `install.sh` (symlinked at `/opt/chopin/agent/bin/atomic`) plus `npm install -g @bastani/atomic-acp@0.0.27`.
  - **Custom agents or Planners:** `--install` and `--planner-install` commands, plus hashed files from `--install-from`.
- A matching user/group entry (`uid:gid`) and system `/etc/gitconfig` with `safe.directory = *`.

Once unpacked, image files under `/opt/chopin` are built with `umask 022` (read-only to the agent), while `/work` and `/home/agent` remain writable (`1777`). The image key is the SHA-256 of all inputs; identical agent and Planner recipes share one image, and unused images are pruned on connector start. An image another running `chopin` on the same state directory uses is kept: each one lists the keys it uses in a lease under `<base>/images/leases/`, and pruning ignores the leases of processes that have exited.

### When images are built

`chopin` builds every required image up front (`ensureImages`) before reporting `Connected` or installing a service, so the first Planner or build starts immediately without waiting minutes on a build:

```text
… Building atomic-acp's image for its microVMs (a minute or two, once).
… Building the Planner's image (my-planner) for its microVMs (a minute or two, once, so the first document's Planner starts at once).
… Building one image for atomic-acp and the Planner (my-planner), whose installs are the same, for their microVMs (a minute or two, once, so the first document's Planner starts at once).
```

Key build guarantees:

- **Sandboxed build:** Image builds themselves run inside a microVM as `nobody` with no host credentials, unpacking `erofs-utils` (`BUILD_PACKAGES`) to extract the base layer and write the new EROFS image, then booting a quick verification microVM to confirm every required program exists on `PATH`.
- **A disk of its own:** The build's writable root is a fresh sparse 32 GiB ext4 disk, made as a Planner's is and removed when the build ends, so a large `--install` (several GB unpacked) is never limited by the build's 4 GiB of memory.
- **Every install command must succeed:** Each `--install` entry is one whole command: one that ends with `\`, `&&`, `||` or `|`, or starts a here-document it doesn't end, is refused before anything is built. The build runs them in one shell with `set -eu -o pipefail` and stops at the first that ends in failure, including an early step of an `a && b && c` line, which `set -e` alone lets pass, and a failed download in `curl … | sh`, and says which command it was.
- **Room on the host:** A build needs about 10 GB free where the state directory is, since its disk takes on the host what it writes; with less, it stops at once and says so.
- **Private packages via `--install-from`:** When an install needs private packages that require host credentials, fetch them on the host first into a folder and pass `--install-from <folder>`. `chopin` copies regular files and directories (refusing symlinks) and mounts the copy read-only at `/install-from` for the build microVM only; agent microVMs never see `/install-from`.
- **Single-flight locking:** Concurrent requests for the same image key (within one process or across multiple `chopin` processes using `<base>/images/<key>.lock`) share one build. The lock names its holder and when that process started. A lock whose holder crashed is taken over through guards of that lock's own (`<key>.lock.takeover-<lock>-<n>`), so two processes never both take it, and pruning removes a key's files only while it holds the key's lock (`apps/connector/src/file-lock.ts`).
- **Automatic recovery:** If an image file is deleted on disk while `chopin` runs, incoming launches wait on one automatic rebuild (`awaitingImage`) before starting.
- **Workload user on Linux:** Because OpenVMM performs host share I/O as the connector's user, Linux guests run as the connector's `uid:gid` so private directories created by Git, npm, or `mkdtemp` inside shares remain accessible.

## Repositories in the guest

Agents never edit your host repository directly. Every microVM clones its own copy inside the guest as it boots:

- **Runs (Build, Run, Retry, investigation, prototype):** Clone with `git clone --shared` from the read-only host `.git` folder into guest RAM (`--upper=ram`) at `/work/<name>`, check out the target commit, and create the run branch. `--shared` reads objects without copying them, and the host fetches the target commit first.
- **Planners:** Keep a persistent sparse ext4 disk (`<base>/planners/<owner>/<repo>/<document>.disk`, `--upper=scratch`). On first start, the Planner clones with `git clone --reference ... --dissociate` so its copy survives host garbage collection. The Planner also mounts your checkout read-only at `CHOPIN_CHECKOUT` to inspect uncommitted local files, while doing its own work in `CHOPIN_WORKTREE`.

All changes leave the guest only when the agent pushes a branch to GitHub through the proxy using the run's short-lived token. Finished runs leave no host worktree behind (`--keep-runs` keeps run records and agent state only).

### How host-worktree features moved into the guest

| Feature                                | Previous (process sandbox)                | Current (NVX microVM)                                                                                                |
| -------------------------------------- | ----------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Investigation/prototype screenshots    | Host bridge read files from host worktree | Guest MCP bridge (`guest-bridge.ts`, mounted read-only) reads images inside the guest repo (<= 1 MiB, PNG/JPEG/WebP) |
| Chopin MCP tools for runs              | Host stdio/loopback bridge                | Same guest bridge connecting to Chopin through the allow-listed proxy with the run token                             |
| Prototype throwaway branches           | Cleaned up from host repo after run       | Exist only in guest RAM and vanish when the VM stops; pushes remain blocked                                          |
| Extra worktrees for parallel PRs       | Created under `<base>/runs/`              | Created under `/work` in the guest and vanish with the VM                                                            |
| Background servers started by an agent | Killed by tracking host PIDs              | Terminated automatically when the microVM exits                                                                      |
| Spare Planner checkout moved           | Detached on host                          | Stale spare is discarded and document starts cold; host never runs Git in guest trees                                |
| `chopin status` disk usage             | Counted kept worktrees                    | Counts kept run agent state and Planner disks                                                                        |

### A Planner's disk

- **Sparse 32 GiB ext4 image:** Created inside a microVM with `mkfs.ext4` lazy initialization (`assume_storage_prezeroed=1`) so it occupies only the blocks actually written on disk (instead of immediately writing ~512 MiB of inode tables).
- **Persistence:** Survives Planner restarts, reboots, and `chopin` updates. When a spare Planner is assigned to a document, its disk transfers permanently to that document.
- **A new agent image:** The disk is the guest's writable upper layer over the whole image, so anything the guest wrote under the image's install path, `/opt/chopin/agent` (`IMAGE_OWNED_PATHS`), hides what a later image puts at the same path: a folder made there is opaque to overlayfs, as an empty folder a failed tool install leaves is. `<disk>.image` records the image layer's uuid the disk last booted on (`fresh` for a disk no microVM has used, which takes the first image it boots on). When a Planner starts on a disk last booted on another image, or one from before the record, a small microVM of the release's own layer first removes the disk's copies under those paths with `debugfs` and `e2fsck` on a hard link to the disk (`refreshDisk`), keeping everything else on it: the Planner's clones, its home, its agent state. A disk a live launch record names is never touched. If clearing fails, the Planner starts as it is and its next start tries again.
- **Cleanup:** A [guest](#guest-launches) Planner's disk goes as soon as it no longer runs on the machine. Any other is deleted along with its token folder and agent state when Chopin reports the document archived or deleted (`POST /api/connector/planner/kept`), when a writer resets the document's Planner (`channels.planner_reset_at`, migration 052), or when the machine is unpaired/revoked. Active disks locked by a running launch are never removed. Unpushed commits on a removed disk are deleted with it (and logged).

## Shares

Host paths are mounted at their real canonical paths (following symlinks, including when `~/.local` points to another drive) so environment paths match inside and outside the guest (`inGuest`). NVX forbids nested overlapping shares; read-only subdirectories inside an existing read-only mount share that parent mount.

| Share                                   | Mode in guest                           | Mounted for                       |
| --------------------------------------- | --------------------------------------- | --------------------------------- |
| Repository `.git` directory             | Read-only                               | Runs and Planners                 |
| User's local checkout                   | Read-only (including uncommitted files) | Planners                          |
| Launch token folder (`<slot>.tokens`)   | Read-only                               | Launches with tokens              |
| Launch agent state (`<slot>.agent`)     | Writable                                | Launches using Chopin AI accounts |
| MCP bridge (`/opt/chopin/bridge.mjs`)   | Read-only (single file)                 | Every launch                      |
| Extra paths added via `--sandbox-write` | Writable                                | Every launch of the owner's       |

Nothing else on the host exists inside the guest: no home directory, no connector state directory, no machine token, no `~/.ssh`, and no personal agent logins. `--sandbox-hide <path>` still hides subpaths inside a shared folder via `--mount-deny`.

### Guest launches

A guest launch is a Planner, build or investigation whose requester isn't the machine's owner: a teammate's, on a Shared machine, or anyone's on a pool machine (`chopin connect --pool`, see [Run a pool machine](chopin-cli.md#run-a-pool-machine)), where every launch is one whatever Chopin's answer says, and its operator's `--env` applies to each. Chopin marks each one `guest: true` (on the claim answer, or the Planner credential's), and sends one only to a connector that says it runs them apart (`chopin-connector-guests: 1`, sent on every request). A guest launch gets nothing of the owner's (`guests.ts`):

- **Its own folder:** `<base>/guests/<launch>/` (`0700`), removed (`rm -rf`, never following a link) when the launch ends. It holds the launch's clone (`repo/`), made by the host from `https://github.com/<owner>/<repo>.git` with the launch's own GitHub token, never a registered checkout or `<base>/repos`; its token folder and agent state (`launch.tokens`, `launch.agent`); and its run's journal. Its `nvx` keeps OpenVMM's run folder in `$TMPDIR`, as every launch's does (see [What a launch leaves](#what-a-launch-leaves)): never given to a microVM, and the VM's control socket there must have a path shorter than 108 bytes, which one deep in the state directory wouldn't.
- **Its git:** the host git that clones and fetches for it reads none of the owner's or the system's git configuration (no `http.extraHeader`, no `url.*.insteadOf` with a token, no filter of theirs) and runs no filter: only the launch's own token, in the environment, reaches git (`alone` in `git-host.ts`).
- **Its shares and environment:** its repository's source is that clone's `.git`; a guest Planner reads the clone itself as `CHOPIN_CHECKOUT`. It gets no `--sandbox-write` folder (one writable folder every launch of the owner's shares), no owner `--env` (a built-in agent's own variables still apply), none of the connector's own environment (its `PATH`, `USER` and tool paths are the owner's machine's; the microVM sets its own), and no spare Planner.
- **Its sessions:** only a login of its own to its repository's database. Where Chopin keeps repository databases and couldn't give it one, it doesn't start; where Chopin keeps none, its sessions stay in its folder. Never the machine's own database.
- **A guest Planner's disk:** `<base>/guests/planners/<document>.disk`, kept between its backend's starts while it runs on this machine and removed, holding the disk (`holdDisk`), once it no longer does: withdrawn or moved by Chopin, the machine revoked, or the connector stopping. A Windows sandbox also lets go of what it keeps of that disk then (`Sandbox.forgetDisk`).
- **Swept at start:** `chopin connect` removes all of `<base>/guests` after taking the state directory's lock, once its sandbox has ended what dead connectors left running, and before it takes any work, so what a connector that crashed left is gone before any launch starts; a revoked machine sweeps it too, once its launches have stopped.
- **Metadata only in the log:** the terminal and `chopin.log` name a guest run, and a guest Planner's document, by its id, never its title, address, brief or the agent's words, and never pass on a guest Planner's stdout or stderr; its failures record no stderr line. Chopin still hears each failure's kind.
- **Only where the sandbox runs it apart:** the connector says `chopin-connector-guests: 1` only where its agents run in NVX microVMs, for now.

## Network

MicroVMs run with NVX's proxy-only networking (`--network-egress=deny --host-loopback=deny --network-proxy=10.0.0.1:<proxy port>`):

- OpenVMM forwards TCP connections strictly to the connector's loopback allow-list proxy and blocks direct egress, UDP, DNS, IPv6, LAN traffic, and other host loopback ports.
- Guests receive `HTTPS_PROXY`, `HTTP_PROXY`, and `ALL_PROXY` (and their lowercase forms) pointing to `http://10.0.0.1:<port>`, `NO_PROXY=localhost,127.0.0.1,::1,[::1]` (and `no_proxy`; `::1` also in brackets, as Node and Python match a URL's IPv6 host), and `NODE_USE_ENV_PROXY=1`.
- The proxy permits only Chopin's origin, GitHub, the connector's loopback AI relay, the machine's session database (if enabled), built-in package/toolchain registries, and hosts explicitly added with `--sandbox-host`.

### The guest's loopback and the host's

A guest's loopback (`localhost`, `127.0.0.1`, `::1`) is private to that microVM: local test servers, dev servers, and WebDrivers answer directly without hitting the proxy (`NO_PROXY` lists loopback, and Chromium never proxies loopback).

Host loopback services are reached only as `host.chopin.internal` (mapped to gateway `10.0.0.1` in `/etc/hosts`):

- **Allowed host loopback ports:** The proxy forwards `host.chopin.internal:<port>` (or `10.0.0.1:<port>`, unless `--sandbox-host 10.0.0.1:<port>` targets a LAN host) only to explicitly allow-listed loopback ports: the AI relay, a local Chopin server, the session database, or `--sandbox-host host.chopin.internal:<port>`. Every other port is refused.
- **No host loopback bypass:** The proxy refuses every loopback literal or alias (`localhost`, `127.0.0.0/8` in decimal/hex/octal, `::1`, `0.0.0.0`, `::`, IPv4-mapped forms), even from clients that ignore `NO_PROXY`, and `--sandbox-host` rejects them.
- **Automatic guest rewriting:** The connector rewrites loopback URLs for its own services (AI relay, MCP bridge, local `CHOPIN_URL`, and loopback session databases with `sslmode=disable` unless an `sslmode` is already set) to `host.chopin.internal` before passing them into the guest.

## Credentials

A guest receives only the scoped credentials for its specific launch:

- Short-lived AI placeholder stand-ins that work only through the connector's loopback AI relay (the real launch credential `x-chopin-launch` stays in connector memory).
- Its own Planner credential, MCP token, and single-repository short-lived GitHub token.
- Its own login to its repository's session database, or, for an owner's launch on a Chopin without repository databases, the machine's own (when enabled), written into its private agent state. A [guest launch](#guest-launches) never gets the machine's.

A guest never sees the machine token, the owner's GitHub sign-in, raw AI API keys, another launch's tokens, or any variable only Windows sets (`APPDATA`, `USERPROFILE`, `USERNAME`), whatever the connector's own environment or an owner's `--env` holds. Note that because Planners mount the checkout read-only and runs mount `.git` read-only, avoid storing raw tokens inside `.git/config` remote URLs.

## Planner backends, cold and spare

A cold Planner boots its microVM, clones on first start, and attaches. A **spare** Planner boots ahead of time on a fresh disk for a repository with an empty token folder; when a new document opens, `chopin` hands the document's details to the spare over stdin so it attaches in ~75 ms instead of ~2.7 seconds.

### Which repositories keep a spare

`planner-spare.ts` keeps warm spares under three rules:

- **Recently served (7 days):** Repositories that recently ran a Planner (recorded in `<base>/planner-spare.json`) plus registered checkouts. The very first document for a brand-new repository starts cold, and its first spare boots 5 seconds later.
- **Memory and count caps:** At most 4 spares total (`MAX_SPARES`), and no more than 10% of the machine's memory limit at ~300 MB each (for example, 1 spare under a 4 GiB limit, 2 under 8 GiB, 0 below 3 GiB). New spares start only while at least 1 GB stays free in that limit beside them and no other launch waits for room; once one does, every ready spare stops and gives its room up (see [Machine resources](#machine-resources)).
- **Verified push access:** Before starting a spare (and every 10 minutes thereafter), `chopin` checks `POST /api/connector/github-token` with `purpose: "check"` (which mints no token). If push access is revoked, the spare and its disk are discarded immediately.

A spare is single-use: once handed a document, it permanently belongs to that document and a replacement spare starts in its own slot.

### Bursts of new documents

When a user or Planner opens several new documents at once in the same repository:

- **Burst spare pool:** If a new document finds no spare ready within 10 seconds of another request (`BURST_MS`), that repository temporarily scales up to 4 spares (within the global memory cap) with immediate refills until quiet for 2 minutes (`QUIET_MS`).
- **Concurrent cold boot gate (`launch-gate.ts`):** Caps simultaneous Planner microVM boots to half the host's CPU cores (minimum 2, maximum 8). A launch holds a gate slot only during disk creation and guest boot (releasing it once the workload starts), never while waiting on GitHub or Chopin. Real document launches always cut ahead of spare refills.
- **Shared repository fetch:** Concurrent cold starts for the same cloned repository share one `git fetch`.

Measured on KVM with a gate of 3 launching five new documents at once: the first attached via spare in 79 ms, three cold boots ran in parallel in 2.8 to 2.9 seconds, and the fifth finished in 4.7 seconds.

Spares are bound to one repository at boot because NVX fixes mounts at VM start. Snapshots are not currently used because NVX snapshot restore requires a fresh scratch disk rather than a persistent Planner disk, and warm spares already cover interactive startup latency.

## Ending a launch

On Linux, each `nvx` launch runs in its own process group (including OpenVMM) recorded in `<base>/nvx/launches/<id>/launch.json`. Launches end when work finishes, the document is archived or reassigned, the machine is revoked/unpaired, or the connector stops. Stopping closes stdin, waits for the grace period (5 seconds for Planners), and kills the process group. On startup after an unexpected crash, `endOrphans` cleans up dead connectors' leftover VMs while leaving other live connectors untouched.

### What a launch leaves

`nvx sandbox run` creates a temporary run folder (`nvx-sandbox-run-<id>` under `$TMPDIR`, or `/tmp` without it) for OpenVMM logs and reports, and leaves it behind if terminated forcefully. `chopin` parses `--microvm-report` from `nvx`'s startup line, records the folder path, deletes it whenever the launch exits, and runs `sweepRunFolders` at startup to remove orphaned folders not owned by any live process.

Connector scratch files (temporary Git configs under `<base>/git/<pid>/` and the empty check directory `<base>/nvx/check`) stay inside `<base>`, never in the shared system temp folder.

## Starting a microVM again

Under heavy host load, OpenVMM occasionally fails during boot because it can't set up io_uring for a disk: its log says `failed to set up io-uring`, and `nvx` fails with `vmm-failure status 1`, ending its error with the end of that log.

`startVm` automatically retries that exact OpenVMM error up to 3 total attempts (waiting 0.5 s then 1.5 s), **only** before the guest prints `>> chopin: the workload starts`. Until that marker arrives, stdin is buffered and stderr is held so an agent never sees duplicate starts. If all attempts fail (or another error occurs), `chopin` surfaces the fatal error from OpenVMM's log on stderr, with `nvx`'s own error without the copy of the log it ends with.

## Machine resources

A machine's agents share one resource pool configured on the machine's **Machines** page (`apps/connector/src/resources.ts`, persisted to `<base>/resources.json`):

- **Pool limits:** **CPU limit** runs from `1` to all host logical processors (default all). **Memory limit** runs from `2 GiB` to host RAM in whole GiB, defaulting to host RAM minus a [GKE-style system reserve](https://cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes#memory_and_cpu_reservations) (25% of the first 4 GiB, 20% of the next 4 GiB, 10% of the next 8 GiB, 6% of the next 112 GiB, and 2% above 128 GiB; minimum 2 GiB).
- **Per-agent sizes (`AGENT_SIZES`):** Configured separately for **Planners** (including spares) and **builds** (including prototypes and investigations). Choose **Auto** (up to 8 vCPUs and 16 GiB RAM, bounded by the memory limit minus 1 GiB of host/OpenVMM overhead) or a fixed size: Small (1 vCPU / 2 GiB), Medium (2 / 4), Large (4 / 8), X-Large (8 / 16), or 2X-Large (8 / 32). Guest RAM is backed lazily (~205 MB idle; ~330 MB with Atomic). Multi-vCPU sizes pass `--processors` to `nvx sandbox run`.
- **Builds at once (`buildsAtOnce`):** **Auto** (fits as many builds as both limits hold side by side, counting 1 GiB overhead per build, minimum 1) or manual `1`–`16`. Excess builds queue on the machine; investigations and prototypes still run exclusively.
- **Admission and waiting:** Each launch is sized when admitted (changes never stop running agents; lower limits tighten cgroup caps as existing agents exit). If fewer than ~1 GiB of headroom remains in the pool or host RAM, launches queue FIFO for up to 10 minutes (`ADMIT_WAIT_MS`) while warm spares stop to free memory. If the pool fills anyway, the kernel OOM killer stops the largest agent, just as Docker stops a container. Image builds and disk formatting run outside the pool.

How the pool enforces shared caps:

- **Linux (`systemd` user service):** Uses one cgroup v2 exclusively under `chopin`'s own `systemd` user service (`Delegate=yes`, `DelegateSubgroup=connector`)—never dividing any other unit's cgroup, even another delegated one. `chopin` runs in the `connector` subgroup while every agent's `nvx` joins an `agents` subgroup enforcing `memory.max` and `cpu.max` (no `memory.high`, since anonymous guest RAM cannot reclaim without swap). Foreground `chopin connect` sizes each VM individually and reports `not-service`. A service installed by an older `chopin` without `Delegate=yes` reports `old-service`; run `chopin service install` again to enable shared caps.
- **Windows:** runs no microVMs. Each agent runs in a Windows session of its own, which the session helper holds to the agent's size with a Windows job object: a job memory limit, and a hard CPU cap of its processors' share of the machine. Since a job holds one session only, the helper holds the launches to the pool's limits together through their own jobs: each memory limit is lowered, never below what its launch uses, so that together they never pass the memory limit, and the CPU caps are scaled down alike where their sizes together pass a CPU limit below the machine's. The pool reads what they use from their jobs. See [Its share of the machine](windows-sessions.md#what-a-launch-gets).

### Leftover worktrees from older releases

Upgrading from a pre-NVX `chopin` release leaves old host Planner worktrees intact for inspection rather than deleting them automatically (`chopin status` lists them as `an earlier chopin's worktree, which nothing uses now`). Remove any you no longer need with `git worktree remove`, and you can safely delete `<base>/sandbox/`.

For planned machine-runner stages not yet implemented (automatic idle-gated updates, `chopin setup`, `.chopin/blueprint.yaml` snapshots, and live desktop/browser views), see [Machine runner design](machine-runner-design.md).

## Windows

A Windows machine runs no NVX microVMs: each of its agents runs in a Windows session of its own. See [Agents in Windows sessions](windows-sessions.md).

### Windows tools directories

For Windows session sandboxes (`apps/connector/src/windows-tools.ts`), each recipe is built once in a private staging folder (`C:\ProgramData\chopin-<id>\tools\stage\<key>.build\out`) and published by copying verified file contents into a fresh connector-owned folder under `C:\ProgramData\chopin-<id>\tools\ready\<key>` (read-only to agent users and AppContainers).

- **First-time publish duration:** Cold builds for small agent recipes finish in a couple of minutes. Large multi-toolchain recipes (roughly 80,000 files / ~9 GB unpacked) take ~9 minutes on the first publish with Windows Defender real-time scanning active because Defender scans each newly copied file once. Publishing runs asynchronously so connector heartbeats and concurrent launches stay responsive, and later launches reuse the cached `ready\<key>` folder directly.
- **Optional Defender exclusion:** If an administrator opts into a Windows Defender exclusion to speed up first-time publishing, scope it **only** to `C:\ProgramData\chopin-<id>\tools\ready\` — never exclude `tools\stage\` or `launches\`, where untrusted build and agent processes write.

## Shipping NVX

Each `chopin` CLI release pins one tested NVX release (`NVX_RELEASE` in `nvx.ts`) by version and per-platform SHA-256 (`linux-kvm`, `linux-mshv`). On first run, `chopin` downloads the package (~275 MB), verifies both the pin and `SHA256SUMS`, extracts to `<base>/nvx/<version>/` (`0700`), and deletes older unpinned versions. Set `CHOPIN_NVX_ROOT` to use an offline pre-extracted package. NVX's releases carry no build provenance attestation, so the install relies on those checksums.

## Invariants

Core security and reliability properties verified by unit tests and real-KVM tests (`apps/connector/src/nvx-vm.test.ts`, which run when `CHOPIN_NVX_ROOT` and `/dev/kvm` are present):

| Invariant                     | Guarantee                                                                                                                                                                                                                                       | Verified by                                                                                                                     |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| No host agent                 | Every coding agent, Planner, health check, and image build runs inside a microVM; no host fallback exists.                                                                                                                                      | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Exact shares                  | Guests mount only their launch's allowed paths with exact read-only/writable modes; user repositories are never writable.                                                                                                                       | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Canonical guest paths         | Every shared path (including symlinked state dirs) resolves consistently inside the guest.                                                                                                                                                      | `nvx.test.ts`, `workspace.test.ts`, `nvx-vm.test.ts`                                                                            |
| Read-only Git alternates      | Runs read host Git objects read-only; Planners copy objects onto their own disk.                                                                                                                                                                | `nvx.test.ts`, `run.test.ts`, `planner.test.ts`, `nvx-vm.test.ts`                                                               |
| Exact network egress          | Guests reach only the allow-listed proxy; direct egress and DNS are blocked.                                                                                                                                                                    | `nvx.test.ts`, `nvx-vm.test.ts`, `sandbox-proxy.test.ts`                                                                        |
| Own loopback                  | A guest's servers on its loopback answer it without the proxy; the proxy never takes the loopback, in any form, to the host's, and reaches the host's loopback only as `host.chopin.internal` on an allow-listed loopback port.                 | `sandbox-policy.test.ts`, `nvx.test.ts`, `sandbox-proxy.test.ts`, `ai-relay.test.ts`, `machine-store.test.ts`, `nvx-vm.test.ts` |
| No host credentials in guests | No machine token, raw AI key, relay launch secret, or personal login enters a guest or appears on host command lines.                                                                                                                           | `nvx.test.ts`, `nvx-vm.test.ts`, `launch-handoff.test.ts`                                                                       |
| Guest launches apart          | A guest launch reads only its own folder: its clone (made with its own token), tokens and agent state, never another launch's, the owner's checkout, `--env`, `--sandbox-write` or database; all of it goes when it ends, or at the next start. | `guests.test.ts`, `checkouts.test.ts`, `sandbox.test.ts`, `machine-store.test.ts`, `main.test.ts`, `nvx-vm.test.ts`             |
| Warm spares                   | Spares exist only for pushable repos within count/memory caps, start empty of document state, and serve at most one document.                                                                                                                   | `planner-spare.test.ts`, `nvx-vm.test.ts`                                                                                       |
| Burst handling                | Concurrent new documents boot in order ahead of spares up to the CPU gate, sharing one repo fetch.                                                                                                                                              | `launch-gate.test.ts`, `planner-spare.test.ts`, `checkouts.test.ts`, `nvx-vm.test.ts`                                           |
| Clean teardown                | Ending, revoking, or unpairing stops OpenVMM and deletes temp run folders; dead connectors' orphans clean up on next start.                                                                                                                     | `nvx-vm.test.ts`, `sandbox.test.ts` (`endOrphans`, `sweepRunFolders`)                                                           |
| Machine resources             | Agents boot with their kind's size held to the limits in force when let in, share one cgroup, wait for room, and a lower limit never stops one.                                                                                                 | `resources.test.ts`, `sandbox.test.ts`, `connection.test.ts`, `nvx-vm.test.ts`                                                  |
| Single workload start         | Retries happen only for OpenVMM `io-uring` errors before the workload starts, buffering stdin until boot succeeds.                                                                                                                              | `sandbox.test.ts`, `nvx-vm.test.ts`                                                                                             |
| Active disk safety            | A Planner disk is never deleted while in use; deletion removes its tokens and state together.                                                                                                                                                   | `planner-disks.test.ts`                                                                                                         |
| Disks follow the image        | A Planner disk last booted on another image loses only its copies of the image's paths before it boots; one a running microVM has is never changed.                                                                                             | `disk-refresh.test.ts`, `sandbox.test.ts`, `nvx-vm.test.ts`                                                                     |
| Unsupported host refusal      | Unsupported machines fail before pairing/connecting, explain why, and record capability status in Chopin.                                                                                                                                       | `nvx.test.ts`, `main.test.ts`, `messages.test.ts`, `routes.test.ts`, `machine-contract.ts`                                      |
| Runtime hypervisor loss       | Losing `/dev/kvm` stops further launches, reports to Chopin, and resumes automatically once access returns.                                                                                                                                     | `sandbox.test.ts`, `nvx-vm.test.ts`, `main.test.ts`, `nvx.test.ts`                                                              |
| Images ready before Connected | All required agent and Planner images build and verify before connecting or installing a service; failures stop immediately.                                                                                                                    | `images.test.ts`, `install-service.test.ts`, `nvx-vm.test.ts`                                                                   |
| Single-flight image builds    | Concurrent requests for the same key share one build; identical installs share one image; changed recipes rebuild before launching.                                                                                                             | `images.test.ts`, `sandbox.test.ts`                                                                                             |

## Measurements

Measured on a Linux KVM host (AMD, 1 vCPU per guest, warm host cache):

| Workload                            | Over a virtio-fs share       | Inside the guest filesystem | On the host |
| ----------------------------------- | ---------------------------- | --------------------------- | ----------- |
| Load Atomic (34,000 files)          | 36 to 46 s (read-only share) | 1.6 to 2.5 s (image layer)  | 1.2 s       |
| `git status` (3,555-file worktree)  | 1.7 to 11 s                  | 32 to 35 ms (RAM clone)     | 21 to 43 ms |
| `git status` (80,000-file checkout) | 7.4 to 8.7 s                 |                             | 17 ms       |
| `npm install express` (warm cache)  | 1.7 s                        | 0.84 s (RAM)                | 0.91 s      |
| Cold VM boot to first output        |                              | 0.73 to 0.80 s              |             |
| First Copilot CLI image build       |                              | 39 s (once)                 |             |

Time from creating a new document to its remote Planner attaching (cloned repo on the same KVM host):

| Setup                                    | New document to Planner attached                     |
| ---------------------------------------- | ---------------------------------------------------- |
| Before: no spare for cloned repositories | 2.35 to 6.2 s cold (median 2.7 s across 8 documents) |
| With warm repository spare               | 56 to 185 ms (median 74 ms across 11 documents)      |
| Second new document within 8 seconds     | ~2.5 s cold while the next replacement spare boots   |
