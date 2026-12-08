# Linux pool sandboxes (MXC)

This guide explains how `chopin` isolates each launch on a Linux x86_64 pool VM with Microsoft eXecution Container (MXC) sandboxes. It also tells how to prepare a Linux pool VM image. It is for operators who build Linux pool images, and for contributors who work on `apps/connector`. For a comparison with Windows, see [Isolated agent sessions](README.md). For pool operations and the use of the command-line interface (CLI), see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

On a Linux pool VM (x86_64), `chopin` runs each Planner, build, investigation, and startup check in its own **MXC sandbox**. The `lxc-exec` program of MXC comes from the pinned `@microsoft/mxc-sdk` `1.1.0`, with a verified SHA-256. It runs each launch under `bubblewrap`, with its own mount, process, inter-process communication (IPC), hostname, and network namespaces. No hardware virtualization is necessary, and there is no fallback without a sandbox.

On a pool image prepared with `--guest-size`, `chopin` also boots Cloud Hypervisor guest virtual machines for repository base builds. Planner virtual machine admission stays a preview, off until you enable it. See [Planners in their own virtual machines](#planners-in-their-own-virtual-machines).

## What a launch gets

Each Linux sandbox launch gets these isolated filesystem, network, capability, and tool boundaries. This section uses these placeholders:

- `BASE_DIR`: the state directory of the connector.
- `LAUNCH_ID`: the launch identifier.
- `DOCUMENT_ID`: the document UUID.
- `KEY`: the hash of the tool recipe.

The boundaries follow:

- **Files (denied by default):** The launch gets only these items:
  - Read-only system binaries and libraries (`/usr/{bin,sbin,lib,lib64,libexec,share,include}`, `/usr/local`, `/etc`).
  - Read-only agent tools (`BASE_DIR/mxc/tools/KEY`).
  - A private `/dev`, a private `/proc`, and an empty `/tmp`.
  - The folders of this launch only: a read-only token folder, writable agent state, and a private working folder (`TMPDIR` and the repository clone).

  The home folder of the host, `CHOPIN_HOME` (`machine.json`), and the folders, tokens, and processes of each other launch are absent.
- **Working folder and clones:** These rules apply:
  - Runs use `BASE_DIR/mxc/launches/LAUNCH_ID`, which Chopin deletes at exit.
  - Planners keep `BASE_DIR/guests/planners/DOCUMENT_ID.disk` across launches, until the Planner leaves or the VM stops.
  - On the host, `chopin` fetches from GitHub into `BASE_DIR/guests/LAUNCH_ID/repo` with the 1-hour GitHub App token of the launch. It ignores the Git configuration and filters of the host and of the system (`alone` and `noFilters` in `git-host.ts` and `checkouts.ts`).
  - In the sandbox, the launch clones its working copy from that read-only `.git` source into its private working folder. The clone of a Planner copies the objects that it needs, as `git clone --dissociate` does. As a result, the clone continues to work after the source of the launch is gone.
- **Network:** The launch gets an isolated network namespace. The supervisor of `lxc-exec` drops all direct egress, DNS, IPv6, and host loopback traffic. The only exception is its relay to the allowlist proxy of `chopin` (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY=1`). The proxy blocks cloud metadata and wire servers (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) in each IPv4 and IPv6 form, DNS answers included.
- **Capabilities and teardown:** Launches run under the `mxc-unpriv-bwrap` AppArmor profile. This profile denies each Linux capability, so a nested `unshare -Ur` fails. A stop of a launch stops `bubblewrap` and each process in it at the same time, with no grace signal.
- **Tools:** Each agent recipe installs one time into the read-only `BASE_DIR/mxc/tools/KEY`. The recipe is the built-in `copilot` or `atomic`, or `--install` and `--planner-install`. It uses the pinned x86_64 Node.js `24.22.3` (`NODE_RELEASE`). During the build only, `--install-from` is mounted read-only at `/install-from`. These rules apply to the program of a launch:
  - `chopin` follows the program link by link.
  - If a step goes into or to a folder that the sandbox does not read, `chopin` refuses the program before the launch starts. The link would not resolve in the sandbox.

<a id="the-sandboxs-loopback-and-the-machines"></a>

### The loopback of the sandbox and of the machine

The `localhost` and `127.0.0.1` of a launch are private to its own network namespace. As a result, local development servers and WebDrivers answer without the proxy. The proxy refuses all loopback literals. A launch gets to allowed host services only as `host.chopin.internal:PORT`, where `PORT` is the port of the host service. These services are the AI relay, the local Chopin server, the session database, and `--sandbox-host host.chopin.internal:PORT`.

<a id="what-a-pool-machines-image-needs"></a>

## What the image of a pool machine needs

Ubuntu 24.04 restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`). Before you run `chopin init`, configure the base Linux image as `root`.

### Before you begin

Make sure that you have these items:

- A Linux x86_64 VM image (for example, Ubuntu 24.04) with `root` access.
- Access to download `@microsoft/mxc-sdk` `1.1.0` and to verify its SHA-256 checksum.

### Install packages and AppArmor profiles

1. Install the necessary sandbox packages. Standard images include `iptables` and `util-linux`.

   ```bash
   apt-get install -y bubblewrap slirp4netns uidmap
   ```

2. Install the pinned `lxc-exec` from `@microsoft/mxc-sdk` `1.1.0`, owned by `root`. Run these commands. They work in a private temporary folder, and check the two SHA-256 digests that this `chopin` release pins. They stop at the first command that fails:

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

   `chopin` uses `/opt/chopin/mxc/1.1.0/x64/lxc-exec` when that file is there and valid. It never writes to it. Without it, `chopin init` installs `lxc-exec` under `BASE_DIR/mxc/1.1.0/bin/x64/lxc-exec`, and the AppArmor profile in the next step must name that path.
3. Create `/etc/apparmor.d/mxc-lxc-exec`. This profile lets `lxc-exec` and its network supervisor create user namespaces. It binds the rule to the path that root owns:

   ```text
   abi <abi/4.0>,
   include <tunables/global>
   profile mxc-lxc-exec /opt/chopin/mxc/*/*/lxc-exec flags=(unconfined) {
     userns,
   }
   ```

4. Create `/etc/apparmor.d/mxc-bwrap`. This profile lets `bwrap` make the sandbox, and confines each child to `mxc-unpriv-bwrap`, with all capabilities denied:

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

Before it pairs or connects, `chopin` does two checks:

1. It runs `lxc-exec --available-backends` to verify that `bubblewrap` supports egress only through the proxy.
2. It starts one probe sandbox that tries `unshare -Ur`.

It fails closed in these cases: `bubblewrap` cannot enforce proxy egress, `unshare -Ur` succeeds, `unshare` is missing, or the host is not x86_64. It then starts nothing, and prints the exact package or profile that is missing. After both checks pass, `chopin` advertises `chopin-connector-sandbox: mxc`.

## Prepare and boot a pool machine image

Stage the tools when you create the image. As a result, VMs pair immediately at boot, without package downloads.

1. During the image build, run `chopin init` with `CHOPIN_URL` and the flags of the pool. These flags are the agent, the Planner, `--env`, `--install`, `--install-from`, and `--sandbox-host`. They also include the `--capability` flags that are not sizes. The command does these steps:
   - It installs MXC, if it is absent at `/opt/chopin/mxc`.
   - It runs the start check.
   - It builds the tools directory of each agent, and records checksums and versions.
   - It saves the settings. It does not pair, and does not contact Chopin.
2. At VM boot, run the connector with only the attestation, name, size capability, and service installation flags:

   ```bash
   chopin connect --attest AUDIENCE --attest-client-id CLIENT_ID \
     --name VM_NAME --capability size:CORES --install-service
   ```

   Replace the following:
   - `AUDIENCE`: the Azure managed-identity token audience configured on Chopin.
   - `CLIENT_ID`: optional. The client ID of the user-assigned managed identity, when the VM has more than one identity.
   - `VM_NAME`: the unique name of this pool runner VM.
   - `CORES`: the vCPU core count of the VM. As a result, one image serves each runner size.

   A prepared boot installs nothing. It does not start in these cases:
   - It gets other settings.
   - `chopin` or MXC changed since `chopin init`.
   - The tools or `--install-from` are missing or changed.

   `--install-service` also refuses if a different `chopin` connector already runs in the same `CHOPIN_HOME`.
3. To verify that the service runs and that the sandbox is ready, run `chopin status`.

<a id="its-cpu-and-memory-share"></a>

## The CPU and memory share of a launch

The launches of a pool VM share one resource pool (`apps/connector/src/resources.ts`):

- **Shared cgroup v2 cap:** `chopin connect --install-service` creates a delegated `systemd` user service (`Delegate=yes`). On `systemd` 254 and later, it also sets `DelegateSubgroup=connector`. On earlier `systemd`, `chopin` moves itself into `connector`. These rules apply:
  - `chopin` runs in `connector`.
  - The sandbox of each agent joins one `agents` subgroup. This subgroup holds them to a shared `memory.max`. It also holds them to a shared `cpu.max`, but only where `systemd` delegates the CPU controller to the service.
  - Other processes that `chopin` starts, such as `git` and a tools build, stay in `connector`, outside that limit.
  - Foreground runs size each launch separately, without a shared cgroup.
- **The own share of each launch:** In `agents`, each launch joins its own cgroup. No launch has its own memory cap. They share the `memory.max` of `agents`.
  - **Planner:** The kernel takes back its memory last, below a floor (`memory.low`). The floor is 4 GiB or a quarter of the limit, whichever is smaller. That protection is best-effort. It sets no memory aside, and it does not decide what the kernel ends when memory runs out. The cgroup of the Planner has two times the CPU weight of a build (`cpu.weight` 200).
  - **Build or investigation:** When the kernel ends any part of its cgroup, it ends the full cgroup (`memory.oom.group`). Its CPU weight is 100. Its shell increases the `oom_score_adj` of its processes to 1000 before it starts work. A process in the sandbox can decrease its own score to 0. The kernel refuses only values below `oom_score_adj_min`, which needs `CAP_SYS_RESOURCE`.
  - **Pinned build out-of-memory (OOM) score (`--image-helper`):** This applies where the helper of the pool image runs (`chopin init --image-helper SOCKET`). These rules apply:
    - The shell of the build starts with no new privileges, and waits in its cgroup while `chopin` asks the helper to pin it (`pin-oom`).
    - As root, the helper sets both the score and `oom_score_adj_min` to 1000. As a result, nothing in the sandbox can decrease it.
    - `chopin` calls only a helper socket that root owns, closed to other users, in folders that root owns.
    - `chopin` does not start a build without its own cgroup, or a build that the helper does not pin.
  - **When memory runs out:** The kernel ends a build or an investigation, whole, before the Planner. The exception is a build that decreased its own score, which it cannot do when the helper pinned it. In that case, the kernel ends the launch with the highest score by memory use. `chopin` reads the `memory.events` of the launch after its processes exit. A run ended for memory stops with "Ran out of memory: its machine's memory was full, so chopin stopped it. Start it again; if it runs out again, ask whoever runs this Chopin server for larger runners."
  - **What Chopin hears:** While each launch has its own share, `chopin` sends `chopin-connector-shared-budget: 1` with its limits. Chopin then admits the builds of a document next to its Planner, limited only by build slots. A pool runner serves one document. As a result, a build that decreases its own score can cause only the end of the Planner of its own document.
  - **Without a share:** These rules apply where `chopin` cannot prepare the own cgroup of a launch:
    - The launch joins `agents/launches` without one. A build that the pool image helper pins does not start (see **Pinned build out-of-memory (OOM) score (`--image-helper`)**).
    - `chopin` stops to send the header until that launch ended and `agents/launches` is empty, because what the launch started can continue there after it.
    - Where `agents` still holds a process that an earlier `chopin` left at startup, launches join `agents` itself. Pinned builds again do not start.
    - In both cases, `chopin connect` and `chopin status` tell the reason.
- **No cap, no work:** If `chopin connect --service` cannot make the `agents` cgroup, or cannot set the first limits of the machine on it, it accepts no work. This occurs in these cases:
  - A process other than the own unit of `chopin` runs it as the service, for example a different `systemd` service or a terminal.
  - An older `chopin` installed the service without `Delegate=yes`.
  - The machine does not use cgroup v2.
  - `systemd` gives the service no memory controller.
  - A write to the cgroup fails.

  `chopin` logs the reason and the correction. It tells Chopin that the machine cannot run its work, so Chopin never places work there. Then it waits until it is stopped. A missing CPU controller is not refused, because the memory limit still applies.
- **Admission:** The default memory limit keeps space for the OS, with tiers in the style of GKE. The tiers are 25% of the first 4 GiB, 20% of the next 4 GiB, and 10% of the next 8 GiB. Then they are 6% of the next 112 GiB, and 2% above 128 GiB. When the free space becomes less than about 1 GiB, new launches wait in a first-in, first-out (FIFO) queue for up to 10 minutes.
- **Crash cleanup:** At startup, `chopin connect` takes the state lock, stops orphaned process groups, and removes the contents of `BASE_DIR/guests/` before it accepts work. These rules apply to the output:
  - Terminal output and `chopin.log` contain only metadata: launch IDs, never titles, briefs, or raw output.
  - A launch that fails to start keeps up to five recent output lines for `chopin status`. These are `stderr` for runs, and `stdout` and `stderr` for Planners. Sandbox launcher lines come first, and Chopin removes secrets from them. The connector reports them when Chopin accepts them.

## Known limits

Linux MXC sandboxes have these architectural limits:

- **Shared kernel:** MXC sandboxes share the Linux kernel of the VM. These conditions limit the exposure: each VM serves one document at a time, credentials exist only during active launches, and Chopin deletes spent VMs. But a document can have launches at the same time. An escape from the kernel during these launches can get to their live tokens, and to the own secrets of the VM.
- **x86_64 only:** Tools run on the pinned x86_64 Node.js. Chopin refuses Arm64 Linux VMs.
- **Only tools that use the proxy:** Tools that ignore `HTTP_PROXY` and `HTTPS_PROXY` cannot get to the network.

## Planners in their own virtual machines

> **Preview (VM admission off by default):** A Linux pool image can be prepared with `chopin init --snapshot-root DIRECTORY --image-helper SOCKET --guest-size CPUS:MEMORY_MIB`. On such an image, `chopin` boots Cloud Hypervisor guest virtual machines under Kernel-based Virtual Machine (KVM) for repository base builds. Planner VM admission (`chopin-connector-sandbox: vm`) is not enabled yet. The Chopin server refuses `vm` runners for agent launches, and Planners continue to run in MXC sandboxes until VM admission is on.

When VM admission is enabled, `chopin` runs each Planner in its own Cloud Hypervisor virtual machine under KVM, not in an MXC sandbox. These rules apply:

- In the virtual machine, the Planner runs as `root`. It can install system packages, change system settings, and run Docker.
- The isolation comes from the boundary of the virtual machine, not from a shared kernel. The host never mounts or reads the guest file system. It copies, verifies, and saves the disk as raw bytes.
- The guest has no gateway and no Domain Name System (DNS) server. As a result, outbound traffic goes only through the allowlist proxy of `chopin`. For the channel from the host to the guest, see [Guest protocol for Planner virtual machines](guest-protocol.md).

### What a wake keeps

When a Planner goes to sleep, `chopin` saves its full virtual machine, from one instant: disk, memory, and processor state.

These items stay after a wake:

- **Each file on its disk:** Installed packages, settings under `/etc`, Docker images, containers, volumes, configured services, and added users.
- **Running programs:** At the first wake from a sleep save, programs continue with the same process IDs (PIDs) and memory. As a result, development servers and file watchers continue in place. `chopin` loads all of the saved memory before it continues.
- **Clock alignment:** The hypervisor moves the guest clock forward across the sleep. `chopin` checks it with `guest-get-time`, and logs a difference of more than one second. It does not write the guest clock.

These items do not stay after a memory resume:

- **Connections to other machines:** Outbound connections that were open before the sleep close. Listening services continue to listen, so clients can connect again. `localhost` connections in the virtual machine stay.
- **Launch credentials from before the sleep:** Each wake puts new credentials into the `tmpfs` of the guest before it opens network access.

### When a Planner starts from its disk

At each wake, the guest kernel seeds `/dev/urandom` again with the VM Generation ID (`vmgenid`). But random pools that applications own, for example those that Node.js and OpenSSL keep, stay after a memory resume. Two resumes of the same saved memory could repeat keys, tokens, or nonces. To prevent repeated randomness, a Planner resumes running programs only from a sleep save, and only one time.

In other cases, the Planner does a cold boot from its verified disk. It keeps each file, and programs start again. This occurs in these cases:

- It starts for the first time from the base of its repository.
- Its pool VM was lost, and its last save ran at the end of a turn while it continued to run.
- A memory restore fails or takes more than the restore deadline of 60 seconds. `chopin` then uses its disk.
- A person restores an earlier saved point.
- It wakes on a machine whose processor profile or hypervisor version is different from the machine that it slept on.
- Chopin cannot verify, decrypt, or open its saved memory, or the guest does not report a new seed on the restore.
- The runner network fence of Chopin times out after 30 seconds (`POST /api/connector/planner/fence`; see [Self-hosting](../self-hosting.md)). This occurs while a resumed memory image waits for the end of the credentials of earlier runners. `chopin` stops the resumed VM, and boots the verified disk behind the same fence. This fence fails closed, and still needs `{ "open": true }` before it opens network access.

A copy (fork) of a document always starts from the copied disk. Its virtual machine boots, and takes its own host name, machine ID, and Secure Shell (SSH) host keys before it gets to the network. It keeps none of the running programs of the original. The memory of a Planner never goes to a different document.

### How a save stays durable

The root file system of the guest mounts without disk cache flushes (`barrier=0`). Work becomes durable after `chopin` uploads the save, and Chopin records it as the newest generation of the document. If the pool VM fails before that point, writes after the last recorded save are lost.

<a id="how-a-repositorys-base-is-built"></a>

### How the base of a repository is built

On a Linux pool VM prepared with `--guest-size`, `chopin` builds the base of each repository in a guest. The guest boots from the prepared guest disk of the pool image:

1. The guest clones the repository with a clone token. Only the credential helper reads this token, and it is never written to the guest disk. `chopin` revokes the token at GitHub immediately after the clone, before any repository code runs. If GitHub does not confirm the revocation, the build fails.
2. The setup of the repository runs as `root` in the guest.
3. A setup that passes ends with `fstrim -a >&2 || true; sync`, to discard freed blocks and to flush writes.
4. The guest stops before Chopin takes its disk. Before it stores anything, the publish step scans the full base for the clone token and the proxy secrets.

## Implementation files

The following table lists the implementation and verification files for Linux pool launches:

| File                                                       | Responsibility                                                                                        |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `apps/connector/src/mxc-sandbox.ts`                        | Linux MXC sandbox (`lxc-exec` and `bubblewrap`), AppArmor start check, tools build, launch setup      |
| `apps/connector/src/sandbox.ts`, `machine-sandbox.ts`      | `Sandbox.spawn` seam, orphan cleanup, sandbox startup                                                 |
| `apps/connector/src/sandbox-proxy.ts`, `sandbox-policy.ts` | Allowlist HTTP proxy, blocks of cloud metadata and loopback                                           |
| `apps/connector/src/guests.ts`, `git-host.ts`              | Private `guests/LAUNCH_ID/` folders, crash cleanup, isolated host Git                                 |
| `apps/connector/src/guest-bridge.ts`, `bridge.ts`          | The stdio MCP bridge of a run in launches (bundle mounted read-only)                                  |
| `apps/connector/src/resources.ts`                          | Pool sizing, FIFO admission, `systemd` cgroup v2 caps                                                 |
| `apps/connector/src/mxc-vm.test.ts`                        | MXC verification on a real host (`CHOPIN_MXC_REQUIRED=1`)                                             |
| `apps/connector/src/guest-vms.ts`, `guest-base-build.ts`   | `--guest-size` VM check, recovery of orphaned guests, and repository base builds in guest VMs         |
| `apps/connector/src/guest-wake.ts`, `guest-fence.ts`       | Guest VM wake, single-use memory restore, 30-second runner fence, 60-second fallback, and sleep saves |
| `apps/connector/src/vm-session.ts`, `vm-launch.ts`         | Guest VM lifecycle through the pool image helper, opening of proxy egress, and launch execution       |
| `apps/connector/src/guest-channel.ts`, `guest-protocol.ts` | Host side of the guest protocol and launcher transport                                                |
| `apps/connector/src/guest-credentials.ts`                  | Copies of the credentials of each launch into the guest `tmpfs`                                       |
| `apps/connector/guest/linux/prepare-guest.sh`              | Linux guest disk setup (`vmgenid`, `qemu-ga`, `barrier=0`)                                            |
