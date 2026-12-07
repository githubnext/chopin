# Linux pool sandboxes (MXC)

This guide explains how `chopin` isolates every launch on a Linux x86_64 pool VM using Microsoft eXecution Container (MXC) sandboxes and how to prepare a Linux pool VM image. It is for operators building Linux pool images and contributors working on `apps/connector`. For a side-by-side comparison with Windows, see [Isolated agent sessions](README.md); for pool operations and command-line interface (CLI) usage, see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

On a Linux pool VM (x86_64), `chopin` runs every Planner, build, investigation, and startup check inside its own **MXC sandbox**. MXC's `lxc-exec` (from pinned `@microsoft/mxc-sdk` `1.1.0`, SHA-256 verified) runs each launch under `bubblewrap` with its own mount, process, inter-process communication (IPC), hostname, and network namespaces. No hardware virtualization is required, and there is no unsandboxed fallback.

## What a launch gets

Every Linux sandbox launch receives these isolated filesystem, network, capability, and tool boundaries (where `BASE_DIR` is the connector's state directory, `LAUNCH_ID` is the launch identifier, `DOCUMENT_ID` is the document UUID, and `KEY` is the tool recipe hash):

- **Files (default-deny):** Read-only system binaries and libraries (`/usr/{bin,sbin,lib,lib64,libexec,share,include}`, `/usr/local`, `/etc`), read-only agent tools (`BASE_DIR/mxc/tools/KEY`), private `/dev`, `/proc`, and empty `/tmp`, plus only this launch's folders: a read-only token folder, writable agent state, and a private working folder (`TMPDIR` and repository clone). The host home folder, `CHOPIN_HOME` (`machine.json`), and every other launch's folders, tokens, and processes are absent.
- **Working folder and clones:** Runs use `BASE_DIR/mxc/launches/LAUNCH_ID` (deleted at exit); Planners keep `BASE_DIR/guests/planners/DOCUMENT_ID.disk` across launches until the Planner leaves or the VM stops. On the host, `chopin` fetches from GitHub into `BASE_DIR/guests/LAUNCH_ID/repo` using the launch's 1-hour GitHub App token while ignoring host and system Git configuration and filters (`alone` and `noFilters` in `git-host.ts` and `checkouts.ts`). Inside the sandbox, the launch clones its working copy from that read-only `.git` source into its private working folder (a Planner's clone copies the objects it needs, as `git clone --dissociate` does, so the clone outlives the per-launch source).
- **Network:** An isolated network namespace where `lxc-exec`'s supervisor drops all direct egress, DNS, IPv6, and host loopback traffic except its relay to `chopin`'s allow-list proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY=1`). The proxy blocks cloud metadata and wire servers (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) in every IPv4 and IPv6 form, including DNS answers.
- **Capabilities and teardown:** Launches run under the `mxc-unpriv-bwrap` AppArmor profile, which denies every Linux capability so nested `unshare -Ur` fails. Stopping a launch stops `bubblewrap` and every process inside at once with no grace signal.
- **Tools:** Each agent recipe (built-in `copilot` or `atomic`, or `--install` and `--planner-install`) installs once into read-only `BASE_DIR/mxc/tools/KEY` using pinned x86_64 Node.js `24.22.3` (`NODE_RELEASE`), with `--install-from` mounted read-only at `/install-from` during build only. `chopin` follows a launch's program link by link, and refuses it before the launch starts if any step leads through or to a folder its sandbox doesn't read, since the link would dangle inside the sandbox.

### The sandbox's loopback and the machine's

A launch's `localhost` and `127.0.0.1` are private to its own network namespace, so local development servers and WebDrivers answer without hitting the proxy. The proxy refuses all loopback literals; allow-listed host services (AI relay, local Chopin server, session database, or `--sandbox-host host.chopin.internal:PORT`) are reached only as `host.chopin.internal:PORT` (where `PORT` is the host service port).

## What a pool machine's image needs

Ubuntu 24.04 restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`). Before running `chopin init`, configure the base Linux image as `root`.

### Before you begin

You need the following:

- A Linux x86_64 VM image (for example, Ubuntu 24.04) with `root` access.
- Access to download `@microsoft/mxc-sdk` `1.1.0` and verify its SHA-256 checksum.

### Install packages and AppArmor profiles

1. Install the required sandbox packages (`iptables` and `util-linux` are included in standard images):

   ```bash
   apt-get install -y bubblewrap slirp4netns uidmap
   ```

