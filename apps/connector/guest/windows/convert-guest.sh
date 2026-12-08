#!/usr/bin/env bash
# Turn the disk of a Windows machine prepared with prepare-guest.ps1 into a Planner's guest image for Cloud Hypervisor.
# See docs/sessions/guest-image-windows.md.
#
#   sudo ./convert-guest.sh --source windows.vhd --output windows-guest.img --firmware CLOUDHV.fd
#
# Run it as root on an Azure Linux VM with KVM (/dev/kvm), QEMU with OVMF, Cloud Hypervisor, Python 3, diffutils,
# iptables and util-linux. It must be an Azure VM, because Windows activates against Azure's KMS, which answers Azure VMs
# only. Put the output on XFS with reflink=1 or on btrfs, so the copies it makes take no time or room. QEMU and Cloud
# Hypervisor run as the system user chopin-guest-vmm, which it makes if it isn't there, with no capability and no
# network of their own.
#
# The source is the prepared machine's whole disk, taken after Windows shut down cleanly: a raw disk, or a fixed VHD
# such as an Azure managed disk's export. The machine must have booted from an NVMe disk, so Windows' own NVMe driver
# starts at boot. The script never changes the source. It:
#   1. copies the source to OUTPUT.partial, dropping a VHD's 512-byte footer;
#   2. boots it once under QEMU, from the same NVMe disk, with an extra virtio disk and a virtio network adapter, so
#      Windows binds the viostor and NetKVM drivers the guest tools staged. At this boot, the first-boot task
#      prepare-guest.ps1 registered makes viostor a boot driver (Start=0), because Cloud Hypervisor gives the guest its
#      disk as a virtio disk, finishes the image, and shuts Windows down;
#   3. boots it under Cloud Hypervisor, with the devices a Planner's guest has, in the same PCI slots and with the same
#      system disk serial, so Windows installs them once here and not at every Planner's first boot, and checks it through the guest agent on COM1: the agent answers, a VSS
#      freeze and thaw cover the same volumes, TRIM runs, the agent refuses commands outside its list, identity.ps1 is
#      installed and no chain is recorded, the page file is on C: and encrypted, nothing else writes
#      memory or script text to the disk (no hibernation file, crash dump, error-report dump or PowerShell script block
#      log), automatic updates are off, Windows
#      has a time zone, and the cloud's VM agent is gone. Then Windows activates against Azure's KMS (TCP 1688 to its
#      two addresses, the guest's only way out, for that step only), and the script checks it is activated with its KMS
#      host Azure KMS's first address, so every guest starts activated and renews there with no DNS. It removes the SSH
#      host keys sshd made at this boot. Windows shuts down;
#   4. writes the image again in order, with a hole for each aligned 1 MiB of zeros, so it has few extents and reflink
#      copies of it are fast;
#   5. boots a new copy of the image as a Planner's VM boots it, with no network, and checks that Windows is activated,
#      then writes OUTPUT (read-only), OUTPUT.sha256 and OUTPUT.json.
# The QEMU boot gets no network, and the Cloud Hypervisor boots none but the activation's: the adapters are there for
# Windows to bind its drivers.
#
# Exit codes: 0 converted; 1 refused (a wrong argument or a missing tool: the message names the fix); 2 a boot or a
# check failed (OUTPUT.partial and the boot logs are left for you to look at).
set -euo pipefail

usage() {
  sed -n '2,25p' "$0" >&2
  echo "Options: --source DISK --output IMAGE --firmware CLOUDHV.fd [--ovmf-code FILE] [--ovmf-vars FILE] [--cpus N] [--memory SIZE]" >&2
  exit 1
}
refuse() { echo "convert-guest: $*" >&2; exit 1; }
fail() { echo "convert-guest: $*" >&2; exit 2; }
say() { echo "convert-guest: $*"; }

source="" output="" firmware="" cpus=4 memory=8G
ovmf_code=/usr/share/OVMF/OVMF_CODE_4M.fd ovmf_vars=/usr/share/OVMF/OVMF_VARS_4M.fd
while (( $# )); do
  case "$1" in
    --source) source="$2"; shift 2 ;;
    --output) output="$2"; shift 2 ;;
    --firmware) firmware="$2"; shift 2 ;;
    --ovmf-code) ovmf_code="$2"; shift 2 ;;
    --ovmf-vars) ovmf_vars="$2"; shift 2 ;;
    --cpus) cpus="$2"; shift 2 ;;
    --memory) memory="$2"; shift 2 ;;
    -h | --help) usage ;;
    *) refuse "unknown option $1. Run $0 --help." ;;
  esac
