# Give this Windows guest the identity of the chain it now belongs to.
#
# The host runs it at every wake of a Planner's virtual machine, through the guest agent (guest-exec), after the agent
# answers and before the guest's network is let out:
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\Chopin Guest\identity.ps1" -Chain CHAIN -Hostname NAME [-ColdBoot] [-Address ADDRESS]
#
# A guest woken for the same chain keeps everything. A guest woken for another chain gets a new identity: new SSH host
# keys, a new MachineGuid, a new Windows Update client ID, the DNS host name NAME at once, and the computer name NAME
# from its next boot. With -ColdBoot, which the host passes when Windows just booted and runs nothing of the session
# yet, Windows restarts once so the computer name applies before any network. The host passes it for the first wake of
# a chain from the shared image, and for a fork into another document, which always starts from its copied disk and
# carries no running programs. Without -ColdBoot, another chain means a document started a new chain from its own memory
# checkpoint, which the host does only from a sleep checkpoint never restored before: its running programs keep going,
# and it keeps its old computer name (its NetBIOS name) until it next boots. The machine SID never changes: Windows outside a domain
# doesn't use it to tell machines apart, so don't join a Planner's guest to a domain.
#
# The old chain's record is removed first and the new one is recorded last, so a guest stopped or failing halfway does it
# all again at its next wake.
#
# With -Address, the guest's IPv4 address on its slot's /30 link (the .2 of its /30), every run puts it on the virtio
# network adapter, with the link's .1 as gateway and DHCP off, and removes any other IPv4 address and default route
# there; an adapter that already has exactly that is left alone. The host passes it at every wake, so a guest restored
# from memory into another slot takes that slot's address.
#
# Prints one JSON line, with the fingerprint of each SSH host key and the Ed25519 host key itself, for the host to pin,
# and the adapter's IPv4 address:
#   {"changed":true,"restarting":false,"sshHostKeys":["ssh-ed25519 SHA256:..."],"sshHostKey":"ssh-ed25519 AAAA...","address":"172.29.0.2"}
# "restarting":true means Windows restarts within 5 seconds: wait for the agent to answer after the restart and run the
# script again, until it answers "restarting":false. Only then is the new computer name in use.
# Exit codes: 0 done; 2 refused (a chain, name or address of the wrong form; nothing changed); 1 failed.
param(
	[Parameter(Mandatory = $true)][string]$Chain,
	[Parameter(Mandatory = $true)][string]$Hostname,
	[switch]$ColdBoot,
	[string]$Address
)
$ErrorActionPreference = 'Stop'

# A chain is 1 to 64 letters, digits, '-' or '_'. A name is one lower-case DNS label of at most 15 characters, the
# longest computer name Windows takes.
if ($Chain -cnotmatch '^[A-Za-z0-9_-]{1,64}$') {
	[Console]::Error.WriteLine('identity: -Chain must be 1 to 64 letters, digits, - or _.')
	exit 2
}
if ($Hostname -cnotmatch '^[a-z0-9]([a-z0-9-]{0,13}[a-z0-9])?$') {
	[Console]::Error.WriteLine('identity: -Hostname must be 1 to 15 lower-case letters, digits or -, not starting or ending with -.')
	exit 2
}

$Gateway = $null
if ($Address) {
	$Octets = @(if ($Address -cmatch '^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$') { $Matches[1..4] | ForEach-Object { [int]$_ } })
	if ($Octets.Count -ne 4 -or @($Octets | Where-Object { $_ -gt 255 }).Count -gt 0 -or $Octets[3] % 4 -ne 2) {
		[Console]::Error.WriteLine('identity: -Address must be an IPv4 address that is the .2 of its /30, such as 172.29.0.2.')
		exit 2
	}
	$Gateway = '{0}.{1}.{2}.{3}' -f $Octets[0], $Octets[1], $Octets[2], ($Octets[3] - 1)
}

