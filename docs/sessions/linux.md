# Agents in Linux MXC sandboxes

Every Linux machine that runs Chopin's work is a pool machine of the server's (`chopin connect --pool`). On it, `chopin` runs every Planner, build, investigation and agent check in an **MXC sandbox** of its own: Microsoft eXecution Container's `lxc-exec` (from the pinned `@microsoft/mxc-sdk`, its SHA-256 checked) runs the launch under bubblewrap, with its own mount, process, IPC, hostname and network namespaces. It needs no hardware virtualization. A sandbox sees only the folders given to it and reaches the network only through `chopin`'s allow-list proxy. There is no unsandboxed fallback.

For a Linux-vs-Windows comparison, see [Isolated agent sessions](README.md). For Windows machines, see [Agents in Windows sessions](windows.md). For the CLI, see [Run a pool machine](../chopin-cli.md#run-a-pool-machine).

## What a launch gets

- **Files, default-deny:** the sandbox has the machine's program folders read-only (`/usr`'s `bin`, `sbin`, `lib`, `lib64`, `libexec` and `share`, and `/etc`), `/usr/include` and `/usr/local` read-only, its own `/dev`, `/proc` and an empty `/tmp`, and the agents' tools read-only (below). Beyond that it sees only its own folders: its token folder (read-only), its agent state, and a working folder of its own for its repositories and scratch (`TMPDIR`). Everything else is absent from it, including the home folder, `chopin`'s state directory with the machine token, and every other launch's folders, tokens and processes.
- **Its working folder:** a run's is `<base>/mxc/launches/<id>` and goes when it ends. A Planner's is a folder of its document's (`<slot>.disk`): it lasts between the Planner's launches on that machine, and goes when the Planner leaves it. Repositories are cloned in it inside the sandbox.
- **Network:** its own network namespace, where `lxc-exec`'s supervisor installs firewall rules that drop everything but its relay to `chopin`'s allow-list proxy (`HTTPS_PROXY`). There is no DNS, no IPv6 and no route to the machine's loopback. The proxy refuses cloud metadata addresses (`169.254.169.254`, the WireServer `168.63.129.16`) in every form, including IPv4-mapped IPv6 and an allowed name that resolves to one.
- **No capabilities of its own:** what runs in the sandbox can't make a user namespace with capabilities (see the profiles below).
- **Processes:** it ends with `chopin`, which ends bubblewrap and everything in the sandbox. A stop ends the sandbox at once: the workload gets no signal and no grace. Each launch joins the machine's `agents` cgroup (see [Its CPU and memory share](#its-cpu-and-memory-share)).
- **Its programs:** each agent's install commands (its built-in recipe, or `--install`) run once on the machine, as `chopin`'s user, into a folder of their own, `<base>/mxc/tools/<key>`, with the pinned Node.js and npm installing there and `--install-from`'s folder read-only at `/install-from`. A launch finds them first on its `PATH` and only reads them.

## What a pool machine's image needs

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

## The start check

As it starts, before it pairs or connects, a pool connector (and `chopin pair --pool`) asks `lxc-exec --available-backends` whether bubblewrap can hold a launch to the proxy, then starts one sandbox that tries `unshare -Ur`. It fails closed, starting nothing and saying what the image must add, if:

- bubblewrap can't hold a launch to the proxy;
- a launch could make a user namespace of its own;
- `unshare` is missing in the sandbox or couldn't run, so whether a launch could make one is unknown.

It reports the machine as `chopin-connector-sandbox: mxc` only once both checks pass. `chopin status` names MXC as where its agents run. A Linux pool machine runs on x86_64 only, as the agents' tools run on the pinned x86_64 Node.js; on another architecture it starts nothing.

The connector names its state directory, and every folder it gives a launch, by its real path, so a state directory reached through a symbolic link works the same.

## Preparing a pool machine's image

`chopin connect --pool --prepare` runs at image build, with the settings a pool connect takes (`--capability`, `--env`, `--agent`, `--install`, `--install-from` and the sandbox flags) and `CHOPIN_URL`. It installs MXC, runs the start check, builds every agent's tools and saves the settings. It records which `chopin`, which MXC program and what `--install-from` held. It pairs nothing, installs no service and asks the server nothing, and running it again changes nothing.