done
[[ -n "$source" && -n "$output" && -n "$firmware" ]] || usage
(( EUID == 0 )) || refuse "run it as root (sudo $0 ...): it creates a network device and gives QEMU and Cloud Hypervisor /dev/kvm."
[[ -c /dev/kvm ]] || refuse "/dev/kvm is missing. Run it on a machine with hardware virtualization (on Azure, a size that offers nested virtualization)."
for tool in qemu-system-x86_64 cloud-hypervisor python3 cmp sha256sum ip iconv iptables sysctl timeout setpriv useradd pgrep flock; do
  command -v "$tool" >/dev/null || refuse "$tool isn't installed."
done
# With IPv6 on, the guest's network device is fenced for it too.
[[ ! -d /proc/sys/net/ipv6 ]] || command -v ip6tables >/dev/null || refuse "ip6tables isn't installed (this machine has IPv6)."
for file in "$source" "$firmware" "$ovmf_code" "$ovmf_vars"; do
  [[ -f "$file" ]] || refuse "$file doesn't exist."
done
[[ ! -e "$output" ]] || refuse "$output already exists. Remove it or name another output."
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
qga="$here/qga.py"
for file in qga.py network-fence.sh; do
  [[ -f "$here/$file" ]] || refuse "$file must be next to this script."
done
# shellcheck source-path=SCRIPTDIR source=network-fence.sh
source "$here/network-fence.sh"
# One conversion at a time on a machine, from here to the end of its cleanup; its rules carry its own name.
convert_lock /run/chopin-convert-guest.lock || exit 1
run_tag="chopin-convert-guest-$$"

# Azure's KMS, as Azure documents it for Windows VMs: its two addresses, which the activation may reach. The image keeps
# the first as its KMS host, by address, because a guest has no DNS.
kms_addresses=(20.118.99.224 40.83.235.53)
# The system disk's serial, which a Planner's VM gives it too (see step 3).
disk_serial=chopin-system
# The activation's link between the host and the guest, which nothing else on this machine may use.
host_ip=192.168.249.1 guest_ip=192.168.249.2
[[ -z "$(ip -o -4 addr show to "$host_ip/30")" ]] ||
  refuse "$host_ip/30, which the activation uses between this machine and the guest, is already on one of this machine's interfaces."
egress="$(ip -o route get "${kms_addresses[0]}" | sed -n 's/.* dev \([^ ]*\).*/\1/p')"
[[ -n "$egress" ]] || refuse "this machine has no route to Azure's KMS (${kms_addresses[0]})."

# QEMU and Cloud Hypervisor run as this unprivileged user, made here if it isn't there: with no capability, no new
# privileges, and of all groups only the one /dev/kvm belongs to. Each disk they boot is theirs for its boot only, and
# root's again after it, and reaches them as a file this script opened (/proc/self/fd/N), wherever it is; the rest they
# read from root's folder, and their sockets go in a folder of their own.
vmm_user=chopin-guest-vmm
id -u "$vmm_user" >/dev/null 2>&1 ||
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin "$vmm_user" ||
  refuse "couldn't make the user $vmm_user, which QEMU and Cloud Hypervisor run as."
vmm_uid="$(id -u "$vmm_user")" vmm_gid="$(id -g "$vmm_user")" kvm_gid="$(stat -c %g /dev/kvm)"
(( vmm_uid != 0 && vmm_gid != 0 )) ||
  refuse "$vmm_user has uid $vmm_uid and gid $vmm_gid, but QEMU and Cloud Hypervisor must run unprivileged: remove it (sudo userdel $vmm_user), and the conversion makes it again."
(( kvm_gid != 0 )) ||
  refuse "/dev/kvm belongs to group root, which QEMU and Cloud Hypervisor would then run in: give it a group of its own, such as Ubuntu's kvm (sudo chgrp kvm /dev/kvm)."
as_vmm=(setpriv --reuid="$vmm_uid" --regid="$vmm_gid" --groups="$kvm_gid" --no-new-privs --inh-caps=-all --bounding-set=-all --)
"${as_vmm[@]}" test -r /dev/kvm -a -w /dev/kvm ||
  refuse "$vmm_user can't read and write /dev/kvm through its group $kvm_gid: let the group read and write it (sudo chmod g+rw /dev/kvm)."

