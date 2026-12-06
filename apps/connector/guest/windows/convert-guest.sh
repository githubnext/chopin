#!/usr/bin/env bash
# Turn the disk of a Windows machine prepared with prepare-guest.ps1 into a Planner's guest image for Cloud Hypervisor.
# See docs/sessions/guest-image-windows.md.
#
#   sudo ./convert-guest.sh --source windows.vhd --output windows-guest.img --firmware CLOUDHV.fd
#
# Run it as root on a Linux machine with KVM (/dev/kvm), QEMU with OVMF, Cloud Hypervisor, Python 3 and diffutils.
# Put the output on XFS with reflink=1 or on btrfs, so the copies it makes take no time or room.
#
# The source is the prepared machine's whole disk, taken after Windows shut down cleanly: a raw disk, or a fixed VHD
# such as an Azure managed disk's export. The machine must have booted from an NVMe disk, so Windows' own NVMe driver
# starts at boot. The script never changes the source. It:
#   1. copies the source to OUTPUT.partial, dropping a VHD's 512-byte footer;
#   2. boots it once under QEMU, from the same NVMe disk, with an extra virtio disk and a virtio network adapter, so
#      Windows binds the viostor and NetKVM drivers the guest tools staged. At this boot, the first-boot task
#      prepare-guest.ps1 registered makes viostor a boot driver (Start=0), because Cloud Hypervisor gives the guest its
#      disk as a virtio disk, finishes the image, and shuts Windows down;
#   3. boots it under Cloud Hypervisor, with the devices a Planner's guest has, so Windows installs them once here and
#      not at every Planner's first boot, and checks it through the guest agent on COM1: the agent answers, a VSS
#      freeze and thaw cover the same volumes, TRIM runs, the agent refuses commands outside its list, identity.ps1 is
#      installed and no chain is recorded, the page file is on C: and encrypted, nothing else writes
#      memory or script text to the disk (no hibernation file, crash dump, error-report dump or PowerShell script block
#      log), automatic updates are off, Windows
#      has a time zone, and the cloud's VM agent is gone. It removes the SSH host keys sshd made at this boot. Windows
#      shuts down;
#   4. writes the image again in order, with a hole for each aligned 1 MiB of zeros, so it has few extents and reflink
#      copies of it are fast, and writes OUTPUT (read-only), OUTPUT.sha256 and OUTPUT.json.
# Each boot gets no network: the adapters are there for Windows to bind its drivers, and nothing answers on them.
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
for tool in qemu-system-x86_64 cloud-hypervisor python3 cmp sha256sum ip iconv; do
  command -v "$tool" >/dev/null || refuse "$tool isn't installed."
done
for file in "$source" "$firmware" "$ovmf_code" "$ovmf_vars"; do
  [[ -f "$file" ]] || refuse "$file doesn't exist."
done
[[ ! -e "$output" ]] || refuse "$output already exists. Remove it or name another output."
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
qga="$here/qga.py"
[[ -f "$qga" ]] || refuse "qga.py must be next to this script."

