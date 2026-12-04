# Linux pool sandboxes (MXC)

On a Linux pool VM (x86_64), `chopin` runs every Planner, build, investigation, and startup check inside its own **MXC sandbox**. Microsoft eXecution Container's `lxc-exec` (from pinned `@microsoft/mxc-sdk` `1.1.0`, SHA-256 verified) runs each launch under `bubblewrap` with its own mount, process, IPC, hostname, and network namespaces. No hardware virtualization is required, and there is no unsandboxed fallback.

For Linux vs. Windows comparison, see [Isolated agent sessions](README.md). For pool operations and CLI usage, see [Hosted runner pool and `chopin` CLI](../chopin-cli.md).

## What a launch gets

- **Files (default-deny):** Read-only system binaries and libraries (`/usr/{bin,sbin,lib,lib64,libexec,share,include}`, `/usr/local`, `/etc`), read-only agent tools (`<base>/mxc/tools/<key>`), private `/dev`, `/proc`, and empty `/tmp`, plus only this launch's folders: read-only token folder, writable agent state, and private working folder (`TMPDIR` and repo clone). The home folder, `CHOPIN_HOME` (`machine.json`), and every other launch's folders, tokens, and processes are absent.
- **Working folder and clones:** Runs use `<base>/mxc/launches/<id>` (deleted at exit); Planners keep `<base>/guests/planners/<document>.disk` across launches until the Planner leaves or the VM stops. Clones run inside the sandbox using the launch's 1-hour GitHub App token, ignoring host Git config (`alone` in `git-host.ts`).
- **Network:** Isolated network namespace where `lxc-exec`'s supervisor drops all direct egress, DNS, IPv6, and host loopback traffic except its relay to `chopin`'s allow-list proxy (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NODE_USE_ENV_PROXY=1`). The proxy blocks cloud metadata and wire servers (`169.254.0.0/16`, `fe80::/10`, `fd00:ec2::/32`, `168.63.129.16`) in every IPv4/IPv6 form, including DNS answers.
- **Capabilities and teardown:** Launches run under `mxc-unpriv-bwrap`, which denies every Linux capability so nested `unshare -Ur` fails. Stopping a launch kills bubblewrap and everything inside at once (no grace signal).
- **Tools:** Each agent recipe (built-in `copilot`/`atomic`, or `--install`/`--planner-install`) installs once into read-only `<base>/mxc/tools/<key>` using pinned x86_64 Node.js 24 (`NODE_RELEASE`), with `--install-from` mounted read-only at `/install-from` during build only.

### The sandbox's loopback and the machine's

A launch's `localhost` and `127.0.0.1` are private to its own network namespace (local dev servers and WebDrivers answer without hitting the proxy). The proxy refuses all loopback literals; allow-listed host services (AI relay, local Chopin server, session database, or `--sandbox-host host.chopin.internal:<port>`) are reached only as `host.chopin.internal:<port>`.

## What a pool machine's image needs

Ubuntu 24.04 restricts unprivileged user namespaces (`kernel.apparmor_restrict_unprivileged_userns=1`). Install three things as root when building the Linux pool image:

1. **Packages:** `apt-get install -y bubblewrap slirp4netns uidmap` (`iptables` and `util-linux` are standard).
2. **Root-owned MXC binary:** Extract the pinned `lxc-exec` from `@microsoft/mxc-sdk` `1.1.0` (verified by SHA-256) to `/opt/chopin/mxc/1.1.0/x64/lxc-exec`, owned by root. `chopin` uses that path when valid and never writes to it (otherwise it installs under `<base>/mxc/1.1.0/bin/x64/lxc-exec`, requiring the AppArmor profile to name that path instead).
3. **Two AppArmor profiles,** loaded with `apparmor_parser -r`:

`/etc/apparmor.d/mxc-lxc-exec` (allows `lxc-exec` and its network supervisor to create user namespaces; bound to the root-owned path so the connector user cannot substitute another binary):

```text
abi <abi/4.0>,
include <tunables/global>
profile mxc-lxc-exec /opt/chopin/mxc/*/*/lxc-exec flags=(unconfined) {
  userns,
}
```

`/etc/apparmor.d/mxc-bwrap` (lets `bwrap` construct the sandbox, then confines every child to `mxc-unpriv-bwrap` with all capabilities denied):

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

### Start check

Before pairing or connecting, `chopin` runs `lxc-exec --available-backends` to verify proxy-confined bubblewrap support, then launches one probe sandbox attempting `unshare -Ur`. It fails closed (starting nothing and printing the exact missing package/profile) if bubblewrap cannot enforce proxy egress, if `unshare -Ur` succeeds, if `unshare` is missing, or on non-x86_64 hosts. Once both pass, `chopin` advertises `chopin-connector-sandbox: mxc`.

## Preparing a pool machine's image

During image build, run `chopin connect --prepare` with `CHOPIN_URL` and the pool's agent, Planner, `--env`, `--install`, `--install-from`, `--sandbox-host`, and non-size `--capability` flags. It installs MXC (if not at `/opt/chopin/mxc`), runs the start check, builds every agent's tools directory, records checksums/versions, and saves settings without pairing or contacting Chopin.

At boot, run:

```sh
chopin connect --attest <audience> --attest-client-id <client-id> \
  --name <name> --capability size:<cores> --install-service
```

Boot takes only `--capability` (adding the VM's size so one image serves every runner size) and installs nothing. It refuses to start if given other settings, if `chopin` or MXC changed since `--prepare`, or if tools or `--install-from` are missing/modified. `--install-service` also refuses if another `chopin` connector is already running in the same `CHOPIN_HOME`.

## Its CPU and memory share

A pool VM's launches share one resource pool (`apps/connector/src/resources.ts`):

- **Shared cgroup v2 cap:** `chopin connect --install-service` creates a delegated `systemd` user service (`Delegate=yes`, `DelegateSubgroup=connector`). `chopin` runs in `connector` while every launch joins one `agents` subgroup enforcing `memory.max` and `cpu.max` (foreground runs size launches individually without a shared cgroup).
- **Admission:** Default memory limit reserves OS overhead using GKE-style tiers (25% of first 4 GiB, 20% of next 4 GiB, 10% of next 8 GiB, 6% of next 112 GiB, 2% above 128 GiB). When headroom drops below ~1 GiB, new launches queue FIFO up to 10 minutes.
- **Crash cleanup:** On startup, `chopin connect` takes the state lock, ends orphaned process groups, and sweeps `<base>/guests/` before accepting work. Terminal and `chopin.log` stay metadata-only (launch IDs only, never titles, briefs, or raw output); a launch that fails to start keeps up to 5 recent `stderr` lines (sandbox launcher lines first, scrubbed of secrets) for `chopin status` and reports them when Chopin accepts them.

## Known limits

- **Shared kernel:** MXC sandboxes share the VM's Linux kernel. Exposure is bounded because each VM serves one document at a time, credentials live only during active launches, and spent VMs are deleted. Even so, a kernel escape during concurrent launches of the same document could reach live tokens of those launches and the VM's own secrets.
- **x86_64 only:** Tools run on pinned x86_64 Node.js; Arm64 Linux VMs are refused.
- **Proxy-aware tools only:** Tools that ignore `HTTP_PROXY` / `HTTPS_PROXY` cannot reach the network.

## Where the code is

| File                                                       | Responsibility                                                                                 |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `apps/connector/src/mxc-sandbox.ts`                        | Linux MXC sandbox (`lxc-exec` + `bubblewrap`), AppArmor start check, tools build, launch setup |
| `apps/connector/src/sandbox.ts`, `machine-sandbox.ts`      | `Sandbox.spawn` seam, orphan cleanup, sandbox startup                                          |
| `apps/connector/src/sandbox-proxy.ts`, `sandbox-policy.ts` | Allow-list HTTP proxy, cloud metadata and loopback blocks                                      |
| `apps/connector/src/guests.ts`, `git-host.ts`              | Private `guests/<launch>/` folders, crash sweep, isolated host Git                             |
| `apps/connector/src/guest-bridge.ts`                       | Read-only MCP bridge inside launches                                                           |
| `apps/connector/src/resources.ts`                          | Pool sizing, FIFO admission, `systemd` cgroup v2 caps                                          |
| `apps/connector/src/mxc-vm.test.ts`                        | Real-host MXC verification (`CHOPIN_MXC_REQUIRED=1`)                                           |