partial="$output.partial"
work="$(mktemp -d)"
chmod 0711 "$work"
run="$work/vmm"
install -d -m 0700 -o "$vmm_uid" -g "$vmm_gid" "$run"
install -m 0644 "$firmware" "$work/CLOUDHV.fd"
install -m 0644 "$ovmf_code" "$work/OVMF_CODE.fd"
tap="cg$$"
copy=""
# The VMs the script runs, each under timeout, which owns it and stops it at its time limit: the script never signals
# a VMM by its PID, which another process may hold once the VMM has ended. It asks a VMM to stop through its control
# socket (QEMU's QMP, Cloud Hypervisor's API) and waits for it.
qemu_job="" ch_job="" ch_api="" disk_fd=""
# With IPv6 on this machine, network-fence.sh fences the guest's network device for it too.
ipv6=""
[[ ! -d /proc/sys/net/ipv6 ]] || ipv6=1

# Asks the VMM ($1: qemu or ch) behind control socket $2 to stop, or with $3 = ping, whether one answers there.
vmm_control() {
  python3 - "$1" "$2" "${3:-quit}" <<'PY'
import json, socket, sys
kind, path, action = sys.argv[1:4]
s = socket.socket(socket.AF_UNIX)
s.settimeout(10)
try:
    s.connect(path)
    if action == "ping":
        sys.exit(0)
    if kind == "ch":
        s.sendall(b"PUT /api/v1/vmm.shutdown HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\n\r\n")
        s.recv(1024)
    else:
        f = s.makefile("rwb")
        f.readline()
        for command in ("qmp_capabilities", "quit"):
            f.write(json.dumps({"execute": command}).encode() + b"\n")
            f.flush()
            f.readline()
except OSError:
    sys.exit(1)
PY
}
# Stops whichever VMM runs, through its control socket, and waits until it has ended (its timeout bounds the wait).
vmm_stop() {
  if [[ -n "$qemu_job" ]]; then
    vmm_control qemu "$run/qmp.sock" || true
    wait "$qemu_job" 2>/dev/null || true
    qemu_job=""
  fi
  if [[ -n "$ch_job" ]]; then
    vmm_control ch "$ch_api" || true
    wait "$ch_job" 2>/dev/null || true
    ch_job=""
  fi
}
# Lends disk $1 to the VMMs' user for a boot, opened as $disk_fd for the VMM to reach, or with $2 = back, closes it and
# makes it root's again.
disk_owner() {
  if [[ "${2:-}" == back ]]; then
    [[ -z "$disk_fd" ]] || exec {disk_fd}<&-
    disk_fd=""
    chown 0:0 "$1"
  else
    chown "$vmm_uid:$vmm_gid" "$1"
    exec {disk_fd}<>"$1"
  fi
}
# Stops the VMs and waits for them; takes a grant away, deletes the device and then its fence, and removes the owner
# fence once no process of the VMMs' user is left, of this run or another; each says on stderr what it leaves. Each
# removal that can't be shown safe leaves its rule in place, which keeps things shut rather than open.
cleanup() {
  vmm_stop
  grant_close || true
  fence_down || true
  owner_fence_down || true
  [[ ! -e "$partial" ]] || disk_owner "$partial" back
  [[ -z "$copy" ]] || rm -f "$copy"
  rm -rf "$work"
}
trap cleanup EXIT

# 1. The copy. A fixed VHD is the raw disk followed by a 512-byte footer that starts with "conectix".
size=$(stat -L -c %s "$source")
if [[ "$(tail -c 512 "$source" | head -c 8)" == conectix ]]; then
  [[ "$(tail -c 512 "$source" | od -An -tu1 -j 60 -N 4 | tr -s ' ')" == " 0 0 0 2" ]] ||
    refuse "$source is a dynamic or differencing VHD. Convert it to raw first: qemu-img convert -O raw $source disk.raw"
  size=$(( size - 512 ))
fi
[[ "$(dd if="$source" bs=1 skip=512 count=8 status=none)" == "EFI PART" ]] ||
  refuse "$source has no GPT partition table at sector 1, so it isn't a UEFI boot disk with 512-byte sectors."
say "copying $source to $partial"
rm -f "$partial"
cp --reflink=auto --sparse=always "$source" "$partial"
truncate -s "$size" "$partial"

