# Prepare a Windows installation to become a Planner's guest disk under Cloud Hypervisor.
#
# Run it once, elevated (or as SYSTEM), on the Windows machine whose disk you turn into the guest image, then shut that
# machine down cleanly and convert its disk with convert-guest.sh. See docs/sessions/guest-image-windows.md.
#
#   .\prepare-guest.ps1 -VirtioWinGuestTools C:\setup\virtio-win-guest-tools.exe -VirtioWinSha256 SHA256 `
#     -VirtioWinIso C:\setup\virtio-win-VERSION.iso -VirtioWinIsoSha256 ISO_SHA256
#
# identity.ps1 and vsock-lock.ps1 must be in the same folder as this script.
#
# What it does, and why:
#   - Installs the virtio-win guest tools after checking their SHA-256: the virtio drivers (viostor for the boot disk,
#     NetKVM for the network), the QEMU guest agent and its VSS provider. The drivers are only staged here; Windows
#     binds them when it first sees the virtio devices.
#   - Stages the VirtIO socket driver (viosock) from the same release's ISO, which the guest tools don't install: the
#     host reaches the guest's launcher over vsock. The driver opens its device to every account; the first-boot task
#     shuts it to all but SYSTEM and the ChopinGuestBridge service, with vsock-lock.ps1 -Set.
#   - Points the QEMU guest agent at COM1. Cloud Hypervisor has no named virtio-serial port, so the agent answers on
#     the guest's serial port, which the host reaches through `--serial socket=PATH`. The agent answers only the
#     commands the host uses. Emergency Management Services (EMS), which would hold COM1, is turned off.
#   - Installs identity.ps1 and vsock-lock.ps1 in C:\Program Files\Chopin Guest. The host runs identity.ps1 at each
#     wake to give a new chain its own computer name, MachineGuid and Windows Update client ID; vsock-lock.ps1 checks
#     at each cold boot that the VirtIO socket device is shut.
#   - Turns on the OpenSSH server with key sign-in only, and removes its host keys: sshd makes new ones the first time it
#     starts in each guest, so no two guests share a host key.
#   - Keeps the page file on C:, where every checkpoint saves it, and encrypts it with a key Windows makes at each boot
#     and keeps only in memory, so the saved disk holds no plaintext memory pages.
#   - Writes no copy of memory or of a script's text to the disk: no hibernation file, no crash dump, no Windows Error
#     Reporting dump, no PowerShell script block logging.
#   - Turns off sleep, automatic updates and automatic restarts, last-access times, scheduled Defender scans (real-time
#     protection stays on), and services that rewrite the disk in the background (SysMain, Windows Search), so a saved
#     disk changes only when the session changes it.
#   - Treats the hardware clock as UTC, which is what Cloud Hypervisor's clock holds.
#   - With -DockerArchive and -DockerSha256 (Docker's Windows release, docker-VERSION.zip, and its SHA-256), turns on
#     Windows containers and installs Docker as the service docker. Containers run with process isolation.
#   - Registers a first-boot task for the two boots convert-guest.sh gives the disk. At the first, it removes the
#     cloud provider's VM agent and the files the cloud left from provisioning (a cloud's own agent may be what runs
#     this script), makes viostor a boot driver, and clears the serial ports Windows has seen; at the second, it
#     starts the guest agent on Cloud Hypervisor's COM1, shuts the VirtIO socket device (vsock-lock.ps1 -Set), and
#     checks that a launch account can create nothing directly in C:\ProgramData. Then it deletes itself.
#
# -GuestUser names the administrator account Planners sign in as over SSH. The first-boot task renames the built-in
# administrator account (RID 500) to it and gives it a random password that nobody keeps: only SSH keys sign in.
#
# Exit codes: 0 prepared; 1 refused or failed (the message says why and what to do).
param(
	[Parameter(Mandatory = $true)][string]$VirtioWinGuestTools,
	[Parameter(Mandatory = $true)][string]$VirtioWinSha256,
	[Parameter(Mandatory = $true)][string]$VirtioWinIso,
	[Parameter(Mandatory = $true)][string]$VirtioWinIsoSha256,
	[string]$GuestUser = 'Administrator',
	[string]$DockerArchive,
	[string]$DockerSha256
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Stop-Prepare([string]$Message) {
	Write-Error "prepare-guest: $Message" -ErrorAction Continue
	exit 1
}

$Principal = [Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()
if (-not $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
	Stop-Prepare 'run this script from an elevated PowerShell, or as SYSTEM.'
}
$Os = Get-CimInstance Win32_OperatingSystem
"Preparing $($Os.Caption), build $($Os.BuildNumber)"

$State = Join-Path $env:ProgramData 'chopin-guest'
New-Item -ItemType Directory -Force $State | Out-Null

# A file the caller pinned: it must exist and have that SHA-256.
function Assert-Pinned([string]$Path, [string]$Sha256, [string]$What) {
	if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { Stop-Prepare "$Path doesn't exist. Download $What and pass its path." }
	$Actual = (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant()
	if ($Actual -ne $Sha256.ToLowerInvariant()) {
		Stop-Prepare "$Path has SHA-256 $Actual, not $Sha256. Download $What again, or pin this file's SHA-256 if you meant to change the release."
	}
}
if ([bool]$DockerArchive -ne [bool]$DockerSha256) { Stop-Prepare 'pass -DockerArchive and -DockerSha256 together, or neither.' }

# The guest tools, only at the SHA-256 the caller pinned.
Assert-Pinned $VirtioWinGuestTools $VirtioWinSha256 'virtio-win-guest-tools.exe of the virtio-win release you pinned'
$Log = Join-Path $State 'virtio-win-install.log'
$Install = Start-Process -FilePath $VirtioWinGuestTools -ArgumentList '/install', '/quiet', '/norestart', '/log', $Log -Wait -PassThru
if ($Install.ExitCode -notin 0, 3010) {
	Stop-Prepare "the virtio-win guest tools installer exited $($Install.ExitCode). Its log is $Log."
}
$Agent = Get-Service -Name 'QEMU-GA' -ErrorAction SilentlyContinue
if (-not $Agent) { Stop-Prepare "the guest tools installed no QEMU-GA service. Check $Log." }
$VssProvider = Get-Service -Name 'QEMU Guest Agent VSS Provider' -ErrorAction SilentlyContinue
if (-not $VssProvider) { Stop-Prepare "the guest tools installed no QEMU Guest Agent VSS Provider, which the agent needs to freeze the disk. Check $Log." }

# The VirtIO socket driver from the release's ISO, only at the SHA-256 the caller pinned, staged in the driver store:
# Windows binds it when it first sees the vsock device, at convert-guest.sh's Cloud Hypervisor boot.
Assert-Pinned $VirtioWinIso $VirtioWinIsoSha256 'virtio-win-VERSION.iso of the virtio-win release you pinned'
$Iso = Mount-DiskImage -ImagePath $VirtioWinIso -PassThru
try {
	$Inf = "$(($Iso | Get-Volume).DriveLetter):\viosock\w11\amd64\viosock.inf"
	if (-not (Test-Path -LiteralPath $Inf -PathType Leaf)) { Stop-Prepare "$VirtioWinIso has no viosock\w11\amd64\viosock.inf: pass the ISO of the release whose guest tools you pinned." }
	$Staged = & pnputil.exe /add-driver $Inf 2>&1 | Out-String
	if ($LASTEXITCODE -ne 0) { Stop-Prepare "pnputil /add-driver $Inf exited $($LASTEXITCODE): $Staged" }
} finally {
	Dismount-DiskImage -ImagePath $VirtioWinIso | Out-Null
}

# The agent on COM1, answering only the commands the host uses. --retry-path keeps it running instead of exiting when
# it can't open the port. guest-exec and guest-exec-status run identity.ps1 at each wake. guest-fsfreeze-freeze-list
# freezes C: alone: VSS refuses the volume of a read-only FAT32 tools disk, so with one attached a freeze of every
# volume fails.
$AgentKey = 'HKLM:\SYSTEM\CurrentControlSet\Services\QEMU-GA'
$ImagePath = (Get-ItemProperty -LiteralPath $AgentKey).ImagePath
if ($ImagePath -notmatch '^\s*"([^"]+qemu-ga\.exe)"') { Stop-Prepare "QEMU-GA's command line is $ImagePath, which doesn't start with the quoted path of qemu-ga.exe." }
$Commands = 'guest-sync', 'guest-sync-delimited', 'guest-ping', 'guest-info', 'guest-get-osinfo', 'guest-get-time', 'guest-set-time',
	'guest-fsfreeze-status', 'guest-fsfreeze-freeze', 'guest-fsfreeze-freeze-list', 'guest-fsfreeze-thaw', 'guest-fstrim', 'guest-shutdown',
	'guest-exec', 'guest-exec-status'
Set-ItemProperty -LiteralPath $AgentKey -Name ImagePath -Value ('"{0}" -d -m isa-serial -p COM1 --retry-path --allow-rpcs={1}' -f $Matches[1], ($Commands -join ','))

# identity.ps1, which the host runs at each wake, and vsock-lock.ps1, where only administrators can change them.
$Identity = Join-Path $PSScriptRoot 'identity.ps1'
if (-not (Test-Path -LiteralPath $Identity -PathType Leaf)) { Stop-Prepare "identity.ps1 must be next to this script ($PSScriptRoot)." }
$VsockLock = Join-Path $PSScriptRoot 'vsock-lock.ps1'
if (-not (Test-Path -LiteralPath $VsockLock -PathType Leaf)) { Stop-Prepare "vsock-lock.ps1 must be next to this script ($PSScriptRoot)." }
$GuestDir = Join-Path $env:ProgramFiles 'Chopin Guest'
New-Item -ItemType Directory -Force $GuestDir | Out-Null
Copy-Item -LiteralPath $Identity -Destination (Join-Path $GuestDir 'identity.ps1') -Force
Copy-Item -LiteralPath $VsockLock -Destination (Join-Path $GuestDir 'vsock-lock.ps1') -Force
Remove-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Chopin\Guest' -Name Chain -ErrorAction SilentlyContinue
Set-Service -Name 'QEMU-GA' -StartupType Automatic
foreach ($Arguments in @(@('/ems', '{current}', 'off'), @('/bootems', '{bootmgr}', 'off'))) {
	& bcdedit.exe @Arguments | Out-Null
	if ($LASTEXITCODE -ne 0) { Stop-Prepare "bcdedit $($Arguments -join ' ') exited $LASTEXITCODE." }
}

# OpenSSH server: key sign-in only, no host keys in the image.
if (-not (Get-Service -Name sshd -ErrorAction SilentlyContinue)) {
	$Capability = Add-WindowsCapability -Online -Name 'OpenSSH.Server~~~~0.0.1.0'
	if (-not (Get-Service -Name sshd -ErrorAction SilentlyContinue)) {
		Stop-Prepare "Windows didn't install the OpenSSH server (restart needed: $($Capability.RestartNeeded)). Install the OpenSSH.Server capability, then run this script again."
	}
}
Set-Service -Name sshd -StartupType Automatic
$SshDir = Join-Path $env:ProgramData 'ssh'
if (-not (Test-Path -LiteralPath (Join-Path $SshDir 'sshd_config'))) {
	# sshd writes its default configuration the first time it starts.
	Start-Service -Name sshd
}
Stop-Service -Name sshd
$Config = Join-Path $SshDir 'sshd_config'
$Lines = @(Get-Content -LiteralPath $Config | Where-Object { $_ -notmatch '^\s*(PasswordAuthentication|KbdInteractiveAuthentication|PubkeyAuthentication)\s' })
Set-Content -LiteralPath $Config -Encoding ascii -Value (@('PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PubkeyAuthentication yes') + $Lines)
Get-ChildItem -LiteralPath $SshDir -Filter 'ssh_host_*' | Remove-Item -Force
Remove-Item -LiteralPath (Join-Path $SshDir 'administrators_authorized_keys') -Force -ErrorAction SilentlyContinue
$SshRule = Get-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -ErrorAction SilentlyContinue
if ($SshRule) {
	Set-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -Enabled True -Profile Any
} else {
	New-NetFirewallRule -Name 'OpenSSH-Server-In-TCP' -DisplayName 'OpenSSH Server (sshd)' -Enabled True -Direction Inbound -Protocol TCP -LocalPort 22 -Action Allow -Profile Any | Out-Null
}

# Windows containers, when asked for: the Containers feature (it finishes at the next boot) and Docker's Windows
# build, as the service docker. Containers run with process isolation: Linux containers would need WSL 2, which needs
# virtualization inside the guest, which Planners' virtual machines don't have.
if ($DockerArchive) {
	Assert-Pinned $DockerArchive $DockerSha256 "the docker-VERSION.zip of Docker's Windows release you pinned"
	$Feature = Enable-WindowsOptionalFeature -Online -FeatureName Containers -All -NoRestart
	"Containers feature: restart needed $($Feature.RestartNeeded)"
	$DockerDir = Join-Path $env:ProgramFiles 'Docker'
	Remove-Item -LiteralPath $DockerDir -Recurse -Force -ErrorAction SilentlyContinue
	Expand-Archive -LiteralPath $DockerArchive -DestinationPath $env:ProgramFiles -Force
	$MachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
	if (($MachinePath -split ';') -notcontains $DockerDir) { [Environment]::SetEnvironmentVariable('Path', "$MachinePath;$DockerDir", 'Machine') }
	if (-not (Get-Service -Name docker -ErrorAction SilentlyContinue)) {
		& (Join-Path $DockerDir 'dockerd.exe') --register-service
		if ($LASTEXITCODE -ne 0) { Stop-Prepare "dockerd --register-service exited $LASTEXITCODE." }
	}
	Set-Service -Name docker -StartupType Automatic
}

# The page file: on C:, sized by Windows, encrypted with a per-boot key.
$System = Get-CimInstance Win32_ComputerSystem
Set-CimInstance -InputObject $System -Property @{ AutomaticManagedPagefile = $false }
Get-CimInstance Win32_PageFileSetting | Remove-CimInstance
New-CimInstance -ClassName Win32_PageFileSetting -Property @{ Name = 'C:\pagefile.sys'; InitialSize = [uint32]0; MaximumSize = [uint32]0 } | Out-Null
& fsutil.exe behavior set EncryptPagingFile 1 | Out-Null
if ($LASTEXITCODE -ne 0) { Stop-Prepare "fsutil behavior set EncryptPagingFile 1 exited $LASTEXITCODE." }

# No copy of memory on the disk: no hibernation file, no crash dump (CrashDumpEnabled 0), no Windows Error Reporting
# dump, and no PowerShell script block in the event log, which PowerShell otherwise writes for any script it finds
# suspicious, with whatever secret the script holds. No sleep, no update or restart on its own.
& powercfg.exe /hibernate off
& powercfg.exe /change standby-timeout-ac 0
& powercfg.exe /change hibernate-timeout-ac 0
$Policies = @(
	@('HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU', 'NoAutoUpdate', 1),
	@('HKLM:\SOFTWARE\Policies\Microsoft\Windows\WindowsUpdate\AU', 'NoAutoRebootWithLoggedOnUsers', 1),
	@('HKLM:\SYSTEM\CurrentControlSet\Control\TimeZoneInformation', 'RealTimeIsUniversal', 1),
	@('HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl', 'CrashDumpEnabled', 0),
	@('HKLM:\SYSTEM\CurrentControlSet\Control\CrashControl', 'AlwaysKeepMemoryDump', 0),
	@('HKLM:\SOFTWARE\Microsoft\Windows\Windows Error Reporting', 'Disabled', 1),
	@('HKLM:\SOFTWARE\Policies\Microsoft\Windows\Windows Error Reporting', 'Disabled', 1),
	@('HKLM:\SOFTWARE\Policies\Microsoft\Windows\PowerShell\ScriptBlockLogging', 'EnableScriptBlockLogging', 0),
	@('HKLM:\SOFTWARE\Policies\Microsoft\PowerShellCore\ScriptBlockLogging', 'EnableScriptBlockLogging', 0)
)
foreach ($Policy in $Policies) {
	# New-Item -Force on a key that exists would empty it, so only a missing key is created.
	if (-not (Test-Path -LiteralPath $Policy[0])) { New-Item -Path $Policy[0] -Force | Out-Null }
	New-ItemProperty -Path $Policy[0] -Name $Policy[1] -PropertyType DWord -Value $Policy[2] -Force | Out-Null
}
# No last-access time written on every read, and no scheduled Defender scan (real-time protection stays on).
& fsutil.exe behavior set disablelastaccess 1 | Out-Null
Set-MpPreference -ScanScheduleDay 8 -ErrorAction SilentlyContinue
foreach ($Name in 'SysMain', 'WSearch') {
	if (Get-Service -Name $Name -ErrorAction SilentlyContinue) {
		Stop-Service -Name $Name -Force -ErrorAction SilentlyContinue
		Set-Service -Name $Name -StartupType Disabled
	}
}

# The first-boot task, as SYSTEM at each startup until the guest is settled (convert-guest.sh boots it twice).
# The first boot after this script (the QEMU boot): the cloud's agent and provisioning files go, the administrator
# account becomes $GuestUser with a password nobody keeps, viostor becomes a boot driver once Windows binds it to the
# extra virtio disk, and every serial port Windows has seen is removed with its COM name, so Cloud Hypervisor's port
# becomes COM1. Then Windows shuts down. The second boot (the Cloud Hypervisor boot): once COM1 is there, the guest
# agent restarts and opens it, the virtio system disk's write cache is marked power-protected, the VirtIO socket
# device is shut (vsock-lock.ps1 -Set), a throwaway launch account shows it can create nothing directly in
# C:\ProgramData, and the task deletes itself. The restart is needed because an agent that started
# before its COM port existed waits for a virtio-serial port to arrive, never for a COM port.
$FirstBoot = Join-Path $State 'first-boot.ps1'
@'
$ErrorActionPreference = 'Stop'
$State = Join-Path $env:ProgramData 'chopin-guest'
$Stage1 = Join-Path $State 'first-boot-stage1'
$Failed = Join-Path $State 'first-boot-failed'
Start-Transcript -LiteralPath (Join-Path $State 'first-boot.log') -Append | Out-Null
# Starts the guest agent on COM1 once Windows has the port, for the host to read what happened.
function Start-Agent {
	$Deadline = (Get-Date).AddMinutes(10)
	while (-not (Get-PnpDevice -Class Ports -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.Status -eq 'OK' -and $_.FriendlyName -match '\(COM1\)' }) -and (Get-Date) -lt $Deadline) {
		Start-Sleep -Seconds 2
	}
	Get-PnpDevice -Class Ports -PresentOnly -ErrorAction SilentlyContinue | ForEach-Object { "Serial port $($_.InstanceId): $($_.FriendlyName), $($_.Status)" }
	Restart-Service -Name 'QEMU-GA' -Force
}
if (Test-Path -LiteralPath $Failed) {
	# A failed first boot stays failed: the next boot only starts the agent, so the conversion reads the failure.
	Start-Agent
	Stop-Transcript | Out-Null
	exit 1
}
if (-not (Test-Path -LiteralPath $Stage1)) {
	# Every step must succeed. On any failure the task writes first-boot-failed and records no stage, so no image is
	# made from a disk that may still hold the cloud's secrets: the conversion's next boot reads the failure and stops.
	try {
		Remove-Item -LiteralPath $Failed -Force -ErrorAction SilentlyContinue
		# First what lets the next boot, under Cloud Hypervisor, start and report: viostor and COM1.
		$Viostor = 'HKLM:\SYSTEM\CurrentControlSet\Services\viostor'
		$Deadline = (Get-Date).AddMinutes(10)
		while (-not (Test-Path -LiteralPath $Viostor) -and (Get-Date) -lt $Deadline) { Start-Sleep -Seconds 5 }
		if (-not (Test-Path -LiteralPath $Viostor)) { throw 'Windows installed no viostor in 10 minutes: boot this disk with a virtio disk attached.' }
		Set-ItemProperty -LiteralPath $Viostor -Name Start -Value 0
		Get-PnpDevice | Where-Object InstanceId -like 'ACPI\PNP0501\*' | ForEach-Object {
			"Removing serial port $($_.InstanceId) ($($_.FriendlyName))"
			& pnputil.exe /remove-device $_.InstanceId | Out-Null
			if ($LASTEXITCODE -ne 0) { throw "pnputil /remove-device $($_.InstanceId) exited $LASTEXITCODE." }
		}
		Set-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\COM Name Arbiter' -Name ComDB -Type Binary -Value (New-Object byte[] 32)
		$Uninstall = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\SOFTWARE\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*'
		$Agents = Get-ItemProperty -Path $Uninstall -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -like 'Windows Azure VM Agent*' -and $_.PSChildName -match '^\{[0-9A-Fa-f-]+\}$' }
		foreach ($Product in $Agents) {
			"Removing $($Product.DisplayName)"
			$Removal = Start-Process -FilePath msiexec.exe -ArgumentList '/x', $Product.PSChildName, '/quiet', '/norestart' -Wait -PassThru
			if ($Removal.ExitCode -notin 0, 1605, 3010) { throw "msiexec /x $($Product.PSChildName) exited $($Removal.ExitCode)." }
		}
		foreach ($Name in 'WindowsAzureGuestAgent', 'RdAgent', 'WindowsAzureTelemetryService') {
			if (Get-Service -Name $Name -ErrorAction SilentlyContinue) {
				"Removing service $Name"
				Stop-Service -Name $Name -Force
				& sc.exe delete $Name | Out-Null
				if ($LASTEXITCODE -notin 0, 1072) { throw "sc.exe delete $Name exited $LASTEXITCODE." }
			}
		}
		foreach ($Path in 'C:\WindowsAzure', 'C:\Packages', 'C:\AzureData', 'C:\Unattend.xml', 'C:\Windows\Panther\Unattend.xml', 'C:\Windows\Panther\unattend', 'C:\Windows\System32\Sysprep\unattend.xml') {
			if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force }
			if (Test-Path -LiteralPath $Path) { throw "$Path is still there." }
		}
		$Builtin = Get-LocalUser | Where-Object { $_.SID.Value -like 'S-1-5-21-*-500' }
		$Bytes = New-Object byte[] 48
		[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
		Set-LocalUser -InputObject $Builtin -Password (ConvertTo-SecureString ([Convert]::ToBase64String($Bytes) + 'Aa1!') -AsPlainText -Force)
		Enable-LocalUser -InputObject $Builtin
		if ($Builtin.Name -ne '__GUEST_USER__') { Rename-LocalUser -InputObject $Builtin -NewName '__GUEST_USER__' }
		Set-Content -LiteralPath $Stage1 -Value (Get-Date -Format o)
	} catch {
		"Failed: $($_.Exception.Message)"
		Set-Content -LiteralPath $Failed -Value $_.Exception.Message
	}
	Stop-Transcript | Out-Null
	& shutdown.exe /s /t 0 /f
	exit 0
}
try {
	Start-Agent
	# The system disk's write cache counts as power-protected, so Windows sends the host no flush with each write. The
	# disk image lives on the pool VM's scratch disk, which doesn't outlive it, so a flush would protect nothing: a save
	# is durable only once the host has uploaded the image's clone and Chopin has recorded it.
	$Disks = @(Get-PnpDevice -Class DiskDrive -PresentOnly | Where-Object InstanceId -like 'SCSI\DISK&VEN_RED_HAT&PROD_VIRTIO*')
	if ($Disks.Count -eq 0) { throw 'Windows has no virtio disk.' }
	foreach ($Disk in $Disks) {
		$Policy = "HKLM:\SYSTEM\CurrentControlSet\Enum\$($Disk.InstanceId)\Device Parameters\Disk"
		if (-not (Test-Path -LiteralPath $Policy)) { New-Item -Path $Policy -Force | Out-Null }
		New-ItemProperty -LiteralPath $Policy -Name UserWriteCacheSetting -PropertyType DWord -Value 1 -Force | Out-Null
		New-ItemProperty -LiteralPath $Policy -Name CacheIsPowerProtected -PropertyType DWord -Value 1 -Force | Out-Null
		"Write cache of $($Disk.InstanceId): on, power-protected"
	}
	# The VirtIO socket device shut to all but SYSTEM and the ChopinGuestBridge service, and a launch account refused it.
	# The security is the device's own, so it holds at every later boot while the device stays in PCI slot 5.
	$Locked = & powershell.exe -NoProfile -ExecutionPolicy Bypass -File (Join-Path $env:ProgramFiles 'Chopin Guest\vsock-lock.ps1') -Set 2>&1 | Out-String
	if ($LASTEXITCODE -ne 0) { throw "The VirtIO socket device couldn't be shut: $($Locked.Trim())" }
	$Locked.Trim()
	# A launch account, a member of BUILTIN\Agent Users as the account of each isolation session is, may create nothing
	# directly in C:\ProgramData, where it could leave something for another launch. A throwaway account in that group
	# alone signs in and tries to create a folder and a file there; it is deleted however that ends, and a probe that
	# can't run fails the boot.
	Add-Type -TypeDefinition @"
using System; using System.Collections.Generic; using System.ComponentModel; using System.IO; using System.Runtime.InteropServices;
using System.Security.Principal; using Microsoft.Win32.SafeHandles;
public static class ChopinLaunchProbe {
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateDirectory(string path, IntPtr security);
	// Signs in as the account and tries to create the new folder path and the new file path.txt, each only if nothing by
	// that name is there: access denied is the answer the probe wants, and anything already there makes it fail. Each one
	// it creates goes into folders or files as soon as it exists, so a failure after it still says what to remove.
	public static void Try(string user, string password, string path, List<string> folders, List<string> files) {
		IntPtr token;
		if (!LogonUser(user, ".", password, 2, 0, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
		using (var handle = new SafeAccessTokenHandle(token)) {
			WindowsIdentity.RunImpersonated(handle, () => {
				if (CreateDirectory(path, IntPtr.Zero)) folders.Add(path);
				else { int error = Marshal.GetLastWin32Error(); if (error != 5) throw new Win32Exception(error, path + ": " + new Win32Exception(error).Message); }
				try { new FileStream(path + ".txt", FileMode.CreateNew, FileAccess.Write).Dispose(); files.Add(path + ".txt"); } catch (UnauthorizedAccessException) { }
			});
		}
	}
}
"@
	$Probe = 'chopin-probe-' + [guid]::NewGuid().ToString('N').Substring(0, 6)
	$Path = Join-Path $env:ProgramData $Probe
	# A name already taken, by a folder or a file, would make the try mean nothing: Windows answers access denied for a
	# folder opened as a file. Such a probe fails rather than vouch for anything.
	foreach ($Item in $Path, "$Path.txt") { if (Test-Path -LiteralPath $Item) { throw "$Item is already there, so the check of C:\ProgramData can't run." } }
	$Bytes = New-Object byte[] 30
	[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
	$Password = [Convert]::ToBase64String($Bytes) + 'Aa1!'
	# The probe removes exactly what it made: the account by the SID New-LocalUser gave it, and each folder (empty, not
	# recursively) or file the account created, as the probe recorded it; a removal it can't confirm fails the boot.
	$Account = $null
	$Folders = New-Object 'System.Collections.Generic.List[string]'
	$Files = New-Object 'System.Collections.Generic.List[string]'
	$Left = @()
	try {
		$Account = New-LocalUser -Name $Probe -Password (ConvertTo-SecureString $Password -AsPlainText -Force) -AccountNeverExpires -Description 'Chopin guest image: a check of launch accounts'
		Add-LocalGroupMember -SID 'S-1-5-32-586' -Member $Account
		[ChopinLaunchProbe]::Try($Probe, $Password, $Path, $Folders, $Files)
	} finally {
		$Password = $null
		foreach ($Item in $Files) { try { [IO.File]::Delete($Item) } catch { $Left += "$Item ($($_.Exception.Message))" } }
		foreach ($Item in $Folders) { try { [IO.Directory]::Delete($Item, $false) } catch { $Left += "$Item ($($_.Exception.Message))" } }
		if ($Account) {
			try { Remove-LocalUser -SID $Account.SID -ErrorAction Stop } catch { $Left += "the account $Probe ($($_.Exception.Message))" }
		}
		if ($Left) { "Couldn't remove what the check of C:\ProgramData made: $($Left -join '; ')" }
	}
	if ($Left) { throw "The check of C:\ProgramData couldn't remove what it made: $($Left -join '; ')." }
	if ($Folders.Count -or $Files.Count) { throw "A launch account (BUILTIN\Agent Users) could create $((@($Folders) + @($Files)) -join ' and ') directly in C:\ProgramData: deny that group writing or creating anywhere it could leave something for another launch, before the disk is taken." }
	Set-Content -LiteralPath (Join-Path $State 'launch-account-probe') -Value 'refused'
	'A launch account can create nothing directly in C:\ProgramData'
	& schtasks.exe /Delete /TN 'chopin-guest-first-boot' /F | Out-Null
	Remove-Item -LiteralPath $Stage1 -Force
	Set-Content -LiteralPath (Join-Path $State 'finished') -Value (Get-Date -Format o)
	Remove-Item -LiteralPath $PSCommandPath -Force
} catch {
	"Failed: $($_.Exception.Message)"
	Set-Content -LiteralPath $Failed -Value $_.Exception.Message
}
Stop-Transcript | Out-Null
'@.Replace('__GUEST_USER__', $GuestUser) | Set-Content -LiteralPath $FirstBoot -Encoding utf8
$Action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -ExecutionPolicy Bypass -File `"$FirstBoot`""
Register-ScheduledTask -TaskName 'chopin-guest-first-boot' -Action $Action -Trigger (New-ScheduledTaskTrigger -AtStartup) -User 'SYSTEM' -RunLevel Highest -Force | Out-Null
foreach ($Name in 'finished', 'first-boot-stage1', 'first-boot-failed') { Remove-Item -LiteralPath (Join-Path $State $Name) -Force -ErrorAction SilentlyContinue }
Set-Content -LiteralPath (Join-Path $State 'prepared') -Value ([DateTime]::UtcNow.ToString('o'))

'Prepared. Shut this machine down cleanly (Stop-Computer), then convert its disk with convert-guest.sh.'
exit 0
