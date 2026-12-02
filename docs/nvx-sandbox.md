# Agents in NVX microVMs

Every coding agent and Planner process started by the `chopin` CLI on a paired machine runs inside its own lightweight Linux virtual machine (microVM) powered by [NVX](https://github.com/microsoft/nvx) and OpenVMM. That includes Builds, Runs, Retries, investigations, prototypes, cold and spare Planner backends, agent health checks, and agent image builds.

**How it works in plain words:** Instead of running agents directly on your OS with a fragile allow/deny filter, `chopin` boots an isolated x86_64 Linux microVM using your machine's hardware virtualization (KVM or MSHV on Linux; Windows Hypervisor Platform on Windows). The microVM can see only the exact folders shared with it and can reach the internet only through `chopin`'s allow-listed HTTP proxy.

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
| Windows (x86_64)             | Windows Hypervisor Platform (WHP) enabled                                       | Linux (x86_64) |
| macOS, Arm64 hosts, or other | Not supported (refused during `chopin pair` and `chopin connect`)               | None           |

On every supported host, NVX boots x86_64 Linux guests only (and has no macOS hypervisor backend). Windows works as a host, but Windows guests are not supported: builds cannot run or test Windows desktop apps or anything that needs Windows inside the microVM (official Windows guest support may come later). `nvxSupport` (`apps/connector/src/nvx.ts`) checks OS, CPU architecture, and device permissions up front. On Windows x86_64, disabled WHP is detected and reported on the first microVM launch.

### Refusing unsupported machines

- **Up-front refusal:** `chopin pair` and `chopin connect` check virtualization support before opening a browser or consuming a pairing key, printing the exact fix:

  ```text
  This machine can't run Chopin's work: Chopin runs each agent in its own microVM,
  which needs Linux or Windows on x86_64 with hardware virtualization. Your user
  can't read and write /dev/kvm.
  Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
  restart the machine). Or have an administrator add a udev rule, such as
  KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
  (logind may drop that ACL)
  ```

  If you already added yourself to `kvm` after your current login or systemd user session started, `chopin` detects that via `id -G` and tells you to log out and back in (or reboot for the background service) without ever recommending `systemctl restart user@$(id -u)` (which kills all user sessions). `chopin status` displays the same message in its `Agents` row.
- **Reporting capability to Chopin:** If a previously paired machine can no longer run microVMs, `chopin connect` reports the reason once to `POST /api/connector/capability` so the **Machines** page displays it (`machines.vm_problem`, migration 051) until a valid microVM connection clears it.
- **Server enforcement (protocol 8):** Chopin servers issue work, Planner credentials, GitHub tokens, MCP tokens, AI launches, and database logins only to protocol 8 connectors reporting `chopin-connector-sandbox: nvx`. Older connectors receive `connector-update-required` with the recommended `chopin update` release (at least `0.0.32`), while still allowing pairing and update checks.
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
nvx sandbox run --hypervisor=<kvm|mshv|whp>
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

No production code path runs agents outside NVX. Host-execution stand-ins (`host-sandbox.ts`, `chopin-on-host.ts`) exist strictly for automated tests and are excluded from the compiled `chopin` binary.

## Images

Agents never run executables installed on the host machine. Instead, `chopin` builds a reusable read-only Linux filesystem layer (**image**, stored as an EROFS file in `<base>/images/`) for each unique recipe (`apps/connector/src/images.ts`). Baking the runtime into an image layer makes startup ~20x faster than reading tens of thousands of files across a shared host folder (see [Measurements](#measurements)).

Each image recipe combines:

- The NVX release's base Ubuntu 26.04 layer.
- Node.js 24, pinned by exact version and SHA-256 (`NODE_RELEASE`).
- Pinned Ubuntu packages (`GUEST_PACKAGES` in `guest-packages.ts`): `git`, `curl`, `libcurl4t64`, `libldap-common`, and their HTTPS/TLS shared libraries, each verified by SHA-256. The host downloads every pinned package from `archive.ubuntu.com`, or, for a version the archive deleted once an update superseded it, from Launchpad's copy of the file (`launchpad.net`, served from `launchpadlibrarian.net`), then the archive's snapshot service (`snapshot.ubuntu.com`), which often answers 503 under load (`packageSources`).
- A C and C++ toolchain for agents at run time, as CI runner and development container base images carry, for what compiles or links native code (Rust crates, `node-gyp`, Python wheels): `gcc`, `g++`, `binutils`, `libc6-dev`, `make` and `pkg-config` with what they need that the base layer lacks (`TOOLCHAIN_PACKAGES`), pinned the same way, unpacked into the image's own root where `apt` would install them, recorded in its dpkg database as dpkg records what it installs (each package's entry in `/var/lib/dpkg/status`, and the list and md5sums of its files in `/var/lib/dpkg/info`, named `<package>:<arch>` for a `Multi-Arch: same` one), with `cc`, `c89`, `c99` and `c++` linked to GCC. The base layer keeps three `Multi-Arch: same` packages' records under their bare names (`libcap2`, `libidn2-0`, `libunistring5`), where dpkg doesn't read them; the build gives them the names dpkg reads, so `dpkg --audit` finds nothing on an image. `libc6-dev` is at the base layer's own `libc6` version, which the build checks. Python is not included: the base layer has no `python3`. The toolchain is in the image being made, not the build's own guest, so `--install` commands can't compile with it. It adds about 270 MB to each image unpacked.
- Mozilla root certificates extracted from Node into `/opt/chopin/agent/ca-certificates.crt` (exported as `SSL_CERT_FILE`, `GIT_SSL_CAINFO`, and `CURL_CA_BUNDLE` both during image builds and at runtime).
- Agent install commands:
  - **Built-in Copilot CLI:** `npm install -g @github/copilot@1.0.114`.
  - **Built-in Atomic:** installs the native `atomic` `0.10.26` binary via `curl` and Atomic's `install.sh` (with a relative symlink `../atomic/current/atomic` in `/opt/chopin/agent/bin/atomic`), plus `npm install -g @bastani/atomic-acp@0.0.24`.
  - **Custom agents or Planners:** the commands passed via `--install` and `--planner-install`.
- Any files inside `--install-from` (hashed by relative path, contents, and executable bit).
- A matching user/group entry (`uid:gid`) and system `/etc/gitconfig` with `safe.directory = *`.

The build runs in a guest whose umask is cleared, so the connector can read and remove the image it writes to its `/out` share, and so `fsck.erofs`, which applies an ordinary user's umask, unpacks the base layer with its own modes. Once the layer is unpacked, the build sets `umask 022`: all it makes in the image itself, the agent's install included, is the agent's to read and not to write. So `/opt/chopin`, `/opt/chopin/agent` and its folders are `0755` and its files, `ca-certificates.crt` among them, `0644`, and no process in a guest can replace the agent's programs or the CA bundle. A package unpacked with `dpkg-deb` keeps its own modes. What a guest writes in stays open to it: `/work`, where it clones, and the account's home `/home/agent`, both `1777`. An install that needs a folder its guests install into opens that folder itself.

The image key is the SHA-256 of all these inputs. Images rebuild only when an input changes. If an agent and a Planner share identical install commands, they share one image built once and verified for both programs. Unused images are pruned automatically when the connector starts.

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
- **Single-flight locking:** Concurrent requests for the same image key (within one process or across multiple `chopin` processes using `<base>/images/<key>.lock`) share one build. Abandoned locks from crashed processes are safely reclaimed via `<key>.lock.takeover`.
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
- **Cleanup:** Deleted along with its token folder and agent state when Chopin reports the document archived or deleted (`POST /api/connector/planner/kept`), when a writer resets the document's Planner (`channels.planner_reset_at`, migration 052), or when the machine is unpaired/revoked. Active disks locked by a running launch are never removed. Unpushed commits on a removed disk are deleted with it (and logged).

## Shares

Host paths are mounted at their real canonical paths (following symlinks, including when `~/.local` points to another drive) so environment paths match inside and outside the guest (`inGuest`). NVX forbids nested overlapping shares; read-only subdirectories inside an existing read-only mount share that parent mount.

| Share                                   | Mode in guest                           | Mounted for                       |
| --------------------------------------- | --------------------------------------- | --------------------------------- |
| Repository `.git` directory             | Read-only                               | Runs and Planners                 |
| User's local checkout                   | Read-only (including uncommitted files) | Planners                          |
| Launch token folder (`<slot>.tokens`)   | Read-only                               | Launches with tokens              |
| Launch agent state (`<slot>.agent`)     | Writable                                | Launches using Chopin AI accounts |
| MCP bridge (`/opt/chopin/bridge.mjs`)   | Read-only (single file)                 | Every launch                      |
| Extra paths added via `--sandbox-write` | Writable                                | Every launch                      |

Nothing else on the host exists inside the guest: no home directory, no connector state directory, no machine token, no `~/.ssh`, and no personal agent logins. `--sandbox-hide <path>` still hides subpaths inside a shared folder via `--mount-deny`.

## Network

MicroVMs run with NVX's proxy-only networking (`--network-egress=deny --host-loopback=deny --network-proxy=10.0.0.1:<proxy port>`):

- OpenVMM forwards TCP connections strictly to the connector's loopback allow-list proxy and blocks direct egress, UDP, DNS, IPv6, LAN traffic, and other host loopback ports.
- Guests receive `HTTPS_PROXY`, `HTTP_PROXY`, and `ALL_PROXY` (and their lowercase forms) pointing to `http://10.0.0.1:<port>`, `NO_PROXY=localhost,127.0.0.1,::1,[::1]` (and `no_proxy`; `::1` also in brackets, as Node and Python match a URL's IPv6 host), and `NODE_USE_ENV_PROXY=1`.
- The proxy permits only Chopin's origin, GitHub, the connector's loopback AI relay, the machine's session database (if enabled), built-in package/toolchain registries, and hosts explicitly added with `--sandbox-host`.

### The guest's loopback and the host's

A guest's loopback (`localhost`, `127.0.0.1`, `::1`) is its own, as in a container: a test's web server, a WebDriver or a dev server a build starts there answers the guest directly, without the proxy, because `NO_PROXY` names it. curl, Node (`NODE_USE_ENV_PROXY`), Rust's reqwest, Python and Go honor `NO_PROXY`; Chromium never proxies loopback. The image's `/etc/hosts` maps `localhost` to `127.0.0.1` and `::1`, and no other name to either.

The host's own loopback services are reached as `host.chopin.internal`, which the image's `/etc/hosts` maps to the gateway (`10.0.0.1`), as `host.docker.internal` reaches a container's host:

- The proxy takes `host.chopin.internal:<port>` (or `10.0.0.1:<port>`) to the host's loopback only on a port a loopback entry of the allow list names: the AI relay, Chopin's origin when it is on loopback (a local server), the session database there, or an owner's `--sandbox-host host.chopin.internal:<port>`. Every other port is refused. An entry the connector makes for its own services on loopback is reached at the address it names; an owner's is reached at `127.0.0.1`.
- `10.0.0.1` is the host to a guest, as its gateway, unless the owner lists a host of their own network by that address (`--sandbox-host 10.0.0.1:<port>`): then a request for it goes there, as for any other listed host, and the host's loopback is reached as `host.chopin.internal` alone.
- The proxy refuses every request for the loopback, in any form a URL's host may write it: `localhost` and names under it, `127.0.0.0/8` (also as `127.1`, `2130706433`, `0x7f.1` or `0177.0.0.1`), `::1` (also as `0:0:0:0:0:0:0:1`), an IPv4-mapped form of either, `0.0.0.0` and `::`. One sent to it by a client that ignores `NO_PROXY` never reaches the host's loopback, whatever the allow list holds. `--sandbox-host` takes none of these forms, and the connector's log never suggests one.
- The connector names those services that way in what it hands a guest: the AI relay's base URLs (provider variables, `CHOPIN_AI_PROVIDERS`, `ATOMIC_MODEL_CATALOG_URL`, Atomic's `models.json`), the MCP bridge's origin, and any `scheme://` URL in a launch's environment whose host is the loopback in any form and whose port, its own or its scheme's (`http`, `ws`, `https`, `wss`, `postgres`), the allow list names there (`CHOPIN_URL` for a local Chopin). The host is read as a URL parser reads it: after the userinfo's last `@` and before the port, so `http://localhost:8787@example.com/` is left as it is.
- A session database on the host's loopback is named `host.chopin.internal` in the settings an agent's Atomic reads, and reached through the proxy, whose list allows its port there. Its adapter connects to a database on loopback without TLS when the URL names no `sslmode`, and asks `verify-full` of any other host, so such a URL gets `sslmode=disable`: the database is reached as it was on the host. One whose URL names an `sslmode` keeps it, and `verify-full` then needs a certificate that names `host.chopin.internal`.

## Credentials

A guest receives only the scoped credentials for its specific launch:

- Short-lived AI placeholder stand-ins that work only through the connector's loopback AI relay (the real launch credential `x-chopin-launch` stays in connector memory).
- Its own Planner credential, MCP token, and single-repository short-lived GitHub token.
- The machine's per-machine session database login (when enabled), written into its private agent state.

A guest never sees the machine token, the owner's GitHub sign-in, raw AI API keys, another launch's tokens, or Windows host variables (`APPDATA`, `USERPROFILE`, `Path`, `SHELL`). Note that because Planners mount the checkout read-only and runs mount `.git` read-only, avoid storing raw tokens inside `.git/config` remote URLs.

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

`nvx sandbox run` creates a temporary run folder (`nvx-sandbox-run-<id>` under `$TMPDIR` or `%TEMP%`) for OpenVMM logs and reports, and leaves it behind if terminated forcefully. `chopin` parses `--microvm-report` from `nvx`'s startup line, records the folder path, deletes it whenever the launch exits, and runs `sweepRunFolders` at startup to remove orphaned folders not owned by any live process.

Connector scratch files (temporary Git configs under `<base>/git/<pid>/` and the empty check directory `<base>/nvx/check`) stay inside `<base>`, never in the shared system temp folder.

## Starting a microVM again

Under heavy host load, OpenVMM occasionally fails during boot because it can't set up io_uring for a disk: its log says `failed to set up io-uring`, and `nvx` fails with `vmm-failure status 1`, ending its error with the end of that log.

`startVm` automatically retries that exact OpenVMM error up to 3 total attempts (waiting 0.5 s then 1.5 s), **only** before the guest prints `>> chopin: the workload starts`. Until that marker arrives, stdin is buffered and stderr is held so an agent never sees duplicate starts. If all attempts fail (or another error occurs), `chopin` surfaces the fatal error from OpenVMM's log on stderr, with `nvx`'s own error without the copy of the log it ends with.

## Machine resources

A machine's agents share one pool, set on the machine's page in Chopin the way Docker Desktop sets its VM (Settings > Resources): a **CPU limit** (1 to every logical processor; every one unless its owner saved another) and a **Memory limit** (2 GiB to the host's memory in whole GiB; unless saved, the host's memory less a reserve for the machine itself, rounded down to a whole GiB and at least 2 GiB). Where nothing holds the agents to the limits together, the connector says why in the sixth field of `chopin-connector-resources` (`not-service`, `old-service`, `windows-memory-unverified` and the other `UNCAPPED_REASONS` in `packages/protocol/connector.ts`), which the machine's page shows. The connector reports the host's logical processors and memory, and what it applies now, on every request (`chopin-connector-host-processors`, `chopin-connector-host-memory-mib`, `chopin-connector-resources`), and reads the saved limits from Chopin's answer to its connection and to every work poll's `wait_for_work` (`resources`; none means the defaults). It keeps the last ones, and the sizes below, in `<base>/resources.json` for its next start (`apps/connector/src/resources.ts`).

Agents are what a paired machine is for, so the default memory limit leaves the machine only what it needs to run itself (its OS, the connector, `ssh`), computed with the tiers [GKE reserves of a node's memory](https://cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes#memory_and_cpu_reservations) for its system before its pods (`defaultLimits` in `packages/protocol/connector.ts`): 25% of the first 4 GiB, 20% of the next 4 GiB, 10% of the next 8 GiB, 6% of the next 112 GiB and 2% of anything above 128 GiB. The default is 3 GiB of a 4 GiB host, 13 GiB of 16 GiB, 58 GiB of 64 GiB, and 610 GiB of a host that reports 629.9 GiB, leaving it 19.9 GiB. A connector from before this default applies half the host's memory while nothing is saved, until it is updated or its owner saves another limit.

Under the pool, the same page sizes each **Planner** (a document's, a warm spare, and the clean-up of a forgotten document's) and each **build** (a build, rebuild, prototype or investigation run, and the coding agent's start check) apart, as GitHub Codespaces sizes each codespace by its machine type and Gitpod each workspace by its class, separately from the host: **Auto**, the default, or one of `AGENT_SIZES` in `packages/protocol/connector.ts`, Small (1 vCPU and 2 GiB), Medium (2 and 4), Large (4 and 8), X-Large (8 and 16) and 2X-Large (8 and 32). Chopin saves and sends a size as its vCPUs and MiB, never its name, as `planner` and `build` beside the limits, so the connector sizes agents from the numbers alone and keeps them with the limits; it accepts only a named size whose memory, with the 1 GiB below, fits the host's largest memory limit, and keeps one the limits saved beside it don't leave room for.

Every agent's microVM is sized when it is let into the pool, from its kind's size held to the limits in force then (`agentSize`), and keeps that size; a size changed or held lower later never changes a running agent's:

- **RAM:** the chosen memory in whole GiB, or, sized Auto, 16 GiB, and never more than the memory limit less 1 GiB (so 1 GiB under the least limit, 2 GiB), nor than 64 GiB. The pool counts what running the microVM costs the host too (OpenVMM and `nvx`), which the 1 GiB is for, so an agent that touches all of its RAM never reaches the limit alone. Guest RAM is backed lazily, so only what a guest touches costs host memory: an idle guest uses ~205 MB of host RAM (~330 MB with Atomic loaded) and ~0.1% CPU. A guest never hands back what it touched until it exits, its page cache included. A guest's writable root in memory (runs) takes at most half its RAM.
- **vCPUs:** the most of 1, 2, 4 and 8 that is no more than the CPU limit and the chosen count (any, sized Auto), given to `nvx sandbox run` as `--processors` (one, NVX's default, boots without it). The pinned NVX boots more than one (`NVX_RELEASE.sandboxProcessors`), so a saved size boots with its vCPUs, held to the CPU limit; a connector whose NVX boots one gives every agent 1 whatever its size, and the page says so.

A size whose memory doesn't fit the memory limit can't be chosen on the page, and one saved before the limits were lowered is held to them as each agent is let in; the page says what each Planner or build gets meanwhile. The connector reports the size a Planner and a build it starts now get in `chopin-connector-agent-sizes`, beside `chopin-connector-resources`, whose fields stay as servers from before read them, its agent size the Auto one; a connector from before sizes sends no such header and boots every agent with the Auto size, and the machine's page asks for `chopin update`.

The same page sets how many **builds at once** the machine runs: **Auto**, the default, or 1 to 16 (`BUILDS_MAX`), saved as `builds` beside the limits. Auto runs as many builds as both limits hold side by side, each build's memory with the 1 GiB beside it and its vCPUs, and at least one (`buildsAtOnce` in `packages/protocol/connector.ts`): builds of 8 vCPUs and 16 GiB run 10 at once under 80 CPUs and 609 GiB, 2 under 16 CPUs and 58 GiB, and one on a machine whose limits hold less. A count its owner saved runs as saved, whatever the limits, and the pool lets each build in as there is room. The connector reports how many it runs now in `chopin-connector-builds` on every request. The count is the machine's, not a connection's: Chopin gives the machine at most as many builds to hold at once as the connection its connector polls on last reported, across all of its connections, queues the rest in the order they were asked for, and starts the next as one ends. A connector from before sends none and runs one at a time, which is what Chopin holds it to. An investigation or prototype still runs alone: the connector asks for nothing more while one runs and leaves one offered while builds run, and Chopin offers none while a build holds the machine.

The connector keeps one `wait_for_work` out whether the machine is full or not, so every answer brings the limits saved now and a raised count is reported on its next request. It claims a build only while fewer builds run than it runs at once, read again before each claim: a lower count never stops a running build. Work offered that it can't claim, or whose claim Chopin refused as about that work, is left for Chopin to offer again: the connector then waits a second, twice as long each time in a row up to 30 seconds, with no `wait_for_work` out, and asks again at once if a run ends, or the limits it takes change what its agents get, before the wait is over. It claims a build naming the document Chopin's offer named. It takes the limits saved from its registration and its work poll's answers only, which come in the order asked, one being out at a time, and never from a poll older than the registration it last took them from. The Planner poll's answers bring them too but are left: a long poll asked later can be answered sooner, so a late one could take back a lower count, and every save wakes the work poll anyway. A claim is refused as about its work when its document was archived, locked or deleted, its build expired or is no longer this machine's to start, or its owner can no longer push to its repository; where its document was archived or its owner can no longer push, Chopin ends that build and frees its slot. The connector goes on with other work either way, and leaves a claim sent again that Chopin refuses as an argument it doesn't know, as one from before does after a rollback, rather than registering again for it. A claim whose answer was lost may have landed, so it is sent again, the same, before anything else once the connection is made again, and Chopin answers it the same while the build is still starting on that machine. Builds that go side by side in one repository fetch their commits into its checkout one at a time (`Checkouts.serially`), a permission question in the terminal is asked one at a time, and each run's terminal lines start with its document's name while others run beside it. `chopin status` says how many builds it runs at once, and whether that was saved or is Auto.

Image builds and the formatting of a Planner's disk keep their own sizes and run outside the pool.

The pool holds its agents to the limits together where the machine can:

- **Linux:** one cgroup v2 under chopin's own `systemd` user service (`chopin.service`, run as `chopin connect --service`), whose unit has `Delegate=yes`; no other cgroup is ever divided, another unit's delegated one included. The service's own processes run in a leaf of their own (`connector`): with systemd 254 or later the unit says `DelegateSubgroup=connector` and systemd starts them there; before, they move there themselves. Every agent's `nvx` writes itself into `agents/cgroup.procs` before it starts OpenVMM. `agents` has `memory.max` set to the memory limit, a backstop the agents reach only together, and `cpu.max` to the CPU limit (no CPU cap when the limit is every processor, or where `systemd` gives the service no CPU controller). It has no `memory.high`: a guest's RAM is OpenVMM's anonymous memory, which the kernel can't reclaim without swap, so a pool over `memory.high` would only have its agents throttled, stalling them, and nothing freed. A `chopin connect` in a terminal, or a service installed by a `chopin` from before, can't: each agent is still sized from the limits, and the machine page says nothing holds them together, and why. Run `chopin service install` to install the service with `Delegate=yes`.
- **Windows:** one Job object with a hard cap on its share of every processor's cycles, which each launch's `nvx.exe` joins before its own job (`killJob`), nested in it. It holds no memory limit until what a job counts of an OpenVMM's guest memory is checked on real Windows: the connector reports `capped=0` with `windows-memory-unverified`, and lets launches in by the host's memory available. `nvx.exe` runs from the moment it is made (Bun starts no process suspended) and is put in the jobs once `spawn` returns, in the same tick, while it starts OpenVMM only after reading its arguments, checking its artifacts and making the VM's folder and configuration. Should OpenVMM win that race anyway, it still ends with `nvx.exe`, since `nvx sandbox run` starts it in a job of its own that only `nvx.exe` holds; only its cycles would escape the pool's CPU cap.

A launch waits while the pool is too full to boot it, whatever its size: it needs about 1 GiB free in the pool (the memory limit less what the agents use, without the file cache the kernel can take back, or the host's memory available where that is less; with no launch in the pool, the host's memory available alone), counting every launch let in that hasn't booted yet. Launches are let in in the order they came, at once, never across an await, so two never take the same room; whenever an agent boots or exits, the limits change, and every 2 seconds while any waits. A launch stopped while it waits leaves the line at once. One that waited 10 minutes (`ADMIT_WAIT_MS`) ends, starting nothing, and says on its stderr the memory limit and what fills the pool: which agents run and what they use of it, or the host's memory available where that is what is short. `chopin status` lists the launches waiting, and spares stop while any waits. If the pool fills anyway, the kernel's OOM killer stops the largest agent, as Docker's stops a container.

A change, of a limit or a size, applies to agents started after it and never stops a running agent: a raise applies at once, and a lower limit tightens `memory.max` and `cpu.max` only as the agents let in under a higher one exit, never below what the pool uses then. New launches wait for room under the new limit meanwhile.

The connector runs its builds at once (see above), or one investigation or prototype alone, alongside requested Planners and up to 4 warm spares, booting 2 to 8 Planner VMs concurrently during bursts.

## What goes away

Moving to NVX removes MXC, OS process sandboxes (Seatbelt, bubblewrap, ProcessContainer), host credential deny-lists, host Git hardening on agent trees, host worktrees for runs/Planners, `--require-sandbox`, `--no-sandbox`, host agent installs, host Node.js version checks, and macOS/Arm64 support.

Flags kept: `--sandbox-host`, `--sandbox-write`, and `--sandbox-hide`. New image flags: `--install`, `--planner-install`, and `--install-from`.

## Windows

Key differences on Windows (WHP):

- **POSIX guest paths:** Windows paths (`C:\Users\me\repo`) mount at `/mnt/c/Users/me/repo`, translated automatically across environment variables and arguments.
- **Permissions and shares:** NTFS shares appear as `0:0` mode `777` and do not support POSIX `chmod` or hard links (`npm install` fails in an NTFS share, which is avoided because repos live inside the guest).
- **Hidden `.git` directories:** Git for Windows sets the Windows Hidden attribute on `.git`, blocking guest reads inside a shared checkout. Before starting a Planner on Windows, `chopin` clears the Hidden attribute on `.git` (`unhide` in `windows-host.ts`), affecting only File Explorer visibility.
- **Sparse disks:** NTFS does not grow files sparsely from guest writes, so `chopin` marks Planner disks sparse on the host first (`FSCTL_SET_SPARSE` + `SetEndOfFile`) and formats without discards. Disks grow up to 32 GiB until removed.
- **Machine resources:** each `nvx.exe` joins the pool's Job object, which holds every agent to the machine's CPU limit together, before its own (see [Machine resources](#machine-resources)). It holds no memory limit yet, and the pool lets launches in by the host's memory available.
- **Clean termination:** `chopin` wraps each `nvx.exe` inside a Windows Job Object (`killJob`) with a 1-year `nvx` timeout, stops gracefully by closing stdin and waiting for the workload, and closes the job only after the grace period (reporting if OpenVMM still holds memory 10 seconds later).
- **Temp cleanup:** Leftover `%TEMP%\nvx-sandbox-run-*` folders are retried briefly while OpenVMM closes its log file.
- **Background service:** Runs via Task Scheduler under the user's account (no Administrator privilege required once WHP is enabled).

Linux/KVM has been validated end to end. On Windows/WHP, image boot, shares, stdio, and `windows-host.test.ts` are verified; full end-to-end Build and Planner runs on a Windows host are the next verification step.

## Shipping NVX

Each `chopin` CLI release pins one tested NVX release (`NVX_RELEASE` in `nvx.ts`) by version and per-platform SHA-256 (`linux-kvm`, `linux-mshv`, `windows-whp`). On first run, `chopin` downloads the package (~275 MB on Linux, ~150 MB on Windows), verifies both the pin and `SHA256SUMS`, extracts to `<base>/nvx/<version>/` (`0700`), and deletes older unpinned versions. Set `CHOPIN_NVX_ROOT` to use an offline pre-extracted package. NVX's releases carry no build provenance attestation, so the install relies on those checksums.

## Migration

- Upgrade the CLI with `chopin update` to reach protocol 8. The first `chopin connect` verifies virtualization, downloads NVX, and builds the required microVM images once.
- Servers running this release accept only protocol 8 connectors and instruct older connectors to run `chopin update`.
- Existing saved settings carry over automatically (obsolete `--require-sandbox` and `--no-sandbox` flags are dropped; custom non-built-in agents need `--install` once).
- Old host worktrees from earlier releases are no longer used: run retention cleans up old run worktrees, while old Planner worktrees stay intact for you to inspect or delete with `git worktree remove` (`chopin status` lists them). `<base>/sandbox/` can be removed.

## Invariants

Core security and reliability properties verified by unit tests and real-KVM tests (`apps/connector/src/nvx-vm.test.ts`, which run when `CHOPIN_NVX_ROOT` and `/dev/kvm` are present):

| Invariant                     | Guarantee                                                                                                                                                                                                                       | Verified by                                                                                                                     |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| No host agent                 | Every coding agent, Planner, health check, and image build runs inside a microVM; no host fallback exists.                                                                                                                      | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Exact shares                  | Guests mount only their launch's allowed paths with exact read-only/writable modes; user repositories are never writable.                                                                                                       | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Canonical guest paths         | Every shared path (including symlinked state dirs) resolves consistently inside the guest.                                                                                                                                      | `nvx.test.ts`, `workspace.test.ts`, `nvx-vm.test.ts`                                                                            |
| Read-only Git alternates      | Runs read host Git objects read-only; Planners copy objects onto their own disk.                                                                                                                                                | `nvx.test.ts`, `run.test.ts`, `planner.test.ts`, `nvx-vm.test.ts`                                                               |
| Exact network egress          | Guests reach only the allow-listed proxy; direct egress and DNS are blocked.                                                                                                                                                    | `nvx.test.ts`, `nvx-vm.test.ts`, `sandbox-proxy.test.ts`                                                                        |
| Own loopback                  | A guest's servers on its loopback answer it without the proxy; the proxy never takes the loopback, in any form, to the host's, and reaches the host's loopback only as `host.chopin.internal` on an allow-listed loopback port. | `sandbox-policy.test.ts`, `nvx.test.ts`, `sandbox-proxy.test.ts`, `ai-relay.test.ts`, `machine-store.test.ts`, `nvx-vm.test.ts` |
| No host credentials in guests | No machine token, raw AI key, relay launch secret, or personal login enters a guest or appears on host command lines.                                                                                                           | `nvx.test.ts`, `nvx-vm.test.ts`, `launch-handoff.test.ts`                                                                       |
| Warm spares                   | Spares exist only for pushable repos within count/memory caps, start empty of document state, and serve at most one document.                                                                                                   | `planner-spare.test.ts`, `nvx-vm.test.ts`                                                                                       |
| Burst handling                | Concurrent new documents boot in order ahead of spares up to the CPU gate, sharing one repo fetch.                                                                                                                              | `launch-gate.test.ts`, `planner-spare.test.ts`, `checkouts.test.ts`, `nvx-vm.test.ts`                                           |
| Clean teardown                | Ending, revoking, or unpairing stops OpenVMM and deletes temp run folders; dead connectors' orphans clean up on next start.                                                                                                     | `nvx-vm.test.ts`, `sandbox.test.ts` (`endOrphans`, `sweepRunFolders`)                                                           |
| Machine resources             | Agents boot with their kind's size held to the limits in force when let in, share one cgroup or job, wait for room, and a lower limit never stops one.                                                                          | `resources.test.ts`, `sandbox.test.ts`, `connection.test.ts`, `nvx-vm.test.ts`                                                  |
| Single workload start         | Retries happen only for OpenVMM `io-uring` errors before the workload starts, buffering stdin until boot succeeds.                                                                                                              | `sandbox.test.ts`, `nvx-vm.test.ts`                                                                                             |
| Active disk safety            | A Planner disk is never deleted while in use; deletion removes its tokens and state together.                                                                                                                                   | `planner-disks.test.ts`                                                                                                         |
| Disks follow the image        | A Planner disk last booted on another image loses only its copies of the image's paths before it boots; one a running microVM has is never changed.                                                                             | `disk-refresh.test.ts`, `sandbox.test.ts`, `nvx-vm.test.ts`                                                                     |
| Unsupported host refusal      | Unsupported machines fail before pairing/connecting, explain why, and record capability status in Chopin.                                                                                                                       | `nvx.test.ts`, `main.test.ts`, `messages.test.ts`, `routes.test.ts`, `machine-contract.ts`                                      |
| Runtime hypervisor loss       | Losing `/dev/kvm` stops further launches, reports to Chopin, and resumes automatically once access returns.                                                                                                                     | `sandbox.test.ts`, `nvx-vm.test.ts`, `main.test.ts`, `nvx.test.ts`                                                              |
| Images ready before Connected | All required agent and Planner images build and verify before connecting or installing a service; failures stop immediately.                                                                                                    | `images.test.ts`, `install-service.test.ts`, `nvx-vm.test.ts`                                                                   |
| Single-flight image builds    | Concurrent requests for the same key share one build; identical installs share one image; changed recipes rebuild before launching.                                                                                             | `images.test.ts`, `sandbox.test.ts`                                                                                             |

## Measurements

Measured on a Linux KVM host (AMD, 1 vCPU per guest, warm host cache):

| Workload                            | Over a virtio-fs share       | Inside the guest filesystem   | On the host |
| ----------------------------------- | ---------------------------- | ----------------------------- | ----------- |
| Load Atomic (34,000 files)          | 36 to 46 s (read-only share) | 1.6 to 2.5 s (image layer)    | 1.2 s       |
| `git status` (3,555-file worktree)  | 1.7 to 11 s                  | 32 to 35 ms (RAM clone)       | 21 to 43 ms |
| `git status` (80,000-file checkout) | 7.4 to 8.7 s                 |                               | 17 ms       |
| `npm install express` (warm cache)  | 1.7 s                        | 0.84 s (RAM)                  | 0.91 s      |
| Cold VM boot to first output        |                              | 0.73 to 0.80 s (1.9 s on WHP) |             |
| First Copilot CLI image build       |                              | 39 s (once)                   |             |

Time from creating a new document to its remote Planner attaching (cloned repo on the same KVM host):

| Setup                                    | New document to Planner attached                     |
| ---------------------------------------- | ---------------------------------------------------- |
| Before: no spare for cloned repositories | 2.35 to 6.2 s cold (median 2.7 s across 8 documents) |
| With warm repository spare               | 56 to 185 ms (median 74 ms across 11 documents)      |
| Second new document within 8 seconds     | ~2.5 s cold while the next replacement spare boots   |