# Waits, at most $1 seconds, for Cloud Hypervisor to end once Windows has shut down, and requires it to exit 0: it exits
# otherwise when it crashed or reached its time limit (124). Cleanup stops it if it doesn't end.
ch_wait_exit() {
  local deadline=$(( SECONDS + $1 )) status=0
  while vmm_control ch "$ch_api" ping 2>/dev/null; do
    (( SECONDS < deadline )) || fail "Windows didn't shut down within $1 s. $partial is left for you to look at."
    sleep 2
  done
  wait "$ch_job" || status=$?
  ch_job=""
  (( status == 0 )) || { cat "$work/ch.log" >&2; fail "Cloud Hypervisor exited $status, not 0, after Windows shut down (124: its time limit). $partial is left for you to look at."; }
}
# Starts Cloud Hypervisor, as the VMMs' user, on the disk lent to it ($disk_fd) with the devices a Planner's VM has, its
# agent socket $1, for at most $2 seconds.
ch_start() {
  rm -f "$1" "$run/api.sock" "$run/vsock.sock"
  ch_api="$run/api.sock"
  timeout -k 10 "$2" "${as_vmm[@]}" cloud-hypervisor --api-socket path="$ch_api" --firmware "$work/CLOUDHV.fd" \
    --disk "path=/proc/self/fd/$disk_fd,image_type=raw,direct=off,pci_device_id=1,serial=$disk_serial" \
    --cpus boot="$cpus",kvm_hyperv=on --memory size="$memory" --net tap="$tap",pci_device_id=2 --rng src=/dev/urandom,pci_device_id=3 \
    --vsock "cid=3,socket=$run/vsock.sock,pci_device_id=5" --serial socket="$1" --console off > "$work/ch.log" 2>&1 &
  ch_job=$!
}
# Runs PowerShell commands ($2) in the guest through the agent on socket $1, and prints their output.
guest_ps() {
  python3 "$qga" "$1" exec powershell.exe -NoProfile -NonInteractive -EncodedCommand \
    "$(printf '%s\n%s' "\$ProgressPreference = 'SilentlyContinue'" "$2" | iconv -t UTF-16LE | base64 -w0)"
}

# 2. The QEMU boot that binds the virtio drivers. The first-boot task shuts Windows down when it's done. This boot has
# no serial port, so the only one Windows keeps is Cloud Hypervisor's, as COM1.
say "booting under QEMU to bind the virtio drivers"
owner_fence_up || fail "couldn't keep user $vmm_user, which the virtual machines run as, off the network."
install -m 0600 -o "$vmm_uid" -g "$vmm_gid" "$ovmf_vars" "$run/vars.fd"
install -m 0600 -o "$vmm_uid" -g "$vmm_gid" /dev/null "$run/bind.img"
truncate -s 1M "$run/bind.img"
disk_owner "$partial"
timeout -k 10 1200 "${as_vmm[@]}" qemu-system-x86_64 -nodefaults -no-user-config -display none -machine q35,accel=kvm \
  -cpu host,hv_relaxed,hv_vapic,hv_spinlocks=0x1fff,hv_time -smp "$cpus" -m "$memory" \
  -drive if=pflash,format=raw,readonly=on,file="$work/OVMF_CODE.fd" -drive if=pflash,format=raw,file="$run/vars.fd" \
  -drive "file=/proc/self/fd/$disk_fd,format=raw,if=none,id=boot,cache=none,aio=native,discard=unmap" -device nvme,drive=boot,serial=boot \
  -drive file="$run/bind.img",format=raw,if=none,id=bind -device virtio-blk-pci,drive=bind,disable-legacy=on \
  -netdev user,id=net,restrict=on -device virtio-net-pci,netdev=net,disable-legacy=on \
  -qmp unix:"$run/qmp.sock",server=on,wait=off > "$work/qemu.log" 2>&1 &
qemu_job=$!
qemu_status=0
wait "$qemu_job" || qemu_status=$?
qemu_job=""
disk_owner "$partial" back
if (( qemu_status == 124 || qemu_status == 137 )); then
  fail "the first-boot task didn't shut Windows down within 1200 s (did prepare-guest.ps1 finish, and did Windows shut down cleanly before the disk was taken? The task's log is C:\\ProgramData\\chopin-guest\\first-boot.log in the image). $partial is left for you to look at."
fi
(( qemu_status == 0 )) || { cat "$work/qemu.log" >&2; fail "QEMU exited $qemu_status."; }

