# Build a Windows guest image

This guide shows how to change a Windows installation into the disk image that the virtual machine of a Planner boots under Cloud Hypervisor. It is for operators who build Windows images for pool machines that run each Planner in its own virtual machine. It is also for contributors who change the scripts in `apps/connector/guest/windows/`. It does not cover how a pool machine starts, saves, or wakes those virtual machines.

You prepare a Windows machine with one PowerShell script, and stop it cleanly. Then you convert its disk with one shell script, on a Linux machine with KVM. The result is a raw disk image at the output path that you give to `convert-guest.sh`, with its SHA-256 recorded in sidecar files. It boots under Cloud Hypervisor with its virtio drivers bound, and its guest agent answers on COM1. The conversion removes or replaces these items of the source machine: the cloud agent, the SSH host keys, and the known password. The machine SID stays.

## What the image holds

The Windows guest of a Planner needs **Windows 11 Enterprise 26H2, build 26300.9550 or later**. This is the release that creates the Windows isolation sessions that `chopin` runs each launch in (see [Windows pool sessions (MXC)](windows.md)). Build `26300.9974` is tested. The conversion refuses builds earlier than `26300.9550`.

The steps in [Prepare the Windows machine](#prepare-the-windows-machine) configure the following items. The conversion verifies selected prepared settings among them:

| Piece                   | Setting                                                                                                                                               | Why                                                                                                                                                             |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drivers                 | `virtio-win` guest tools; `viostor` set as a boot driver                                                                                              | Cloud Hypervisor gives a virtio disk and a virtio network adapter.                                                                                              |
| Guest agent             | QEMU guest agent on COM1 (`qemu-ga.exe -m isa-serial -p COM1`) with the VSS provider, restricted to host commands                                     | Cloud Hypervisor has no named virtio-serial port, so the host talks over COM1.                                                                                  |
| Vsock                   | The `viosock` driver from the `virtio-win` ISO, restricted by device SDDL to `SYSTEM` and `ChopinGuestBridge`, plus `vsock-lock.ps1`                  | Prevents launch accounts from a connection to the host, or from the use of vsock ports (see [Vsock security and write cache](#vsock-security-and-write-cache)). |
| COM1                    | Emergency Management Services (EMS) off                                                                                                               | Prevents EMS from holding COM1.                                                                                                                                 |
| Identity                | `C:\Program Files\Chopin Guest\identity.ps1`                                                                                                          | Gives each new chain its own computer name and SSH keys at a wake (see [Give each chain its own identity](#give-each-chain-its-own-identity)).                  |
| SSH                     | OpenSSH server, key sign-in only, no host keys                                                                                                        | Each guest makes its own host keys when `sshd` first starts.                                                                                                    |
| Administrator           | The built-in account that `prepare-guest.ps1 -GuestUser` names (`Administrator` by default), with a random password that is not recorded              | Planners sign in with SSH keys only.                                                                                                                            |
| Page file               | `C:\pagefile.sys`, sized by Windows, encrypted (`EncryptPagingFile 1`)                                                                                | Saved with the disk. Encrypted with a temporary key for each boot, kept only in memory.                                                                         |
| Memory on disk          | No hibernation file, crash dump, Windows Error Reporting dump, or PowerShell script block logging                                                     | Prevents copies of memory, or scripts with secrets, from going to the saved disk.                                                                               |
| Background churn        | No automatic updates or restarts, last-access times, scheduled Defender scans (real-time stays on), SysMain, or Search                                | Makes sure that a saved disk changes only when the session changes it.                                                                                          |
| Clock                   | Hardware clock set to UTC (`RealTimeIsUniversal 1`)                                                                                                   | Matches the UTC clock of Cloud Hypervisor.                                                                                                                      |
| System disk write cache | Enabled, and marked power-protected (no host flushes for each write)                                                                                  | Safe only on ephemeral pool scratch disks (see [Vsock security and write cache](#vsock-security-and-write-cache)).                                              |
| Activation              | Activated against Azure KMS (`20.118.99.224:1688`) during the conversion                                                                              | Guests start activated for 180 days. They renew every 7 days over TCP 1688 to the IP address, because guests have no DNS.                                       |
| Setup of Chopin         | `Containers-HNS` and `Client-ProjFS` on, NTLM file-share sign-ins refused, `C:\ProgramData\agent-desktop` for administrators only; no Chopin binaries | Settings that need a reboot stay in the image. Each cold boot installs the own Chopin binaries of the release.                                                  |
| Launch accounts         | `BUILTIN\Agent Users` denied write and create outside its own profiles                                                                                | Stops launches from leaving files for other launches. The conversion checks `C:\ProgramData` directly.                                                          |

### Vsock security and write cache

Two image settings carry important operational limits:

- **Vsock device lockdown:** These rules apply:
  - The `virtio-win` installer does not install `viosock`. By default, `viosock` lets any account open vsock sockets.
  - The image locks the device to `SYSTEM` (full access) and `ChopinGuestBridge` (read and write only). `ChopinGuestBridge` can open sockets, but cannot change permissions. The security descriptor of the device is `D:P(A;;GA;;;SY)(A;;GWGR;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932)`.
  - `C:\Program Files\Chopin Guest\vsock-lock.ps1` applies this descriptor (`-Set`). Without `-Set`, it verifies the descriptor and changes no security. It checks the ownership (`SYSTEM` or `Administrators`), and probes with a temporary launch account. Each run writes to the account database of Windows.
  - The image does not run `vsock-lock.ps1` at boot. Each vsock listener (such as `ChopinGuestBridge`) must run it as `SYSTEM` at each cold boot, and must not listen unless it exits with `0`.
- **Power-protected write cache:** The disabled flushes depend on pool runners that store disk images on ephemeral VM scratch disks. These rules apply:
  - Writes are durable only after the host clones, uploads, and records a generation in Chopin.
  - If the pool VM fails, writes after the last recorded save are lost, whatever the flushes.
  - Do not use this image where the local disk file itself is the durable copy.

## Before you begin

An activation of Windows does not license it. Each person who uses the Windows guest of a Planner needs a Windows license that covers that use. Examine the Product Terms of Microsoft for your deployment.

Get these prerequisites before you start:

- **Source Windows VM:** A Windows 11 Enterprise 26H2 machine that boots from an NVMe disk with UEFI. On Azure, create one from `MicrosoftWindowsDesktop:windows-11:win11-26h2-ent:latest` with `az vm create --disk-controller-type NVMe --security-type Standard --license-type Windows_Client`.
- **Guest scripts:** All files in `apps/connector/guest/windows/`, from the same commit.
- **`virtio-win` installer and ISO:** Both `virtio-win-guest-tools.exe` and `virtio-win-VERSION.iso` (the ISO holds `viosock`), and their SHA-256 digests. Download them with `curl`, and host them yourself. `Invoke-WebRequest` can get an HTML page, and the preparation refuses each hash that does not match. Tested with `virtio-win` 0.1.302:
  - Installer SHA-256: `d8ae9ea1e943384ac195e012cd36f82c3161620e5fc9529be4e42e6f420e222d`
  - ISO SHA-256: `303f7ae40dad495d6ae474fdc571df58958a4dbc5c37a522d80f9a203867949d`
- **Conversion Linux VM on Azure:** It needs these items:
  - Hardware virtualization (`/dev/kvm`, such as `Standard_D8ads_v6`), root access, and about 150 GB free on XFS (`reflink=1`) or btrfs.
  - QEMU and OVMF (`qemu-system-x86`, `ovmf`), and Cloud Hypervisor (`cloud-hypervisor-static` v55.0 tested) with `CLOUDHV.fd`.
  - Python 3, `diffutils`, `util-linux`, and `iptables` (and `ip6tables` if IPv6 is enabled).
  - Outbound TCP port 1688 to `20.118.99.224` and `40.83.235.53`. Azure KMS answers only Azure VMs.
- **Azure disk download tools:** The Azure CLI (`az`), signed in to the subscription, and AzCopy (`azcopy`) on the Linux VM.

## Prepare the Windows machine

1. Create the local account that is not an administrator, which `chopin` runs as in the guest.

2. From an elevated shell, run `chopin windows setup`, with the release that your guests run:

   ```powershell
   chopin.exe windows setup --for USER
   ```

   Replace `USER` with the name of that account. If it exits with `3010`, restart Windows, and run it again until it exits with `0`.

3. From an elevated PowerShell, remove the binaries of Chopin. Each cold boot of the guest installs them again. Keep folders such as `C:\ProgramData\agent-desktop`:

   ```powershell
   Stop-Service ChopinSessionHelper
   sc.exe delete ChopinSessionHelper
   Remove-Item 'C:\Program Files\Chopin\*.exe'
   ```

4. Copy `prepare-guest.ps1`, `identity.ps1`, `vsock-lock.ps1`, `virtio-win-guest-tools.exe`, and `virtio-win-VERSION.iso` into one folder on the Windows VM, such as `C:\setup`.

5. From an elevated PowerShell, run `prepare-guest.ps1`:

   ```powershell
   C:\setup\prepare-guest.ps1 `
     -VirtioWinGuestTools C:\setup\virtio-win-guest-tools.exe `
     -VirtioWinSha256 SHA256 `
     -VirtioWinIso C:\setup\virtio-win-VERSION.iso `
     -VirtioWinIsoSha256 ISO_SHA256
   ```

   Replace `SHA256` with the SHA-256 of the installer, `VERSION` with the `virtio-win` release, and `ISO_SHA256` with the SHA-256 of the ISO. The script finishes in about a minute, with `Prepared.` and exit code `0`. These parameters are optional:

   - `-GuestUser NAME`: The account that Planners sign in as, instead of `Administrator`.
   - `-DockerArchive PATH -DockerSha256 SHA256`: A Windows Docker release (`docker-VERSION.zip` from `download.docker.com/win/static/stable/x86_64/`) and its SHA-256. These enable Windows containers, and install the `docker` service.

6. Find each location outside its own profile that a member of `BUILTIN\Agent Users` (`S-1-5-32-586`) can write to. Deny these inherited rights to that group there: write, create, change permissions, and take ownership. To audit `C:`, sign in as a temporary local account that is only in that group. Test the writable paths, and delete the account.

   Do this step completely. The conversion tests only `C:\ProgramData` itself, so writable folders in other locations pass the conversion without a check.

7. Stop Windows cleanly before you copy its disk. A running copy drops the service registration of the guest agent.

   ```powershell
   Stop-Computer
   ```

## Take the disk

Copy the full disk of the VM to the Linux machine, as a raw disk or a fixed VHD. On Azure, do these steps with the commands that follow:

1. Deallocate the VM.
2. Make a snapshot of its OS disk. Snapshots download at about 500 MB/s, and avoid the export throttle of managed disks.
3. Download the snapshot with AzCopy.
4. Clean up the snapshot.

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

Replace `RESOURCE_GROUP` and `VM_NAME` with the resource group and the name of the VM. The final three commands revoke the SAS token, and delete the snapshot after the copy finishes.

## Convert the disk

Keep `qga.py` and `network-fence.sh` next to `convert-guest.sh` on the Linux VM. Then run the conversion as root:

```bash
sudo ./convert-guest.sh --source windows.vhd \
  --output windows-guest.img --firmware CLOUDHV.fd
```

These optional sizing and firmware flags are available:

- `convert-guest.sh --cpus N --memory SIZE` (defaults `4` and `8G`).
- `convert-guest.sh --ovmf-code FILE --ovmf-vars FILE`, if the OVMF files are not under `/usr/share/OVMF`.

On `Standard_D8ads_v6`, the conversion of a 127 GiB disk takes 8–11 minutes, and gives a sparse image of 16–20 GB.

The conversion runs QEMU and Cloud Hypervisor as the `chopin-guest-vmm` system user, which has no capabilities. This user belongs only to the group that owns `/dev/kvm`, which is not root. `/run/chopin-convert-guest.lock` serializes the conversions. The conversion runs four phases:

1. **QEMU boot:** It attaches virtio disk and network devices next to NVMe, so that Windows binds `viostor` and `NetKVM`. These steps occur:
   - The prepared task makes `viostor` a boot driver, clears cached serial ports, and removes the cloud VM agent and the provisioning artifacts.
   - It sets a random administrator password, and stops the machine.
   - A failed step records the failure. The conversion finds it, and writes no output image.
2. **Cloud Hypervisor boot and checks:** It installs the devices of Cloud Hypervisor one time. It locks `viosock` with `vsock-lock.ps1 -Set`, which restarts the device. Then it verifies these items through the guest agent:
   - VSS freeze and thaw match the volumes. It tests a freeze of all volumes, and a freeze of `C:` alone, without a tools disk attached. At runtime, the freeze of `C:` alone is used with the read-only tools disk attached.
   - TRIM runs, and commands that are not allowed are refused.
   - Selected settings in [What the image holds](#what-the-image-holds) pass, including the refusal of writes to `C:\ProgramData`, and the refusal of `viosock` for launch accounts.
3. **KMS activation and teardown:** These steps occur:
   - It enables outbound TCP 1688 to Azure KMS only, for a short time.
   - It verifies the activation (with the KMS host `20.118.99.224:1688`) and the restoration of DHCP.
   - It closes the KMS grant: it removes the allow rules and the address, and restores forwarding. The TAP device and the deny rules stay for the isolated verification boot. The cleanup removes them after that boot.
   - It deletes the temporary SSH host keys, and stops the machine.
4. **Sparsify and cold-boot verification:** It writes the image again in sequence, with aligned 1 MiB zero holes, so that reflink copies take milliseconds. Then it does a cold boot of a copy with no network, to verify the activation and the `viosock` lockdown. After that, it writes the final image.

## Confirm that the image is ready

1. Make sure that the exit code is `0`, and that the final line starts with `convert-guest: wrote windows-guest.img`.
2. Check the SHA-256 digest in the image directory:

   ```bash
   sha256sum --check windows-guest.img.sha256
   ```

   The expected output is `windows-guest.img: OK`.
3. Examine `windows-guest.img.json` for the reported Windows version, the disk size, the allocated bytes, the SHA-256, and `"launchAccounts": "refused"`. The last value confirms that `C:\ProgramData` blocked a launch account.

These rules apply to failures:

- Exit code `2` leaves `windows-guest.img.partial`, and names each failed step or setting.
- Exit code `1` refuses the startup, and gives the correction.
- At any exit code, the conversion can fail to confirm the removal of its temporary `cg` network device or KMS firewall rules. Then it leaves the rules active, and prints the cleanup commands.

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

Replace `TAP_NAME` with the tap device of the guest network. Cloud Hypervisor creates it automatically if it is absent. Keep these Cloud Hypervisor options:

- `kvm_hyperv=on`: The Hyper-V enlightenments that Windows needs to boot.
- `pci_device_id`: Keep the disk (`1`), the network (`2`), the RNG (`3`), and vsock (`5`) in the exact PCI slots that the conversion used. If vsock moves, Windows creates a new unlocked device that is open to all accounts. Put extra devices, such as the read-only FAT32 `CHOPINTOOLS` tools disk, in slot `4` or `6+`.
- `serial=chopin-system`: Keeps the hardware activation of Windows consistent across copies. Without it, Cloud Hypervisor derives a serial from the file name, and Windows boots without activation until it gets to Azure KMS.
- `direct=off`: Prevents XFS reflink files from showing 4 KiB sectors, which break the firmware reads of the 512-byte partition table.
- `cloud-hypervisor --serial socket=PATH`: Gives access to the QEMU guest agent.
- `cloud-hypervisor --vsock cid=3,socket=PATH,pci_device_id=5`: Gets to the guest launcher on vsock port `1002` (see [Guest protocol](guest-protocol.md)), after `ChopinGuestBridge` starts in the guest.

To query the guest agent, use `qga.py` from the same folder. It synchronizes again with `0xFF` and `guest-sync-delimited` on each connection:

```bash
sudo python3 qga.py /run/planner/agent.sock wait 300
sudo python3 qga.py /run/planner/agent.sock call guest-get-osinfo
```

Obey two rules when you call the guest agent:

- Keep each request at 2 KiB or less. `qga.py` accepts requests up to and including 2 KiB. Windows serial can drop requests of about 4 KiB silently.
- Never give secrets in `guest-exec` arguments. The agent logs command lines to the Windows Application event log, on the saved disk. Give secrets on `input-data` stdin instead.

## Give each chain its own identity

At each wake, after the guest agent responds and before the guest network is enabled, run `identity.ps1` through `guest-exec`:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass `
  -File "C:\Program Files\Chopin Guest\identity.ps1" `
  -Chain CHAIN -Hostname NAME -Address ADDRESS
```

Replace the following:

- `CHAIN`: 1–64 characters of letters, digits, `-`, and `_`.
- `NAME`: a lowercase DNS label of 15 characters at most.
- `ADDRESS`: optional. The `/30` `.2` IPv4 address of the guest, for example `172.29.0.2`. The gateway is `.1`, and DHCP is off.

Add `-ColdBoot` on the first run after Windows booted. The script writes one JSON line, with the fingerprints of the SSH host keys and the pinned Ed25519 public key:

```text
{"changed":true,"restarting":false,"sshHostKeys":["ecdsa-sha2-nistp256 SHA256:FINGERPRINT","ssh-ed25519 SHA256:FINGERPRINT","ssh-rsa SHA256:FINGERPRINT"],"sshHostKey":"ssh-ed25519 PUBLIC_KEY","address":"ADDRESS"}
```

Identity transitions work as follows:

- **Same chain:** It keeps the identity, and prints `"changed":false`. `-Address` can still correct the IPv4 address, the route, and DHCP of the adapter, for example when the guest is restored into a different slot.
- **New chain, cold boot (`-ColdBoot`):** For the first boot and for document forks. These steps occur:
  1. It makes new SSH host keys, a new `MachineGuid`, and the host name `NAME`. It clears the Windows Update client ID values.
  2. It restarts within 5 seconds, before the network opens.
  3. While `"restarting":true`, wait for the agent. Run the script again with the same arguments until it prints `"changed":false,"restarting":false`.
- **New chain, memory restore:** Only from a sleep checkpoint that was never restored. It applies the new identity without a reboot, so that running processes continue. The DNS host name updates immediately. The computer name updates at the next boot.

These rules apply to the script:

- It clears the old chain record first, and writes the new one last. As a result, wakes that are interrupted can try again safely.
- Exit code `2` shows arguments that are not valid. It made no changes.
- Exit code `1` shows a failed step. Try again.
- The SID of the Windows machine never changes. As a result, never join the guest of a Planner to an Active Directory domain.

## Create the Windows guest tools disk

Build the read-only tools disk of the guest from the `chopin-guest-tools-windows-x64.zip` of the `chopin` release. It must match the `chopin` version of the pool image, verified against `checksums.txt` and the build provenance. Do these steps:

1. Format a FAT32 disk with one GPT partition, labeled `CHOPINTOOLS`. Attach it read-only in PCI slot `4`, with the disk serial `chopin-tools`.
2. Unpack `chopin-guest-tools-windows-x64.zip` at the root of the disk (`chopin.exe`, `chopin-standby-purge.exe`, `guest\windows\chopin-guest-launcher.exe`, `guest\windows\chopin-guest-bridge.exe`, `guest\windows\guest-setup.ps1`, `node\`, and `manifest.json`).
3. Add MXC under `guest\windows\mxc\VERSION\`. Use the version that `MXC_RELEASE` pins in `apps/connector/src/windows-mxc.ts`, at the commit that the `commit` field of `manifest.json` records. Verify it by SHA-256 before you unpack it. List those files in `manifest.json`, in the same format.

`chopin-guest-launcher.exe` accepts no arguments. Any argument makes it exit with `2`, with one stderr line, and it does not serve.

## Run guest setup at each boot

At each guest boot (also after a reboot in the guest), before Planner work runs, run `guest\windows\guest-setup.ps1` from the tools disk as `SYSTEM`:

```powershell
guest\windows\guest-setup.ps1 -Owner POOL_USER
```

Replace `POOL_USER` with the `poolUser` account recorded in the guest base manifest. You can run it again safely on a guest that is already configured. The script does these steps:

1. It verifies the installed files against `manifest.json`.
2. It runs `chopin.exe windows setup --for POOL_USER`, and checks `vsock-lock.ps1`.
3. It installs `ChopinGuestBridge` (which listens on vsock port `1002`), the launcher, and MXC.
4. It signs in `POOL_USER` at the console, with a password stored as an LSA secret. MXC isolation sessions need this.
5. It starts the bridge and the launcher, and verifies `vsock-lock.ps1` again.

It exits with `0` only if each check passes. If not, it exits with `1`, with the reason on stderr.

## Known limits

- There is no display adapter. Cloud Hypervisor gives none.
- There is no TPM. BitLocker and Windows Hello are not supported.
- There is no nested virtualization in the guest. WSL 2, Hyper-V, and Docker Desktop do not run. Windows containers use process isolation.
- New virtual hardware installs drivers on that boot.
- All image copies share one KMS client machine ID (CMID). KMS uses it only to count against the activation threshold. In tests, separate copies activate against Azure KMS.

<a id="whats-next"></a>

## Next steps

- To compare Linux and Windows pool isolation, see [Isolated agent sessions](README.md).
- To examine the messages from the host to the guest, see [Guest protocol for Planner virtual machines](guest-protocol.md).
- To remove the standby file cache before memory snapshots, use [standby-purge](../../apps/standby-purge/README.md).
