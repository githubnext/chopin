# Agents in Linux microVMs

On a person's Linux machine, `chopin` runs every Planner, build, investigation, prototype, health check, and image build inside its own **microVM**. Each microVM is a lightweight x86_64 Linux virtual machine run by [NVX](https://github.com/microsoft/nvx) and OpenVMM over hardware virtualization (`KVM` or `MSHV`). A microVM sees only the folders mounted into it and reaches the network only through `chopin`'s allow-list proxy.

A Linux **pool machine** runs each launch in an MXC sandbox of its own instead (see [On a pool machine: MXC sandboxes](#on-a-pool-machine-mxc-sandboxes)). There is no unsandboxed fallback. For a Linux-vs-Windows comparison, see [Isolated agent sessions](README.md). For Windows machines, see [Agents in Windows sessions](windows.md). For everyday CLI setup, see [Use your own machine with Chopin](../chopin-cli.md).

## On a pool machine: MXC sandboxes

A Linux pool machine (`chopin connect --pool`) needs no hardware virtualization. It runs each launch in an **MXC sandbox** of its own: Microsoft eXecution Container's `lxc-exec` (from the pinned `@microsoft/mxc-sdk` 1.1.0, its SHA-256 checked) runs the launch under bubblewrap, with its own mount, process, IPC, hostname and network namespaces. The rest of this page describes microVMs; this section is what differs.

### What an MXC launch gets

- **Files, default-deny:** the sandbox has the machine's program folders read-only (`/usr`'s `bin`, `sbin`, `lib`, `lib64`, `libexec` and `share`, and `/etc`), `/usr/include` and `/usr/local` read-only, its own `/dev`, `/proc` and an empty `/tmp`, and the agents' tools read-only (below). Beyond that it sees only its own folders: its token folder (read-only), its agent state, and a working folder of its own for its repositories and scratch (`TMPDIR`). Everything else is absent from it, including the home folder, `chopin`'s state directory with the machine token, and every other launch's folders, tokens and processes.
- **Its working folder:** a run's is `<base>/mxc/launches/<id>` and goes when it ends. A Planner's is a folder of its document's (`<slot>.disk`), in place of a microVM's disk: it lasts between the Planner's launches on that machine, and goes when the Planner leaves it. Repositories are cloned in it inside the sandbox, as a microVM clones in its guest.
- **Network:** its own network namespace, where `lxc-exec`'s supervisor installs firewall rules that drop everything but its relay to `chopin`'s allow-list proxy (`HTTPS_PROXY`). There is no DNS, no IPv6 and no route to the machine's loopback. The proxy refuses cloud metadata addresses (`169.254.169.254`, the WireServer `168.63.129.16`) in every form, including IPv4-mapped IPv6 and an allowed name that resolves to one.
- **No capabilities of its own:** what runs in the sandbox can't make a user namespace with capabilities (see the profiles below).
- **Processes:** it ends with `chopin`, which ends bubblewrap and everything in the sandbox. A stop ends the sandbox at once: the workload gets no signal and no grace, as in a microVM. Each launch joins the machine's `agents` cgroup, under the same limits as microVMs.
- **Its programs:** each agent's install commands (its built-in recipe, or `--install`) run once on the machine, as `chopin`'s user, into a folder of their own, `<base>/mxc/tools/<key>`, with the pinned Node.js and npm installing there and `--install-from`'s folder read-only at `/install-from`. A launch finds them first on its `PATH` and only reads them.

### What a pool machine's image needs

Ubuntu 24.04 restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`), which bubblewrap and `lxc-exec`'s network supervisor need. The image installs, as root:

1. **Packages:** `apt-get install -y bubblewrap slirp4netns uidmap` (`iptables` and util-linux are there already).
2. **Two AppArmor profiles,** then `apparmor_parser -r` on each. `mxc-lxc-exec` gives user namespaces to `lxc-exec` and the network supervisor it starts. `mxc-bwrap` follows Ubuntu's own `bwrap-userns-restrict`: bubblewrap keeps its capabilities to set the sandbox up, and everything it starts is confined to `mxc-unpriv-bwrap`, which denies every capability. That way a nested `unshare -Ur` in a launch fails, and no launch gets the kernel's namespaced interfaces.

3. **MXC itself, root's:** the pinned `lxc-exec` (from `@microsoft/mxc-sdk` 1.1.0's npm tarball, its SHA-256 checked) at `/opt/chopin/mxc/1.1.0/x64/lxc-exec`, owned by root. `chopin` runs the one there when it is the pinned one, and never writes it; without it, `chopin` installs MXC in its own state directory (`<base>/mxc/1.1.0/bin/x64/lxc-exec`), and the profile must name that path instead.

`/etc/apparmor.d/mxc-lxc-exec`:

```text
abi <abi/4.0>,
include <tunables/global>
profile mxc-lxc-exec /opt/chopin/mxc/*/*/lxc-exec flags=(unconfined) {
  userns,
}
```

The profile attaches by path, so it names a folder only root can change: the connector's user can't put another program where the profile lets it make user namespaces. A start check that finds the profile missing names the path of the `lxc-exec` it runs.

`/etc/apparmor.d/mxc-bwrap`:

```text
abi <abi/4.0>,
include <tunables/global>
profile mxc-bwrap /usr/bin/bwrap flags=(attach_disconnected,mediate_deleted) {
  allow capability,
  allow file rwlkm /{**,},
  allow network,
  allow unix,
  allow ptrace,
  allow signal,
  allow mqueue,
  allow io_uring,
  allow userns,
  allow mount,
  allow umount,
  allow pivot_root,
  allow dbus,
  allow pix /** -> &mxc-bwrap//&mxc-unpriv-bwrap,
}
profile mxc-unpriv-bwrap flags=(attach_disconnected,mediate_deleted) {
  allow file rwlkm /{**,},
  allow network,
  allow unix,
  allow ptrace,
  allow signal,
  allow mqueue,
  allow io_uring,
  allow userns,
  allow mount,
  allow umount,
  allow pivot_root,
  allow dbus,
  allow pix /** -> &mxc-unpriv-bwrap,
  audit deny capability,
}
```

### The start check

As it starts, before it pairs or connects, a pool connector (and `chopin pair --pool`) asks `lxc-exec --available-backends` whether bubblewrap can hold a launch to the proxy, then starts one sandbox that tries `unshare -Ur`. It fails closed, starting nothing and saying what the image must add, if:

- bubblewrap can't hold a launch to the proxy;
- a launch could make a user namespace of its own;
- `unshare` is missing in the sandbox or couldn't run, so whether a launch could make one is unknown.

It reports the machine as `chopin-connector-sandbox: mxc` only once both checks pass. `chopin status` on a pool machine names MXC as where its agents run, not microVMs. A Linux pool machine runs on x86_64 only, as the agents' tools run on the pinned x86_64 Node.js; on another architecture it starts nothing.

The connector names its state directory, and every folder it gives a launch, by its real path, so a state directory reached through a symbolic link works the same.

### Preparing a pool machine's image

`chopin connect --pool --prepare` runs at image build, with the settings a pool connect takes (`--capability`, `--env`, `--agent`, `--install`, `--install-from` and the sandbox flags) and `CHOPIN_URL`. It installs MXC, runs the start check, builds every agent's tools and saves the settings. It records which `chopin`, which MXC program and what `--install-from` held. It pairs nothing, installs no service and asks the server nothing, and running it again changes nothing.

At boot, `chopin connect --pool --attest <audience> --name <name> --install-service --capability size:<cores>` runs on the saved settings. It takes no settings of its own but `--capability`, which adds the pool size the machine was made for (one image serves every size), and it installs nothing. It refuses to start, before pairing, when it is given settings, when it isn't the `chopin` that prepared the image, when MXC or a tool is missing, or when `--install-from`'s folder changed. The service it installs (`connect --service`) and a later `chopin service install` check the same, and build nothing either.

On a pool machine, `chopin service install` refuses while a `chopin` connector runs: its check would open sandboxes in the state directory where that connector's launches are. Drain and uninstall the service first (`chopin service drain --wait`, then `chopin service uninstall`), or end the foreground `chopin connect`.

### What an MXC sandbox can't separate

MXC on Linux shares the machine's kernel. Chopin keeps the exposure narrow:

- each launch has its own folders, deleted after use;
- a pool machine serves one document at a time;
- credentials exist only while that document's launches run;
- spent machines are deleted.

Even so, a kernel escape from one launch would reach the live credentials of that document's other launches running on the machine at that moment, and the machine's own secrets. Those launches are the same repository's writers: their per-launch App tokens are for that one repository, but each one's AI token is that person's own. A person's own machine keeps running each launch in a microVM with its own kernel.

## What a launch gets

A microVM uses a default-deny model instead of hiding host paths behind OS filters. Each guest boots its own Linux kernel with no host filesystem visible except explicit mounts.

### Its own identity

- **Separate kernel and hostname:** A Linux kernel bug stays inside the microVM. Each guest gets its own hostname (`chopin-<hash>`).
- **Matched workload user (`uid:gid`):** Guests run as your connector user's `uid:gid` (`--workload-user=<uid>:<gid>`). OpenVMM can then read and write private directories created by Git, npm, or `mkdtemp` inside mounted shares.
- **No host profile or logins:** Your home directory, `~/.ssh`, connector state folder, machine token, and personal agent logins are never mounted.

### Its files

Agents never edit your host repository directly. Each microVM clones its own copy inside the guest as it boots. Changes leave the guest only when the agent pushes a branch through the proxy with its short-lived GitHub token.

- **Runs (builds, retries, investigations, prototypes):** Clone from your checkout's read-only `.git` folder into guest RAM (`--upper=ram`) at `/work/<name>` using `git clone --shared`. The host fetches the target commit first. Workspaces, parallel worktrees, and prototype throwaway branches live in guest RAM and vanish at exit. Prototype pushes remain blocked. `--keep-runs` keeps only run records and agent state.
- **Planners:** Keep a persistent sparse 32 GiB ext4 disk (`<base>/planners/<owner>/<repo>/<document>.disk`, mounted with `--upper=scratch`). Lazy formatting (`assume_storage_prezeroed=1`) allocates only written blocks instead of ~512 MiB of inode tables up front. On first start, the Planner clones into `CHOPIN_WORKTREE` with `git clone --reference … --dissociate`, so host Git garbage collection cannot break it.
- **Your checkout (Planners only):** Mounted read-only at `CHOPIN_CHECKOUT`, including uncommitted files, so the Planner can inspect local edits without writing.
- **Exact shares:** Host paths mount at their real canonical paths, following symlinks (including when `~/.local` points to another drive), so guest paths match host paths (`inGuest`). NVX forbids nested overlapping shares; read-only subdirectories inside a read-only mount share that parent mount.

| Share                                   | Mode in guest                           | Mounted for                       |
| --------------------------------------- | --------------------------------------- | --------------------------------- |
| Repository `.git` directory             | Read-only                               | Runs and Planners                 |
| User's local checkout                   | Read-only (including uncommitted files) | Planners                          |
| Launch token folder (`<slot>.tokens`)   | Read-only                               | Launches with tokens              |
| Launch agent state (`<slot>.agent`)     | Writable                                | Launches using Chopin AI accounts |
| MCP bridge (`/opt/chopin/bridge.mjs`)   | Read-only (single file)                 | Every launch                      |
| Extra paths added via `--sandbox-write` | Writable                                | Every launch of the owner's       |

Use `--sandbox-hide <path>` to hide subpaths inside a shared folder (`--mount-deny`). The host never runs Git inside agent-written trees. Inside the guest, the read-only MCP bridge (`guest-bridge.ts`) serves Chopin MCP tools and investigation or prototype screenshots (up to 1 MiB, PNG/JPEG/WebP).

#### Planner disk updates and cleanup

- **Surviving image updates:** A Planner disk is the overlayfs upper layer. Files written under `/opt/chopin/agent` (`IMAGE_OWNED_PATHS`) can shadow newer image files. `<disk>.image` stores the last booted image UUID (`fresh` for an unused disk). Before booting on another image (or without a record), a helper microVM clears only those paths with `debugfs` and `e2fsck` on a hard link (`refreshDisk`). Clones, home files, and agent state stay intact. Live disks are never touched; if cleanup fails, the Planner starts anyway and retries next time.
- **Disk removal:** A [guest](#guest-launches) Planner disk deletes as soon as it stops running here. Any other Planner disk, its tokens, and its agent state delete on archive or deletion (`POST /api/connector/planner/kept`). They also delete on Planner reset (`channels.planner_reset_at`, migration 052), after 30 days unused, or on unpair or revocation. Live locked disks are never removed. Unpushed commits on a removed disk are deleted (and logged).

### Its network

MicroVMs use NVX's proxy-only networking: `--net=10.0.0.2/24 --network-profile=portable --network-egress=deny --host-loopback=deny --network-proxy=10.0.0.1:<proxy port>`.

- **Proxy-only egress:** OpenVMM forwards TCP traffic solely to `chopin`'s loopback allow-list proxy. Direct internet egress, UDP, DNS, IPv6, LAN traffic, and other host loopback ports are blocked.
- **Guest proxy environment:** Guests receive `HTTPS_PROXY`, `HTTP_PROXY`, and `ALL_PROXY` (upper and lowercase) pointing to `http://10.0.0.1:<port>`, `NO_PROXY=localhost,127.0.0.1,::1,[::1]` (and `no_proxy`; bracketed `[::1]` matches Node and Python URL parsing), and `NODE_USE_ENV_PROXY=1`.
- **Allowed destinations:** Chopin's origin, GitHub, the loopback AI relay, the session database (if enabled), built-in package and toolchain registries, and `--sandbox-host` entries.

#### The guest's loopback and the host's

A guest's `localhost`, `127.0.0.1`, and `::1` are private to that microVM. Local test servers, dev servers, and WebDrivers answer inside the guest without hitting the proxy (`NO_PROXY` lists loopback, and Chromium never proxies loopback).

Host loopback services are reached only as `host.chopin.internal` (mapped to gateway `10.0.0.1` in `/etc/hosts`):

- **Allow-listed host loopback ports:** The proxy forwards `host.chopin.internal:<port>` only to allow-listed loopback ports. That covers the AI relay, a local Chopin server, the session database, and `--sandbox-host host.chopin.internal:<port>`. It also forwards `10.0.0.1:<port>` unless `--sandbox-host 10.0.0.1:<port>` targets a LAN host. Every other port is refused.
- **No loopback bypass:** Even for clients ignoring `NO_PROXY`, the proxy refuses every loopback literal or alias (`localhost`, `127.0.0.0/8` in decimal/hex/octal, `::1`, `0.0.0.0`, `::`, and IPv4-mapped forms). `--sandbox-host` rejects them too.
- **Automatic rewriting:** `chopin` rewrites loopback URLs for its own services to `host.chopin.internal` before passing them to the guest. That covers the AI relay, MCP bridge, local `CHOPIN_URL`, and loopback session databases (adding `sslmode=disable` unless an `sslmode` is already set).

### Machine services it can't reach

Each launch runs inside its own Linux kernel with explicit mounts and proxy-only networking. It cannot reach host processes, Unix domain sockets, D-Bus, `systemd`, host desktops, or host loopback services outside allow-listed `host.chopin.internal:<port>` ports. OpenVMM blocks direct DNS, UDP, IPv6, and LAN traffic. Any background server an agent starts exits when the microVM stops.

### Its tools

Agents never run executables installed on the host. Instead, `chopin` builds a reusable read-only Linux filesystem layer—an **EROFS image** under `<base>/images/`—for each recipe (`apps/connector/src/images.ts`). Baking runtimes into an image makes startup ~20x faster than reading tens of thousands of files across a host share (see [Invariants and measurements](#invariants-and-measurements)).

Each image recipe combines:

- The NVX release's base Ubuntu 26.04 layer.
- Node.js 24, pinned by version and SHA-256 (`NODE_RELEASE`).
- Pinned Ubuntu packages (`GUEST_PACKAGES` in `guest-packages.ts`): `git`, `curl`, `libcurl4t64`, `libldap-common`, and TLS libraries, SHA-256 verified (from `archive.ubuntu.com`, falling back to Launchpad and `snapshot.ubuntu.com`; a version the archive has removed comes first from Launchpad's librarian, `launchpadlibrarian.net`).
- A pinned C/C++ toolchain (`TOOLCHAIN_PACKAGES`: `gcc`, `g++`, `binutils`, `libc6-dev`, `make`, `pkg-config`; ~270 MB unpacked). It unpacks into the target image root and registers in `dpkg` so agents can build native code (Rust crates, `node-gyp`, Python wheels). See [Known limits](#known-limits) regarding Python and `--install`.
- Mozilla root certificates extracted from Node into `/opt/chopin/agent/ca-certificates.crt` (`SSL_CERT_FILE`, `GIT_SSL_CAINFO`, `CURL_CA_BUNDLE`).
- Agent installs:
  - **GitHub Copilot CLI:** `npm install -g @github/copilot@1.0.114`.
  - **Atomic:** Native `atomic@0.10.30` via Atomic's standalone `install.sh` (symlinked at `/opt/chopin/agent/bin/atomic`) plus `npm install -g @bastani/atomic-acp@0.0.29`.
  - **Custom agents or Planners:** `--install` and `--planner-install` commands, plus hashed files from `--install-from`.
- A matching `uid:gid` user/group entry and `/etc/gitconfig` with `safe.directory = *`.

Files under `/opt/chopin` use `umask 022` (read-only to the agent), while `/work` and `/home/agent` stay writable (`1777`). The image key is the SHA-256 of all inputs, so matching agent and Planner recipes share one image.

#### How images are built and kept

`chopin` builds all required images up front (`ensureImages`) before reporting `Connected` or installing a service:

- **Sandboxed build on its own disk:** Builds run inside a microVM as `nobody` with no host credentials. The build unpacks `erofs-utils` (`BUILD_PACKAGES`) onto a fresh sparse 32 GiB ext4 disk. Deleting that disk at exit keeps multi-GB installs from hitting the 4 GiB build RAM cap. A quick verification microVM then confirms every required program is on `PATH`.
- **Host disk space:** Requires ~10 GB free where `<base>` lives; stops immediately if less is free.
- **Strict `--install` commands:** Each `--install` entry must be one whole command (trailing `\`, `&&`, `||`, `|`, or unclosed here-documents fail before building). Commands run under `set -eu -o pipefail` and stop at the first failure, naming the command. That includes early steps in `a && b` and failed downloads in `curl … | sh`.
- **Private packages (`--install-from`):** Fetch private packages on the host into a folder and pass `--install-from <dir>`. `chopin` copies regular files and folders (refusing symlinks) and mounts the copy read-only at `/install-from` during the build microVM only; running agents never see it.
- **Single-flight locking and leases:** Concurrent builds for the same key share one build under `<base>/images/<key>.lock` (storing PID and process start time, with crash takeover guards `<key>.lock.takeover-<lock>-<n>` in `file-lock.ts`). Each running `chopin` records its active keys under `<base>/images/leases/`. Startup pruning skips leased keys and holds each key's lock before deleting unused files. If an image disappears while running, incoming launches wait on one automatic rebuild (`awaitingImage`).

### Its CPU and memory share

A machine's agents share one resource pool its owner configures (see [Machine resources](../self-hosting.md#machine-resources); `apps/connector/src/resources.ts`, persisted in `<base>/resources.json`):

- **Pool limits:**
  - **CPU limit:** `1` up to all host logical processors (default all).
  - **Memory limit:** `2 GiB` up to host RAM in whole GiB (minimum 2 GiB). Default subtracts a [GKE-style system reserve](https://cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes#memory_and_cpu_reservations): 25% of the first 4 GiB, 20% of the next 4 GiB, 10% of the next 8 GiB, 6% of the next 112 GiB, and 2% above 128 GiB.
- **Per-agent sizes (`AGENT_SIZES`):** Set separately for **Planners** (including spares) and **builds** (including investigations and prototypes). **Auto** grants up to 8 vCPUs and 16 GiB RAM, bounded by the memory limit minus 1 GiB overhead. Fixed sizes are Small (`1 vCPU / 2 GiB`), Medium (`2 / 4`), Large (`4 / 8`), X-Large (`8 / 16`), and 2X-Large (`8 / 32`). Guest RAM allocates lazily (~205 MB idle; ~330 MB with Atomic). Multi-vCPU sizes pass `--processors` to `nvx sandbox run`.
- **Builds at once (`buildsAtOnce`):** **Auto** (fits as many builds as both limits hold side by side, counting 1 GiB overhead each; minimum 1) or manual `1`–`16`. Excess builds wait in Chopin's single line (served in turn by person across eligible machines). Investigations and prototypes run alone.
- **Admission and waiting:** Each launch is sized at admission. Lowering limits never stops running agents; instead, lower limits tighten cgroup caps as existing agents exit. When pool or host headroom drops below ~1 GiB, launches queue FIFO for up to 10 minutes (`ADMIT_WAIT_MS`). Warm spares stop first to free room. Image builds and disk formatting run outside the pool.
- **Shared Linux cap (`cgroup v2`):** Under `chopin`'s delegated `systemd` user service (`Delegate=yes`, `DelegateSubgroup=connector`), `chopin` runs in `connector` while every agent's `nvx` joins one `agents` subgroup enforcing `memory.max` and `cpu.max`. `memory.high` is omitted because anonymous guest RAM cannot reclaim without swap. `chopin` never subdivides another unit's cgroup. If the pool fills anyway, the Linux OOM killer stops the largest agent. See [Known limits](#known-limits) for foreground runs.

## What the machine needs

| Requirement             | Details                                                                         |
| ----------------------- | ------------------------------------------------------------------------------- |
| OS and CPU              | Linux on x86_64                                                                 |
| Hardware virtualization | Read and write access to `/dev/kvm` (KVM) or `/dev/mshv` (Microsoft Hypervisor) |
| Free disk space         | At least ~10 GB free on the filesystem holding `<base>` for image builds        |

`nvxSupport` (`apps/connector/src/nvx.ts`) checks OS, CPU architecture, and device permissions before opening a browser or consuming a pairing key.

- **Unsupported hosts:** macOS and Linux on Arm64 are refused up front. Windows machines run Windows isolation sessions instead (see [Agents in Windows sessions](windows.md)).
- **Missing `/dev/kvm` permissions:** `chopin pair`, `chopin connect`, and `chopin status` (in its `Agents` row) print the exact fix:

  ```text
  This machine can't run Chopin's work: Chopin runs each agent apart, which needs
  Linux on x86_64 with hardware virtualization, or Windows 11 26H2 or later. Your
  user can't read and write /dev/kvm.
  Fix: sudo usermod -aG kvm $USER, then log out and back in (for the chopin service,
  restart the machine). Or have an administrator add a udev rule, such as
  KERNEL=="kvm", GROUP="kvm", MODE="0660", RUN+="/usr/bin/setfacl -m u:<user>:rw /dev/kvm"
  (logind may drop that ACL)
  ```

  If you joined `kvm` after your login or `systemd` user session started, `chopin` detects it via `id -G`. It tells you to log out and back in, or reboot for the service. It never recommends `systemctl restart user@$(id -u)`, which kills all user sessions.
- **Server enforcement (protocol 8):** Chopin servers issue work, credentials, tokens, AI launches, and database logins only to protocol 8 connectors reporting `chopin-connector-sandbox: nvx`, `mxc` (a Linux pool machine) or `windows`. Older connectors receive `connector-update-required` recommending `chopin update` (at least `0.0.32`), while still allowing pairing and update checks.
- **Capability reporting and runtime loss:** If a paired machine cannot run microVMs, `chopin connect` reports why to `POST /api/connector/capability` (`machines.vm_problem`, migration 051), shown on **Machines** until cleared. If `/dev/kvm` or `/dev/mshv` access drops while connected (for instance after a desktop `logind` session change), OpenVMM logs `Permission denied`. `chopin` then reports the error, stops Planners, disconnects once active runs finish, and polls every 30 seconds until access returns before reconnecting.

## One-time setup

No root setup is needed if your user can already read and write `/dev/kvm` or `/dev/mshv`.

1. **Grant hypervisor access (if needed):** Run `sudo usermod -aG kvm $USER`, then log out and back in (reboot for the background service). On cloud VMs, pick an instance type with nested virtualization.
2. **Install the background service (recommended for shared CPU and memory caps):** Run `chopin connect --install-service --agent copilot` (or `chopin service install` after `chopin connect`). This installs a delegated `systemd` user service so all microVMs share one cgroup v2 cap and survive logout.

On first `chopin connect`, `chopin` downloads NVX (~275 MB) and builds your agent and Planner EROFS images once.

## When a launch ends, or `chopin` dies

### Normal teardown

- **Process groups:** Each `nvx` launch runs in its own process group (including OpenVMM), recorded in `<base>/nvx/launches/<id>/launch.json`.
- **Orderly stop:** Launches end when work finishes, the document is archived or reassigned, the machine is revoked or unpaired, or `chopin` stops. Stopping sends `SIGTERM` to the process group, which ends `nvx` and OpenVMM, and with them the microVM, at once. The workload inside gets no signal and no grace. Anything left in the group after 5 seconds is killed. A spare Planner, which reads `stdin`, first has its `stdin` closed and gets 1 second to exit by itself.
- **A Planner that moves:** When Chopin moves an idle Planner to another machine, it ends the Planner's link first. The backend gets up to 30 seconds (`YIELD_CLOSE_MS`) to close its sessions and exit by itself before it is stopped. Its disk then goes, whoever's it is (see [When a Planner moves to another machine](../agent-connection.md#when-a-planner-moves-to-another-machine), which lists what a move doesn't carry).
- **Temporary folders:** `nvx sandbox run` creates a temporary run folder (`nvx-sandbox-run-<id>` under `$TMPDIR` or `/tmp`) for OpenVMM logs and reports. `chopin` parses `--microvm-report` from `nvx`'s startup line and deletes that folder on exit. Connector scratch files (`<base>/git/<pid>/`, `<base>/nvx/check`) stay inside `<base>`.

### Crash recovery

- **Orphan cleanup (`endOrphans` and `sweepRunFolders`):** On startup, `chopin` kills orphaned microVM process groups left by dead connectors (leaving other live connectors untouched) and removes orphaned `nvx-sandbox-run-<id>` folders.
- **Transient OpenVMM `io-uring` retries:** Under heavy host load, OpenVMM can fail during boot with `failed to set up io-uring` (`vmm-failure status 1`). `startVm` retries that exact error up to 3 attempts (waiting 0.5 s, then 1.5 s). It retries **only** before the guest prints `>> chopin: the workload starts`, buffering `stdin` and `stderr` so agents never start twice. If every attempt fails, `chopin` prints the fatal OpenVMM log line and `nvx`'s own error, omitting the duplicate trailing log dump.
- **Upgrading from older worktree releases:** Upgrading from a pre-NVX `chopin` leaves old host Planner worktrees intact for inspection. `chopin status` marks them `an earlier chopin's worktree, which nothing uses now`. Remove unneeded ones with `git worktree remove` and delete `<base>/sandbox/`.

## Known limits

- **x86_64 Linux hosts only:** NVX boots x86_64 Linux guests only (and has no macOS hypervisor backend). Non-x64 Linux hosts such as Arm64 are refused.
- **No Python in base images:** Agents needing Python must install it with `--install`.
- **C/C++ compiler unavailable during `--install`:** The C/C++ toolchain unpacks into the target image root rather than the build guest's own root, so `--install` commands cannot invoke `gcc` during image build.
- **Proxy-aware tools only:** Tools that ignore `HTTP_PROXY` and `HTTPS_PROXY` cannot reach the network.
- **Foreground runs have no shared cgroup cap:** Foreground `chopin connect` sizes each VM individually and reports `not-service`. An older `systemd` service installed without `Delegate=yes` reports `old-service`; rerun `chopin service install` to enable shared caps.
- **No NVX provenance attestation:** NVX releases carry no build provenance attestations, so installation relies on the pinned SHA-256 and `SHA256SUMS`.
- **No Planner snapshots:** NVX snapshot restore requires a fresh scratch disk instead of a persistent Planner disk, so Chopin uses warm spare Planners. For planned future stages (blueprints, VM desktops), see [Machine runner design](../machine-runner-design.md).

## Where the code is

Every launch passes through one seam: `Sandbox.spawn(launch)` in `apps/connector/src/sandbox.ts`, returning standard `stdin`, `stdout`, and `stderr` pipes.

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
	disk?: string; // persistent scratch disk path (Planner or image build)
};
```

`vmSpec()` (`apps/connector/src/nvx.ts`) solely determines guest mounts and config, translating each `Launch` into an `nvx sandbox run` command:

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

Environment variables pass through a private `0600` file under `<base>/nvx/launches/<id>/` (deleted at exit), so secrets never appear on host command lines. The seam strips NVX's OpenVMM startup line and `>> chopin: the workload starts` from `stdout` before handing the stream to ACP.

Key files:

| File                                                              | Responsibility                                                                                           |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| `apps/connector/src/sandbox.ts`                                   | `Sandbox.spawn` seam, process groups, `endOrphans`, `sweepRunFolders`, `refreshDisk`, `io-uring` retries |
| `apps/connector/src/nvx.ts`                                       | `NVX_RELEASE` pin, `nvxSupport`, `vmSpec()`, guest path mapping (`inGuest`)                              |
| `apps/connector/src/images.ts`, `guest-packages.ts`               | EROFS image recipes, `NODE_RELEASE`, `GUEST_PACKAGES`, `TOOLCHAIN_PACKAGES`, `ensureImages`              |
| `apps/connector/src/file-lock.ts`                                 | Cross-process image build locks and crash takeover guards                                                |
| `apps/connector/src/planner-disks.ts`                             | Sparse 32 GiB ext4 Planner disks and cleanup                                                             |
| `apps/connector/src/planner-spare.ts`, `launch-gate.ts`           | Warm spare Planners, burst scaling, and concurrent cold-boot CPU gate                                    |
| `apps/connector/src/sandbox-proxy.ts`, `sandbox-policy.ts`        | Allow-list HTTP proxy and `host.chopin.internal` loopback rules                                          |
| `apps/connector/src/guests.ts`, `git-host.ts`                     | Guest launch folders, sweep, and isolated host Git (`alone`)                                             |
| `apps/connector/src/guest-bridge.ts`                              | Read-only guest MCP bridge for run tools and screenshot uploads                                          |
| `apps/connector/src/resources.ts`                                 | Resource pool sizing, FIFO admission queue, and `systemd` cgroup v2 enforcement                          |
| `apps/connector/src/testing/host-sandbox.ts`, `chopin-on-host.ts` | Test-only stand-ins (excluded from compiled `chopin` binaries)                                           |

## Reference

### Credentials

A guest receives only scoped credentials for its specific launch:

- Short-lived AI placeholder stand-ins usable only via the loopback AI relay (the real `x-chopin-launch` secret stays in connector memory).
- Its own Planner credential, MCP token, and single-repository 1-hour GitHub App token.
- Its own login to its repository's session database, or the machine's database for an owner launch when repository databases are off. A [guest launch](#guest-launches) never gets the machine's database.

A guest never sees host secrets: no machine token, owner GitHub sign-in, raw AI keys, or other launches' tokens. Windows-only variables (`APPDATA`, `USERPROFILE`, `USERNAME`) are stripped too, regardless of host environment or `--env`. Because Planners mount your checkout read-only and runs mount `.git` read-only, avoid storing plaintext tokens inside `.git/config` remote URLs.

### Guest launches

A **guest launch** is any Planner, build, or investigation whose requester is not the machine's owner—a teammate's work on your machine, or any launch on a server-owned pool machine (`chopin connect --pool`; see [Run a pool machine](../chopin-cli.md#run-a-pool-machine)), where every launch runs in guest mode regardless of Chopin's response and the operator's `--env` applies to each. Chopin marks each guest launch `guest: true` and routes it only to connectors sending `chopin-connector-guests: 1` (Linux machines, and Windows pool machines; Chopin's server refuses guest launches on user-owned Windows machines whatever their connector sends). A guest launch gets nothing of the owner's (`apps/connector/src/guests.ts`):

- **Private folder:** Lives in `<base>/guests/<launch>/` (`0700`) and deletes via `rm -rf` (never following symlinks) at exit. It holds the launch's own GitHub clone (`repo/`, cloned with its own token), tokens (`launch.tokens`), agent state (`launch.agent`), and run journal. OpenVMM's run folder still sits in `$TMPDIR` (never mounted in the VM) because Unix control-socket paths must stay under 108 bytes.
- **Isolated host Git:** Cloning and fetching ignores all owner and system Git config (`http.extraHeader`, `url.*.insteadOf`, filters) and connector Git env variables (`alone` in `git-host.ts`). Only the launch's own token reaches Git.
- **No owner shares or environment:** Uses its own clone's `.git` (and reads the clone as `CHOPIN_CHECKOUT` for Planners). Gets no `--sandbox-write`, no owner `--env`, no connector host environment (built-in agent defaults still apply), and no spare Planner.
- **Repository sessions only:** Uses only its own repository-database login, never the machine's database. If Chopin keeps repository databases and cannot issue a login, the launch does not start; otherwise sessions stay in its folder.
- **Guest Planner disk:** Stored at `<base>/guests/planners/<document>.disk` while active here. It deletes under `holdDisk` once moved, withdrawn, revoked, or stopped.
- **Startup and revoke sweep:** `chopin connect` deletes all of `<base>/guests` after taking the state lock and ending crashed orphans, before accepting work. Revoking the machine sweeps it once launches stop.
- **Metadata-only logs:** The terminal and `chopin.log` name guest runs and Planners by ID only—never title, URL, brief, or agent/Planner output—and record no `stderr` line on failures. Chopin still receives the classified failure kind.

### Pool machines

A server-owned Linux pool machine pairs with `chopin connect --pool` (using `CHOPIN_POOL_KEY` or Azure managed identity `--attest <audience>`), names the pool size it was made for with exactly one `--capability size:<cores>`, advertises other capabilities with `--capability <label>`, and runs each launch in an MXC sandbox (see [On a pool machine: MXC sandboxes](#on-a-pool-machine-mxc-sandboxes), [Run a pool machine](../chopin-cli.md#run-a-pool-machine) and [Pool machines](../self-hosting.md#pool-machines)). Every launch runs in guest mode regardless of Chopin's response: `--checkout` and `--sandbox-write` are refused, no spare Planners or machine session database are kept, operator `--env` applies to every launch, and `chopin service drain --wait` drains active work before updates or retirement.

### Spare Planners and bursts

A cold Planner boots its microVM, clones on first start, and attaches (~2.7 s median). A **spare** Planner boots ahead of time on a fresh disk for a repository with an empty token folder. When a new document opens, `chopin` hands its details to the spare over `stdin` so it attaches in ~74 ms.

Spares are bound to one repository at boot because NVX fixes mounts at VM start. `planner-spare.ts` manages them under three rules:

- **Recently served (7 days):** Keeps spares for registered `--checkout` repositories and repositories that ran a Planner in the last 7 days (`<base>/planner-spare.json`). A brand-new repository's first document starts cold; its first spare boots 5 seconds later.
- **Memory and count caps:** Keeps at most 4 spares total (`MAX_SPARES`), within 10% of the memory limit (~300 MB each). That allows 1 spare at 4 GiB, 2 at 8 GiB, and 0 below 3 GiB. Spares boot only while at least 1 GB stays free and no launch waits for room. When a launch waits, every ready spare stops to free room.
- **Verified push access:** Checks `POST /api/connector/github-token` with `purpose: "check"` (mints no token) before starting and every 10 minutes. Lost push access discards the spare and its disk immediately. If a registered checkout moves on disk, its stale spare is discarded and the document starts cold.

Each spare is single-use: once assigned, it permanently belongs to that document and a replacement boots in its own slot.

When several new documents open at once in the same repository:

- **Burst pool:** Finding no spare ready within 10 seconds of another request (`BURST_MS`) scales that repository up to 4 spares (within the global memory cap). Immediate refills continue until quiet for 2 minutes (`QUIET_MS`).
- **Concurrent cold-boot gate (`launch-gate.ts`):** Caps simultaneous Planner boots at half the host's CPU cores (minimum 2, maximum 8), held only during disk creation and guest boot. Real documents cut ahead of spare refills.
- **Shared fetch:** Concurrent cold starts for the same cloned repository share one `git fetch`.

Measured on KVM with a gate of 3 launching five new documents at once: the first attached via spare in 79 ms. Three cold boots ran in parallel in 2.8–2.9 s, and the fifth finished in 4.7 s.

### Runtime packaging

Each `chopin` CLI release pins one tested NVX release (`NVX_RELEASE` in `apps/connector/src/nvx.ts`) by version and per-platform SHA-256 (`linux-kvm`, `linux-mshv`). On first run, `chopin` downloads the package (~275 MB), verifies both the pin and `SHA256SUMS`, extracts it to `<base>/nvx/<version>/` (`0700`), and deletes older unpinned versions. Set `CHOPIN_NVX_ROOT` to use a pre-extracted offline package.

### Invariants and measurements

Core properties verified by unit tests and real-KVM tests (`apps/connector/src/nvx-vm.test.ts`, run when `CHOPIN_NVX_ROOT` and `/dev/kvm` are present):

| Invariant                     | Guarantee                                                                                                                                                                         | Verified by                                                                                                                     |
| ----------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| No host agent                 | Every coding agent, Planner, health check, and image build runs inside a microVM; no host fallback exists.                                                                        | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Exact shares                  | Guests mount only their launch's allowed paths with exact read-only/writable modes; user repositories are never writable.                                                         | `nvx.test.ts`, `nvx-vm.test.ts`                                                                                                 |
| Canonical guest paths         | Every shared path (including symlinked state dirs) resolves consistently inside the guest.                                                                                        | `nvx.test.ts`, `workspace.test.ts`, `nvx-vm.test.ts`                                                                            |
| Read-only Git alternates      | Runs read host Git objects read-only; Planners copy objects onto their own disk.                                                                                                  | `nvx.test.ts`, `run.test.ts`, `planner.test.ts`, `nvx-vm.test.ts`                                                               |
| Exact network egress          | Guests reach only the allow-listed proxy; direct egress and DNS are blocked.                                                                                                      | `nvx.test.ts`, `nvx-vm.test.ts`, `sandbox-proxy.test.ts`                                                                        |
| Own loopback                  | Guest servers on loopback answer without the proxy; the proxy blocks all host loopback literals and reaches host loopback only as `host.chopin.internal` on an allow-listed port. | `sandbox-policy.test.ts`, `nvx.test.ts`, `sandbox-proxy.test.ts`, `ai-relay.test.ts`, `machine-store.test.ts`, `nvx-vm.test.ts` |
| No host credentials in guests | No machine token, raw AI key, relay launch secret, or personal login enters a guest or appears on host command lines.                                                             | `nvx.test.ts`, `nvx-vm.test.ts`, `launch-handoff.test.ts`                                                                       |
| Guest launches apart          | A guest launch reads only its own folder (`guests/<launch>/`), never owner checkouts, `--env`, `--sandbox-write`, or machine DB, and cleans up at exit or next start.             | `guests.test.ts`, `checkouts.test.ts`, `sandbox.test.ts`, `machine-store.test.ts`, `main.test.ts`, `nvx-vm.test.ts`             |
| Warm spares                   | Spares exist only for pushable repos within count/memory caps, start empty of document state, and serve at most one document.                                                     | `planner-spare.test.ts`, `nvx-vm.test.ts`                                                                                       |
| Burst handling                | Concurrent new documents boot in order ahead of spares up to the CPU gate, sharing one repo fetch.                                                                                | `launch-gate.test.ts`, `planner-spare.test.ts`, `checkouts.test.ts`, `nvx-vm.test.ts`                                           |
| Clean teardown                | Ending, revoking, or unpairing stops OpenVMM and deletes temp run folders; dead connectors' orphans clean up on next start.                                                       | `nvx-vm.test.ts`, `sandbox.test.ts` (`endOrphans`, `sweepRunFolders`)                                                           |
| Machine resources             | Agents boot with their kind's size held to active limits, share one cgroup, wait for room, and lowering limits never stops running agents.                                        | `resources.test.ts`, `sandbox.test.ts`, `connection.test.ts`, `nvx-vm.test.ts`                                                  |
| Single workload start         | Retries happen only for OpenVMM `io-uring` errors before the workload starts, buffering `stdin` until boot succeeds.                                                              | `sandbox.test.ts`, `nvx-vm.test.ts`                                                                                             |
| Active disk safety            | A Planner disk is never deleted while in use; deletion removes its tokens and state together.                                                                                     | `planner-disks.test.ts`                                                                                                         |
| Disks follow the image        | A Planner disk last booted on another image loses only its copies of image-owned paths before booting; live disks are never modified.                                             | `disk-refresh.test.ts`, `sandbox.test.ts`, `nvx-vm.test.ts`                                                                     |
| Unsupported host refusal      | Unsupported machines fail before pairing/connecting, explain why, and record capability status in Chopin.                                                                         | `nvx.test.ts`, `main.test.ts`, `messages.test.ts`, `routes.test.ts`, `machine-contract.ts`                                      |
| Runtime hypervisor loss       | Losing `/dev/kvm` stops further launches, reports to Chopin, and resumes automatically once access returns.                                                                       | `sandbox.test.ts`, `nvx-vm.test.ts`, `main.test.ts`, `nvx.test.ts`                                                              |
| Images ready before Connected | All required agent and Planner images build and verify before connecting or installing a service; failures stop immediately.                                                      | `images.test.ts`, `install-service.test.ts`, `nvx-vm.test.ts`                                                                   |
| Single-flight image builds    | Concurrent requests for the same key share one build; identical installs share one image; changed recipes rebuild before launching.                                               | `images.test.ts`, `sandbox.test.ts`                                                                                             |

Measured on a Linux KVM host (AMD, 1 vCPU per guest, warm host cache):

| Workload                            | Over a virtio-fs share       | Inside the guest filesystem | On the host |
| ----------------------------------- | ---------------------------- | --------------------------- | ----------- |
| Load Atomic (34,000 files)          | 36 to 46 s (read-only share) | 1.6 to 2.5 s (image layer)  | 1.2 s       |
| `git status` (3,555-file worktree)  | 1.7 to 11 s                  | 32 to 35 ms (RAM clone)     | 21 to 43 ms |
| `git status` (80,000-file checkout) | 7.4 to 8.7 s                 | —                           | 17 ms       |
| `npm install express` (warm cache)  | 1.7 s                        | 0.84 s (RAM)                | 0.91 s      |
| Cold VM boot to first output        | —                            | 0.73 to 0.80 s              | —           |
| First Copilot CLI image build       | —                            | 39 s (once)                 | —           |

Time from creating a new document to its remote Planner attaching (cloned repo on the same KVM host):

| Setup                                | New document to Planner attached                |
| ------------------------------------ | ----------------------------------------------- |
| Cold boot (no spare ready)           | 2.35 to 6.2 s (median 2.7 s across 8 documents) |
| With warm repository spare           | 56 to 185 ms (median 74 ms across 11 documents) |
| Second new document within 8 seconds | ~2.5 s cold while the replacement spare boots   |