# 3. The Cloud Hypervisor boot that installs the guest's devices once, and the checks. Each device has the PCI slot a
# Planner's VM gives it (disk 1, network adapter 2, random number generator 3), so Windows keeps the adapters it installs
# here: one in another slot is a new device to Windows. The disk has the serial a Planner's VM gives it too: Windows ties
# its activation to the hardware, the system disk's serial among it, and Cloud Hypervisor otherwise makes the serial from
# the image file, which differs for every copy.
say "booting under Cloud Hypervisor"
fence_up || fail "couldn't make the guest's network device $tap behind its firewall rules."
disk_owner "$partial"
ch_start "$run/agent.sock" 2400
python3 "$qga" "$run/agent.sock" wait 900 || { cat "$work/ch.log" >&2; fail "the guest agent didn't answer on COM1 within 900 s under Cloud Hypervisor."; }
os="$(python3 "$qga" "$run/agent.sock" call guest-get-osinfo)"
say "running: $os"
# Windows makes the isolation sessions each launch runs in from Windows 11 26H2, build 26300.9550, on: the rule chopin's
# Windows launches hold to (apps/connector/src/windows-mxc.ts, probeMxc).
build="$(guest_ps "$run/agent.sock" '$v = Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion"; "$($v.CurrentBuild).$($v.UBR)"' 2>/dev/null | tr -d '\r' | tail -1)" || true
[[ "$build" =~ ^([0-9]+)\.([0-9]+)$ ]] && (( BASH_REMATCH[1] > 26300 || (BASH_REMATCH[1] == 26300 && BASH_REMATCH[2] >= 9550) )) ||
  fail "the guest runs Windows build ${build:-unknown}, and a Planner's guest needs Windows 11 Enterprise 26H2, build 26300.9550 or later, where Windows makes the isolation sessions each launch runs in."
frozen="$(python3 "$qga" "$run/agent.sock" call guest-fsfreeze-freeze)" || fail "VSS couldn't freeze the guest's volumes."
thawed="$(python3 "$qga" "$run/agent.sock" call guest-fsfreeze-thaw)" || fail "the thaw after a freeze of $frozen volumes failed."
[[ "$frozen" =~ ^[1-9][0-9]*$ && "$thawed" == "$frozen" ]] || fail "VSS froze $frozen volumes and thawed $thawed."
# A host with a read-only FAT32 tools disk attached freezes C: alone, because VSS refuses that disk's volume.
frozen="$(python3 "$qga" "$run/agent.sock" call guest-fsfreeze-freeze-list '{"mountpoints":["C:\\"]}')" ||
  fail "the guest agent couldn't freeze C: alone (guest-fsfreeze-freeze-list): prepare-guest.ps1 allows that command."
thawed="$(python3 "$qga" "$run/agent.sock" call guest-fsfreeze-thaw)" || fail "the thaw after a freeze of C: alone failed."
[[ "$frozen" == 1 && "$thawed" == 1 ]] || fail "VSS froze $frozen volumes for C: alone and thawed $thawed."
say "VSS froze and thawed every volume, and C: alone"
python3 "$qga" "$run/agent.sock" call guest-fstrim > /dev/null || fail "TRIM through the guest agent failed."
if python3 "$qga" "$run/agent.sock" call guest-file-open '{"path":"C:\\Windows\\win.ini"}' > /dev/null 2>&1; then
  fail "the guest agent answers guest-file-open, so its list of allowed commands isn't set."