$Ssh = Join-Path $env:ProgramData 'ssh'
$Keygen = Join-Path $env:SystemRoot 'System32\OpenSSH\ssh-keygen.exe'

# "TYPE SHA256:FINGERPRINT" for each SSH host key, in name order.
function Get-HostKeys {
	@(Get-ChildItem -LiteralPath $Ssh -Filter 'ssh_host_*_key.pub' -ErrorAction SilentlyContinue | Sort-Object Name | ForEach-Object {
		$Type = (Get-Content -LiteralPath $_.FullName -TotalCount 1).Split(' ')[0]
		$Fingerprint = (& $Keygen -lf $_.FullName).Split(' ')[1]
		"$Type $Fingerprint"
	})
}

# Asks Windows to restart in 5 seconds, so the host reads the answer first. A restart already asked for counts: a second
# call inside those 5 seconds gets 1190, which shutdown.exe also prints on stderr, and Windows PowerShell 5.1 would make
# that line a terminating error under 'Stop', so this one call runs under 'Continue' and its exit code decides.
function Request-Restart {
	$ErrorActionPreference = 'Continue'
	& shutdown.exe /r /t 5 /f /d p:4:1 /c 'new chain identity' 2>&1 | Out-Null
	# 1190: a shutdown is already scheduled.
	if ($LASTEXITCODE -notin 0, 1190) {
		[Console]::Error.WriteLine("identity: shutdown.exe /r exited $LASTEXITCODE, so Windows isn't restarting.")
		exit 1
	}
}

# The Ed25519 host key as "ssh-ed25519 KEY", without its comment, or $null when there is none yet.
function Get-HostKey {
	$Public = Join-Path $Ssh 'ssh_host_ed25519_key.pub'
	if (-not (Test-Path -LiteralPath $Public)) { return $null }
	$Parts = (Get-Content -LiteralPath $Public -TotalCount 1).Split(' ')
	"$($Parts[0]) $($Parts[1])"
}

# The guest's one network adapter, the virtio one.
function Get-Adapter { Get-NetAdapter -Physical | Sort-Object ifIndex | Select-Object -First 1 }

# Puts -Address on the adapter (see the top), unless it is already all there is.
function Set-Address {
	if (-not $Address) { return }
	$Adapter = Get-Adapter
	if (-not $Adapter) { throw 'the guest has no network adapter.' }
	$Index = $Adapter.ifIndex
	$Current = @(Get-NetIPAddress -InterfaceIndex $Index -AddressFamily IPv4 -ErrorAction SilentlyContinue)
	$Routes = @(Get-NetRoute -InterfaceIndex $Index -DestinationPrefix '0.0.0.0/0' -ErrorAction SilentlyContinue)
	$Dhcp = (Get-NetIPInterface -InterfaceIndex $Index -AddressFamily IPv4).Dhcp
	if ($Dhcp -eq 'Disabled' -and $Current.Count -eq 1 -and $Current[0].IPAddress -eq $Address -and $Current[0].PrefixLength -eq 30 -and
		$Routes.Count -eq 1 -and $Routes[0].NextHop -eq $Gateway) { return }
	Set-NetIPInterface -InterfaceIndex $Index -AddressFamily IPv4 -Dhcp Disabled
	$Routes | Remove-NetRoute -Confirm:$false -ErrorAction SilentlyContinue
	Get-NetIPAddress -InterfaceIndex $Index -AddressFamily IPv4 -ErrorAction SilentlyContinue | Remove-NetIPAddress -Confirm:$false -ErrorAction SilentlyContinue
	New-NetIPAddress -InterfaceIndex $Index -AddressFamily IPv4 -IPAddress $Address -PrefixLength 30 -DefaultGateway $Gateway | Out-Null
}

function Write-Result([bool]$Changed, [bool]$Restarting) {
	$Adapter = Get-Adapter
	$Ip = if ($Adapter) { (Get-NetIPAddress -InterfaceIndex $Adapter.ifIndex -AddressFamily IPv4 -ErrorAction SilentlyContinue | Select-Object -First 1).IPAddress }
	ConvertTo-Json -Compress -InputObject ([ordered]@{ changed = $Changed; restarting = $Restarting; sshHostKeys = [string[]](Get-HostKeys); sshHostKey = (Get-HostKey); address = $Ip })
}

