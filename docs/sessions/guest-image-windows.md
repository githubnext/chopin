# Build a Windows guest image

This guide shows how to turn a Windows installation into the disk image that a Planner's virtual machine boots under Cloud Hypervisor. It is for operators building Windows images for pool machines that run each Planner in its own virtual machine, and for contributors modifying the scripts in `apps/connector/guest/windows/`. It doesn't cover how a pool machine starts, saves, or wakes those virtual machines.

You prepare a Windows machine with one PowerShell script, shut it down cleanly, and convert its disk with one shell script on a Linux machine with KVM. The result is a raw disk image named by its SHA-256 that boots under Cloud Hypervisor with its virtio drivers bound and its guest agent answering on COM1. It holds nothing that identifies the source machine: no cloud agent, no SSH host key, and no known password.

## What the image holds

A Planner's Windows guest requires **Windows 11 Enterprise 26H2, build 26300.9550 or later** — the release that creates the Windows isolation sessions `chopin` runs each launch in (see [Windows pool sessions (MXC)](windows.md)). Build `26300.9974` is tested; the conversion refuses builds earlier than `26300.9550`.

The steps in [Prepare the Windows machine](#prepare-the-windows-machine) configure the following items, and the conversion verifies each one:

| Piece                   | Setting                                                                                                                                  | Why                                                                                                                                               |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drivers                 | `virtio-win` guest tools; `viostor` set as a boot driver                                                                                 | Cloud Hypervisor exposes a virtio disk and virtio network adapter.                                                                                |
| Guest agent             | QEMU guest agent on COM1 (`qemu-ga.exe -m isa-serial -p COM1`) with VSS provider, restricted to host commands                            | Cloud Hypervisor has no named virtio-serial port, so the host talks over COM1.                                                                    |
| Vsock                   | `viosock` driver from the `virtio-win` ISO, restricted by device SDDL to `SYSTEM` and `ChopinGuestBridge`, plus `vsock-lock.ps1`         | Prevents launch accounts from reaching the host or squatting vsock ports (see [Vsock security and write cache](#vsock-security-and-write-cache)). |
| COM1                    | Emergency Management Services (EMS) off                                                                                                  | Prevents EMS from holding COM1.                                                                                                                   |
| Identity                | `C:\Program Files\Chopin Guest\identity.ps1`                                                                                             | Gives each new chain its own computer name and SSH keys at wake (see [Give each chain its own identity](#give-each-chain-its-own-identity)).      |
| SSH                     | OpenSSH server, key sign-in only, no host keys                                                                                           | Each guest generates its own host keys when `sshd` first starts.                                                                                  |
| Administrator           | Built-in account named by `prepare-guest.ps1 -GuestUser` (default `Administrator`), with an unrecorded random password                   | Planners sign in with SSH keys only.                                                                                                              |
| Page file               | `C:\pagefile.sys`, Windows-sized, encrypted (`EncryptPagingFile 1`)                                                                      | Saved with the disk; encrypted using an ephemeral per-boot key kept only in memory.                                                               |
| Memory on disk          | No hibernation file, crash dump, Windows Error Reporting dump, or PowerShell script block logging                                        | Prevents copies of memory or secret-bearing scripts from reaching the saved disk.                                                                 |
| Background churn        | No automatic updates/restarts, last-access times, scheduled Defender scans (real-time stays on), SysMain, or Search                      | Ensures a saved disk changes only when the session changes it.                                                                                    |
| Clock                   | Hardware clock set to UTC (`RealTimeIsUniversal 1`)                                                                                      | Matches Cloud Hypervisor's UTC clock.                                                                                                             |
| System disk write cache | Enabled and marked power-protected (no per-write host flushes)                                                                           | Safe only on ephemeral pool scratch disks (see [Vsock security and write cache](#vsock-security-and-write-cache)).                                |
| Activation              | Activated against Azure KMS (`20.118.99.224:1688`) during conversion                                                                     | Guests start activated for 180 days (renewed every 7 days over TCP 1688 to the IP address, since guests have no DNS).                             |
| Chopin's setup          | `Containers-HNS` and `Client-ProjFS` on, NTLM file-share sign-ins refused, `C:\ProgramData\agent-desktop` admin-only; no Chopin binaries | Reboot-requiring settings stay in the image; each cold boot installs the release's own Chopin binaries.                                           |
| Launch accounts         | `BUILTIN\Agent Users` denied write/create outside its own profiles                                                                       | Stops launches from leaving files behind for other launches (conversion checks `C:\ProgramData` directly).                                        |

### Vsock security and write cache

Two image settings carry important operational boundaries:

- **Vsock device lockdown:** The `virtio-win` installer doesn't install `viosock`, and by default `viosock` lets any account open vsock sockets. The image locks the device to `SYSTEM` (full access) and `ChopinGuestBridge` (read/write only, able to open sockets without altering permissions) using the device's security descriptor `D:P(A;;GA;;;SY)(A;;GWGR;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932)`. `C:\Program Files\Chopin Guest\vsock-lock.ps1` applies this descriptor (`-Set`) and verifies it without modifying security by checking ownership (`SYSTEM` or `Administrators`) and probing with a throwaway launch account (which writes to Windows' account database on each run). The image doesn't run `vsock-lock.ps1` at boot; any vsock listener (such as `ChopinGuestBridge`) must run it as `SYSTEM` on each cold boot and refuse to listen unless it exits `0`.
- **Power-protected write cache:** Disabling per-write flushes relies on pool runners storing disk images on ephemeral VM scratch disks: writes are durable only after the host clones, uploads, and records a generation in Chopin. If the pool VM fails, writes after the last recorded save are lost regardless of flushes. Don't use this image where the local disk file itself is the durable copy.

## Before you begin

Activating Windows doesn't license it: each person using a Planner's Windows guest needs a Windows license covering that use. Check Microsoft's Product Terms for your deployment.

Gather these prerequisites before starting:

- **Source Windows VM:** A Windows 11 Enterprise 26H2 machine booting from an NVMe disk with UEFI. On Azure, create one from `MicrosoftWindowsDesktop:windows-11:win11-26h2-ent:latest` with `az vm create --disk-controller-type NVMe --security-type Standard --license-type Windows_Client`.
- **Guest scripts:** All files in `apps/connector/guest/windows/` from the same commit.
- **`virtio-win` installer and ISO:** Both `virtio-win-guest-tools.exe` and `virtio-win-VERSION.iso` (the ISO holds `viosock`) plus their SHA-256 digests. Download them with `curl` and self-host them — `Invoke-WebRequest` might receive an HTML page, and preparation refuses any hash mismatch. Tested with `virtio-win` 0.1.302:
  - Installer SHA-256: `d8ae9ea1e943384ac195e012cd36f82c3161620e5fc9529be4e42e6f420e222d`
  - ISO SHA-256: `303f7ae40dad495d6ae474fdc571df58958a4dbc5c37a522d80f9a203867949d`
- **Conversion Linux VM on Azure:** Hardware virtualization (`/dev/kvm`, such as `Standard_D8ads_v6`), root access, about 150 GB free on XFS (`reflink=1`) or btrfs, QEMU and OVMF (`qemu-system-x86`, `ovmf`), Cloud Hypervisor (`cloud-hypervisor-static` v55.0 tested) with `CLOUDHV.fd`, Python 3, `diffutils`, `util-linux`, `iptables` (plus `ip6tables` if IPv6 is enabled), and outbound TCP port 1688 to `20.118.99.224` and `40.83.235.53` (Azure KMS answers Azure VMs only).
- **Azure disk download tools:** Azure CLI (`az`) signed in to the subscription and AzCopy (`azcopy`) on the Linux VM.

## Prepare the Windows machine

1. Create the non-administrator local account `chopin` will run as inside the guest, then run `chopin windows setup` from an elevated shell using the release your guests run:

   ```powershell
   chopin.exe windows setup --for USER
   ```

   Replace `USER` with that account name. If it exits `3010`, restart Windows and rerun until it exits `0`.

2. From an elevated PowerShell, remove Chopin's binaries (each guest cold boot installs them fresh) while keeping folders such as `C:\ProgramData\agent-desktop`:

   ```powershell
   Stop-Service ChopinSessionHelper
   sc.exe delete ChopinSessionHelper
   Remove-Item 'C:\Program Files\Chopin\*.exe'
   ```

3. Copy `prepare-guest.ps1`, `identity.ps1`, `vsock-lock.ps1`, `virtio-win-guest-tools.exe`, and `virtio-win-VERSION.iso` into one folder on the Windows VM, such as `C:\setup`.

4. From an elevated PowerShell, run `prepare-guest.ps1`:

   ```powershell
   C:\setup\prepare-guest.ps1 `
     -VirtioWinGuestTools C:\setup\virtio-win-guest-tools.exe `
     -VirtioWinSha256 SHA256 `
     -VirtioWinIso C:\setup\virtio-win-VERSION.iso `
     -VirtioWinIsoSha256 ISO_SHA256
   ```

   Replace `SHA256` with the installer SHA-256, `VERSION` with the `virtio-win` release, and `ISO_SHA256` with the ISO SHA-256. The script finishes in about a minute with `Prepared.` and exit code `0`. Optional parameters:

   - `-GuestUser NAME`: Account Planners sign in as instead of `Administrator`.
   - `-DockerArchive PATH -DockerSha256 SHA256`: Windows Docker release (`docker-VERSION.zip` from `download.docker.com/win/static/stable/x86_64/`) and its SHA-256 to enable Windows containers and install the `docker` service.

5. Deny `BUILTIN\Agent Users` (`S-1-5-32-586`) write, create, change-permissions, and take-ownership rights (inherited) on every location outside its own profile that a member can write to. To audit `C:`, sign in as a temporary local account in that group alone, test writable paths, and delete the account. Complete this step thoroughly: conversion tests only `C:\ProgramData` itself, so writable folders elsewhere pass conversion unchecked.

6. Shut Windows down cleanly before copying its disk (a running copy drops the guest agent's service registration):

   ```powershell
   Stop-Computer
   ```

## Take the disk

Copy the VM's full disk to the Linux machine as a raw disk or fixed VHD. On Azure, deallocate the VM, snapshot its OS disk (snapshots download at ~500 MB/s, avoiding managed-disk export throttling), download with AzCopy, and clean up the snapshot:

```bash
az vm deallocate --resource-group RESOURCE_GROUP --name VM_NAME
DISK_ID=$(az vm show --resource-group RESOURCE_GROUP --name VM_NAME \
  --query storageProfile.osDisk.managedDisk.id --output tsv)
az snapshot create --resource-group RESOURCE_GROUP --name VM_NAME-image \
  --source "$DISK_ID" --incremental false
az snapshot grant-access --resource-group RESOURCE_GROUP \
  --name VM_NAME-image --duration-in-seconds 3600 --access-level Read \
  --query accessSAS --output tsv > sas.txt
azcopy copy "$(cat sas.txt)" windows.vhd
rm sas.txt
az snapshot revoke-access --resource-group RESOURCE_GROUP --name VM_NAME-image
az snapshot delete --resource-group RESOURCE_GROUP --name VM_NAME-image
```

Replace `RESOURCE_GROUP` and `VM_NAME` with the VM's resource group and name. The final three commands revoke the SAS token and delete the snapshot after the copy finishes.

## Convert the disk

Keep `qga.py` and `network-fence.sh` beside `convert-guest.sh` on the Linux VM, then run conversion as root:

```bash
sudo ./convert-guest.sh --source windows.vhd \
  --output windows-guest.img --firmware CLOUDHV.fd
```

Optional sizing and firmware flags: `convert-guest.sh --cpus N --memory SIZE` (defaults `4` and `8G`) and `convert-guest.sh --ovmf-code FILE --ovmf-vars FILE` (if OVMF files aren't under `/usr/share/OVMF`). On `Standard_D8ads_v6`, converting a 127 GiB disk takes 8–11 minutes and yields a 16–20 GB sparse image.

Conversion runs QEMU and Cloud Hypervisor as a capability-free `chopin-guest-vmm` system user belonging only to the non-root group owning `/dev/kvm`, serialized by `/run/chopin-convert-guest.lock`. It executes four phases:

1. **QEMU boot:** Attaches virtio disk and network devices alongside NVMe so Windows binds `viostor` and `NetKVM`. The prepared task makes `viostor` a boot driver, clears cached serial ports, removes the cloud VM agent and provisioning artifacts, randomizes the administrator password, and shuts down. Any failed step aborts the next boot with no output image.
2. **Cloud Hypervisor boot and checks:** Installs Cloud Hypervisor's devices once, locks `viosock` with `vsock-lock.ps1 -Set` (restarting the device), and verifies through the guest agent that VSS freeze/thaw matches volumes (including `C:` alone with a read-only tools disk attached), TRIM runs, disallowed commands are refused, and all settings in [What the image holds](#what-the-image-holds) pass (`C:\ProgramData` write refusal and `viosock` refusal for launch accounts).
3. **KMS activation and teardown:** Briefly enables outbound TCP 1688 to Azure KMS only, verifies activation (with KMS host `20.118.99.224:1688`) and DHCP restoration, removes the network path while asserting firewall rules, addresses, and forwarding returned to baseline (aborting if not), deletes temporary SSH host keys, and shuts down.
4. **Sparsify and cold-boot verification:** Rewrites the image sequentially with aligned 1 MiB zero holes (so reflink copies take milliseconds), then cold-boots a copy with no network to verify activation and `viosock` lockdown before emitting the final image.

## Confirm that the image is ready

1. Verify exit code `0` and a final line starting with `convert-guest: wrote windows-guest.img`.
2. Check the SHA-256 digest in the image directory:

   ```bash
   sha256sum --check windows-guest.img.sha256
   ```

   Expected output: `windows-guest.img: OK`.
3. Inspect `windows-guest.img.json` for the reported Windows version, disk size, allocated bytes, SHA-256, and `"launchAccounts": "refused"` (confirming `C:\ProgramData` blocked a launch account).

Exit code `2` leaves `windows-guest.img.partial` and names every failed step or setting; exit code `1` refuses startup with the fix. On any exit code, if conversion can't confirm removal of its temporary `cg` network device or KMS firewall rules, it leaves the rules active and prints the cleanup commands.

## Boot the image

Always boot a reflink copy, never the read-only base image:

```bash
cp --reflink=always windows-guest.img planner.img
sudo mkdir -p /run/planner
sudo cloud-hypervisor \
  --firmware CLOUDHV.fd \
  --disk path=planner.img,image_type=raw,direct=off,pci_device_id=1,serial=chopin-system \
  --cpus boot=8,kvm_hyperv=on --memory size=16G \
  --net tap=TAP_NAME,pci_device_id=2 \
  --rng src=/dev/urandom,pci_device_id=3 \
  --vsock cid=3,socket=/run/planner/vsock.sock,pci_device_id=5 \
  --serial socket=/run/planner/agent.sock --console off
```

Replace `TAP_NAME` with the guest network's tap device (created automatically if absent). Preserve these Cloud Hypervisor options:

- `kvm_hyperv=on`: Required Hyper-V enlightenments for Windows boot.
- `pci_device_id`: Keep disk (`1`), network (`2`), RNG (`3`), and vsock (`5`) in the exact PCI slots conversion used; moving vsock creates a fresh unlocked device open to all accounts. Place extra devices (such as the read-only FAT32 `CHOPINTOOLS` tools disk) in slot `4` or `6+`.
- `serial=chopin-system`: Keeps Windows hardware activation consistent across copies; without it, Cloud Hypervisor derives a serial from the filename and Windows boots unactivated until reaching Azure KMS.
- `direct=off`: Prevents XFS reflink files from exposing 4 KiB sectors that break firmware reads of the 512-byte partition table.
- `cloud-hypervisor --serial socket=PATH`: Exposes the QEMU guest agent.
- `cloud-hypervisor --vsock cid=3,socket=PATH,pci_device_id=5`: Reaches the guest launcher on vsock port `1002` (see [Guest protocol](guest-protocol.md)) after `ChopinGuestBridge` starts inside the guest.

To query the guest agent, use `qga.py` from the same folder (it resynchronizes with `0xFF` and `guest-sync-delimited` on every connection):

```bash
sudo python3 qga.py /run/planner/agent.sock wait 300
sudo python3 qga.py /run/planner/agent.sock call guest-get-osinfo
```

Follow two rules when calling the guest agent:

- Keep each request under 2 KiB (`qga.py` enforces this; Windows serial can drop ~4 KiB requests silently).
- Never pass secrets in `guest-exec` arguments (the agent logs command lines to the Windows Application event log on the saved disk); pass secrets on `input-data` stdin instead.

## Give each chain its own identity

At every wake, after the guest agent responds and before enabling guest networking, run `identity.ps1` through `guest-exec`:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File "C:\Program Files\Chopin Guest\identity.ps1" `
  -Chain CHAIN -Hostname NAME -Address ADDRESS
```

Replace `CHAIN` (1–64 chars of letters, digits, `-`, `_`), `NAME` (lowercase DNS label ≤15 chars), and optional `ADDRESS` (the guest's `/30` `.2` IPv4 address such as `172.29.0.2`; gateway `.1`, DHCP off). Add `-ColdBoot` when Windows just booted. The script outputs one JSON line with the SSH host key fingerprints and pinned Ed25519 public key:

```text
{"changed":true,"restarting":false,"sshHostKeys":["ecdsa-sha2-nistp256 SHA256:FINGERPRINT","ssh-ed25519 SHA256:FINGERPRINT","ssh-rsa SHA256:FINGERPRINT"],"sshHostKey":"ssh-ed25519 PUBLIC_KEY","address":"ADDRESS"}
```

Identity transitions work as follows:

- **Same chain:** Keeps identity and prints `"changed":false`; updates only the IP address when restored into a different slot.
- **New chain, cold boot (`-ColdBoot`):** Used on first boot and document forks. Generates new SSH host keys, `MachineGuid`, Windows Update client ID, and hostname `NAME`, then restarts within 5 seconds before networking opens. While `"restarting":true`, wait for the agent and rerun with the same arguments until `"changed":false,"restarting":false`.
- **New chain, memory restore:** Used only from a never-restored sleep checkpoint. Applies the new identity without rebooting so running processes survive (DNS hostname updates immediately; computer name updates on next boot).

The script clears the old chain record first and writes the new one last so interrupted wakes safely retry. Exit code `2` indicates invalid arguments (no changes made); exit code `1` indicates a failed step (retry). The Windows machine SID never changes, so never join a Planner guest to an Active Directory domain.

## Create the Windows guest tools disk

Build the guest's read-only tools disk from the `chopin` release's `chopin-guest-tools-windows-x64.zip` (matching the pool image's `chopin` version, verified against `checksums.txt` and build provenance):

1. Format a single-GPT-partition FAT32 disk labeled `CHOPINTOOLS`, attached read-only in PCI slot `4` with disk serial `chopin-tools`.
2. Unpack `chopin-guest-tools-windows-x64.zip` at the disk root (`chopin.exe`, `chopin-standby-purge.exe`, `guest\windows\chopin-guest-launcher.exe`, `guest\windows\chopin-guest-bridge.exe`, `guest\windows\guest-setup.ps1`, `node\`, and `manifest.json`).
3. Add MXC at the version `MXC_RELEASE` pins in `apps/connector/src/windows-mxc.ts` at the commit recorded in `manifest.json`'s `commit` field (verified by SHA-256 before unpacking) under `guest\windows\mxc\VERSION\`, and list those files in `manifest.json` in the same format.

`chopin-guest-launcher.exe` takes no arguments; passing any argument exits `2` with one stderr line without serving.

## Run guest setup at each boot

On every guest boot (including after an in-guest reboot) before running Planner work, execute `guest\windows\guest-setup.ps1` from the tools disk as `SYSTEM`:

```powershell
guest\windows\guest-setup.ps1 -Owner POOL_USER
```

Replace `POOL_USER` with the `poolUser` account recorded in the guest base manifest. Rerunning on an already-configured guest is safe. The script verifies installed files against `manifest.json`, runs `chopin.exe windows setup --for POOL_USER`, checks `vsock-lock.ps1`, installs `ChopinGuestBridge` (listening on vsock port `1002`), installs the launcher and MXC, signs `POOL_USER` in at the console using an LSA-secret password (required for MXC isolation sessions), starts the bridge and launcher, re-verifies `vsock-lock.ps1`, and exits `0` only if every check passes (else `1` with the reason on stderr).

## Known limits

- No display adapter (Cloud Hypervisor exposes none).
- No TPM (BitLocker and Windows Hello aren't supported).
- No nested virtualization inside the guest (WSL 2, Hyper-V, and Docker Desktop don't run; Windows containers use process isolation).
- Adding new virtual hardware installs drivers on that boot.
- All image copies share one KMS client machine ID (CMID), which KMS uses only for activation threshold counting; separate copies activate against Azure KMS in testing.

## What's next

- Compare Linux and Windows pool isolation in [Isolated agent sessions](README.md).
- Inspect host-to-guest messages in [Guest protocol for Planner virtual machines](guest-protocol.md).
- Purge standby file cache before memory snapshots with [standby-purge](../../apps/standby-purge/README.md).