fi
# The VirtIO socket device, in slot 5, shut to all but SYSTEM and the ChopinGuestBridge service, with a launch account
# refused it (vsock-lock.ps1 without -Set, which never changes the device's security): in this boot, where the
# first-boot task shut it, and in a new copy's boot, where it must hold with nothing set again.
vsock_lock='& powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\Chopin Guest\vsock-lock.ps1"'
# Each check is a PowerShell condition that holds in a good image, then ~~ and what's wrong when it doesn't. Each runs
# as its own small command, because the agent on a Windows serial port can lose a request of a few KiB (qga.py refuses
# requests over 2 KiB).
checks=(
  'Test-Path C:\ProgramData\chopin-guest\finished ~~ the first-boot task didn'"'"'t finish: see C:\ProgramData\chopin-guest\first-boot.log in the image'
  '(fsutil behavior query EncryptPagingFile) -match "= 1" ~~ the page file isn'"'"'t encrypted'
  '[bool](Get-CimInstance Win32_PageFileUsage | Where-Object Name -eq "C:\pagefile.sys") ~~ there is no page file C:\pagefile.sys'
  '-not (Get-Service WindowsAzureGuestAgent,RdAgent -ErrorAction SilentlyContinue) ~~ the cloud VM agent is still installed'
  '(Test-Path C:\WindowsAzure,C:\Packages,C:\AzureData,C:\Unattend.xml,C:\Windows\Panther\Unattend.xml,C:\Windows\Panther\unattend,C:\Windows\System32\Sysprep\unattend.xml) -notcontains $true ~~ files the cloud left from provisioning are still there'
  '(Get-LocalUser | Where-Object { $_.SID.Value -like "S-1-5-21-*-500" }).PasswordLastSet -gt [DateTime]::Parse((Get-Content C:\ProgramData\chopin-guest\prepared)) ~~ the administrator password wasn'"'"'t replaced after the preparation'
  '(Get-Service sshd).Status -eq "Running" ~~ sshd isn'"'"'t running'
  '(Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Services\viostor).Start -eq 0 ~~ viostor isn'"'"'t a boot driver'
  '@(Get-PnpDevice -Class DiskDrive -PresentOnly | Where-Object InstanceId -like "SCSI\DISK&VEN_RED_HAT&PROD_VIRTIO*" | Where-Object { $p = Get-ItemProperty "HKLM:\SYSTEM\CurrentControlSet\Enum\$($_.InstanceId)\Device Parameters\Disk" -ErrorAction SilentlyContinue; $p.UserWriteCacheSetting -ne 1 -or $p.CacheIsPowerProtected -ne 1 }).Count -eq 0 ~~ the virtio disk'"'"'s write cache isn'"'"'t marked power-protected'
  '[bool](Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\TimeZoneInformation).TimeZoneKeyName ~~ Windows has no time zone'
  '(Get-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU -ErrorAction SilentlyContinue).NoAutoUpdate -eq 1 ~~ automatic updates are on'
  '(Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl).CrashDumpEnabled -eq 0 ~~ crash dumps are on'
  '(Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting").Disabled -eq 1 ~~ Windows Error Reporting is on'
  '-not (Test-Path -LiteralPath C:\hiberfil.sys) ~~ there is a hibernation file'
  '(Get-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\PowerShell\ScriptBlockLogging -ErrorAction SilentlyContinue).EnableScriptBlockLogging -eq 0 ~~ PowerShell logs script blocks'
  'Test-Path "C:\Program Files\Chopin Guest\identity.ps1" ~~ identity.ps1 isn'"'"'t installed'
  '-not (Get-ItemProperty HKLM:\SOFTWARE\Chopin\Guest -ErrorAction SilentlyContinue).Chain ~~ the image already belongs to a chain'
  '(Get-Content C:\ProgramData\chopin-guest\launch-account-probe -ErrorAction SilentlyContinue) -eq "refused" ~~ the first-boot task didn'"'"'t show that a launch account can create nothing directly in C:\ProgramData'
  'Test-Path "C:\Program Files\Chopin Guest\vsock-lock.ps1" ~~ vsock-lock.ps1 isn'"'"'t installed'
  "\$($vsock_lock | Out-Null; \$LASTEXITCODE) -eq 0 ~~ the VirtIO socket device in slot 5 isn't shut to all but SYSTEM and the ChopinGuestBridge service, or a launch account can use it (run C:\Program Files\Chopin Guest\vsock-lock.ps1 in the image to see why)"
  '@(netsh.exe winsock show catalog | Select-String "Virtio Vsock STREAM").Count -gt 0 ~~ Winsock has no VirtIO socket provider'
  '(Get-Acl C:\ProgramData\agent-desktop -ErrorAction Stop).GetSecurityDescriptorSddlForm("Owner, Access") -cmatch '"'"'^O:BAD:P(AI)?\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)\(A;;0x1200a9;;;BU\)$'"'"' ~~ C:\ProgramData\agent-desktop isn'"'"'t the administrators'"'"' alone, as chopin windows setup makes it'
  '& { $launch = @((Get-LocalGroupMember -SID S-1-5-32-586 -ErrorAction Stop).SID.Value); @(Get-ChildItem -Force C:\ProgramData\agent-desktop -ErrorAction Stop | Where-Object { $u = $null; try { $u = Get-LocalUser -SID $_.Name -ErrorAction Stop } catch { }; -not $u -or $launch -contains $_.Name }).Count -eq 0 } ~~ C:\ProgramData\agent-desktop holds the folder of a launch account or of an account that is gone, or the launch accounts couldn'"'"'t be listed'
  '(Get-WindowsOptionalFeature -Online -FeatureName Containers-HNS).State -eq "Enabled" ~~ the Windows feature Containers-HNS isn'"'"'t on'
  '(Get-WindowsOptionalFeature -Online -FeatureName Client-ProjFS).State -eq "Enabled" ~~ the Windows feature Client-ProjFS isn'"'"'t on'
  '(Get-SmbClientConfiguration).BlockNTLM ~~ Windows doesn'"'"'t refuse NTLM sign-ins to file shares'
  '-not (Get-Service ChopinSessionHelper -ErrorAction SilentlyContinue) -and -not (Test-Path "C:\Program Files\Chopin\*.exe") ~~ a program of chopin'"'"'s is installed, which the image holds none of'
)
failed="$(guest_ps "$run/agent.sock" 'Get-Content -LiteralPath C:\ProgramData\chopin-guest\first-boot-failed -ErrorAction SilentlyContinue' 2>/dev/null)" || true
[[ -z "$failed" ]] || fail "the first-boot task failed: $failed (its log is C:\\ProgramData\\chopin-guest\\first-boot.log in the image)."
bad=()
for check in "${checks[@]}"; do
  guest_ps "$run/agent.sock" "if (${check% ~~ *}) { exit 0 } else { exit 1 }" > /dev/null || bad+=("${check#* ~~ }")
