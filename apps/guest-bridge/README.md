# Chopin guest bridge

This reference documents `chopin-guest-bridge`, a small Rust Windows service in `apps/guest-bridge`. It is for contributors who work on the host's side of a Planner's Windows virtual machine or on its guest image, and for reviewers of what runs in those guests. For how the guest image is made, see [Build a Windows guest image](../../docs/sessions/guest-image-windows.md); for the messages that cross the bridge, see [Guest protocol](../../docs/sessions/guest-protocol.md).

The host reaches a Linux guest's launcher on vsock port 1002. A Windows guest's launcher runs as the account `chopin` runs as in the guest, which may not use vsock: the guest image shuts the vsock device to all but SYSTEM and this service. The bridge listens on port 1002 and relays each connection from the host to the launcher, over a named pipe only the launcher may use. It reads nothing of what it relays and logs no byte of it.

## What it does

- **Runs as its own service SID.** The service `ChopinGuestBridge` runs as LocalService with an unrestricted service SID, `NT SERVICE\ChopinGuestBridge` (`S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932`), the one account besides SYSTEM the guest image opens the VirtIO socket device to, and only for reading and writing: it can make vsock sockets but can't change who may use the device.
- **Refuses an open device.** At start it reads the device's owner and DACL through a handle to it, and refuses to start unless the device is owned by SYSTEM or the administrators (an owner can always rewrite the DACL) and its protected DACL allows exactly SYSTEM full access and its service SID read and write, as the guest image's `vsock-lock.ps1` also checks. It logs what it found.
- **Accepts only the host.** It listens on vsock port 1002 and closes every connection from another address than the host's (CID 2).
- **Makes the launcher's pipe, and keeps it.** Before it reports itself started, it makes all 4 instances of `\\.\pipe\chopin-guest-launcher`, the first with `FILE_FLAG_FIRST_PIPE_INSTANCE`, so it never serves on a pipe someone else made; and it keeps every instance until it stops, disconnecting each after its client and waiting again on the same one, so the name is never free while it runs, for another account to take; with remote clients rejected; and owned by its service SID, with a DACL that gives that SID full control and SYSTEM and the launcher's account read and write only, without the right to make an instance. A launcher checks, before it sends anything, that the service manager runs `ChopinGuestBridge` as LocalService from its installed program, that the pipe's server is that service's process, and that the pipe's owner is its service SID.
- **Checks each lane before using it.** The launcher keeps idle connections to the pipe, lanes. A lane's first bytes must be the line `chopin-lane 1`, within 5 seconds. The bridge then reads the client's identity at identification level, which the launcher connects with, and requires:
  - the client's user to be the launcher's account;
  - its session to match the launcher's sign-in (session 0 for `S4U`, another for `Interactive`);
  - its program, as the system's process table names it, to be the installed launcher.
    Any other client's lane is closed.
- **Pairs one host connection with one lane.** Each host connection takes one idle, checked lane within 5 seconds, never after, or is closed and the host connects again; host connections wait their turn while one waits for a lane. The two are relayed byte for byte until either ends; then both end, and the lane is never used again. A lane that ends or sends anything while idle is dropped. Its offer is taken back first, so a host connection that reaches it after that goes to the next idle lane, and never wakes the launcher that connects to that lane next.
- **Ends both directions together.** A pair's end, from either side or the service's stop, wakes every wait of both directions, the ones begun after it too. The host's connection is non-blocking: it is read first and waited on only when it has nothing, for at most 100 ms at a time, so neither a host that closes nor the service's stop leaves a lane waiting to read. A host that doesn't read holds up only its own pair: viosock answers a send the host has no room for with `STATUS_BUFFER_TOO_SMALL` rather than `WSAEWOULDBLOCK`, and its `select` reports the socket writable all the while, so the bridge tries such a send again after a short wait, up to 100 ms, that the pair's end cuts short. A write to the launcher's pipe that stays pending for 60 seconds, or a send to the host that takes no byte for 60 seconds, ends the pair, as does the launcher's end of the pipe going while the host isn't reading: the side that should read has stopped, and may have gone behind the bytes the bridge still holds for it. A pair whose host isn't reading takes up to 8 seconds to close, and a stop waits for that: viosock's close waits that long for the host to take what it still holds, then ends the connection as if cleanly, without those bytes. The launcher's protocol counts every byte by its offset, so a host that connects again asks for what it missed.
- **Never runs without its instances.** Each lane's instance of the pipe and the events it waits on are made before the bridge reports itself started, and kept until it stops: nothing a lane needs is made while it serves, so no lane can end while the service reports running.
- **No exception set on viosock.** `select` on a viosock socket with an exception set makes the guest's Windows stop (a bugcheck in the driver, with virtio-win 0.1.302), so the bridge's one wait asks for reads or writes alone, and uses no `WSAPoll` and no crate that polls sockets. viosock's `select` also doesn't always say a socket the host has closed is readable, which is why each socket is read before it is waited on.

## Settings

The guest's setup writes these values to `HKLM\SYSTEM\CurrentControlSet\Services\ChopinGuestBridge\Parameters`, which only administrators may change:

| Value      | Type     | Meaning                                                                                   |
| ---------- | -------- | ----------------------------------------------------------------------------------------- |
| `Owner`    | `REG_SZ` | The SID of the launcher's account, a local account                                        |
| `Launcher` | `REG_SZ` | The launcher's program, such as `C:\Program Files\Chopin\guest\chopin-guest-launcher.exe` |
| `Logon`    | `REG_SZ` | How the launcher's account signs in: `S4U` or `Interactive`                               |

The bridge logs to `C:\ProgramData\chopin-guest\bridge\bridge.log`, kept under 1 MiB: which connections and lanes it refused and why, and when it served. A refused lane is logged the first time, then at most once a minute with how many more were refused, so a client that keeps trying can't fill the log. Grant its service SID modify on that folder.

## Exit and failure

Started any other way than by the service manager, it prints why on standard error and exits 1. Given arguments, it exits 2. As a service, a refusal at start (the device open, a setting missing, the pipe's name taken) stops it with exit code 1 and a line in its log; the service manager's recovery starts it again.

## Build and test it

From `apps/guest-bridge`, on Windows with the Rust toolchain that `rust-version` in `Cargo.toml` names:

```powershell
cargo fmt --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
cargo build --locked --release
```

The tests cover the device's owner and DACL, the launcher's program by its device path, the lane's first line, how a lane's offer is handed a host connection or taken back, and how long a host connection may wait for a lane, so they also run on Linux and macOS. The service itself runs on Windows only.
