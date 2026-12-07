#!/bin/sh
# Prepares an Ubuntu guest disk to run Chopin Planners in a virtual machine of their own.
# Run it once, as root, inside the guest while its base disk is built: for example as the
# cloud-init user data of the guest's first boot. Running it again changes nothing more.
#
# It sets up, inside the guest:
#   - the stock QEMU guest agent on vsock port 1001, which trims, freezes and thaws the guest's
#     file systems around a save;
#   - the kernel's VM Generation ID driver (from linux-modules-extra), which reseeds the guest's
#     random number generator each time a checkpoint of its memory is restored;
#   - no vsock loopback transport (modprobe block plus a prepare- and boot-time kernel check that
#     also refuses built-in CONFIG_VSOCKETS_LOOPBACK=y), so a process inside the guest that isn't
#     root can't connect to those two ports (root in the guest could load it, and has nothing to
#     gain: launches run as root);
#   - the Chopin launcher on vsock port 1002, run from the read-only tools disk the host attaches
#     (serial chopin-tools), which starts Planners and writes their credentials to /run/chopin;
#   - a fixed address for each of the pool VM's two guest slots, chosen by the network card's MAC
#     (slot N: guest 172.29.0.(4N+2)/30, host 172.29.0.(4N+1)), with no gateway and no DNS: the
#     guest reaches only the host's proxy;
#   - no swap, so those credentials, which live in memory only, are never paged to the disk;
#   - no crash dumps (apport off, cores piped to /bin/false, systemd-coredump storing nothing), so
#     a crashed process's memory, credentials included, never lands on the disk;
#   - the kernel zeroing every page it frees (init_on_free=1), so a credential a launch held doesn't
#     linger in free memory, where root in the guest or a memory checkpoint could find it;
#   - no cache flushes from the root file system (barrier=0). This assumes what pool runners
#     guarantee: the disk image lives on the pool VM's scratch disk, which doesn't outlive the pool
#     VM, so a flush would cost an fsync there and protect nothing; a save is durable only once the
#     host has uploaded it and Chopin has recorded it. Don't use this script for a guest whose disk
#     image is itself the durable copy;
#   - no file system check of /boot and /boot/efi at boot, which avoids Ubuntu's race between
#     that check and udev that can stop a boot in emergency mode;
#   - the hostname on a 127.0.1.1 line of /etc/hosts, so sudo and others resolve it without DNS;
#   - cloud-init off from the next boot on, so a woken guest doesn't run first-boot setup again.
set -eu

say() { printf 'prepare-guest: %s\n' "$*"; }

if [ "$(id -u)" != 0 ]; then
	say "run this as root inside the guest (sudo sh prepare-guest.sh)." >&2
	exit 1
fi

say "installing the QEMU guest agent and the VM Generation ID driver"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q qemu-guest-agent python3 "linux-modules-extra-$(uname -r)"
modprobe vmgenid

units=/etc/systemd/system

say "keeping the vsock loopback transport from loading"
cat > /etc/modprobe.d/chopin-vsock.conf <<'EOF'
# Chopin: with this transport a process inside the guest could connect to the guest agent (vsock
# port 1001) and the launcher (port 1002), which only the host and root in the guest may reach.
install vsock_loopback /bin/false
EOF
if [ -r /proc/modules ] && grep -q '^vsock_loopback ' /proc/modules; then
	if ! modprobe -r vsock_loopback; then
		say "vsock_loopback is loaded and in use; stop what uses it, then run this script again." >&2
		exit 1
	fi
fi

say "installing the boot-time vsock loopback guard"
install -d -m 0755 /usr/local/libexec
cat > /usr/local/libexec/chopin-check-vsock-loopback.tmp <<'CHOPIN_VSOCK_CHECK_EOF'
#!/bin/sh
# Fails closed if the Linux vsock loopback transport (vsock_loopback) is loaded, built into the
# running kernel (CONFIG_VSOCKETS_LOOPBACK=y), unblocked in modprobe.d, or cannot be ruled out.
set -eu

fail() {
	printf 'chopin-check-vsock-loopback: %s\n' "$*" >&2
	exit 1
}

root=""
case "$#" in
	0) ;;
	2)
		if [ "$1" != "--root" ] || [ -z "$2" ]; then
			printf 'chopin-check-vsock-loopback: usage: chopin-check-vsock-loopback [--root DIR]\n' >&2
			exit 2
		fi
		root="${2%/}"
		;;
	*)
		printf 'chopin-check-vsock-loopback: usage: chopin-check-vsock-loopback [--root DIR]\n' >&2
		exit 2
		;;