$Key = 'HKLM:\SOFTWARE\Chopin\Guest'
$Recorded = (Get-ItemProperty -LiteralPath $Key -Name Chain -ErrorAction SilentlyContinue).Chain
try { Set-Address } catch {
	[Console]::Error.WriteLine("identity: couldn't set the address $Address`: $($_.Exception.Message)")
	exit 1
}
if ($Recorded -ceq $Chain) {
	# After a cold boot, the chain's computer name applies only after the restart; until then the answer says the
	# restart is still to come, so the host waits for it instead of letting the network out.
	$Staged = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName').ComputerName
	if ($ColdBoot -and $env:COMPUTERNAME -ne $Staged) {
		Request-Restart
		Write-Result $false $true
		exit 0
	}
	Write-Result $false $false
	exit 0
}

try {
	# The old chain's record goes first, so a guest stopped or failing halfway belongs to no chain, and its next wake
	# does everything again, whichever chain it wakes for.
	if ($Recorded) {
		Remove-ItemProperty -LiteralPath $Key -Name Chain
		[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE').Flush()
	}
	# New SSH host keys, as sshd makes them when it first starts.
	$Sshd = Get-Service -Name sshd -ErrorAction SilentlyContinue
	if ($Sshd) { Stop-Service -Name sshd -Force }
	Get-ChildItem -LiteralPath $Ssh -Filter 'ssh_host_*' -ErrorAction SilentlyContinue | Remove-Item -Force
	& $Keygen -A | Out-Null
	if ($LASTEXITCODE -ne 0) { throw "ssh-keygen -A exited $LASTEXITCODE." }
	Get-ChildItem -LiteralPath $Ssh -Filter 'ssh_host_*' | ForEach-Object {
		$File = [IO.File]::Open($_.FullName, 'Open', 'ReadWrite', 'ReadWrite')
		try { $File.Flush($true) } finally { $File.Dispose() }
	}
	if ($Sshd) { Start-Service -Name sshd }

	Set-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Cryptography' -Name MachineGuid -Value ([guid]::NewGuid().ToString())
	$Update = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate'
	foreach ($Name in 'SusClientId', 'SusClientIdValidation') {
		Remove-ItemProperty -LiteralPath $Update -Name $Name -ErrorAction SilentlyContinue
	}
	# Rename-Computer stages the computer name and the DNS host name for the next boot; a run stopped after it staged
	# them finds them staged. Then the DNS host name changes at once.
	$Staged = (Get-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Control\ComputerName\ComputerName').ComputerName
	if ($Staged -ne $Hostname.ToUpperInvariant()) {
		Rename-Computer -NewName $Hostname -Force -WarningAction SilentlyContinue
	}
	Set-ItemProperty -LiteralPath 'HKLM:\SYSTEM\CurrentControlSet\Services\Tcpip\Parameters' -Name 'Hostname' -Value $Hostname
	if (-not (Test-Path -LiteralPath $Key)) { New-Item -Path $Key -Force | Out-Null }
	# Every change above reaches the disk before the chain is recorded, so a guest stopped at any point either has the
	# chain and everything with it, or not the chain.
	foreach ($Hive in 'SOFTWARE', 'SYSTEM') { [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($Hive).Flush() }
	Set-ItemProperty -LiteralPath $Key -Name Chain -Value $Chain
	[Microsoft.Win32.Registry]::LocalMachine.OpenSubKey('SOFTWARE').Flush()
} catch {
	[Console]::Error.WriteLine("identity: $($_.Exception.Message)")
	exit 1
}
if ($ColdBoot) {
	Request-Restart
	Write-Result $true $true
	exit 0
}
Write-Result $true $false
exit 0