At boot, `chopin connect --pool --attest <audience> --name <name> --install-service --capability size:<cores>` runs on the saved settings. It takes no settings of its own but `--capability`, which adds the pool size the machine was made for (one image serves every size), and it installs nothing. It refuses to start, before pairing, when it is given settings, when it isn't the `chopin` that prepared the image, when MXC or a tool is missing, or when `--install-from`'s folder changed. The service it installs (`connect --service`) and a later `chopin service install` check the same, and build nothing either.

On a pool machine, `chopin service install` refuses while a `chopin` connector runs: its check would open sandboxes in the state directory where that connector's launches are. Drain and uninstall the service first (`chopin service drain --wait`, then `chopin service uninstall`), or end the foreground `chopin connect`.

## What an MXC sandbox can't separate

MXC on Linux shares the machine's kernel. Chopin keeps the exposure narrow:

- each launch has its own folders, deleted after use;
- a pool machine serves one document at a time;
- credentials exist only while that document's launches run;
- spent machines are deleted.

Even so, a kernel escape from one launch would reach the live credentials of that document's other launches running on the machine at that moment, and the machine's own secrets. Those launches are the same repository's writers: their per-launch App tokens are for that one repository, but each one's AI token is that person's own.

## Its network

- **Proxy-only egress:** the sandbox reaches only its relay to `chopin`'s loopback allow-list proxy. Direct internet egress, UDP, DNS, IPv6 and LAN traffic are dropped.
- **Proxy environment:** a launch gets `HTTPS_PROXY`, `HTTP_PROXY` and `ALL_PROXY` (upper and lowercase), `NO_PROXY=localhost,127.0.0.1,::1,[::1]` (and `no_proxy`; bracketed `[::1]` matches Node and Python URL parsing), and `NODE_USE_ENV_PROXY=1`.
- **Allowed destinations:** Chopin's origin, GitHub, the loopback AI relay, the repository's session database (if enabled), built-in package and toolchain registries, and `--sandbox-host` entries.

### The sandbox's loopback and the machine's

A sandbox's `localhost`, `127.0.0.1` and `::1` are its own. Local test servers, dev servers and WebDrivers answer inside it without the proxy (`NO_PROXY` lists loopback, and Chromium never proxies loopback).

The machine's loopback services are reached only as `host.chopin.internal`, through the proxy:

- **Allow-listed loopback ports:** the proxy forwards `host.chopin.internal:<port>` only to allow-listed loopback ports: the AI relay, a local Chopin server, the session database, and `--sandbox-host host.chopin.internal:<port>`. Every other port is refused.
- **No loopback bypass:** even for clients ignoring `NO_PROXY`, the proxy refuses every loopback literal or alias (`localhost`, `127.0.0.0/8` in decimal, hex or octal, `::1`, `0.0.0.0`, `::`, and IPv4-mapped forms). `--sandbox-host` refuses them too.
- **Rewritten for the sandbox:** `chopin` names its own loopback services as `host.chopin.internal` before passing them to a launch: the AI relay, the MCP bridge, a local `CHOPIN_URL`, and a loopback session database (adding `sslmode=disable` unless an `sslmode` is already set).

## Its CPU and memory share

A machine's agents share one resource pool (see [Machine resources](../self-hosting.md#machine-resources); `apps/connector/src/resources.ts`, kept in `<base>/resources.json`):

- **Pool limits:** the CPU and memory limits Chopin saved for the machine, or by default every logical processor and the machine's memory less a [GKE-style system reserve](https://cloud.google.com/kubernetes-engine/docs/concepts/plan-node-sizes#memory_and_cpu_reservations).
- **Admission and waiting:** each launch is sized as it is let in. Lowering a limit never stops a running agent; the lower limit holds as the agents let in before it exit. When the pool or the machine has less than about 1 GiB left, launches wait in the order they came for up to 10 minutes (`ADMIT_WAIT_MS`). Tool builds run outside the pool.
- **One cgroup:** under `chopin`'s delegated `systemd` service (`Delegate=yes`, `DelegateSubgroup=connector`), `chopin` runs in `connector` and every launch joins one `agents` subgroup that holds `memory.max` and `cpu.max`. `chopin` never divides another unit's cgroup. If the pool fills anyway, the kernel's OOM killer stops the largest agent. A foreground `chopin connect` holds no shared cap and says so (`not-service`).