esac

check_loaded_and_sysfs() {
	proc_modules="$root/proc/modules"
	if [ -e "$proc_modules" ] || [ -L "$proc_modules" ]; then
		[ -r "$proc_modules" ] || fail "/proc/modules is not readable; cannot confirm vsock_loopback is absent."
		rc=0
		grep -q '^vsock_loopback ' "$proc_modules" || rc=$?
		if [ "$rc" -eq 0 ]; then
			fail "vsock_loopback is loaded in /proc/modules."
		elif [ "$rc" -ne 1 ]; then
			fail "failed to read /proc/modules (exit $rc)."
		fi
	fi

	sys_module_dir="$root/sys/module"
	if [ -d "$sys_module_dir" ] && [ ! -r "$sys_module_dir" ]; then
		fail "/sys/module is not readable; cannot confirm vsock_loopback is absent."
	fi
	if [ -e "$sys_module_dir/vsock_loopback" ] || [ -L "$sys_module_dir/vsock_loopback" ]; then
		fail "/sys/module/vsock_loopback is present; vsock_loopback is active or built into this kernel."
	fi
}

modprobe_conf="$root/etc/modprobe.d/chopin-vsock.conf"
if [ ! -f "$modprobe_conf" ] || [ ! -r "$modprobe_conf" ]; then
	fail "/etc/modprobe.d/chopin-vsock.conf is missing or unreadable."
fi
rc=0
grep -qx 'install vsock_loopback /bin/false' "$modprobe_conf" || rc=$?
if [ "$rc" -ne 0 ]; then
	fail "/etc/modprobe.d/chopin-vsock.conf does not contain 'install vsock_loopback /bin/false'."
fi

check_loaded_and_sysfs

release="$(uname -r)" || fail "uname -r failed."
[ -n "$release" ] || fail "uname -r returned an empty kernel release."

builtin_file="$root/lib/modules/$release/modules.builtin"
if [ -e "$builtin_file" ] || [ -L "$builtin_file" ]; then
	[ -r "$builtin_file" ] || fail "$builtin_file is not readable."
	rc=0
	grep -Eq '(^|/)vsock_loopback\.ko(\.[^[:space:]]*)?$' "$builtin_file" || rc=$?
	if [ "$rc" -eq 0 ]; then
		fail "vsock_loopback is built into kernel $release ($builtin_file)."
	elif [ "$rc" -ne 1 ]; then
		fail "failed to read $builtin_file (exit $rc)."
	fi
fi

boot_cfg="$root/boot/config-$release"
if [ -e "$boot_cfg" ] || [ -L "$boot_cfg" ]; then
	[ -r "$boot_cfg" ] || fail "$boot_cfg is not readable."
	rc=0
	grep -qx 'CONFIG_VSOCKETS_LOOPBACK=y' "$boot_cfg" || rc=$?
	if [ "$rc" -eq 0 ]; then
		fail "kernel config ($boot_cfg) enables built-in CONFIG_VSOCKETS_LOOPBACK=y."
	elif [ "$rc" -ne 1 ]; then
		fail "failed to read $boot_cfg (exit $rc)."
	fi
fi

command -v python3 >/dev/null 2>&1 || fail "python3 is unavailable for the live AF_VSOCK loopback probe."

python3 -I - "$root/dev/vsock" "$root/proc/config.gz" <<'PY_EOF'
import errno
import fcntl
import gzip
import os
import socket
import struct
import sys
import zlib

dev_vsock = sys.argv[1]
proc_cfg = sys.argv[2]
has_dev_vsock = os.path.lexists(dev_vsock)
AF_VSOCK = getattr(socket, "AF_VSOCK", 40)
VMADDR_CID_LOCAL = getattr(socket, "VMADDR_CID_LOCAL", 1)
VMADDR_PORT_ANY = getattr(socket, "VMADDR_PORT_ANY", 0xFFFFFFFF)
VMADDR_CID_ANY = 0xFFFFFFFF
IOCTL_VM_SOCKETS_GET_LOCAL_CID = 0x07B9

BIND_ABSENT = {errno.EADDRNOTAVAIL, errno.ENODEV, errno.ENETUNREACH}
CONNECT_ABSENT = {errno.ENETUNREACH, errno.ENODEV, errno.EADDRNOTAVAIL}


def fail(msg):
	sys.stderr.write(f"chopin-check-vsock-loopback: {msg}\n")
	sys.exit(1)