done
(( ${#bad[@]} == 0 )) || fail "the guest failed its checks: $(IFS=';'; echo "${bad[*]}")."
say "checks passed: agent allow list, TRIM, no cloud agent or provisioning files, administrator password replaced, page file on C: encrypted, no hibernation file, crash dump, error-report dump or script block log, no automatic updates, time zone, viostor boot driver, system disk write cache, sshd, identity.ps1, no chain, launch accounts refused in C:\ProgramData, the VirtIO socket device shut to all but SYSTEM and ChopinGuestBridge and a launch account refused it, its Winsock provider, agent-desktop's folder the administrators', Containers-HNS and Client-ProjFS on, NTLM to file shares refused, no program of chopin's"

# The activation. For this step only, the guest gets a fixed address on the tap and a way out to Azure's KMS on TCP 1688,
# which it asks by address; then its KMS host is set to Azure KMS's first address, the guest's address goes, and its
# network adapter takes DHCP again, as it did before.
grant_open || fail "couldn't give the guest its way out to Azure's KMS for the activation."
# Windows' own license (its application ID), activated (LicenseStatus 1); and the guest's one network adapter.
licensed="(Get-CimInstance SoftwareLicensingProduct -Filter \"PartialProductKey IS NOT NULL AND ApplicationID='55c92734-d682-4d71-983e-d6ec3f16059f'\").LicenseStatus -eq 1"
adapter='(Get-NetAdapter -Physical | Where-Object Status -eq Up | Select-Object -First 1).ifIndex'
guest_ps "$run/agent.sock" "\$i = $adapter; New-NetIPAddress -InterfaceIndex \$i -IPAddress $guest_ip -PrefixLength 30 -DefaultGateway $host_ip | Out-Null; Start-Sleep 3" > /dev/null ||
  fail "couldn't give the guest's network adapter the activation's address $guest_ip."
answer=""
for address in "${kms_addresses[@]}"; do
  answer="$(guest_ps "$run/agent.sock" "cscript //nologo \$env:windir\System32\slmgr.vbs /skms $address:1688 | Out-Null; cscript //nologo \$env:windir\System32\slmgr.vbs /ato" 2>&1)" || true
  guest_ps "$run/agent.sock" "if ($licensed) { exit 0 } else { exit 1 }" > /dev/null && break
done
guest_ps "$run/agent.sock" "cscript //nologo \$env:windir\System32\slmgr.vbs /skms ${kms_addresses[0]}:1688 | Out-Null; \$i = $adapter; Remove-NetRoute -InterfaceIndex \$i -DestinationPrefix 0.0.0.0/0 -Confirm:\$false; Remove-NetIPAddress -InterfaceIndex \$i -IPAddress $guest_ip -Confirm:\$false; Set-NetIPInterface -InterfaceIndex \$i -Dhcp Enabled" > /dev/null ||
  fail "couldn't take the activation's address off the guest's network adapter."
activation=(
  "$licensed ~~ Windows isn't activated. Azure's KMS answers Azure VMs only: run the conversion on one whose network lets TCP 1688 out to ${kms_addresses[*]}. slmgr said: $(tr -s '\r\n' ' ' <<<"$answer")"
  "(Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\SoftwareProtectionPlatform').KeyManagementServiceName -eq '${kms_addresses[0]}' ~~ Windows' KMS host isn't ${kms_addresses[0]}"
  "-not (Get-NetIPAddress -IPAddress $guest_ip -ErrorAction SilentlyContinue) -and (Get-NetIPInterface -AddressFamily IPv4 -InterfaceIndex $adapter).Dhcp -eq 'Enabled' ~~ the activation's address is still on the guest's network adapter, or the adapter doesn't take DHCP"
)
for check in "${activation[@]}"; do
  guest_ps "$run/agent.sock" "if (${check%% ~~ *}) { exit 0 } else { exit 1 }" > /dev/null || bad+=("${check#* ~~ }")
done
(( ${#bad[@]} == 0 )) || fail "$(IFS=';'; echo "${bad[*]}")."
grant_close || fail "couldn't show that the guest's way out to Azure's KMS is gone, so the image isn't checked with no network. $partial is left for you to look at."
say "Windows activated against Azure's KMS, which it renews against at ${kms_addresses[0]}:1688"
guest_ps "$run/agent.sock" 'Stop-Service sshd; Get-ChildItem C:\ProgramData\ssh -Filter "ssh_host_*" | Remove-Item -Force' ||
  fail "couldn't remove the SSH host keys sshd made at this boot."
python3 "$qga" "$run/agent.sock" shutdown
ch_wait_exit 300
disk_owner "$partial" back

# 4. The image is written again, in order, with a hole for each aligned 1 MiB of zeros. The guest's boots wrote the
# copy in small pieces, and freeing every zero block of it leaves thousands of extents, which every reflink copy of the
# image pays for (each FICLONE walks them). Written in order, the same bytes take tens to hundreds of extents for 1-3 %
# more room.
say "writing the image in order"
python3 - "$partial" "$partial.compact" <<'PY'
import os, sys
source, target = sys.argv[1], sys.argv[2]
MIB = 1 << 20
zeros = bytes(MIB)
src = os.open(source, os.O_RDONLY)
dst = os.open(target, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
size = os.fstat(src).st_size
# The file has its full size before any write, so no write extends it and XFS reserves no room past its end.
os.ftruncate(dst, size)
offset = 0
while offset < size:
    try:
        data = os.lseek(src, offset, os.SEEK_DATA)
    except OSError:
        break
    hole = os.lseek(src, data, os.SEEK_HOLE)
    block = data - data % MIB
    while block < hole:
        chunk = os.pread(src, min(MIB, size - block), block)
        if chunk != zeros[: len(chunk)]:
            os.pwrite(dst, chunk, block)
        block += MIB
    offset = max(block, offset)
os.fsync(dst)
PY
cmp -s "$partial" "$partial.compact" || fail "the image written in order doesn't read the same as $partial."
mv "$partial.compact" "$partial"

# 5. A copy of the image that no boot has seen, booted as a Planner's VM boots it but with no way out (the activation's
# grant is gone, and the device's fence stays), must come up activated: so every Planner's guest starts activated,
# whatever file its copy is.
say "checking that a new copy of the image boots activated with no network"
# The copy goes beside the image, where a reflink copy takes no time or room. Now and then a boot under Cloud Hypervisor
# spins without reaching the agent, so a copy whose agent doesn't answer in 300 s is booted once more, as Planners' VMs are.
copy="$partial.copy"
fence_holds || fail "the guest's network device isn't behind its firewall rules, so the image isn't checked with no network. $partial is left for you to look at."
for attempt in 1 2; do
  rm -f "$copy" "$run/copy.sock"
  cp --reflink=auto --sparse=always "$partial" "$copy"
  disk_owner "$copy"
  ch_start "$run/copy.sock" 900
  python3 "$qga" "$run/copy.sock" wait 300 && break
  vmm_stop
  disk_owner "$copy" back
  (( attempt < 2 )) || { cat "$work/ch.log" >&2; fail "the guest agent of a new copy of the image didn't answer on COM1 within 300 s, twice."; }
  say "a new copy's agent didn't answer within 300 s; booting it again"
done
guest_ps "$run/copy.sock" "if ($licensed) { exit 0 } else { exit 1 }" > /dev/null ||
  fail "a new copy of the image boots unactivated: Windows doesn't keep its activation on a Planner's hardware."
guest_ps "$run/copy.sock" "if (\$($vsock_lock | Out-Null; \$LASTEXITCODE) -eq 0) { exit 0 } else { exit 1 }" > /dev/null ||
  fail "a new copy of the image doesn't keep its VirtIO socket device shut to all but SYSTEM and the ChopinGuestBridge service, or a launch account can use it."
python3 "$qga" "$run/copy.sock" shutdown
ch_wait_exit 300
disk_owner "$copy" back
rm -f "$copy"
copy=""

# The image is fixed and named by its SHA-256.
chmod 0444 "$partial"
digest="$(sha256sum "$partial" | cut -d' ' -f1)"
mv "$partial" "$output"
printf '%s  %s\n' "$digest" "$(basename "$output")" > "$output.sha256"
python3 - "$output" "$digest" "$os" > "$output.json" <<'PY'
import json, os, sys
path, digest, osinfo = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
st = os.stat(path)
# launchAccounts: this conversion checked that a launch account can create nothing directly in C:\ProgramData, and
# that the image holds what chopin's setup makes; a conversion that didn't check it doesn't say so.
print(json.dumps({"image": os.path.basename(path), "sha256": digest, "sizeBytes": st.st_size,
                  "allocatedBytes": st.st_blocks * 512, "windows": {k: osinfo.get(k) for k in ("pretty-name", "version", "kernel-release")},
                  "launchAccounts": "refused"}, indent=2))
PY
say "wrote $output ($(du -h "$output" | cut -f1) allocated), SHA-256 $digest"
