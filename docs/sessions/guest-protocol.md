# Guest protocol for Planner virtual machines

This reference is for contributors who work on the connector side of a Planner virtual machine, or on its guest image. It describes the transport from the host to the guest, and the setup of the Linux guest image. It also describes the commands of the QEMU guest agent, and the messages of the launcher protocol. It also describes the differences of Windows guests, the limits, and the error codes. For sandboxes that are not virtual machines, see [Isolated agent sessions](README.md).

## How the host reaches a guest

Each guest has one virtio-vsock device at context identifier (CID) `3`. The host does these steps (`openVsock` in `apps/connector/src/guest-channel.ts`):

1. It connects to the Unix socket that Cloud Hypervisor creates for `cloud-hypervisor --vsock cid=3,socket=PATH`, where `PATH` is the socket path.
2. It writes `CONNECT PORT`, for example `CONNECT 1002`.
3. It reads a line that starts with `OK`, and then streams.

A Linux guest listens on two privileged ports below `1024`, bound to CID `3`. A Windows guest uses COM1 for its guest agent, and vsock `1002` for the launcher (see [Windows guests](#windows-guests)):

| Port   | Service                            | What the host uses it for                                                                                       |
| ------ | ---------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `1001` | Stock QEMU guest agent (`qemu-ga`) | To trim, freeze, and thaw guest filesystems around a save, to read the guest clock, and to shut down the guest. |
| `1002` | Chopin launcher                    | To start processes, stream output, feed stdin, and manage credentials.                                          |

`qemu-ga` serves one connection at a time, and the pool image helper needs it during saves. As a result, the connector never holds a persistent agent connection. These rules apply:

- Each connector call (a clock read after a restore, or a shutdown) opens its own connection through the helper. It tries again while the helper answers `busy`, and closes after the answer.
- One deadline covers the connection, the resync, and the execution. It is 20 seconds by default, or shorter if the caller gives a shorter one.
- Chopin does not query machines that stop.

Both ports are below `1024`, so only `root` can bind them in Linux guests. The guest image blocks the load of `vsock_loopback`. At the image preparation, and at each service or socket start, it verifies that no loopback transport is loaded or built into the kernel (`CONFIG_VSOCKETS_LOOPBACK=y`). As a result, guest processes that are not root cannot connect to the ports. (`root` already owns the launches.)

<a id="what-the-guest-image-sets-up"></a>

## What the guest image prepares

Run `apps/connector/guest/linux/prepare-guest.sh` one time as `root` in an Ubuntu 24.04 guest, while you build its base disk. For example, run it as cloud-init user data at the first boot. You can run the script again safely. It then refreshes packages, and writes the configuration again.

### Isolation, network, and disk settings

The script configures the Linux guest environment as follows:

- **Block vsock loopback:** It denies `vsock_loopback` in `/etc/modprobe.d/chopin-vsock.conf`, unloads it if it is loaded, and installs `/usr/local/libexec/chopin-check-vsock-loopback` (`0755`). That guard examines these items:
  - `/etc/modprobe.d/chopin-vsock.conf`, `/proc/modules`, `/sys/module/vsock_loopback`, and `modules.builtin`.
  - The kernel configs: `/proc/config.gz`, and `/boot/config-RELEASE`, where `RELEASE` is the release of the running kernel.
  - A live `AF_VSOCK` `bind(VMADDR_CID_LOCAL, VMADDR_PORT_ANY)` probe (`python3 -I`). After the probe, it checks `/proc/modules` and `/sys/module/vsock_loopback` again.
- **Service guard that fails closed:** `prepare-guest.sh` runs `chopin-check-vsock-loopback`. `ExecStartPre=` on `chopin-guest-agent.service` and `chopin-launcher-vsock.socket` also runs it. As a result, neither vsock port binds on custom kernels with a built-in `CONFIG_VSOCKETS_LOOPBACK=y`, or when the guard cannot confirm that loopback is absent. This applies to new starts on newly prepared images. Listeners that already run, and saved memory checkpoints from older images, do not change until they are built again or restart on an updated image.
- **Guest agent and RNG reseeding:** It installs `qemu-guest-agent` on vsock port `1001`, limited to the [Guest agent commands](#guest-agent-commands). It installs `linux-modules-extra` for the running kernel, and loads `vmgenid`, so that memory restores seed the kernel randomness again.
- **Fixed slot networking (no gateway or DNS):** It gives each of the two guest slots of the pool VM a static IP by MAC address. As a result, guests get only to the host proxy:

  | Slot | Guest MAC address   | Guest address   | Host address |
  | ---- | ------------------- | --------------- | ------------ |
  | 0    | `52:54:00:70:dd:00` | `172.29.0.2/30` | `172.29.0.1` |
  | 1    | `52:54:00:70:dd:01` | `172.29.0.6/30` | `172.29.0.5` |

- **Memory and credential hygiene:** These settings apply:
  - Swap is disabled (`swap.target` masked).
  - Crash dumps are disabled: `apport` is off, `kernel.core_pattern` pipes to `/bin/false`, and `systemd-coredump` stores nothing.
  - `init_on_free=1` in `/etc/default/grub.d/90-chopin.cfg` sets freed credential pages to zero, from the next boot.
- **Scratch root with no write barriers (`barrier=0`):** For an ext4 root, it adds `barrier=0` in `/etc/fstab`. This disables the write barriers of the filesystem on the ephemeral scratch disks of pool VMs. It does not disable the `fsync` calls of applications. Writes become durable only after the host clones, uploads, and records a generation in Chopin. Never use this script where the local disk image is the durable copy.
- **Boot stability:** These settings apply:
  - The fsck pass of `/boot` and `/boot/efi` is `0` in `/etc/fstab`. This prevents a race of udev that causes emergency mode.
  - The guest host name maps to `127.0.1.1` in `/etc/hosts`. `identity` updates it.
  - cloud-init is disabled on later boots.

### Tools disk and launcher socket

- **Tools disk (`/opt/chopin`):** The script mounts the read-only `chopin-tools` disk at `/opt/chopin`, and runs `/opt/chopin/node/bin/node /opt/chopin/guest/launcher.mjs`. It does not block `multi-user.target`, and the guest agent still runs without the disk. Unpack `chopin-guest-tools-linux-x64.tar.gz` from the same `chopin` release as the pool image at the root of the disk (`node/bin/node`, `guest/launcher.mjs`, `atomic/index.js`, `atomic/node_modules`, and `manifest.json`).
- **Launcher self-check and socket rules:** These rules apply:
  - To verify an unpacked archive, run `node/bin/node guest/launcher.mjs --self-check` from its root. It prints `{"ok":true,"node":"v…"}`, and exits with `0`.
  - The launcher accepts `launcher.mjs --self-check`, one absolute socket path, or no argument (default `/run/chopin/launcher.sock`). Each other argument exits with `2`.
  - It serves only in a real directory that its account owns, and that no other account can write. The socket path must not exist yet. If not, it exits with `1`, and does not remove existing files. `systemd` creates `/run/chopin` again, empty, at each start.
- **Vsock proxy (`systemd-socket-proxyd`):** It relays vsock port `1002` to `/run/chopin/launcher.sock`. At boot, the proxy can accept and immediately close before the launcher creates its socket. The host then tries again after a short delay, within one deadline of 40 seconds that covers the connection, the retries, and `hello`. It never tries again after it got any byte of `hello`.

To make sure that the setup succeeded, reboot with the tools disk attached. Then run this command in the guest:

```sh
systemctl is-active chopin-guest-agent.service chopin-launcher.service chopin-launcher-vsock.socket
```

The command prints `active` three times.

## Guest agent commands

The Linux guest agent allows only the following commands, and refuses all others, for example with `Command guest-exec has been disabled`. The allowlist of the Windows guest agent is different: it also allows `guest-exec` and `guest-exec-status` for identity, and a command that freezes only selected volumes.

| Command                                                                 | Purpose                                                                   |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `guest-sync`, `guest-sync-delimited`                                    | Synchronize the channel again before the first command.                   |
| `guest-ping`, `guest-info`                                              | Check that the agent responds.                                            |
| `guest-fstrim`                                                          | Discard freed blocks before a save, so that they do not count as changes. |
| `guest-fsfreeze-freeze`, `guest-fsfreeze-thaw`, `guest-fsfreeze-status` | Stop writes while the host clones the disk.                               |
| `guest-get-time`                                                        | Read the guest clock.                                                     |
| `guest-shutdown`                                                        | Switch off the guest.                                                     |

These rules apply to the agent:

- It serves one connection at a time, and never thaws automatically.
- After a freeze, commands outside this list still return `the agent is in frozen state`, even after a thaw. To know the freeze state, examine `guest-fsfreeze-status`.
- To thaw after a save that timed out, first close the connection of the saver. Then connect again.
- It skips the FAT `/boot/efi`, because FAT cannot freeze.

`GuestAgent.open` sends `0xFF`, and runs `guest-sync-delimited` with a new random ID. It discards bytes up to the matching `0xFF` and the reply. `GuestAgent.execute` then sends one command at a time, under a deadline.

## Launcher messages

The host and the launcher exchange JSON objects, separated by newlines. Each host request includes an `id`, which its reply repeats. Refused requests keep the connection open, and return `ok: false`, a refusal `code`, and `message`:

```json
{
	"id": 7,
	"ok": false,
	"code": "unknown-launch",
	"message": "No launch planner-doc1 runs in this guest."
}
```

Request fields that are not correct return `bad-request`. Lines that are not requests end the connection.

### Requests

The following table lists each request that the host sends:

| `op`          | Fields                                                                                                                   | Reply                                                                                                                                     | Refused with                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `hello`       | `version`: `1`                                                                                                           | `version`, `boot` (the guest boot ID; it changes at a reboot, and stays across a restore), and `reseeds` (`true` when `vmgenid` is bound) | `version`                                                      |
| `start`       | `launch`, `argv`, `env`, `cwd`, optional `stdin`: `pipe` or `ignore` (default), and optional `proxy`: `{"host", "port"}` | `launch`: the launch state                                                                                                                | `spawn-failed`, `ended`, `not-watched`                         |
| `attach`      | `launch`, `from` (the next byte offset of each stream, such as `{"stdout": 69, "stderr": 0}`)                            | `launch`: the launch state, followed by events                                                                                            | `unknown-launch`, `bad-request`                                |
| `signal`      | `launch`, `signal`: `SIGTERM`, `SIGKILL`, `SIGINT`, or `SIGHUP`                                                          | `{}`                                                                                                                                      | `unknown-launch`                                               |
| `put`         | `launch`, `name`, `data` (base64)                                                                                        | `path`: the path where the launch reads the credential                                                                                    | `ended`, `not-tmpfs`, `pipe-squatted`, `not-watched`, `failed` |
| `remove`      | `launch`, `name`                                                                                                         | `removed`: whether the file existed                                                                                                       | `bad-request`, `failed`                                        |
| `input`       | `launch`, `offset`, `data` (base64, 64 KiB at most)                                                                      | `input`: `{"written", "closed"}`                                                                                                          | `no-input`, `ended`, `unknown-launch`                          |
| `close-input` | `launch`, `at`                                                                                                           | `input`: `{"written", "closed"}`                                                                                                          | `no-input`, `unknown-launch`                                   |
| `forget`      | `launch`                                                                                                                 | `{}`                                                                                                                                      | `running`, `failed`                                            |
| `list`        | None                                                                                                                     | `launches`: the state of each launch                                                                                                      | None                                                           |
| `identity`    | `chain`, `hostname`                                                                                                      | `changed`: whether the guest got a new identity                                                                                           | `bad-request`, `failed`                                        |

The state of a launch is `{"launch", "pid", "ended", "written", "input"}`. These rules apply:

- `ended` is `null` while the launch runs, or `{"code", "signal"}` after its exit.
- `written` gives the byte count of each stream.
- `input` is `null` without stdin, or `{"written", "closed"}`.
- Launch IDs and credential file names have 1–64 characters from `[A-Za-z0-9._-]`, and cannot start with `.`.

The launcher handles each request as follows:

- **`start`:** Runs `argv` as `root` in its own process group, with the exact `env`, in the absolute `cwd`. It pipes stdin when `stdin: "pipe"`. If you send an active or ended launch ID again, it returns that launch, and does not start a duplicate. The optional `proxy` (`{"host", "port"}`, where `host` must be an IP address, never a host name) is used only by Windows guests (see [Windows guests](#windows-guests)). Omit it for launches with no network. Linux launchers ignore it.
- **`attach`:** Replies with the launch state. Then it streams output from `from`, and at the end sends `exit`. An attach again on the same connection replaces the earlier offsets, from that `attach` reply onward. Frames that come before that reply still belong to the earlier attach. `GuestLauncher` changes output to the new handlers from that reply onward.
- **`signal`:** Signals the full process group of the launch. If the launch already ended, it does nothing.
- **`input`:** Writes `data` at byte `offset`, in strict sequence. These rules apply:
  - Bytes that were already written are skipped, and gaps are not written.
  - Each write replies only after the pipe accepts the bytes. As a result, a host that disconnects continues safely from `input.written`.
  - Launches without stdin, or with closed or broken pipes, close stdin and return `no-input`. Ended launches return `ended`.
- **`close-input`:** Closes stdin only when `written === at`, so that writes in progress are not cut. You can repeat it safely.
- **`put`:** Writes `/run/chopin/launches/LAUNCH/NAME`, and returns `path` (see [Credentials](#credentials)). Older launchers return `{}`, and the host derives the path.
- **`remove`:** These steps occur:
  1. It renames `/run/chopin/launches/LAUNCH/NAME` to `.NAME.removed` immediately, so that new opens fail.
  2. It writes zeros over the file, unlinks it, and replies after the deletion. If the file is absent, it returns `removed: false`.

  Failures return `failed`. The next `remove` tries again.
- **`forget`:** Drops an ended launch, its buffered output, and its zeroed credential folder. These rules apply:
  - It refuses running launches (`running`).
  - It blocks new starts for that ID immediately, and waits for each spawn in progress.
  - It returns `failed` if it cannot wipe and remove the credential folder.
- **`identity`:** Updates the guest identity for `chain` (see [Guest identity](#guest-identity)).

### Launch ID ledger and launcher restarts

- **One use of each ID in each boot:** While the launcher runs, a `start` again on a finished ID returns the ended state. After `forget` (even if it was refused with `running`), `put` returns `ended`, and `start` returns `ended`, unless the launch is still held.
- **Crash and restart semantics:** If the launcher stops, `systemd` stops all child launches, and starts a new launcher. Then `list` returns empty, and `attach` returns `unknown-launch`. The `boot` of `hello` stays the same.
- **Persistent ledger for each boot:** Before the launcher starts a process, it records the launch ID under `/run/chopin-launcher/BOOT_ID/` (or `SOCKET.accepted/BOOT_ID/` for custom socket paths). This is outside the `systemd` runtime directory, which a restart clears. These rules apply:
  - The ledger folder and the boot folder must be real directories that the launcher owns, and that other accounts cannot change. Manual sockets must also be in safe parent directories.
  - Later launchers on the same boot refuse recorded IDs with `ended`. `spawn-failed` IDs are not recorded, so they can try again.
  - Reboots clear `/run`. Memory restores keep it.
  - Launchers do not serve if they cannot read the boot ID. Hosts refuse empty `boot` values.

### Events

After `attach`, the launcher streams these events without a request:

| `event`   | Fields                                        | Meaning                                                    |
| --------- | --------------------------------------------- | ---------------------------------------------------------- |
| `output`  | `launch`, `stream`, `offset`, `data` (base64) | Bytes of `stream`, from `offset`.                          |
| `skipped` | `launch`, `stream`, `to`                      | The buffered bytes before `to` were removed.               |
| `exit`    | `launch`, `code`, `signal`                    | The exit status, sent after all remaining buffered output. |

`GuestLauncher` delivers bytes one time and in sequence. It removes repeats that overlap. If output skips ahead without a `skipped` event before it, it ends with `protocol`. A call of `pause()` stops reads and event dispatch until `resume()`. It also stops replies, so pause only connections that only attach.

### Dropped connections

A dropped connection never stops a running launch. After a memory restore or a connector restart, these steps occur:

1. The host connects again, and checks the `boot` ID of `hello`. An unchanged ID shows the same guest boot. It does not show that a process is alive, or that the launcher still knows it.
2. It calls `attach` with `GuestLauncher.offsets(launch)`. The result of `attach` tells whether the launch is still known.
3. Kept bytes continue without loss or duplication. Removed bytes come as one `skipped` event.

## Guest identity

Each guest boots from a shared base disk, and forks copy the disk of a different document. As a result, the host sends `identity` after `hello`, and before it enables the network. It gives `chain` and a lowercase RFC 1123 `hostname`, for example `{"op": "identity", "chain": "doc-1", "hostname": "planner-doc-1"}`.

The guest compares `chain` with `/var/lib/chopin/chain`:

- **Same chain:** It changes nothing, and returns `changed: false`.
- **Different chain or none:** It does these steps:
  1. It clears the old chain record first.
  2. It makes `/etc/machine-id` again (and `/var/lib/dbus/machine-id`, if that file is separate), and restarts `systemd-journald`.
  3. It makes the SSH host keys again (`ssh-keygen -A`), and restarts a running `ssh.service`. If the restart fails, it fails with `failed`, and records nothing.
  4. It sets the host name in the kernel, in `/etc/hostname`, and at `127.0.1.1` in `/etc/hosts`.
  5. It flushes each file to the disk, and flushes the new chain record before it replies.

  A crash during these steps leaves no chain, so that the next `identity` runs all steps again. Or it commits the full new identity, so that retries return `changed: false`. Flushes go to the scratch disk of the pool VM. As a result, a failure of the pool VM runs `identity` again from the last saved generation.

Processes that already run in a guest restored from memory keep the values that they read before the restore.

## Credentials

`put` writes credentials only under `/run/chopin`. It refuses with `not-tmpfs` unless that is a tmpfs that only root can use. These rules apply:

- **Atomic replacement:** Each file is written with mode `0600` to a temporary file, and renamed over the target. As a result, readers see the full old file or the full new file. `init_on_free=1` sets freed kernel pages to zero after old readers close. Each launch directory has mode `0700`.
- **Lifecycle:** These rules apply:
  - The host can `put` credentials before `start`. While the launch runs, it can `put` or `remove` them for renewals and revocations.
  - At the exit of a launch, the launcher sets each credential file to zeros, and deletes the folder. It then refuses `put` calls with `ended`.
  - Credentials for launches that did not start stay until `forget`.
- **Logging:** The launcher logs only launch IDs. It never logs launch output or credential bytes.

## Windows guests

The Windows launcher (`windowsPlatform` in `apps/connector/src/guest-launcher-windows.ts`) runs as `C:\Program Files\Chopin\guest\chopin-guest-launcher.exe`, as the pool user, with no arguments. It serves the same protocol over `ChopinGuestBridge` (vsock port `1002`), with these differences:

- **Bridge lanes:** It keeps two to four connections open to `\\.\pipe\chopin-guest-launcher`. These rules apply:
  - It verifies that the pipe server is the `ChopinGuestBridge` service that the SCM manages. This service runs `C:\Program Files\Chopin\guest\chopin-guest-bridge.exe` as `NT AUTHORITY\LocalService`, and its service SID owns the pipe.
  - It sends `chopin-lane 1\n`, and waits for the first byte of the host before it opens a replacement lane. On errors, it waits longer each time, up to 30 seconds.
- **MXC runtime and state:** It runs `wxc-exec.exe` from `C:\Program Files\Chopin\guest\mxc`, verified by SHA-256. If the verification fails, it does not start. It stores session records in `C:\ProgramData\chopin-guest\launcher\state`.
- **Isolation sessions and `cwd`:** It runs each launch in its own MXC Windows isolation session: a new account, a private desktop, and the session-helper network. These rules apply:
  - The session joins the Planner launch group `chopin-HEX8-0000000000000000`, which owns `C:\chopin-work`. `HEX8` is the 8 hex digits of the app ID.
  - `cwd` must be a drive path, for example `C:\chopin-work\shop`. UNC paths, device paths, `..`, alternate data streams (`:`), and trailing dots or spaces return `bad-request`.
- **Proxy relay:** Launch traffic goes out only through the relay of the session helper to the loopback forwarder of the launcher. These rules apply:
  - An in-memory 32-byte secret authenticates each launch (`chopin-launch SECRET\n`). The helper keeps it under SYSTEM and Administrators ACLs.
  - The forwarder drops a connection in these cases:
    - It has no valid header within 5 seconds.
    - Its first line, with its terminator, is larger than 128 bytes.
    - 64 handshakes already wait.
  - It then relays raw bytes, including the own proxy authentication of the launch, to the `proxy` of `start`. Launches without `proxy` get to nothing.
- **Teardown and startup sweep:** These rules apply:
  - Any `signal` ends the full isolation session. It replies after the shutdown starts. If Windows is slow, it tries again every 10 seconds, or immediately at a different `signal`.
  - A `start` that fails after it created a session ends that session, with the same retry loop.
  - An exit or a signal releases the network, the group, and the relay secret. `forget` returns only after the full cleanup.
  - Before the first launch, the launcher removes sessions and networks left by earlier launchers. If it cannot confirm that a remaining session or account ended, `start` fails with `spawn-failed`.
- **Boot ID and identity:** It uses the Windows `BootId` (`HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`) for the launch ledgers of each boot, under `C:\ProgramData\chopin-guest\launcher`. Only the pool user, SYSTEM, and Administrators can get to it. `reseeds` is `false`. `identity` returns `bad-request`, because it is set before the launcher starts.

### Windows credential named pipes

Windows guests serve credentials in memory, over a named pipe for each credential (`\\.\pipe\chopin-`, plus 32 random hex digits). They do not use files. These rules apply:

- **Pipe creation and anti-squatting:** These rules apply:
  - The first `put` creates the session of the launch, ready to sign in. It owns the pipe name continuously from the first instance. Names that another process already uses fail with `pipe-squatted`.
  - A later `put` for the same name replaces the value, and keeps the path.
  - The launcher reads back the ACL of each instance before it serves. The launcher account owns it, the launch account can only read it, and it is closed to all others.
- **Replacement and timeout:** An instance stays open until its replacement listens (it tries again every 500 ms). As a result, the name never becomes free. These rules apply:
  - A pipe that has no listener for 30 seconds ends the launch, and holds the name until `forget`.
  - Failed starts that released their session account refuse later `start` or `put` calls with `ended`.
- **Session binding and watchdog (credentialed launches only):** These rules apply:
  - Readers get the current value only if they run in the Windows session ID that the session helper returned. They get nothing before the launch starts.
  - At startup, the launcher checks whether the session helper ends launches when the launcher exits. If not, `put` returns `not-tmpfs`.
  - On `start`, when credentials are staged, the launcher needs both a watchdog confirmation and a session ID from the attach reply of the helper. If not, it returns `not-watched`. Launches without credentials still start on older helpers.
  - The startup check can find watchdog support. Then a `put` on a started launch returns `not-watched` if its attach had no watchdog confirmation or no session ID.
  - Logs of pipe readers are limited to one time each minute.
- **Ordering and removal:** These rules apply:
  - `start`, `put`, `remove`, and `forget` are serialized for each launch. Two first `put` calls for one name create one pipe. `forget` closes each pipe or session that a `put` at the same time was creating.
  - `remove` keeps the pipe, which serves empty bytes, until `forget` deletes it after all processes of the launch exit.

## Limits

The following limits apply to both ends:

| Limit                                          | Value                                                                       | Where                                                                               |
| ---------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Longest line that either side reads            | 1 MiB (`MAX_LINE`); 64 KiB from the guest agent                             | Longer lines close the connection with `protocol`.                                  |
| Output for each `output` event                 | 64 KiB (`MAX_CHUNK`)                                                        | Launcher.                                                                           |
| Output that the launcher keeps for each stream | 256 KiB (`TAIL_BYTES`)                                                      | Launcher. Older bytes are reported with `skipped`.                                  |
| Credential file                                | 64 KiB (`MAX_FILE`)                                                         | Launcher.                                                                           |
| Request deadline                               | 10 seconds by default (`REQUEST_MS`); 60 seconds for `identity` and `input` | Host. If no answer comes before the deadline, the connection closes with `timeout`. |

The host never buffers launch output. It sends each event directly to the handlers as it comes.

## Errors

Host calls reject with a `GuestChannelError` that has one of these `code` values:

| `code`        | Meaning                                                                                          |
| ------------- | ------------------------------------------------------------------------------------------------ |
| `unreachable` | Nothing in the guest listens on the port yet, or the host cannot get to the vsock socket.        |
| `timeout`     | The guest did not answer within the deadline.                                                    |
| `closed`      | The connection ended.                                                                            |
| `protocol`    | The guest sent a line that breaks the protocol. The connection ended.                            |
| `refused`     | The launcher or the guest agent refused the request. For the launcher, `refusal` holds its code. |
| `version`     | The launcher uses a different protocol version.                                                  |

## Where the code is

The following table lists the protocol implementation and test files:

| File                                           | Responsibility                                                                            |
| ---------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `apps/connector/src/guest-protocol.ts`         | Messages, limits, and validation checks that run on each line.                            |
| `apps/connector/src/guest-launcher.ts`         | Linux guest launcher implementation.                                                      |
| `apps/connector/src/guest-launcher-windows.ts` | Windows guest launcher (one MXC session for each launch).                                 |
| `apps/connector/src/guest-forwarder.ts`        | Windows guest loopback forwarder, from the relay of the session helper to the host proxy. |
| `apps/connector/src/guest-lanes.ts`            | Windows guest launcher lanes to `ChopinGuestBridge`.                                      |
| `apps/connector/src/guest-channel.ts`          | Host client (`openVsock`, `GuestLauncher`, `GuestAgent`).                                 |
| `apps/connector/guest/linux/prepare-guest.sh`  | Linux guest image setup script.                                                           |
| `apps/connector/src/vm-launch.ts`              | `spawnInGuest` sandbox launch adapter, which continues from reconnect offsets.            |
| `apps/connector/src/guest-launcher.test.ts`    | Tests of both sides. Run them with `bun test apps/connector/src/guest-launcher.test.ts`.  |
