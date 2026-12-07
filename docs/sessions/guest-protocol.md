# Guest protocol for Planner virtual machines

This reference is for contributors working on the connector side of a Planner virtual machine or on its guest image. It describes host-to-guest transport, Linux guest image setup, QEMU guest agent commands, launcher protocol messages, Windows guest differences, limits, and error codes. For non-VM sandboxes, see [Isolated agent sessions](README.md).

## How the host reaches a guest

Each guest has one virtio-vsock device at context identifier (CID) `3`. The host connects to the Unix socket Cloud Hypervisor creates for `cloud-hypervisor --vsock cid=3,socket=PATH` (where `PATH` is the socket path), writes `CONNECT PORT` (such as `CONNECT 1002`), and reads a line starting with `OK` before streaming (`openVsock` in `apps/connector/src/guest-channel.ts`).

The guest listens on two privileged ports under `1024` bound to CID `3`:

| Port   | Service                            | What the host uses it for                                                                                              |
| ------ | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| `1001` | Stock QEMU guest agent (`qemu-ga`) | Trimming, freezing, and thawing guest filesystems around a save, reading the guest clock, and shutting the guest down. |
| `1002` | Chopin launcher                    | Starting processes, streaming output, feeding stdin, and managing credentials.                                         |

Because `qemu-ga` serves one connection at a time and the pool image helper needs it during saves, the connector never holds a persistent agent connection. Each connector call (clock read after restore, shutdown) opens its own connection through the helper, retries while the helper answers `busy`, and closes after answering. A single deadline covers connecting, resync, and execution (20 seconds default, or shorter if caller-specified); stopping machines aren't queried.

Because both ports are under `1024`, only `root` can bind them inside Linux guests. The guest image blocks `vsock_loopback` from loading and verifies at both image preparation and service/socket start that no loopback transport is loaded or built into the kernel (`CONFIG_VSOCKETS_LOOPBACK=y`), so non-root guest processes can't connect to them (`root` already owns launches).

## What the guest image sets up

Run `apps/connector/guest/linux/prepare-guest.sh` once as `root` inside an Ubuntu 24.04 guest while building its base disk (for example, as first-boot cloud-init user data). Rerunning the script is a safe no-op.

### Isolation, network, and disk settings

The script configures the Linux guest environment as follows:

- **Block vsock loopback:** Denies `vsock_loopback` in `/etc/modprobe.d/chopin-vsock.conf`, unloads it if loaded, and installs `/usr/local/libexec/chopin-check-vsock-loopback` (`0755`). That guard inspects `/etc/modprobe.d/chopin-vsock.conf`, `/proc/modules`, `/sys/module/vsock_loopback`, `modules.builtin`, kernel configs (`/proc/config.gz` and `/boot/config-RELEASE`, where `RELEASE` is the running kernel release), and a live `AF_VSOCK` `bind(VMADDR_CID_LOCAL, VMADDR_PORT_ANY)` probe (`python3 -I`) before rechecking `/proc/modules` and `/sys/module/vsock_loopback`.
- **Fail-closed service guard:** Both `prepare-guest.sh` and `ExecStartPre=` on `chopin-guest-agent.service` and `chopin-launcher-vsock.socket` run `chopin-check-vsock-loopback`, so neither vsock port binds on custom kernels with built-in `CONFIG_VSOCKETS_LOOPBACK=y` or when loopback absence can't be confirmed. This applies to new starts on newly prepared images; already-running listeners and saved memory checkpoints from older images stay unaffected until rebuilt or restarted on an updated image.
- **Guest agent and RNG reseeding:** Installs `qemu-guest-agent` on vsock port `1001` limited to [Guest agent commands](#guest-agent-commands), installs `linux-modules-extra` for the running kernel, and loads `vmgenid` so memory restores reseed kernel randomness.
- **Fixed slot networking (no gateway or DNS):** Assigns each of the pool VM's two guest slots a static IP by MAC address so guests reach only the host proxy:

  | Slot | Guest MAC address   | Guest address   | Host address |
  | ---- | ------------------- | --------------- | ------------ |
  | 0    | `52:54:00:70:dd:00` | `172.29.0.2/30` | `172.29.0.1` |
  | 1    | `52:54:00:70:dd:01` | `172.29.0.6/30` | `172.29.0.5` |

- **Memory and credential hygiene:** Disables swap (`swap.target` masked), disables crash dumps (`apport` off, `kernel.core_pattern` piped to `/bin/false`, `systemd-coredump` storing nothing), and sets `init_on_free=1` in `/etc/default/grub.d/90-chopin.cfg` so freed credential pages are zeroed.
- **No-flush scratch root (`barrier=0`):** Mounts root with `barrier=0` to avoid per-write `fsync` on ephemeral pool VM scratch disks (writes become durable only after the host clones, uploads, and records a generation in Chopin; never use this script where the local disk image is the durable copy).
- **Boot stability:** Sets `/boot` and `/boot/efi` fsck pass to `0` in `/etc/fstab` (avoiding a udev emergency-mode race), maps the guest hostname on `127.0.1.1` in `/etc/hosts` (updated by `identity`), and disables cloud-init on subsequent boots.

### Tools disk and launcher socket

- **Tools disk (`/opt/chopin`):** Mounts the read-only `chopin-tools` disk at `/opt/chopin` and runs `/opt/chopin/node/bin/node /opt/chopin/guest/launcher.mjs` without blocking `multi-user.target` (the guest agent still runs without the disk). Unpack `chopin-guest-tools-linux-x64.tar.gz` from the same `chopin` release as the pool image at disk root (`node/bin/node`, `guest/launcher.mjs`, `atomic/index.js`, `atomic/node_modules`, and `manifest.json`).
- **Launcher self-check and socket rules:** Verify an unpacked archive from its root with `node/bin/node guest/launcher.mjs --self-check` (prints `{"ok":true,"node":"v…"}` and exits `0`). The launcher accepts `launcher.mjs --self-check`, one absolute socket path, or no argument (default `/run/chopin/launcher.sock`); any other argument exits `2`. It serves only inside a real directory owned by its account and writable by no one else where the socket path doesn't already exist — exiting `1` without removing existing files otherwise (`systemd` recreates `/run/chopin` empty on every start).
- **Vsock proxy (`systemd-socket-proxyd`):** Relays vsock port `1002` to `/run/chopin/launcher.sock`. If the proxy accepts and immediately closes before the launcher creates its socket at boot, the host retries with a short delay (never after receiving any byte of `hello`) within one 40-second deadline covering connect, retries, and `hello`.

To confirm that setup succeeded after rebooting with the tools disk attached, run inside the guest:

```sh
systemctl is-active chopin-guest-agent.service chopin-launcher.service chopin-launcher-vsock.socket
```

The command prints `active` three times.

## Guest agent commands

The guest agent permits only the following commands and refuses all others (for example, `Command guest-exec has been disabled`):

| Command                                                                 | Purpose                                                            |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------ |
| `guest-sync`, `guest-sync-delimited`                                    | Resynchronize the channel before the first command.                |
| `guest-ping`, `guest-info`                                              | Check that the agent responds.                                     |
| `guest-fstrim`                                                          | Discard freed blocks before a save so they don't count as changes. |
| `guest-fsfreeze-freeze`, `guest-fsfreeze-thaw`, `guest-fsfreeze-status` | Quiesce writes while the host clones the disk.                     |
| `guest-get-time`                                                        | Read the guest clock.                                              |
| `guest-shutdown`                                                        | Power the guest off.                                               |

The agent serves one connection at a time and never thaws automatically. After a freeze, commands outside this list still return `the agent is in frozen state` even after thawing — check `guest-fsfreeze-status` for freeze state. To thaw after a timed-out save, close the saver's connection first, then reconnect. The agent skips FAT `/boot/efi` because FAT can't freeze.

`GuestAgent.open` sends `0xFF`, runs `guest-sync-delimited` with a fresh random ID, and discards bytes up to the matching `0xFF` and reply. `GuestAgent.execute` then sends one command at a time under a deadline.

## Launcher messages

The host and launcher exchange newline-delimited JSON objects. Every host request includes an `id` echoed by its reply. Refused requests keep the connection open and return `ok: false`, a refusal `code`, and `message`:

```json
{
	"id": 7,
	"ok": false,
	"code": "unknown-launch",
	"message": "No launch planner-doc1 runs in this guest."
}
```

Malformed request fields return `bad-request`; non-request lines terminate the connection.

### Requests

The following table lists every request the host sends:

| `op`          | Fields                                                                                                                   | Reply                                                                                                                         | Refused with                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `hello`       | `version`: `1`                                                                                                           | `version`, `boot` (guest boot ID; changes on reboot, persists across restore), and `reseeds` (`true` when `vmgenid` is bound) | `version`                                                      |
| `start`       | `launch`, `argv`, `env`, `cwd`, optional `stdin`: `pipe` or `ignore` (default), and optional `proxy`: `{"host", "port"}` | `launch`: launch state                                                                                                        | `spawn-failed`, `ended`, `not-watched`                         |
| `attach`      | `launch`, `from` (next byte offset per stream, such as `{"stdout": 69, "stderr": 0}`)                                    | `launch`: launch state, followed by events                                                                                    | `unknown-launch`, `bad-request`                                |
| `signal`      | `launch`, `signal`: `SIGTERM`, `SIGKILL`, `SIGINT`, or `SIGHUP`                                                          | `{}`                                                                                                                          | `unknown-launch`                                               |
| `put`         | `launch`, `name`, `data` (base64)                                                                                        | `path`: path where the launch reads the credential                                                                            | `ended`, `not-tmpfs`, `pipe-squatted`, `not-watched`, `failed` |
| `remove`      | `launch`, `name`                                                                                                         | `removed`: whether the file existed                                                                                           | `bad-request`, `failed`                                        |
| `input`       | `launch`, `offset`, `data` (base64, max 64 KiB)                                                                          | `input`: `{"written", "closed"}`                                                                                              | `no-input`, `ended`, `unknown-launch`                          |
| `close-input` | `launch`, `at`                                                                                                           | `input`: `{"written", "closed"}`                                                                                              | `no-input`, `unknown-launch`                                   |
| `forget`      | `launch`                                                                                                                 | `{}`                                                                                                                          | `running`, `failed`                                            |
| `list`        | None                                                                                                                     | `launches`: every launch's state                                                                                              | None                                                           |
| `identity`    | `chain`, `hostname`                                                                                                      | `changed`: whether the guest received a new identity                                                                          | `bad-request`, `failed`                                        |

A launch's state is `{"launch", "pid", "ended", "written", "input"}`: `ended` is `null` while running or `{"code", "signal"}` after exit; `written` gives byte counts per stream; `input` is `null` without stdin or `{"written", "closed"}`. Launch IDs and credential filenames are 1–64 characters from `[A-Za-z0-9._-]` and can't start with `.`.

The launcher handles each request as follows:

- **`start`:** Runs `argv` as `root` in its own process group with exact `env` in absolute `cwd`, piping stdin when `stdin: "pipe"`. Re-sending an active or ended launch ID returns that launch rather than spawning a duplicate. Optional `proxy` (`{"host", "port"}`, where `host` must be an IP address, never a hostname) is used only by Windows guests (omit for launches with no network; see [Windows guests](#windows-guests)); Linux launchers ignore it.
- **`attach`:** Replies with launch state, then streams output from `from` and finally `exit`. Re-attaching on the same connection replaces previous offsets from that `attach` reply onward (frames arriving before that reply still belong to the earlier attachment; `GuestLauncher` switches output to the new handlers from that reply onward).
- **`signal`:** Signals the launch's entire process group (no-op if already ended).
- **`input`:** Writes `data` at byte `offset` in strict sequential order: already-written bytes are skipped, gaps aren't written, and each write replies only after the pipe accepts the bytes so disconnected hosts resume safely from `input.written`. Launches without stdin or with closed/broken pipes close stdin and return `no-input`; ended launches return `ended`.
- **`close-input`:** Closes stdin only when `written === at` so in-flight writes aren't truncated; idempotent on repeat calls.
- **`put`:** Writes `/run/chopin/launches/LAUNCH/NAME` and returns `path` (see [Credentials](#credentials); older launchers return `{}` and the host derives the path).
- **`remove`:** Renames `/run/chopin/launches/LAUNCH/NAME` to `.NAME.removed` immediately so new opens fail, overwrites with zeros, unlinks, and replies after deletion (`removed: false` if absent). Failures return `failed` and are retried by the next `remove`.
- **`forget`:** Drops an ended launch, its buffered output, and its zeroed credential folder. Rejects running launches (`running`) and blocks new starts for that ID immediately (waiting on any in-flight spawn). Returns `failed` if the credential folder can't be wiped and removed.
- **`identity`:** Updates guest identity for `chain` (see [Guest identity](#guest-identity)).

### Launch ID ledger and launcher restarts

- **One use per ID per boot:** While the launcher runs, repeating `start` on a finished ID returns the ended state, and after `forget` (even if refused with `running`), `put` returns `ended` and `start` returns `ended` unless the launch is still held.
- **Crash and restart semantics:** If the launcher stops, `systemd` stops all child launches and starts a fresh launcher (`list` returns empty; `attach` returns `unknown-launch`; `hello`'s `boot` stays unchanged).
- **Persistent per-boot ledger:** Before starting a process, the launcher records its ID under `/run/chopin-launcher/BOOT_ID/` (or `SOCKET.accepted/BOOT_ID/` for custom socket paths), outside the `systemd` runtime directory wiped on restart. Both ledger and boot folders must be real directories owned by the launcher and unmodifiable by other accounts (manual sockets must also sit in safe parent directories). Later launchers on the same boot reject recorded IDs with `ended`; `spawn-failed` IDs aren't recorded so they can retry. Reboots clear `/run`; memory restores preserve it. Launchers refuse to serve if the boot ID can't be read, and hosts reject empty `boot` values.

### Events

After `attach`, the launcher streams these unsolicited events:

| `event`   | Fields                                        | Meaning                                               |
| --------- | --------------------------------------------- | ----------------------------------------------------- |
| `output`  | `launch`, `stream`, `offset`, `data` (base64) | Bytes of `stream` starting at `offset`.               |
| `skipped` | `launch`, `stream`, `to`                      | Buffered bytes before `to` were evicted.              |
| `exit`    | `launch`, `code`, `signal`                    | Exit status sent after all remaining buffered output. |

`GuestLauncher` delivers bytes once and in order, trimming overlapping repeats and terminating with `protocol` if output skips ahead without a preceding `skipped` event. Calling `pause()` suspends reading and event dispatch until `resume()` (also stalling replies, so pause only attach-only connections).

### Dropped connections

A dropped connection never stops a running launch. After a memory restore or connector restart, the host reconnects, checks `hello`'s `boot` ID (unchanged means processes survived), and calls `attach` with `GuestLauncher.offsets(launch)` so retained bytes resume without loss or duplication and evicted bytes arrive as one `skipped` event.

## Guest identity

Because every guest boots from a shared base disk (and forks copy another document's disk), the host sends `identity` after `hello` and before enabling networking, passing `chain` and a lowercase RFC 1123 `hostname` (such as `{"op": "identity", "chain": "doc-1", "hostname": "planner-doc-1"}`).

The guest compares `chain` against `/var/lib/chopin/chain`:

- **Same chain:** Changes nothing and returns `changed: false`.
- **Different chain or none:** Clears the old chain record first, regenerates `/etc/machine-id` (plus `/var/lib/dbus/machine-id` if standalone), restarts `systemd-journald`, regenerates SSH host keys (`ssh-keygen -A`) and restarts a running `ssh.service` (failing with `failed` without recording if restart fails), sets the hostname in the kernel, `/etc/hostname`, and `127.0.1.1` in `/etc/hosts`, flushes every file to disk, and flushes the new chain record before replying. A crash mid-way either leaves no chain (so the next `identity` reruns everything) or commits the full new identity (so retries return `changed: false`). Flushes target the pool VM's scratch disk, so a pool VM failure replays `identity` from the last saved generation.

Processes already running inside a memory-restored guest keep whatever values they read before restoration.

## Credentials

`put` writes credentials only under `/run/chopin`, refusing with `not-tmpfs` unless it is a root-only tmpfs:

- **Atomic replacement:** Each file is written with mode `0600` to a temporary file and renamed over the target so readers see either the old or new file whole (`init_on_free=1` zeroes freed kernel pages after old readers close). Each launch directory is mode `0700`.
- **Lifecycle:** The host can `put` credentials before `start` and `put` or `remove` them while running for renewals and revocations. On launch exit, the launcher zeroes every credential file and deletes the folder, refusing further `put` calls with `ended`. Credentials for unstarted launches persist until `forget`.
- **Logging:** The launcher logs launch IDs only — never launch output or credential bytes.

## Windows guests

The Windows launcher (`windowsPlatform` in `apps/connector/src/guest-launcher-windows.ts`) runs as `C:\Program Files\Chopin\guest\chopin-guest-launcher.exe` (pool user, no arguments) and serves the same protocol over `ChopinGuestBridge` (vsock port `1002`) with these differences:

- **Bridge lanes:** Keeps two to four connections open to `\\.\pipe\chopin-guest-launcher`, verifying the pipe server is the SCM-managed `ChopinGuestBridge` service running `C:\Program Files\Chopin\guest\chopin-guest-bridge.exe` as `NT AUTHORITY\LocalService` and owned by its service SID. Sends `chopin-lane 1\n` and waits for the host's first byte before opening a replacement lane (exponential backoff up to 30 seconds on errors).
- **MXC runtime and state:** Executes SHA-256-verified `wxc-exec.exe` from `C:\Program Files\Chopin\guest\mxc` (refusing to start otherwise) and stores session records in `C:\ProgramData\chopin-guest\launcher\state`.
- **Isolation sessions and `cwd`:** Runs each launch in its own MXC Windows isolation session (fresh account, private desktop, session-helper network) added to the Planner launch group `chopin-HEX8-0000000000000000` (where `HEX8` is the app ID's 8 hex digits) owning `C:\chopin-work`. `cwd` must be a drive path (such as `C:\chopin-work\shop`); UNC/device paths, `..`, alternate data streams (`:`), and trailing dots/spaces return `bad-request`.
- **Proxy relay:** Launch traffic exits only through the session helper's relay to the launcher's loopback forwarder, authenticated per launch by an in-memory 32-byte secret (`chopin-launch SECRET\n`, kept by the helper under SYSTEM/Administrators ACLs). The forwarder drops connections missing a valid header within 5 seconds, exceeding 128 bytes, or exceeding 64 pending handshakes, then relays raw bytes (including the launch's own proxy authentication) to `start`'s `proxy` (launches without `proxy` reach nothing).
- **Teardown and startup sweep:** Any `signal` terminates the entire isolation session, replying after shutdown begins (retrying every 10 seconds — or right away on another `signal` — if Windows lags; a `start` that fails after creating a session ends it with the same retry loop). Exit or signal releases network, group, and relay secret; `forget` returns only after full cleanup. Before the first launch, the launcher sweeps leftover sessions and networks from prior launchers and fails `start` with `spawn-failed` if any leftover session or account can't be confirmed ended.
- **Boot ID and identity:** Uses Windows `BootId` (`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`) for per-boot launch ledgers under `C:\ProgramData\chopin-guest\launcher` (pool user, SYSTEM, Administrators only). `reseeds` is `false`, and `identity` returns `bad-request` (set before launcher startup).

### Windows credential named pipes

Windows guests serve credentials in memory over per-credential named pipes (`\\.\pipe\chopin-` + 32 random hex digits) rather than files:

- **Pipe creation and anti-squatting:** The first `put` creates the launch's session (ready to sign in) and owns the pipe name continuously from the first instance; pre-occupied names fail with `pipe-squatted`. A later `put` for the same name replaces the value while keeping the path. Every instance's ACL is read back before serving (owned by the launcher account, read-only to the launch account, closed to all others).
- **Replacement and timeout:** An instance stays open until its replacement listens (retried every 500 ms) so the name never becomes free; a pipe stuck without a listener for 30 seconds ends the launch while holding the name until `forget`. Failed starts that released their session account refuse subsequent `start` or `put` with `ended`.
- **Session binding and watchdog (credentialed launches only):** Readers receive the current value only if they run inside the Windows session ID returned by the session helper, and nothing before the launch starts. At startup, the launcher checks whether the session helper ends launches on launcher exit (`put` returns `not-tmpfs` when unavailable). On `start`, the launcher requires both watchdog confirmation and a session ID from the helper's attach reply only when credentials are staged (returning `not-watched` otherwise; launches without credentials still start on older helpers). When the startup check found watchdog support, calling `put` on an already-started launch whose attach lacked watchdog confirmation or a session ID returns `not-watched`. Pipe reader logs rate-limit to once per minute.
- **Ordering and removal:** `start`, `put`, `remove`, and `forget` serialize per launch (two initial `put`s for one name create one pipe, and `forget` closes any pipe or session a concurrent `put` was creating). `remove` keeps the pipe serving empty bytes until `forget` deletes it after all launch processes exit.

## Limits

The following limits bound both ends:

| Limit                                | Value                                                                    | Where                                                              |
| ------------------------------------ | ------------------------------------------------------------------------ | ------------------------------------------------------------------ |
| Longest line either side reads       | 1 MiB (`MAX_LINE`); 64 KiB from the guest agent                          | Longer lines close the connection with `protocol`.                 |
| Output per `output` event            | 64 KiB (`MAX_CHUNK`)                                                     | Launcher.                                                          |
| Output the launcher keeps per stream | 256 KiB (`TAIL_BYTES`)                                                   | Launcher; older bytes are reported with `skipped`.                 |
| Credential file                      | 64 KiB (`MAX_FILE`)                                                      | Launcher.                                                          |
| Request deadline                     | 10 seconds default (`REQUEST_MS`); 60 seconds for `identity` and `input` | Host; exceeding the deadline closes the connection with `timeout`. |

The host never buffers launch output; it forwards each event directly to handlers as it arrives.

## Errors

Host calls reject with a `GuestChannelError` carrying one of these `code` values:

| `code`        | Meaning                                                                                      |
| ------------- | -------------------------------------------------------------------------------------------- |
| `unreachable` | Nothing in the guest listens on the port yet, or the vsock socket can't be reached.          |
| `timeout`     | The guest didn't answer within the deadline.                                                 |
| `closed`      | The connection ended.                                                                        |
| `protocol`    | The guest sent a line that breaks the protocol; the connection ended.                        |
| `refused`     | The launcher or guest agent refused the request; for the launcher, `refusal` holds its code. |
| `version`     | The launcher speaks another protocol version.                                                |

## Where the code is

The following table lists the protocol implementation and test files:

| File                                           | Responsibility                                                                      |
| ---------------------------------------------- | ----------------------------------------------------------------------------------- |
| `apps/connector/src/guest-protocol.ts`         | Messages, limits, and validation checks run on every line.                          |
| `apps/connector/src/guest-launcher.ts`         | Linux guest launcher implementation.                                                |
| `apps/connector/src/guest-launcher-windows.ts` | Windows guest launcher (one MXC session per launch).                                |
| `apps/connector/src/guest-forwarder.ts`        | Windows guest loopback forwarder from the session helper relay to the host proxy.   |
| `apps/connector/src/guest-lanes.ts`            | Windows guest launcher lanes to `ChopinGuestBridge`.                                |
| `apps/connector/src/guest-channel.ts`          | Host client (`openVsock`, `GuestLauncher`, `GuestAgent`).                           |
| `apps/connector/guest/linux/prepare-guest.sh`  | Linux guest image setup script.                                                     |
| `apps/connector/src/vm-launch.ts`              | `spawnInGuest` sandbox launch adapter with reconnect offset resume.                 |
| `apps/connector/src/guest-launcher.test.ts`    | Tests of both sides; run with `bun test apps/connector/src/guest-launcher.test.ts`. |