2. Install the pinned `lxc-exec` from `@microsoft/mxc-sdk` `1.1.0`, owned by `root`. Run these commands, which work in a private temporary folder, check both SHA-256 digests (the ones this `chopin` release pins), and stop at the first command that fails:

   ```bash
   (
     set -euo pipefail
     SDK_SHA256=22806bcc1ff61768c47c8463905129cd479a96bcfcd54c9acf93f316e4b82e19
     EXEC_SHA256=1c0ef66ef237405051747ff5bab0b3796932a7938137f516dc2c5f076756095a
     work="$(mktemp -d)"
     trap 'rm -rf "$work"' EXIT
     cd "$work"
     curl -fsSLO https://registry.npmjs.org/@microsoft/mxc-sdk/-/mxc-sdk-1.1.0.tgz
     echo "$SDK_SHA256  mxc-sdk-1.1.0.tgz" | sha256sum -c
     tar xzf mxc-sdk-1.1.0.tgz
     echo "$EXEC_SHA256  package/bin/x64/lxc-exec" | sha256sum -c
     install -D -o root -g root -m 0755 package/bin/x64/lxc-exec \
       /opt/chopin/mxc/1.1.0/x64/lxc-exec
   )
   ```

   `chopin` uses `/opt/chopin/mxc/1.1.0/x64/lxc-exec` when it's there and valid, and never writes to it. Without it, `chopin init` installs `lxc-exec` under `BASE_DIR/mxc/1.1.0/bin/x64/lxc-exec` instead, and the AppArmor profile in the next step must name that path.
3. Create `/etc/apparmor.d/mxc-lxc-exec` to let `lxc-exec` and its network supervisor create user namespaces while binding the rule to the root-owned path:

   ```text
   abi <abi/4.0>,
   include <tunables/global>
   profile mxc-lxc-exec /opt/chopin/mxc/*/*/lxc-exec flags=(unconfined) {
     userns,
   }
   ```

4. Create `/etc/apparmor.d/mxc-bwrap` to let `bwrap` construct the sandbox and confine every child to `mxc-unpriv-bwrap` with all capabilities denied:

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

5. Load both AppArmor profiles:

   ```bash
   apparmor_parser -r /etc/apparmor.d/mxc-lxc-exec /etc/apparmor.d/mxc-bwrap
   ```

### Start check

Before pairing or connecting, `chopin` runs `lxc-exec --available-backends` to verify proxy-confined `bubblewrap` support, then launches one probe sandbox that tries `unshare -Ur`. It fails closed—starting nothing and printing the exact missing package or profile—if `bubblewrap` can't enforce proxy egress, if `unshare -Ur` succeeds, if `unshare` is missing, or on non-x86_64 hosts. After both checks pass, `chopin` advertises `chopin-connector-sandbox: mxc`.

## Prepare and boot a pool machine image

Stage tools during image creation so VM boots pair immediately without downloading packages.

1. During image build, run `chopin init` with `CHOPIN_URL` and the pool's agent, Planner, `--env`, `--install`, `--install-from`, `--sandbox-host`, and non-size `--capability` flags. The command installs MXC (if absent at `/opt/chopin/mxc`), runs the start check, builds every agent's tools directory, records checksums and versions, and saves settings without pairing or contacting Chopin.
2. At VM boot, run the connector with only attestation, name, size capability, and service installation flags:

   ```bash
   chopin connect --attest AUDIENCE --attest-client-id CLIENT_ID \
     --name VM_NAME --capability size:CORES --install-service
   ```

   Replace the following:
   - `AUDIENCE`: the Azure managed-identity token audience configured on Chopin.
   - `CLIENT_ID`: optional user-assigned managed-identity client ID when the VM has more than one identity.
   - `VM_NAME`: the unique name for this pool runner VM.
   - `CORES`: the VM's vCPU core count (so one image serves every runner size).

   A prepared boot installs nothing. It refuses to start if given other settings, if `chopin` or MXC changed since `chopin init`, or if tools or `--install-from` are missing or modified. `--install-service` also refuses if another `chopin` connector is already running in the same `CHOPIN_HOME`.
3. Verify the running service and sandbox readiness with `chopin status`.

## Its CPU and memory share

A pool VM's launches share one resource pool (`apps/connector/src/resources.ts`):