if os.path.lexists(proc_cfg):
	try:
		with gzip.open(proc_cfg, "rt", encoding="utf-8", errors="replace") as f:
			for line in f:
				if line.rstrip("\r\n") == "CONFIG_VSOCKETS_LOOPBACK=y":
					fail("kernel config (/proc/config.gz) enables built-in CONFIG_VSOCKETS_LOOPBACK=y.")
	except (OSError, EOFError, zlib.error) as exc:
		fail(f"failed to read /proc/config.gz: {exc}")


try:
	s = socket.socket(AF_VSOCK, socket.SOCK_STREAM)
except OSError as exc:
	if exc.errno in (errno.EAFNOSUPPORT, errno.EPROTONOSUPPORT):
		if has_dev_vsock:
			name = errno.errorcode.get(exc.errno, exc.errno)
			fail(f"/dev/vsock exists but AF_VSOCK socket failed with {name}.")
		sys.exit(0)
	fail(f"unexpected error opening AF_VSOCK socket: {exc}")

try:
	try:
		s.bind((VMADDR_CID_LOCAL, VMADDR_PORT_ANY))
	except OSError as exc:
		if exc.errno not in BIND_ABSENT:
			name = errno.errorcode.get(exc.errno, exc.errno)
			fail(f"unexpected error probing AF_VSOCK bind(CID_LOCAL): {name}: {exc.strerror}")
	else:
		fail("AF_VSOCK bind(VMADDR_CID_LOCAL) succeeded; vsock_loopback is active (loaded or built in).")
finally:
	s.close()


def probe_connect(cid, label):
	c = socket.socket(AF_VSOCK, socket.SOCK_STREAM)
	try:
		c.settimeout(0.5)
		try:
			c.connect((cid, 1))
		except OSError as exc:
			if exc.errno not in CONNECT_ABSENT:
				name = errno.errorcode.get(exc.errno, exc.errno)
				fail(
					f"AF_VSOCK connect({label}={cid}) did not fail as unreachable: {name}: {exc.strerror}"
				)
		else:
			fail(f"AF_VSOCK connect({label}={cid}) succeeded; vsock_loopback is active.")
	finally:
		c.close()


probe_connect(VMADDR_CID_LOCAL, "VMADDR_CID_LOCAL")

if has_dev_vsock:
	try:
		with open(dev_vsock, "rb") as f:
			buf = bytearray(4)
			fcntl.ioctl(f.fileno(), IOCTL_VM_SOCKETS_GET_LOCAL_CID, buf, True)
			local_cid = struct.unpack("=I", buf)[0]
	except OSError as exc:
		fail(f"failed to read local vsock CID from {dev_vsock}: {exc}")
	if 3 <= local_cid < VMADDR_CID_ANY:
		probe_connect(local_cid, "local_cid")
PY_EOF

# Re-check after opening AF_VSOCK in case socket creation autoloaded vsock_loopback.
check_loaded_and_sysfs
CHOPIN_VSOCK_CHECK_EOF
chmod 0755 /usr/local/libexec/chopin-check-vsock-loopback.tmp
mv -f /usr/local/libexec/chopin-check-vsock-loopback.tmp /usr/local/libexec/chopin-check-vsock-loopback
/usr/local/libexec/chopin-check-vsock-loopback

say "writing the guest agent, tools disk and launcher units"
cat > "$units/chopin-guest-agent.service" <<'EOF'
[Unit]
Description=QEMU guest agent on vsock port 1001 for Chopin
ConditionPathExists=/dev/vsock

[Service]
ExecStartPre=/usr/local/libexec/chopin-check-vsock-loopback
ExecStart=/usr/sbin/qemu-ga --method=vsock-listen --path=3:1001 --allow-rpcs=guest-sync,guest-sync-delimited,guest-ping,guest-info,guest-fsfreeze-freeze,guest-fsfreeze-thaw,guest-fsfreeze-status,guest-fstrim,guest-get-time,guest-shutdown
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
EOF

cat > "$units/opt-chopin.mount" <<'EOF'
[Unit]
Description=Chopin tools disk, read-only
# Out of the boot's file system targets: a guest booted without the tools disk boots as fast, and
# only the launcher waits for it.
DefaultDependencies=no
Conflicts=umount.target
Before=umount.target

[Mount]
What=/dev/disk/by-id/virtio-chopin-tools
Where=/opt/chopin
Type=ext4
Options=ro,nodev,nosuid
EOF

cat > "$units/chopin-launcher.service" <<'EOF'
[Unit]
Description=Chopin launcher
RequiresMountsFor=/opt/chopin
# Started at boot, but the boot doesn't wait for it: without the tools disk it waits alone.
DefaultDependencies=no
After=basic.target
Conflicts=shutdown.target
Before=shutdown.target