partial="$output.partial"
work="$(mktemp -d)"
tap="cg$$"
vmm=""
cleanup() {
  [[ -z "$vmm" ]] || kill "$vmm" 2>/dev/null || true
  ip link delete "$tap" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

# 1. The copy. A fixed VHD is the raw disk followed by a 512-byte footer that starts with "conectix".
size=$(stat -c %s "$source")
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

# Waits for QEMU or Cloud Hypervisor ($1, its PID) to exit after Windows shuts down, at most $2 seconds.
# On a timeout it stops the VM and fails with $3, or with a plain message.
wait_exit() {
  local deadline=$(( SECONDS + $2 )) message="Windows didn't shut down"
  [[ -z "${3:-}" ]] || message="$3"
  while kill -0 "$1" 2>/dev/null; do
    if (( SECONDS >= deadline )); then
      kill "$1" 2>/dev/null || true
      fail "$message within $2 s. $partial is left for you to look at."
    fi
    sleep 2
  done
}
# Runs PowerShell commands ($2) in the guest through the agent on socket $1, and prints their output.
guest_ps() {
  python3 "$qga" "$1" exec powershell.exe -NoProfile -NonInteractive -EncodedCommand \
    "$(printf '%s\n%s' "\$ProgressPreference = 'SilentlyContinue'" "$2" | iconv -t UTF-16LE | base64 -w0)"
}

# 2. The QEMU boot that binds the virtio drivers. The first-boot task shuts Windows down when it's done. This boot has
# no serial port, so the only one Windows keeps is Cloud Hypervisor's, as COM1.
say "booting under QEMU to bind the virtio drivers"
cp "$ovmf_vars" "$work/vars.fd"
truncate -s 1M "$work/bind.img"
qemu-system-x86_64 -nodefaults -no-user-config -display none -machine q35,accel=kvm \
  -cpu host,hv_relaxed,hv_vapic,hv_spinlocks=0x1fff,hv_time -smp "$cpus" -m "$memory" \
  -drive if=pflash,format=raw,readonly=on,file="$ovmf_code" -drive if=pflash,format=raw,file="$work/vars.fd" \
  -drive file="$partial",format=raw,if=none,id=boot,cache=none,aio=native,discard=unmap -device nvme,drive=boot,serial=boot \
  -drive file="$work/bind.img",format=raw,if=none,id=bind -device virtio-blk-pci,drive=bind,disable-legacy=on \
  -netdev user,id=net,restrict=on -device virtio-net-pci,netdev=net,disable-legacy=on \
  -pidfile "$work/qemu.pid" -daemonize > "$work/qemu.log" 2>&1 || { cat "$work/qemu.log" >&2; fail "QEMU didn't start."; }
vmm="$(cat "$work/qemu.pid")"
wait_exit "$vmm" 1200 "the first-boot task didn't shut Windows down (did prepare-guest.ps1 finish, and did Windows shut down cleanly before the disk was taken? The task's log is C:\\ProgramData\\chopin-guest\\first-boot.log in the image)"
vmm=""

# 3. The Cloud Hypervisor boot that installs the guest's devices once, and the checks.
say "booting under Cloud Hypervisor"
ip tuntap add "$tap" mode tap
ip link set "$tap" up
cloud-hypervisor --firmware "$firmware" --disk path="$partial",image_type=raw,direct=off \
  --cpus boot="$cpus",kvm_hyperv=on --memory size="$memory" --net tap="$tap" --rng src=/dev/urandom \
  --serial socket="$work/agent.sock" --console off > "$work/ch.log" 2>&1 &
vmm=$!
python3 "$qga" "$work/agent.sock" wait 900 || { cat "$work/ch.log" >&2; fail "the guest agent didn't answer on COM1 within 900 s under Cloud Hypervisor."; }
os="$(python3 "$qga" "$work/agent.sock" call guest-get-osinfo)"
say "running: $os"
frozen="$(python3 "$qga" "$work/agent.sock" call guest-fsfreeze-freeze)" || fail "VSS couldn't freeze the guest's volumes."
thawed="$(python3 "$qga" "$work/agent.sock" call guest-fsfreeze-thaw)" || fail "the thaw after a freeze of $frozen volumes failed."
[[ "$frozen" =~ ^[1-9][0-9]*$ && "$thawed" == "$frozen" ]] || fail "VSS froze $frozen volumes and thawed $thawed."
say "VSS froze and thawed $frozen volumes"
python3 "$qga" "$work/agent.sock" call guest-fstrim > /dev/null || fail "TRIM through the guest agent failed."
if python3 "$qga" "$work/agent.sock" call guest-file-open '{"path":"C:\\Windows\\win.ini"}' > /dev/null 2>&1; then
  fail "the guest agent answers guest-file-open, so its list of allowed commands isn't set."
fi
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
  '[bool](Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\TimeZoneInformation).TimeZoneKeyName ~~ Windows has no time zone'
  '(Get-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU -ErrorAction SilentlyContinue).NoAutoUpdate -eq 1 ~~ automatic updates are on'
  '(Get-ItemProperty HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl).CrashDumpEnabled -eq 0 ~~ crash dumps are on'
  '(Get-ItemProperty "HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting").Disabled -eq 1 ~~ Windows Error Reporting is on'
  '-not (Test-Path -LiteralPath C:\hiberfil.sys) ~~ there is a hibernation file'
  '(Get-ItemProperty HKLM:\SOFTWARE\Policies\Microsoft\Windows\PowerShell\ScriptBlockLogging -ErrorAction SilentlyContinue).EnableScriptBlockLogging -eq 0 ~~ PowerShell logs script blocks'
  'Test-Path "C:\Program Files\Chopin Guest\identity.ps1" ~~ identity.ps1 isn'"'"'t installed'
  '-not (Get-ItemProperty HKLM:\SOFTWARE\Chopin\Guest -ErrorAction SilentlyContinue).Chain ~~ the image already belongs to a chain'
)
failed="$(guest_ps "$work/agent.sock" 'Get-Content -LiteralPath C:\ProgramData\chopin-guest\first-boot-failed -ErrorAction SilentlyContinue' 2>/dev/null)" || true
[[ -z "$failed" ]] || fail "the first-boot task failed under QEMU: $failed (its log is C:\\ProgramData\\chopin-guest\\first-boot.log in the image)."
bad=()
for check in "${checks[@]}"; do
  guest_ps "$work/agent.sock" "if (${check% ~~ *}) { exit 0 } else { exit 1 }" > /dev/null || bad+=("${check#* ~~ }")
done
(( ${#bad[@]} == 0 )) || fail "the guest failed its checks: $(IFS=';'; echo "${bad[*]}")."
say "checks passed: agent allow list, TRIM, no cloud agent or provisioning files, administrator password replaced, page file on C: encrypted, no hibernation file, crash dump, error-report dump or script block log, no automatic updates, time zone, viostor boot driver, sshd, identity.ps1, no chain"
guest_ps "$work/agent.sock" 'Stop-Service sshd; Get-ChildItem C:\ProgramData\ssh -Filter "ssh_host_*" | Remove-Item -Force' ||
  fail "couldn't remove the SSH host keys sshd made at this boot."
python3 "$qga" "$work/agent.sock" shutdown
wait_exit "$vmm" 300
vmm=""

# 4. The image is written again, in order, with a hole for each aligned 1 MiB of zeros. The guest's boots wrote the
# copy in small pieces, and freeing every zero block of it leaves thousands of extents, which every reflink copy of the
# image pays for (each FICLONE walks them). Written in order, the same bytes take tens to hundreds of extents for 1-3 %
# more room. Then the image is fixed and named by its SHA-256.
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
chmod 0444 "$partial"
digest="$(sha256sum "$partial" | cut -d' ' -f1)"
mv "$partial" "$output"
printf '%s  %s\n' "$digest" "$(basename "$output")" > "$output.sha256"
python3 - "$output" "$digest" "$os" > "$output.json" <<'PY'
import json, os, sys
path, digest, osinfo = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
st = os.stat(path)
print(json.dumps({"image": os.path.basename(path), "sha256": digest, "sizeBytes": st.st_size,
                  "allocatedBytes": st.st_blocks * 512, "windows": {k: osinfo.get(k) for k in ("pretty-name", "version", "kernel-release")}}, indent=2))
PY
say "wrote $output ($(du -h "$output" | cut -f1) allocated), SHA-256 $digest"
