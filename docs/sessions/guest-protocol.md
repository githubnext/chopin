# Guest protocol for Planner virtual machines

This page is for contributors who work on the connector's side of a Planner's virtual machine or on the guest image it boots. It describes how the host reaches the guest, what the guest image sets up, and every message the host and the guest launcher exchange. It doesn't cover the sandboxes that run Planners without a virtual machine; for those, see [Isolated agent sessions](README.md).

## How the host reaches a guest

Each guest has one virtio-vsock device, and its vsock address, its context identifier (CID), is `3`. The host reaches a guest port through the unix socket that Cloud Hypervisor creates for `cloud-hypervisor --vsock cid=3,socket=PATH`, where `PATH` is the socket's path: the host connects to that socket, writes a line such as `CONNECT 1002`, and reads a line that starts with `OK` before the stream to that guest port starts. `openVsock` in `apps/connector/src/guest-channel.ts` does this.

The guest listens on the following ports, bound to its own address `3`:

| Port   | Service                            | What the host uses it for                                                                                                      |
| ------ | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `1001` | Stock QEMU guest agent (`qemu-ga`) | Trimming, freezing, and thawing the guest's file systems around a save, reading the guest's clock, and shutting the guest down |
| `1002` | Chopin launcher                    | Starting processes, reading their output, and writing their credentials                                                        |

The guest agent serves one connection at a time, and the pool image helper's saves need it, so the connector holds no connection to it: each thing it asks (the guest's clock after a restore, its shutdown) goes over a connection of its own, through the helper, closed once answered. One deadline covers an ask whole, its connection (asked for again while the helper answers `busy`, as while its own step holds the agent), the agent's resync and the command: 20 seconds unless its caller gives less, or its caller's own end, which closes the connection at once. A machine whose stop began isn't asked.

Both ports are below 1024, so only root in the guest can listen on them. The guest image keeps the vsock loopback transport (`vsock_loopback`) from loading and verifies at both image preparation and service/socket start that no loopback transport is loaded or built into the kernel (`CONFIG_VSOCKETS_LOOPBACK=y`), so a process inside the guest that isn't root can't connect to them. Root in the guest could load the transport and connect, which gives it nothing it doesn't have already: launches run as root.

## What the guest image sets up

Run `apps/connector/guest/linux/prepare-guest.sh` once, as root, inside an Ubuntu 24.04 guest while its base disk is built, for example as the cloud-init user data of its first boot. The script:

- Keeps the `vsock_loopback` kernel module from loading (`/etc/modprobe.d/chopin-vsock.conf`), unloads it if loaded, and installs `/usr/local/libexec/chopin-check-vsock-loopback` (`0755`), which checks `/etc/modprobe.d/chopin-vsock.conf`, `/proc/modules`, `/sys/module/vsock_loopback`, `modules.builtin`, kernel config (`/proc/config.gz` and `/boot/config-<release>`), and a live `AF_VSOCK` `bind(VMADDR_CID_LOCAL, VMADDR_PORT_ANY)` probe (`python3 -I`) before re-checking `/proc/modules` and `/sys/module/vsock_loopback`. Both `prepare-guest.sh` and `ExecStartPre=` on `chopin-guest-agent.service` and `chopin-launcher-vsock.socket` run this check, so neither vsock port binds on custom kernels with built-in `CONFIG_VSOCKETS_LOOPBACK=y` or when loopback absence cannot be confirmed. The boot-time guard applies to new starts of these updated guest units on newly prepared guest images; already-running listeners and saved memory checkpoints from older guest images are unaffected until rebuilt or restarted on an updated image.
- Installs `qemu-guest-agent` and runs it on vsock port `1001` with only the commands in [Guest agent commands](#guest-agent-commands) allowed.
- Installs `linux-modules-extra` for the running kernel and loads `vmgenid`, the driver that reseeds the kernel's random number generator each time a memory checkpoint of the guest is restored.
- Mounts the read-only tools disk the host attaches with serial `chopin-tools` at `/opt/chopin`, and runs the launcher from it: `/opt/chopin/node/bin/node /opt/chopin/guest/launcher.mjs`. Neither the mount nor the launcher is part of what the boot waits for, so a guest booted without the tools disk still reaches `multi-user.target` and runs the guest agent; only the launcher waits for the disk. The tools disk's files come from the chopin release's `chopin-guest-tools-linux-x64.tar.gz`, unpacked at the disk's root: `node/bin/node`, `guest/launcher.mjs`, `atomic/index.js` (with its packages under `atomic/node_modules`), and `manifest.json`, which lists every file's path, size, mode, and SHA-256. Use the archive from the same release as the pool image's `chopin`, so the launcher matches its connector. To check an unpacked archive, run `node/bin/node guest/launcher.mjs --self-check` from its root: it prints `{"ok":true,"node":"v…"}` and exits 0 without serving. The launcher takes only that, one absolute socket path to serve on, or no argument, which serves on `/run/chopin/launcher.sock`, the path the guest's unit names; any other argument exits 2. It serves only in a real folder its own account owns and no other account can write, such as the service's private runtime folder `/run/chopin`, the default, and only at a path where nothing is yet. It removes nothing: in any other folder, or where anything already is, a socket included, it exits 1 and leaves it as it was. The service's `/run/chopin` is made afresh each time the service starts, so its socket path starts empty.
- Passes each connection on vsock port `1002` to the launcher's unix socket `/run/chopin/launcher.sock` through `systemd-socket-proxyd`. The proxy can take a connection before the launcher has made its socket at boot, and closes it with nothing sent: the host then opens the relay again, with a short wait, but never after any byte of the launcher's answer to `hello`. One deadline covers the relay, those waits and `hello`, 40 seconds or the start's own end, which closes the launcher's connection at once.
- Gives each of the pool VM's two guest slots a fixed address, chosen by the network card's MAC address, with no gateway and no DNS server, so the guest reaches only the host's proxy:

  | Slot | Guest MAC address   | Guest address   | Host address |
  | ---- | ------------------- | --------------- | ------------ |
  | 0    | `52:54:00:70:dd:00` | `172.29.0.2/30` | `172.29.0.1` |
  | 1    | `52:54:00:70:dd:01` | `172.29.0.6/30` | `172.29.0.5` |

- Turns swap off and masks `swap.target`, so credentials in `/run/chopin` never reach the disk.
- Turns crash dumps off: apport is disabled, `kernel.core_pattern` pipes cores to `/bin/false`, and `systemd-coredump` stores nothing, so a crashed process's memory, credentials included, never reaches the disk.
- Adds `init_on_free=1` to the kernel command line (`/etc/default/grub.d/90-chopin.cfg`), so the kernel zeroes every page it frees and a credential a launch held doesn't linger in free memory.
- Mounts the root file system with `barrier=0`, so the guest sends its disk no cache flushes. This assumes what pool runners guarantee: the disk image lives on the pool VM's scratch disk, which doesn't outlive the pool VM, so a flush would cost an `fsync` there and protect nothing. Every write the guest completed is in the image when the host clones it for a save, and the save is durable only once the host has uploaded it and Chopin has recorded it as the document's newest generation. If the pool VM fails, the guest loses what it wrote after its last recorded save, with or without flushes. Don't use the script for a guest whose disk image is itself the durable copy.
- Sets the boot-time check of `/boot` and `/boot/efi` to `0` in `/etc/fstab`, which avoids a race between that check and udev that can stop a boot in emergency mode.
- Names the guest's hostname on the `127.0.1.1` line of `/etc/hosts`, replacing any other `127.0.1.1` line, so `sudo` and other programs resolve it without DNS (the guest has none). `identity` rewrites that line for each hostname it sets.
- Turns cloud-init off from the next boot on.

Running the script again changes nothing more.

To confirm that the script worked, run the following command inside the guest after its next boot with the tools disk attached:

```sh
systemctl is-active chopin-guest-agent.service chopin-launcher.service chopin-launcher-vsock.socket
```

The command prints `active` three times.

## Guest agent commands

The guest agent allows only these commands; it refuses every other one, for example with `Command guest-exec has been disabled`:

| Command                                                                 | Purpose                                                                        |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| `guest-sync`, `guest-sync-delimited`                                    | Resynchronize the channel before the first command                             |
| `guest-ping`, `guest-info`                                              | Check that the agent answers                                                   |
| `guest-fstrim`                                                          | Discard the guest's freed blocks before a save, so they don't count as changes |
| `guest-fsfreeze-freeze`, `guest-fsfreeze-thaw`, `guest-fsfreeze-status` | Hold writes while the host clones the disk                                     |
| `guest-get-time`                                                        | Read the guest's clock                                                         |
| `guest-shutdown`                                                        | Power the guest off                                                            |

The agent serves one connection at a time and never thaws by itself. After a freeze, the agent answers a command outside this list with `the agent is in frozen state` even once it has thawed; read `guest-fsfreeze-status` to learn whether the guest is frozen. To thaw after a save timed out, close the saver's connection first, then connect again. `/boot/efi` is a FAT file system, which can't be frozen, so the agent skips it.

`GuestAgent.open` resynchronizes first: it sends a `0xFF` byte, which clears anything an earlier client left half written, then `guest-sync-delimited` with a new random ID, and discards every byte up to the agent's own `0xFF` and the reply with that ID. `GuestAgent.execute` then runs one command at a time, each with a deadline.

## Launcher messages

The host and the launcher exchange one JSON object per line. The host sends requests; each carries an `id` that its reply repeats. The launcher answers a refused request with its code and the reason, and keeps the connection open, for example:

```json
{
	"id": 7,
	"ok": false,
	"code": "unknown-launch",
	"message": "No launch planner-doc1 runs in this guest."
}
```

The launcher refuses a request with a malformed field with `bad-request`. A line that isn't a request at all ends the connection.

### Requests

The host sends the following requests:

| `op`          | Fields                                                                                            | Reply                                                                                                                                                      | Refused with                                                   |
| ------------- | ------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `hello`       | `version`: `1`                                                                                    | `version`, `boot` (the guest's boot ID, which a reboot changes and a restored checkpoint keeps), and `reseeds` (`true` when the `vmgenid` driver is bound) | `version`                                                      |
| `start`       | `launch`, `argv`, `env`, `cwd`, optionally `stdin`: `pipe` or `ignore` (the default), and `proxy` | `launch`: the launch's state                                                                                                                               | `spawn-failed`, `ended`, `not-watched`                         |
| `attach`      | `launch`, `from` (the next byte offset of each stream, for example `{"stdout": 69, "stderr": 0}`) | `launch`: the launch's state; then events                                                                                                                  | `unknown-launch`, `bad-request`                                |
| `signal`      | `launch`, `signal`: `SIGTERM`, `SIGKILL`, `SIGINT`, or `SIGHUP`                                   | `{}`                                                                                                                                                       | `unknown-launch`                                               |
| `put`         | `launch`, `name`, `data` (base64)                                                                 | `path`: where the launch reads the credential                                                                                                              | `ended`, `not-tmpfs`, `pipe-squatted`, `not-watched`, `failed` |
| `remove`      | `launch`, `name`                                                                                  | `removed`: whether there was such a file                                                                                                                   | `bad-request`, `failed`                                        |
| `input`       | `launch`, `offset`, `data` (base64, at most 64 KiB)                                               | `input`: `{"written", "closed"}`                                                                                                                           | `no-input`, `ended`, `unknown-launch`                          |
| `close-input` | `launch`, `at`                                                                                    | `input`: `{"written", "closed"}`                                                                                                                           | `no-input`, `unknown-launch`                                   |
| `forget`      | `launch`                                                                                          | `{}`                                                                                                                                                       | `running`, `failed`                                            |
| `list`        | none                                                                                              | `launches`: every launch's state                                                                                                                           | none                                                           |
| `identity`    | `chain`, `hostname`                                                                               | `changed`: whether the guest got a new identity                                                                                                            | `bad-request`, `failed`                                        |

A launch's state is `{"launch", "pid", "ended", "written", "input"}`: `ended` is `null` while it runs and `{"code", "signal"}` after it ends, and `written` holds the number of bytes each stream has written so far. `input` is `null` for a launch started without stdin, and otherwise `{"written", "closed"}`: how many bytes of its stdin the process's pipe took, and whether the stdin is closed.

The launcher handles requests as follows:

- **`start`** runs `argv` as root in its own process group, with exactly `env`, in `cwd`, an absolute path, with a stdin the host writes through `input` when `stdin` is `pipe`, and none otherwise. A launch ID that the launcher already holds answers that launch instead of starting another process, so a host can retry a start after its connection dropped. `proxy`, `{"host", "port"}` with an IP address, is where a Windows guest's launcher sends the launch's network connections (see [Windows guests](#windows-guests)); a Linux guest's launches reach the host's proxy themselves, and its launcher ignores it.
- **`attach`** answers, then sends the launch's output from `from` on, then its end. Attaching again on the same connection replaces the earlier offsets; `GuestLauncher` hands output to the new handlers from that attach's answer on.
- **`signal`** sends the signal to the launch's whole process group. A launch that has ended is left as it is.
- **`input`** writes `data` to the launch's stdin at byte `offset`. The launcher writes each offset once: bytes it already wrote are skipped, and nothing is written past a gap, so a host that lost its connection sends again from `input.written` in the launch's state. Writes take turns: each counts its bytes as written, and answers, only once the process's pipe took them, so a request sent again is answered after the write before it. A write the pipe refuses, because the process closed its stdin or ended, closes the stdin with `written` where it was, and is refused with `no-input`. It refuses a launch without stdin, or whose stdin is closed, with `no-input`, and an ended launch with `ended`.
- **`close-input`** closes the launch's stdin only when exactly `at` bytes of it are written, so no byte the host sent goes missing; otherwise it changes nothing, and a second `close-input` answers the same state. Both answer `input`.
- **`put`** writes the file `/run/chopin/launches/LAUNCH/NAME`, where `LAUNCH` is the launch ID and `NAME` is the file name, and answers that path. See [Credentials](#credentials). A launcher older than one that answers `path` answers `{}`, and the host then uses that path itself.
- **`remove`** takes the file `/run/chopin/launches/LAUNCH/NAME` away, a running launch's too: its name goes at once, to the hidden name `.NAME.removed`, so no process opens it after that, then it is overwritten with zeros and unlinked; a process that already has it open may read zeros once it is overwritten. It answers once the file is gone, with `removed: false` when there was none, so the host can send it again. A file it can't overwrite or unlink is refused with `failed` and stays under the hidden name, and the next `remove` of that name finishes it first.
- **`forget`** drops an ended launch with its output and its credential folder, each file overwritten with zeros first. The host signals a running launch first. From the moment a `forget` comes, no start under its ID begins, not even one retried after a start that failed; one already under way is waited for, so a process it starts is refused with `running` rather than left untracked. A credential folder that is there but can't be read or removed, or holds a file that can't be overwritten, fails the `forget` with `failed`: only a folder that is gone counts as forgotten.
- **`identity`** makes the guest the machine of `chain`. See [Guest identity](#guest-identity).

The launcher keeps its launches, and the IDs it has forgotten, in its own process. While it runs, a launch ID is used once: after its launch ends, `start` with that ID answers the ended launch, and after a `forget`, even one refused with `running`, `put` with that ID is refused with `ended`, and so is `start` unless the launcher still holds the launch, which it answers. If the launcher stops, `systemd` ends every launch it started and starts a new launcher, which holds no launches: `list` answers none, and `attach` to an earlier launch is refused with `unknown-launch`. `hello`'s boot ID doesn't change when only the launcher restarts. Each launch ID is used at most once per boot, across launcher restarts too: the launcher writes down every ID it accepts in `/run/chopin-launcher/BOOT_ID/` before the launch's process may start, outside the service's own runtime folder that `systemd` empties at each restart. A launcher started on a socket in another folder writes them down beside it, in `SOCKET.accepted/BOOT_ID/`, where `SOCKET` is its socket's path. Either way, the launcher doesn't serve unless the ledger folder and the boot's folder in it are real folders of its own, not links, that no other account can change. Give a launcher started by hand a socket path whose folder, and every folder above it, no other account can replace; the service's path is under `/run`, which only root changes. A later launcher of the same boot refuses `start` with such an ID with `ended`, as the earlier launcher may have run it. An ID whose program couldn't start (`spawn-failed`) isn't written down, so it can be started again. A reboot empties `/run`, and a restored checkpoint keeps it. A launcher that can't read the boot ID doesn't serve at all, and the host refuses a `hello` whose `boot` is empty.

Launch IDs and file names are 1-64 characters of letters, digits, `.`, `_`, and `-`, and don't start with `.`.

### Events

After `attach`, the launcher sends these events on its own:

| `event`   | Fields                                        | Meaning                                                             |
| --------- | --------------------------------------------- | ------------------------------------------------------------------- |
| `output`  | `launch`, `stream`, `offset`, `data` (base64) | Bytes of `stream` from byte `offset` on                             |
| `skipped` | `launch`, `stream`, `to`                      | The launcher no longer holds the bytes before `to`                  |
| `exit`    | `launch`, `code`, `signal`                    | How the launch ended, sent after every byte the launcher still held |

`GuestLauncher` hands each byte to its handlers once and in order. It cuts an `output` event that repeats bytes it already handed on to the new bytes. Output that starts past the next byte it expects, without a `skipped` event first, ends the connection with a `protocol` error. `pause()` stops it handing on events, and reading the connection, until `resume()`; the launcher holds the output meanwhile, as for any reader that falls behind. Answers wait too, so only a connection that carries nothing but attaches pauses.

### Dropped connections

A dropped connection never stops a launch. After a memory checkpoint is restored, or after the connector restarts, the host connects again, checks `hello`'s `boot` (the same boot ID means the guest's processes are still there), and calls `attach` with the offsets from `GuestLauncher.offsets(launch)`. Output the launcher held is neither repeated nor lost; output it no longer held arrives as one `skipped` event.

## Guest identity

Every document's guest boots from a shared base disk, and a fork starts from another document's disk, so a guest's machine ID, SSH host keys, and hostname start out as another guest's. On every wake, after `hello` and before the guest reaches the network, the host sends `identity` with the document's chain ID and a hostname of one lowercase RFC 1123 label, for example `{"op": "identity", "chain": "doc-1", "hostname": "planner-doc-1"}`.

The guest compares `chain` with the chain its disk records in `/var/lib/chopin/chain`:

- **The same chain** changes nothing and answers `changed: false`, so a guest keeps its identity from one wake to the next.
- **Another chain, or none** gets a new random `/etc/machine-id` (and `/var/lib/dbus/machine-id` when it's a file of its own) with `systemd-journald` restarted, new SSH host keys from `ssh-keygen -A` with a running `ssh.service` restarted, and the new hostname in the kernel, `/etc/hostname`, and the `127.0.1.1` line of `/etc/hosts`. The guest removes the old chain's record before it changes anything, flushes every file to the disk before it records the new chain, and flushes the chain before the answer. A guest stopped at any point, even killed outright while its pool VM keeps running, either records no chain and does every step again on the next `identity`, or keeps the identity it set, even when its answer never reached the host: the next `identity` for that chain then answers `changed: false`. These flushes reach the disk image on the pool VM's scratch disk, not durable storage: if the pool VM itself fails, the guest's next wake starts from the document's last recorded save, and `identity` runs again there. If a running `ssh.service` can't restart, the request fails with `failed` and records nothing.

Processes that already ran in a restored guest keep the old values they read before.

## Credentials

`put` writes credentials only into `/run/chopin`, which must be a tmpfs that only root can open; the launcher refuses with `not-tmpfs` otherwise. Each file is written whole: a new file with mode `0600` is renamed over the old one, so a process reading it sees the old file or the new one, never part of either. The old file isn't overwritten first, so a process that has it open keeps reading it whole; the guest kernel zeroes its pages once they are freed (`init_on_free=1`). Each launch's folder has mode `0700`. The host can `put` a launch's credentials before it starts the launch, and `put` or `remove` them while it runs, so a renewed credential replaces the old one and a revoked one goes. The launcher overwrites each of a launch's credential files with zeros and removes the folder when the launch ends, and refuses `put` with `ended` for a launch that ended or was forgotten. A folder whose launch never started stays until the host sends `forget`. The launcher logs launch IDs only, never what a launch prints or is given.

## Windows guests

The launcher's Windows side, `windowsPlatform` in `apps/connector/src/guest-launcher-windows.ts`, serves the same messages with these differences. In a Windows guest it runs as `C:\Program Files\Chopin\guest\chopin-guest-launcher.exe`, the pool user's, with no arguments, and reaches the host through the guest's bridge service (`ChopinGuestBridge`), which listens on vsock port 1002:

- **Lanes:** the launcher keeps two connections open to the bridge's pipe `\\.\pipe\chopin-guest-launcher`, four at most. Before it sends anything on one, it checks the pipe's server: the process the service manager runs as `ChopinGuestBridge`, as `NT AUTHORITY\LocalService`, from `C:\Program Files\Chopin\guest\chopin-guest-bridge.exe`, on a pipe the service's own SID owns. Then it sends `chopin-lane 1` and a newline, and nothing more until the host's first byte arrives: from then on that lane is one host connection, served as a Linux guest's launcher serves a connection, and another lane opens in its place. A lane that ends before it carried anything, or can't be opened, is opened again after a wait that doubles each time, to 30 seconds.
- **Its tools:** it runs MXC's `wxc-exec.exe` from `C:\Program Files\Chopin\guest\mxc`, checked against the pinned SHA-256, and keeps its session records in `C:\ProgramData\chopin-guest\launcher\state`. Without the pinned `wxc-exec.exe` it doesn't start.

- **Each launch runs in an MXC isolation session of its own**, as a launch on a Windows pool machine does: a fresh account, started with its own desktop, given a network by the session helper. Before the session signs in, its account joins the guest's launches' group, which the work folder `C:\chopin-work` is given to (once, when the first launch joins). That group is one of the Planner groups of the launcher's Chopin app id, `chopin-<its 8 hex digits>-0000000000000000`, since the session helper lets an account join no other kind; a start the helper refuses fails with `spawn-failed`, and the launcher's log gives the helper's reason. `cwd` must be a folder on a drive, such as `C:\chopin-work\shop`: a share or device path, a `..` part, a stream name after a colon, and a part that ends in a dot or a space are refused with `bad-request`.
- **A launch's only way out is the session helper's relay** to the launcher's loopback forwarder, which sends its connections on to the start's `proxy` unchanged. The launcher gives the helper a fresh 32-byte relay secret per launch, which the launcher keeps in its memory alone and never logs or writes; the helper keeps it in its own state, which only SYSTEM and the Administrators read, while it relays for the launch, and opens each of the launch's connections with `chopin-launch SECRET` and a newline. The forwarder drops exactly that line and relays every later byte both ways, and closes, before a byte reaches the host, a connection that doesn't send a live launch's line within 5 seconds, sends a longer line than 128 bytes, or comes while 64 others wait to name their launch. A launch started without `proxy` reaches nothing. Its own proxy authentication passes through to the host's proxy, which checks it.
- **Any signal ends the launch's session**, every process of it. `signal` answers once the end has begun; the launch's `exit` event says when it ended. If Windows didn't stop the session, the launch keeps running and the launcher tries again every 10 seconds until it ends; a `signal` sent again tries at once. A launch's end, or a signal, ends its session, then the helper takes back its network and group, and the forwarder ends its relay secret and closes its connections; `forget` answers only once all of that is done, and a `forget` that failed tries again. A start that failed after its session was made ends that session before it's refused; if Windows didn't end it, the launcher tries again every 10 seconds, and the next `start` of that ID, or its `forget`, ends it first.
- **Before the first launch starts**, the launcher ends the sessions an earlier launcher of the guest left, and the session helper takes back their networks; a start waits for that, and is refused with `spawn-failed` unless it finished: a session Windows didn't end, one another process still holds, a session record that can't be read, or an account of the launcher's that no record names and Windows didn't end may each still run, and so may any account while Windows' record of them can't be read. The next start tries again.
- **The boot ID** is Windows' boot count (`BootId` under `HKLM\SYSTEM\CurrentControlSet\Control\Session Manager\Memory Management\PrefetchParameters`), and accepted launch IDs are written down in a folder per boot in `C:\ProgramData\chopin-guest\launcher`, which only the launcher's user, SYSTEM and the Administrators reach. `reseeds` is `false`.
- **Credentials are pipes, not files.** `put` keeps the value in the launcher's memory alone and serves it on a named pipe the launcher makes for it, `\\.\pipe\chopin-` and 32 random hex digits, whose path it answers; the host puts that path in the launch's environment. A later `put` of the same name replaces the value and keeps the path. The first `put` of a launch makes its session, ready to sign in, so the pipe can let that session's account alone read it; `start` then signs in that same session.
  - The pipe is made so its name is the launcher's from the first instance on, and never goes free while the launch has it: a `put` whose name another account took first is refused with `pipe-squatted`. Every instance's security is read back before it serves anything: owned by the launcher's account, open to it and to the launch's account (read only) and no one else. An instance is closed only while another of the pipe listens: when Windows refuses a replacement, the last instance stays open, used or not, and holds the name until one listens again, which the launcher tries every half second. A pipe left that way for 30 seconds ends its launch, whose reader may be waiting on it; its name stays the launcher's until the launch is forgotten. A launch's `forget` lets its session go only after a `put` still making that session has made it. A launch whose start failed, letting its account go, gets no credentials for the account its next start makes: that start, or a `put`, is refused with `ended`.
  - A reader gets the whole value current when it connects, if it runs in the launch's own Windows session, the one the session helper's attach answer says it signed the launch into, and nothing otherwise; before the launch starts, no reader gets anything. A launch that holds a credential isn't started (`not-watched`) when the helper's answer doesn't name that session. The launcher's log names a pipe's reader at most once a minute, with a count of the readers since.
  - `remove` keeps the name and serves an empty value from its answer on; the names go at `forget`, once the launch's processes are gone. A launch's `start`, `put`, `remove` and `forget` take turns, in the order they come, and each answers only once its pipes serve what it says: two first puts of one name make one pipe, and a forget closes a pipe a put was still making.
  - The launcher asks the session helper, as it starts, whether the helper ends a launch when its launcher exits, and attaches every launch so. Without that, `put` is refused with `not-tmpfs`, and a launch that holds a credential isn't started (`not-watched`) unless the helper's answer for that launch says it will be ended with the launcher. A credential's reader never outlives the launcher that holds its name.
- **`identity`** is refused with `bad-request`, as a Windows guest's identity is set before its launcher starts.

## Limits

The following limits bound what each side holds:

| Limit                                | Value                                                                       | Where                                                                |
| ------------------------------------ | --------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| Longest line either side reads       | 1 MiB (`MAX_LINE`); 64 KiB from the guest agent                             | A longer line ends the connection with a `protocol` error            |
| Output per `output` event            | 64 KiB (`MAX_CHUNK`)                                                        | Launcher                                                             |
| Output the launcher keeps per stream | 256 KiB (`TAIL_BYTES`)                                                      | Launcher; older bytes are reported with `skipped`                    |
| Credential file                      | 64 KiB (`MAX_FILE`)                                                         | Launcher                                                             |
| Request deadline                     | 10 seconds by default (`REQUEST_MS`); 60 seconds for `identity` and `input` | Host; a request past its deadline ends the connection with `timeout` |

The host doesn't buffer a launch's output: it hands each event's bytes to the handlers as they arrive.

## Errors

The host's calls reject with a `GuestChannelError` whose `code` is one of the following:

| `code`        | Meaning                                                                                         |
| ------------- | ----------------------------------------------------------------------------------------------- |
| `unreachable` | Nothing in the guest listens on the port yet, or the vsock socket can't be reached              |
| `timeout`     | The guest didn't answer within the deadline                                                     |
| `closed`      | The connection ended                                                                            |
| `protocol`    | The guest sent a line that breaks the protocol; the connection ended                            |
| `refused`     | The launcher or the guest agent refused the request; for the launcher, `refusal` holds its code |
| `version`     | The launcher speaks another protocol version                                                    |

## Where the code is

The protocol lives in the following files:

| File                                           | Responsibility                                                                                                     |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| `apps/connector/src/guest-protocol.ts`         | Messages, limits, and the checks both sides run on every line                                                      |
| `apps/connector/src/guest-launcher.ts`         | The launcher that runs inside the guest                                                                            |
| `apps/connector/src/guest-launcher-windows.ts` | The launcher's Windows side: an MXC session per launch                                                             |
| `apps/connector/src/guest-forwarder.ts`        | A Windows guest's loopback forwarder from the session helper's relay to the host's proxy                           |
| `apps/connector/src/guest-lanes.ts`            | A Windows guest launcher's lanes to the bridge that carries the host's connections                                 |
| `apps/connector/src/guest-channel.ts`          | The host's side: `openVsock`, `GuestLauncher`, and `GuestAgent`                                                    |
| `apps/connector/guest/linux/prepare-guest.sh`  | The guest image setup                                                                                              |
| `apps/connector/src/vm-launch.ts`              | `spawnInGuest`: a process in a guest as a sandbox launch, attached again from its offsets when a connection breaks |
| `apps/connector/src/guest-launcher.test.ts`    | Tests of both sides; run them with `bun test apps/connector/src/guest-launcher.test.ts`                            |