[Service]
ExecStart=/opt/chopin/node/bin/node /opt/chopin/guest/launcher.mjs /run/chopin/launcher.sock
RuntimeDirectory=chopin
RuntimeDirectoryMode=0700
Restart=always
RestartSec=1

[Install]
WantedBy=multi-user.target
EOF

cat > "$units/chopin-launcher-vsock.socket" <<'EOF'
[Unit]
Description=Chopin launcher on vsock port 1002

[Socket]
ExecStartPre=/usr/local/libexec/chopin-check-vsock-loopback
ListenStream=vsock:3:1002

[Install]
WantedBy=sockets.target
EOF

cat > "$units/chopin-launcher-vsock.service" <<'EOF'
[Unit]
Description=Chopin launcher on vsock port 1002, passed to its unix socket
Requires=chopin-launcher.service
After=chopin-launcher.service

[Service]
ExecStart=/usr/lib/systemd/systemd-socket-proxyd /run/chopin/launcher.sock
EOF

say "writing the guest slots' network addresses"
for slot in 0 1; do
	cat > "/etc/systemd/network/10-chopin-slot$slot.network" <<EOF
[Match]
MACAddress=52:54:00:70:dd:0$slot

[Network]
Address=172.29.0.$((4 * slot + 2))/30
LinkLocalAddressing=no
IPv6AcceptRA=no
EOF
done

say "turning swap off for good"
swapoff -a
awk '!/^[[:space:]]*#/ && $3 == "swap" && $1 ~ /^\// { print $1 }' /etc/fstab | while read -r file; do
	if [ -f "$file" ]; then rm -f "$file"; fi
done
awk '/^[[:space:]]*#/ || $3 != "swap"' /etc/fstab > /etc/fstab.chopin
cat /etc/fstab.chopin > /etc/fstab
rm -f /etc/fstab.chopin
systemctl mask swap.target

say "turning crash dumps off"
if [ -f /etc/default/apport ]; then
	sed -i 's/^enabled=.*/enabled=0/' /etc/default/apport
fi
systemctl disable --now apport.service 2>/dev/null || true
cat > /etc/sysctl.d/90-chopin-no-core-dumps.conf <<'EOF'
kernel.core_pattern=|/bin/false
EOF
mkdir -p /etc/systemd/coredump.conf.d
cat > /etc/systemd/coredump.conf.d/90-chopin.conf <<'EOF'
[Coredump]
Storage=none
ProcessSizeMax=0
EOF
sysctl -q -p /etc/sysctl.d/90-chopin-no-core-dumps.conf
rm -rf /var/crash/* /var/lib/systemd/coredump/*

say "zeroing freed memory from the next boot on"
mkdir -p /etc/default/grub.d
cat > /etc/default/grub.d/90-chopin.cfg <<'EOF'
# Chopin: the kernel zeroes every page it frees, so a credential doesn't linger in free memory.
GRUB_CMDLINE_LINUX_DEFAULT="$GRUB_CMDLINE_LINUX_DEFAULT init_on_free=1"
EOF
update-grub

say "skipping the boot-time check of /boot and /boot/efi, and the root file system's flushes"
awk 'BEGIN { OFS = "\t" }
	/^[[:space:]]*#/ || NF < 6 { print; next }
	$2 == "/boot" || $2 == "/boot/efi" { $6 = 0 }
	$2 == "/" && $3 == "ext4" && $4 !~ /(^|,)barrier=0(,|$)/ { $4 = $4 ",barrier=0" }
	{ print }' /etc/fstab > /etc/fstab.chopin
cat /etc/fstab.chopin > /etc/fstab
rm -f /etc/fstab.chopin

say "naming the guest's hostname in /etc/hosts"
grep -v '^127\.0\.1\.1[[:space:]]' /etc/hosts > /etc/hosts.chopin || true
printf '127.0.1.1\t%s\n' "$(hostname)" >> /etc/hosts.chopin
cat /etc/hosts.chopin > /etc/hosts
rm -f /etc/hosts.chopin

if [ -d /etc/cloud ]; then
	say "turning cloud-init off from the next boot on"
	touch /etc/cloud/cloud-init.disabled
fi

systemctl daemon-reload
systemctl enable chopin-guest-agent.service chopin-launcher.service chopin-launcher-vsock.socket
if [ -e /dev/vsock ]; then
	say "starting the guest agent and the launcher"
	systemctl start --no-block chopin-guest-agent.service chopin-launcher-vsock.socket chopin-launcher.service
fi
say "done"