## Credentials

A launch receives only what its own work needs:

- short-lived AI stand-ins, usable only through the loopback AI relay (the real `x-chopin-launch` secret stays in the connector's memory);
- its own Planner credential, MCP token, and single-repository 1-hour GitHub App token;
- its own login to its repository's session database.

A launch never sees the machine token, a raw AI key, or another launch's tokens. Windows-only variables (`APPDATA`, `USERPROFILE`, `USERNAME`) are stripped too, whatever the machine's environment or `--env`.

## Guest launches

Nobody owns a pool machine, so every launch on it is a **guest launch** (`apps/connector/src/guests.ts`), and the connector says so (`chopin-connector-guests: 1`):

- **Private folder:** it lives in `<base>/guests/<launch>/` (`0700`), removed with `rm -rf` (never following symbolic links) as it ends. It holds the launch's own GitHub clone (`repo/`, cloned with its own token), its tokens (`launch.tokens`), its agent state (`launch.agent`) and its run journal.
- **Isolated host Git:** cloning and fetching ignore the machine's Git configuration (`http.extraHeader`, `url.*.insteadOf`, filters) and the connector's Git variables (`alone` in `git-host.ts`). Only the launch's own token reaches Git.
- **Repository sessions only:** a launch uses only its own login to its repository's database. If Chopin keeps repository databases and can't issue one, the launch doesn't start.
- **A Planner's folder:** kept at `<base>/guests/planners/<document>.disk` while the Planner runs here, and removed once it moves, is withdrawn, the machine is revoked, or it stops. The repository's session store keeps its history, so it resumes on any pool machine.
- **Startup and revoke sweep:** `chopin connect` removes all of `<base>/guests` once it holds the state lock and its sandbox has ended what a connector that died left running, before it takes any work. Revoking the machine sweeps it once its launches stop.
- **Metadata-only logs:** the terminal and `chopin.log` name launches by ID only, never a title, URL, brief, or agent or Planner output, and record no stderr line of a failure. A launch that fails to start keeps its last stderr lines, the launcher's own first, scrubbed of its secrets, in the failures `chopin status` reads, and Chopin receives the failure's kind and, where it takes them, those lines.

## Where the code is

Every launch passes through one seam: `Sandbox.spawn(launch)` in `apps/connector/src/sandbox.ts`, returning standard `stdin`, `stdout` and `stderr` pipes. `vmSpec()` (`apps/connector/src/launch-spec.ts`) decides what a launch is given, and `mxcRequest` (`mxc-sandbox.ts`) turns it into an `lxc-exec` request.

| File                                                              | Responsibility                                                         |
| ----------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `apps/connector/src/sandbox.ts`                                   | `Sandbox.spawn` seam, the support check, waiting for room              |
| `apps/connector/src/launch-spec.ts`                               | What each launch is given: its folders, environment and loopback names |
| `apps/connector/src/mxc-sandbox.ts`, `machine-sandbox.ts`         | MXC launches, the start check, `--prepare`                             |
| `apps/connector/src/mxc-tools.ts`, `images.ts`                    | Agents' tools: the pinned Node.js, install recipes, `--install-from`   |
| `apps/connector/src/sandbox-proxy.ts`, `sandbox-policy.ts`        | Allow-list HTTP proxy and `host.chopin.internal` loopback rules        |
| `apps/connector/src/guests.ts`, `git-host.ts`                     | Guest launch folders, the sweep, and isolated host Git (`alone`)       |
| `apps/connector/src/guest-bridge.ts`                              | The MCP bridge a launch runs, for run tools and screenshot uploads     |
| `apps/connector/src/resources.ts`                                 | Resource pool sizing, the admission queue, and the cgroup v2 cap       |
| `apps/connector/src/testing/host-sandbox.ts`, `chopin-on-host.ts` | Test-only stand-ins (left out of compiled `chopin` binaries)           |

`apps/connector/src/mxc-vm.test.ts` runs real MXC launches when `CHOPIN_MXC_REQUIRED=1`: what a launch can reach and read, that it can't make a user namespace of its own, proxy-only egress with cloud metadata refused, and two launches at once that can't see each other.
