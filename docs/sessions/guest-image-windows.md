# Build a Windows guest image

This guide shows how to turn a Windows installation into the disk image that a Planner's virtual machine boots under Cloud Hypervisor. It is for operators who build Windows images for pool machines that run each Planner in its own virtual machine, and for contributors who change the scripts in `apps/connector/guest/windows/`. It doesn't cover how a pool machine starts, saves, or wakes those virtual machines.

You prepare a Windows machine with one PowerShell script, shut it down, and convert its disk with one shell script on a Linux machine with KVM. The result is a raw disk image, named by its SHA-256, that boots under Cloud Hypervisor with its virtio drivers bound and its guest agent answering on COM1. It holds nothing that identifies the machine it came from: no cloud agent, no SSH host key, and no password anyone knows.

## What the image holds

The steps in [Prepare the Windows machine](#prepare-the-windows-machine) set up the following in Windows, and the conversion checks each one:

| Piece                     | Setting                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | Why                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Drivers                   | virtio-win guest tools; viostor is a boot driver                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 | Cloud Hypervisor gives the guest a virtio disk and a virtio network adapter                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Guest agent               | QEMU guest agent on COM1 (`qemu-ga.exe -m isa-serial -p COM1`), with its Volume Shadow Copy Service (VSS) provider, answering only the commands the host uses                                                                                                                                                                                                                                                                                                                                                                                    | Cloud Hypervisor has no named virtio-serial port, so the host reaches the agent through the guest's serial port                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| Vsock                     | the VirtIO socket driver (viosock) from the virtio-win ISO; its device shut to all but SYSTEM and the `ChopinGuestBridge` service (`D:P(A;;GA;;;SY)(A;;GA;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932)`, that service's SID), by the device's own security setting, which Windows applies whenever the device starts; and `C:\Program Files\Chopin Guest\vsock-lock.ps1`, which sets that (`-Set`) and checks, without changing the device's security, that it's in force, with a throwaway launch account trying the device | The host reaches the guest's launcher over vsock. The guest tools don't install viosock, and its own device lets every account make vsock sockets, so a launch could reach the host or take the port the host connects to. Run `vsock-lock.ps1` as SYSTEM at each cold boot, and let nothing listen on vsock unless it exits 0                                                                                                                                                                                                                                           |
| COM1                      | Emergency Management Services (EMS) off                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          | EMS would hold COM1                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Identity                  | `C:\Program Files\Chopin Guest\identity.ps1`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     | The host runs it at each wake to give a new chain its own computer name; see [Give each chain its own identity](#give-each-chain-its-own-identity)                                                                                                                                                                                                                                                                                                                                                                                                                       |
| SSH                       | OpenSSH server, key sign-in only, no host keys                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | Each guest makes its own host keys the first time sshd starts                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Administrator             | the built-in account, named as `prepare-guest.ps1 -GuestUser` says (default `Administrator`), with a random password nobody keeps                                                                                                                                                                                                                                                                                                                                                                                                                | Planners sign in with SSH keys only                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Page file                 | `C:\pagefile.sys`, sized by Windows, encrypted (`EncryptPagingFile 1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | The page file is saved with the disk; Windows encrypts it with a key it makes at each boot and keeps only in memory                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Memory on disk            | no hibernation file, no crash dump, no Windows Error Reporting dump, no PowerShell script block logging                                                                                                                                                                                                                                                                                                                                                                                                                                          | No copy of memory, or of a script that holds a secret, reaches the saved disk                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Changes on their own      | no automatic updates or restarts, no last-access times, no scheduled Defender scan (real-time protection stays on), SysMain and Windows Search off                                                                                                                                                                                                                                                                                                                                                                                               | A saved disk changes only when the session changes it                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Clock                     | the hardware clock holds UTC (`RealTimeIsUniversal 1`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           | Cloud Hypervisor's clock holds UTC                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| System disk's write cache | on, marked power-protected, so Windows sends the host no flush with each write                                                                                                                                                                                                                                                                                                                                                                                                                                                                   | This assumes what pool runners guarantee: the disk image lives on the pool VM's scratch disk, which doesn't outlive the pool VM, so a flush would protect nothing. Every write the guest completed is in the image when the host clones it for a save, and the save is durable only once the host has uploaded it and Chopin has recorded it as the document's newest generation. If the pool VM fails, the guest loses what it wrote after its last recorded save, with or without flushes. Don't use the image for a guest whose disk image is itself the durable copy |
| Activation                | activated against Azure's Key Management Service (KMS) during the conversion, with its KMS host `20.118.99.224:1688`, Azure KMS's address                                                                                                                                                                                                                                                                                                                                                                                                        | Every guest starts activated. Windows renews its activation every 7 days, and it lasts 180 days, so a guest needs TCP port 1688 out to `20.118.99.224` at least that often. The KMS host is an address because a guest has no DNS                                                                                                                                                                                                                                                                                                                                        |
| Chopin's setup            | Containers-HNS and Client-ProjFS on, NTLM sign-ins to file shares refused, and `C:\ProgramData\agent-desktop` the administrators' alone, as `chopin windows setup` leaves them for the account `chopin` runs as in the guest; none of chopin's programs                                                                                                                                                                                                                                                                                          | These need a restart, so the image holds them. Each cold boot of a guest runs the setup of the chopin release it runs, which installs that release's programs                                                                                                                                                                                                                                                                                                                                                                                                            |
| Launch accounts           | `BUILTIN\Agent Users`, the group of every isolation session's account, may write or create nowhere outside its own profiles                                                                                                                                                                                                                                                                                                                                                                                                                      | A launch can't leave anything on the disk for another launch to run or read. The conversion checks only `C:\ProgramData` itself                                                                                                                                                                                                                                                                                                                                                                                                                                          |

A Planner's Windows guest runs Windows 11 Enterprise 26H2, build 26300.9550 or later: the release where Windows makes the isolation sessions that `chopin` runs each launch in (see [Agents in Windows sessions](windows.md)). Windows 11 Enterprise 26H2 (26300.9974) is tested. The conversion refuses an earlier build.

## Before you begin

Activating Windows doesn't license it: each person who uses a Planner's Windows guest needs a Windows license that covers that use. Check Microsoft's Product Terms for your deployment.

You need the following:

- A Windows 11 Enterprise 26H2 machine whose disk you turn into the image, booting from an NVMe disk with UEFI. On Azure, create the virtual machine from the marketplace image `MicrosoftWindowsDesktop:windows-11:win11-26h2-ent:latest` with `az vm create --disk-controller-type NVMe --security-type Standard --license-type Windows_Client`.
- All the files in `apps/connector/guest/windows/`, from the same commit.
- The virtio-win guest tools installer, `virtio-win-guest-tools.exe`, and the virtio-win ISO, `virtio-win-VERSION.iso`, of the virtio-win release you use, and the SHA-256 of each. The ISO holds the VirtIO socket driver, which the installer doesn't. Download them with `curl` and host them yourself: the preparation refuses any other bytes, and the download site may answer PowerShell's `Invoke-WebRequest` with a web page instead of the file. virtio-win 0.1.302 is tested; its ISO's SHA-256 is `303f7ae40dad495d6ae474fdc571df58958a4dbc5c37a522d80f9a203867949d`.
- An Azure Linux virtual machine with hardware virtualization (`/dev/kvm`) and root access, with QEMU and OVMF (Ubuntu packages `qemu-system-x86` and `ovmf`), Cloud Hypervisor and its `CLOUDHV.fd` firmware, Python 3, diffutils, util-linux, and iptables, with ip6tables when the machine has IPv6. Its network must let TCP port 1688 out to `20.118.99.224` and `40.83.235.53`: the conversion activates Windows against Azure's KMS, which answers Azure virtual machines only. Cloud Hypervisor v55.0 (its `cloud-hypervisor-static` release file) with the `CLOUDHV.fd` of the cloud-hypervisor/edk2 releases is tested. On Azure, use a size that offers nested virtualization, such as `Standard_D8ads_v6`.
- About 150 GB free on that machine, on XFS with `reflink=1` or on btrfs, so the copies share their blocks.
- To take the disk from Azure: the Azure CLI (`az`) signed in to the subscription, and AzCopy (`azcopy`) on the Linux machine.

## Prepare the Windows machine

1. Make the local account `chopin` runs as in the guest, a non-administrator, and run the setup of the chopin release your Planners' guests run for it, as an administrator:

   ```powershell
   chopin.exe windows setup --for USER
   ```

   Replace `USER` with the account's name. If it exits 3010, restart Windows and run it again, until it exits 0.
2. Remove chopin's programs, which each cold boot of a guest installs again, from an elevated PowerShell:

   ```powershell
   Stop-Service ChopinSessionHelper
   sc.exe delete ChopinSessionHelper
   Remove-Item 'C:\Program Files\Chopin\*.exe'
   ```

   Keep the rest of what setup made, such as `C:\ProgramData\agent-desktop` and the account's folder in it.
3. Copy `prepare-guest.ps1`, `identity.ps1`, `vsock-lock.ps1`, `virtio-win-guest-tools.exe`, and `virtio-win-VERSION.iso` into one folder on the Windows machine, for example `C:\setup`.
4. From an elevated PowerShell, run the preparation:

   ```powershell
   C:\setup\prepare-guest.ps1 -VirtioWinGuestTools C:\setup\virtio-win-guest-tools.exe -VirtioWinSha256 SHA256 `
     -VirtioWinIso C:\setup\virtio-win-VERSION.iso -VirtioWinIsoSha256 ISO_SHA256
   ```

   Replace `SHA256` with the installer's SHA-256, `VERSION` with the release, and `ISO_SHA256` with the ISO's SHA-256. The script ends with `Prepared.` and exit code 0. It takes about a minute. These parameters are optional:

   - `-GuestUser NAME`: the account Planners sign in as, instead of `Administrator`.
   - `-DockerArchive PATH -DockerSha256 SHA256`: Docker's Windows release (`docker-VERSION.zip` from `download.docker.com/win/static/stable/x86_64/`) and its SHA-256. The script turns on Windows containers and installs Docker as the `docker` service.

5. Deny `BUILTIN\Agent Users` (`S-1-5-32-586`) writing, creating, changing access, and taking ownership in every folder and file that a member of that group could write or create in outside its own profile, inherited by what is under each folder. To find them, sign in as a new local account in that group alone, try each folder and file on `C:`, then delete the account. This step is yours to do in full: the conversion's check covers only `C:\ProgramData` itself, where it signs in as such an account and stops if it can create anything. A place left writable elsewhere passes the conversion.
6. Shut Windows down cleanly:

   ```powershell
   Stop-Computer
   ```

   Take the disk only after a clean shutdown. A disk copied from a running machine loses the guest agent's service registration.

## Take the disk

Copy the machine's whole disk to the Linux machine, as a raw disk or a fixed VHD. For an Azure virtual machine, deallocate it, snapshot its OS disk, and download the snapshot:

```bash
az vm deallocate --resource-group RESOURCE_GROUP --name VM_NAME
DISK_ID=$(az vm show --resource-group RESOURCE_GROUP --name VM_NAME --query storageProfile.osDisk.managedDisk.id --output tsv)
az snapshot create --resource-group RESOURCE_GROUP --name VM_NAME-image --source "$DISK_ID" --incremental false
az snapshot grant-access --resource-group RESOURCE_GROUP --name VM_NAME-image --duration-in-seconds 3600 --access-level Read --query accessSAS --output tsv > sas.txt
azcopy copy "$(cat sas.txt)" windows.vhd
rm sas.txt
az snapshot revoke-access --resource-group RESOURCE_GROUP --name VM_NAME-image
az snapshot delete --resource-group RESOURCE_GROUP --name VM_NAME-image
```

Replace `RESOURCE_GROUP` and `VM_NAME` with the virtual machine's resource group and name. The last three commands end the download link and delete the snapshot once the copy is done. Download a snapshot rather than the disk itself: Azure throttles a managed disk's own export to the disk's performance tier, while a snapshot downloads at about 500 MB/s.

## Convert the disk

- On the Linux machine, run the conversion as root:

  ```bash
  sudo ./convert-guest.sh --source windows.vhd --output windows-guest.img --firmware CLOUDHV.fd
  ```

  Keep `qga.py` and `network-fence.sh` in the same folder as `convert-guest.sh`. QEMU and Cloud Hypervisor run as the system user `chopin-guest-vmm`, which the conversion makes if it isn't there: with no capabilities, only the group that owns `/dev/kvm`, and no network of their own. Each disk they boot is theirs only while they boot it. `/dev/kvm` must belong to a group other than root that can read and write it, as Ubuntu's `kvm` group does. One conversion runs at a time on a machine: a second one refuses while the first holds `/run/chopin-convert-guest.lock`, a file only root can open. The conversion boots the disk twice:

  - Under QEMU, from its NVMe disk with a virtio disk and a virtio network adapter attached, so Windows binds viostor and NetKVM. A task the preparation left makes viostor a boot driver, clears the serial ports Windows has seen, removes the cloud's VM agent and the files the cloud left from provisioning, replaces the administrator's password, and shuts Windows down. If any of these steps fails, the conversion stops at the next boot and names the step, and no image is made.
  - Under Cloud Hypervisor, so Windows installs Cloud Hypervisor's devices once, here, and not at every Planner's first boot. Through the guest agent, the script checks that a VSS freeze and thaw cover the same volumes, that it can freeze `C:` alone, as a host with a read-only tools disk attached must, that TRIM runs, that the agent refuses commands outside its list, and each setting in [What the image holds](#what-the-image-holds): for launch accounts, only that one can create nothing directly in `C:\ProgramData` and can make no vsock socket. Here, where Windows first sees the vsock device, the first-boot task waits for Windows to finish installing it, then shuts it with `vsock-lock.ps1 -Set`, which restarts the device so the setting is in force at once. Then Windows activates: for that step only, the guest gets an address on the conversion's network device and can reach Azure's KMS on TCP port 1688, and nothing else. The script checks that Windows is activated, with its KMS host `20.118.99.224:1688`, and that its network adapter takes DHCP again. Then it takes the way out away and checks that the firewall rules, the address, and the forwarding setting are as before; if it can't show that, it stops, and no image is made. It removes the SSH host keys this boot made, and Windows shuts down.

  Then it writes the image again in order, with a hole for each aligned MiB of zeros, so the image has few extents and reflink copies of it take milliseconds. Last, it boots a new copy of the image as a Planner's VM boots it, with no network, and checks that Windows is activated and that the vsock device is shut to all but SYSTEM and `ChopinGuestBridge`, with a launch account refused it. On a `Standard_D8ads_v6`, the conversion of a 127 GiB disk takes 8 to 11 minutes, and the image holds 16 to 20 GB. To size both boots, add `convert-guest.sh --cpus N --memory SIZE` (defaults 4 and `8G`). If OVMF's files aren't in `/usr/share/OVMF`, name them with `convert-guest.sh --ovmf-code FILE --ovmf-vars FILE`.

## Confirm that the image is ready

1. Check that the conversion ended with exit code 0 and a line that starts with `convert-guest: wrote windows-guest.img`.
2. In the image's folder, check the image against its SHA-256:

   ```bash
   sha256sum --check windows-guest.img.sha256
   ```

   The output is `windows-guest.img: OK`.
3. Read `windows-guest.img.json`. It names the Windows version the guest reported, the image's size and allocated bytes, and its SHA-256. `"launchAccounts": "refused"` records that the conversion checked that a launch account can create nothing directly in `C:\ProgramData`.

If the conversion exits 2, it leaves `windows-guest.img.partial` and names the step that failed. A failed check names each setting that is wrong. Exit 1 means it refused to start, and the message names the fix.

Whatever the exit code, if the conversion can't show that its network device (`cg` and the script's process ID) is gone, or that the activation's way out is gone, it keeps the device's firewall rules and says so, with the commands that remove them.

## Boot the image

Boot a copy of the image, never the image itself: the image is read-only, and each Planner's virtual machine boots its own copy. To start one under Cloud Hypervisor, run:

```bash
cp --reflink=always windows-guest.img planner.img
sudo mkdir -p /run/planner
sudo cloud-hypervisor --firmware CLOUDHV.fd --disk path=planner.img,image_type=raw,direct=off,pci_device_id=1,serial=chopin-system \
  --cpus boot=8,kvm_hyperv=on --memory size=16G --net tap=TAP_NAME,pci_device_id=2 --rng src=/dev/urandom,pci_device_id=3 \
  --vsock cid=3,socket=/run/planner/vsock.sock,pci_device_id=5 --serial socket=/run/planner/agent.sock --console off
```

Replace `TAP_NAME` with the tap device of the guest's network; Cloud Hypervisor creates it when it doesn't exist. The command runs as root because it opens `/dev/kvm` and the tap device, and the agent's socket it makes is root's. Keep these settings:

- `kvm_hyperv=on`: Windows needs Cloud Hypervisor's Hyper-V enlightenments. Without them, it doesn't finish booting.
- `pci_device_id`: the disk, the network adapter, the random number generator (`cloud-hypervisor --rng`), and the vsock device in PCI slots 1, 2, 3, and 5, where the conversion put them. Windows identifies a device by its slot, so an adapter in another slot is a new adapter to Windows, which installs it again; a vsock device in another slot is a new device, without the image's setting, open to every account. Give any further device, such as a read-only tools disk, slot 4 or 6 or later. A Windows guest's tools disk is FAT32, labeled `CHOPINTOOLS`, with the files of the chopin release's `chopin-guest-tools-windows-x64.zip` at its root (`chopin.exe`, `chopin-standby-purge.exe`, `node\`, and `manifest.json`); use the archive from the same release as the pool image's `chopin`.
- `serial=chopin-system` on the disk: Windows ties its activation to the hardware, the system disk's serial among it. Without `serial`, Cloud Hypervisor makes the serial from the image file, which differs for every copy, and Windows then boots unactivated until it can reach Azure's KMS.
- `direct=off`: on XFS, a file that shares blocks with a reflink copy takes direct I/O only in 4 KiB units. With `direct=on`, Cloud Hypervisor then gives the guest 4 KiB sectors, and the firmware can't read the disk's partition table, which uses 512-byte sectors.
- `cloud-hypervisor --serial socket=PATH`: the guest agent answers there.
- `cloud-hypervisor --vsock cid=3,socket=PATH,pci_device_id=5`: the host reaches the guest's launcher there, on port 1002, as for a Linux guest (see [Guest protocol](guest-protocol.md)).

To talk to the guest agent, use `qga.py` from the same folder. For example, to wait until the agent answers and then read the Windows version:

```bash
sudo python3 qga.py /run/planner/agent.sock wait 300
sudo python3 qga.py /run/planner/agent.sock call guest-get-osinfo
```

Each connection first sends the byte 0xFF, which makes the agent drop any request a previous client left half-written, then `guest-sync-delimited` with a new random id. It ignores everything before the reply with that id, because Cloud Hypervisor hands a new client what the guest wrote while no client was connected. Each later request carries its own id, and only the reply with that id answers it.

Two rules hold for anything that talks to this agent:

- Keep each request under 2 KiB. The agent on a Windows serial port can lose part of a request of about 4 KiB and never answer it. `qga.py` refuses longer requests.
- Never put a secret in a `guest-exec` argument. The agent writes each command line it runs to the Windows Application event log, which is on the saved disk. Send a secret on the program's standard input (`input-data`) instead.

## Give each chain its own identity

At every wake of a Planner's virtual machine, after the agent answers and before the guest's network is let out, the host runs `identity.ps1` through `guest-exec`:

```powershell
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\Chopin Guest\identity.ps1" -Chain CHAIN -Hostname NAME -Address ADDRESS
```

Replace `CHAIN` with the chain's id (1 to 64 letters, digits, `-`, or `_`) and `NAME` with the guest's host name (one lower-case DNS label of at most 15 characters). Replace `ADDRESS` with the guest's IPv4 address on its link to the host, the `.2` of a /30 such as `172.29.0.2`: the script puts it on the network adapter at every run, with the link's `.1` as gateway and DHCP off, so a guest restored from memory into another slot takes that slot's address. Without `-Address`, the script leaves the adapter alone. When Windows just booted, add `-ColdBoot`. The script prints one JSON line with the fingerprint of each SSH host key, and the Ed25519 host key itself, which the host pins for the chain:

```text
{"changed":true,"restarting":false,"sshHostKeys":["ecdsa-sha2-nistp256 SHA256:FINGERPRINT","ssh-ed25519 SHA256:FINGERPRINT","ssh-rsa SHA256:FINGERPRINT"],"sshHostKey":"ssh-ed25519 PUBLIC_KEY","address":"ADDRESS"}
```

- **Same chain as last time:** the guest keeps its identity, and the script prints `"changed":false` and the same fingerprints as before. Only its address can change: a guest restored from memory into another slot takes that slot's `ADDRESS`, which the answer's `"address"` shows.
- **Another chain, cold boot:** the first wake of a chain from the image, and a fork into another document, which always starts from its copied disk and carries no running programs. Pass `-ColdBoot`. The guest gets new SSH host keys, a new MachineGuid and Windows Update client ID, and the host name `NAME`, then restarts within 5 seconds, so the new computer name applies before any network. While the answer says `"restarting":true`, wait for the agent to answer again and run the script again with the same arguments. It answers `"restarting":true` until the restart has happened, and `"changed":false,"restarting":false` after it.
- **Another chain, restored from memory:** a document starts a new chain from its own memory checkpoint. The host does that only from a sleep checkpoint that was never restored before. The guest gets the same new identity without a restart, and its running programs keep going. Its DNS host name is `NAME` at once, and its computer name becomes `NAME` at its next boot.

The script removes the old chain's record first and records the new chain last, so a guest stopped or failing halfway does it all again at its next wake. It exits 2 when `CHAIN`, `NAME`, or `ADDRESS` has the wrong form, and changes nothing then. It exits 1 when a step fails, such as a restart Windows refuses: run it again.

The machine's security identifier (SID) never changes. Windows outside a domain doesn't use the machine SID to tell machines apart, so don't join a Planner's guest to a domain.

## Known limits

- The guest has no display adapter, because Cloud Hypervisor has none.
- BitLocker and Windows Hello need a TPM, which these boots don't give the guest.
- Linux containers through WSL 2, Hyper-V, and Docker Desktop need virtualization inside the guest, which the guest doesn't have. Windows containers run with process isolation.
- A guest that gets new hardware, such as another serial port, installs it at that boot.
- Every copy of the image keeps the image's KMS client machine ID (CMID). A KMS host uses the CMID only to count its clients toward its activation threshold. In testing, separate copies each activated against Azure's KMS.

## What's next

- Make the guest's read-only tools disk from the chopin release's `chopin-guest-tools-windows-x64.zip`. Take it from the same release as the pool image's `chopin`, and check it against that release's `checksums.txt` and its build provenance attestation. Lay its files out at the root of a FAT32 disk: one GPT partition, volume label `CHOPINTOOLS`, disk serial `chopin-tools`, attached read-only in PCI slot 4. The disk then holds `chopin.exe`, `chopin-standby-purge.exe`, `node\`, and `manifest.json`, which lists every file's SHA-256.
- Compare how pool machines isolate launches in [Isolated agent sessions](README.md).
- Free a guest's file cache just before its host saves its memory with [the standby purge](../../apps/standby-purge/README.md).