- **Shared cgroup v2 cap:** `chopin connect --install-service` creates a delegated `systemd` user service (`Delegate=yes`, plus `DelegateSubgroup=connector` on `systemd` 254 and later; on earlier `systemd`, `chopin` moves itself into `connector`). `chopin` runs in `connector`, and every agent's sandbox joins one `agents` subgroup that holds them to a shared `memory.max`, and to a shared `cpu.max` only where `systemd` delegates the CPU controller to the service. What else `chopin` starts, such as `git` and a tools build, stays in `connector`, outside that limit. Foreground runs size launches individually without a shared cgroup.
- **Each launch's own share:** Inside `agents`, each launch joins a cgroup of its own, and none has a memory cap of its own: they share `agents`' `memory.max`.
  - **Planner:** the kernel reclaims its memory last, below a floor of the smaller of 4 GiB and a quarter of the limit (`memory.low`). That protection is best-effort: it sets no memory aside, and doesn't decide what the kernel ends when memory runs out. Its cgroup has twice a build's CPU weight (`cpu.weight` 200).
  - **Build or investigation:** its cgroup is ended whole when the kernel ends any of it (`memory.oom.group`), with CPU weight 100. Its shell raises its processes' `oom_score_adj` to 1000 before it starts anything. A process in the sandbox can set its own score back down, as far as 0, because the kernel refuses only values below `oom_score_adj_min`, which only a process with `CAP_SYS_RESOURCE` sets. Where the pool image's helper runs (`chopin init --image-helper SOCKET`), the build's shell starts with no new privileges and waits in its cgroup while `chopin` asks the helper to pin it (`pin-oom`). As root, the helper sets the shell's score, and with it the kernel's `oom_score_adj_min`, to 1000, so nothing in the sandbox can set it lower. `chopin` asks only a helper whose socket only root could have placed: owned by root, closed to other users, in folders only root can change. A build the helper won't pin doesn't start, and neither does one without a cgroup of its own, as the helper pins only a build's own cgroup.
  - **When memory runs out:** the kernel ends a build or investigation, whole, before the Planner, unless the build set its own score back down, which it can't where the helper pinned it; then the kernel ends whichever launch it scores highest, by the memory each uses. `chopin` reads the launch's `memory.events` once its processes are gone, and a run the kernel ended for memory ends with "Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners."
  - **What Chopin hears:** while every launch has its own share, `chopin` sends `chopin-connector-shared-budget: 1` with its limits, and Chopin admits a document's builds beside its Planner by build slots alone. A pool runner serves one document, so a build that lowers its own score can only get its own document's Planner ended.
  - **Without a share:** where a launch's own cgroup can't be set up, it joins `agents/launches` without one, except a build where the pool image's helper pins builds, which doesn't start (see above), and `chopin` stops sending the header until that launch has ended and a read finds `agents/launches` empty, since what it started can outlive it there. Where `agents` still holds a process an earlier `chopin` left at startup, launches join `agents` itself, as before, again except a build where builds are pinned. `chopin connect` and `chopin status` say why in either case.
- **No cap, no work:** If `chopin connect --service` can't make the `agents` cgroup or set the machine's first limits on it, it takes no work. That happens when anything but `chopin`'s own unit runs it as the service (another `systemd` service, or a terminal), the service was installed by an older `chopin` without `Delegate=yes`, the machine doesn't use cgroup v2, `systemd` gives the service no memory controller, or writing the cgroup fails. `chopin` logs why and the fix, tells Chopin the machine can't run its work, so Chopin never places work there, and waits to be stopped. A missing CPU controller isn't refused: the memory limit still holds.
- **Admission:** The default memory limit reserves OS overhead using GKE-style tiers (25% of the first 4 GiB, 20% of the next 4 GiB, 10% of the next 8 GiB, 6% of the next 112 GiB, and 2% over 128 GiB). When headroom drops under about 1 GiB, new launches queue first-in, first-out (FIFO) for up to 10 minutes.
- **Crash cleanup:** At startup, `chopin connect` takes the state lock, stops orphaned process groups, and sweeps `BASE_DIR/guests/` before accepting work. Terminal output and `chopin.log` stay metadata-only (launch IDs only, never titles, briefs, or raw output). A launch that fails to start keeps up to five recent output lines (`stderr` for runs; `stdout` and `stderr` for Planners; sandbox launcher lines first, scrubbed of secrets) for `chopin status` and reports them when Chopin accepts them.

## Known limits

Linux MXC sandboxes have these architectural boundaries:

- **Shared kernel:** MXC sandboxes share the VM's Linux kernel. Exposure stays bounded because each VM serves one document at a time, credentials live only during active launches, and spent VMs are deleted. Even so, a kernel escape during concurrent launches of the same document could reach live tokens of those launches and the VM's own secrets.
- **x86_64 only:** Tools run on pinned x86_64 Node.js; Arm64 Linux VMs are refused.
- **Proxy-aware tools only:** Tools that ignore `HTTP_PROXY` and `HTTPS_PROXY` can't reach the network.

## Implementation files

The following table lists the Linux MXC sandbox implementation and verification files:

| File                                                       | Responsibility                                                                                   |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `apps/connector/src/mxc-sandbox.ts`                        | Linux MXC sandbox (`lxc-exec` and `bubblewrap`), AppArmor start check, tools build, launch setup |
| `apps/connector/src/sandbox.ts`, `machine-sandbox.ts`      | `Sandbox.spawn` seam, orphan cleanup, sandbox startup                                            |
| `apps/connector/src/sandbox-proxy.ts`, `sandbox-policy.ts` | Allow-list HTTP proxy, cloud metadata and loopback blocks                                        |
| `apps/connector/src/guests.ts`, `git-host.ts`              | Private `guests/LAUNCH_ID/` folders, crash sweep, isolated host Git                              |
| `apps/connector/src/guest-bridge.ts`, `bridge.ts`          | Run stdio MCP bridge inside launches (bundle mounted read-only)                                  |
| `apps/connector/src/resources.ts`                          | Pool sizing, FIFO admission, `systemd` cgroup v2 caps                                            |
| `apps/connector/src/mxc-vm.test.ts`                        | Real-host MXC verification (`CHOPIN_MXC_REQUIRED=1`)                                             |
