# Set a Planner's Windows guest up for its pool user at a boot: chopin's setup, the guest's bridge and launcher,
# the pool user signed in at the console, and the launcher running there.
#
# The host runs it from the guest's tools disk through the guest agent (guest-exec), as SYSTEM, once at each boot that
# hasn't passed its step yet, before anything of the Planner runs: a cold boot, or a boot after Windows restarted inside
# the guest. Run again on a guest it already set up, it installs the same programs again and starts the bridge and the
# launcher again; a pool user already signed in keeps its sign-in and password. The pool image helper's `guest-setup`
# step runs it from the root of the one volume labelled CHOPINTOOLS on the disk whose serial is chopin-tools, for the
# pool user its guest base's manifest names:
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "<tools volume>\guest\windows\guest-setup.ps1" -Owner USER
#
# In this order, each step done before the next:
#   1. Every file it installs, checked against the tools disk's manifest.json (size and SHA-256).
#   2. `chopin.exe windows setup --for USER` from the tools disk, once the bridge and the launcher have stopped, as it
#      makes C:\Program Files\Chopin its own: the session helper, with USER as its owner. The guest base ran the same
#      setup when it was built, so it has nothing left to turn on and needs no restart; one that asks for a restart
#      (exit 3010) fails this script, as the host can't restart a guest mid-step.
#   3. The VirtIO socket device's lock checked (C:\Program Files\Chopin Guest\vsock-lock.ps1, which never writes),
#      before anything listens on vsock.
#   4. The bridge and the launcher, and the MXC the launcher runs launches with, in C:\Program Files\Chopin\guest,
#      which only SYSTEM and the administrators can change. The tools disk's build adds MXC, at the version chopin pins,
#      under guest\windows\mxc\VERSION, and lists its files in manifest.json with the others. The bridge runs as the
#      service ChopinGuestBridge: LocalService with its own service SID, started on demand (here), restarted by the
#      service manager if it fails, its path quoted; each setting is made through the service manager, and read back
#      from it, before the service starts.
#   5. C:\ProgramData\chopin-guest, the administrators', with the bridge's log folder, the launcher's log folder and
#      the launcher's own folder, and the work folder C:\chopin-work. USER may change the last two (the launcher makes
#      its folder private and lends the work folder to its launches' group), so each is made, with its access, in the
#      one call that makes it, at the first boot, and never changed again by this script: at a later boot one that is
#      there is only checked, by a handle that doesn't follow links, to be a folder and no link, or setup fails.
#   6. USER signed in at the active console session, with no restart: a new random password, kept only in the LSA
#      secret that Windows' automatic sign-in reads, automatic sign-in turned on, then the sign-in screen restarted,
#      which signs USER in at once. MXC makes a launch's isolation session only for a user signed in at the console:
#      a launcher started without one, by a batch or S4U sign-in in session 0, has every start refused
#      (IsoSessionOps.ActivateInstance, access denied, measured on Windows 11 26H2), so the launcher runs in USER's
#      console sign-in, as on a Windows pool machine.
#   7. The bridge started, then the launcher, by the scheduled task "Chopin guest launcher" in that sign-in, which
#      starts it again if it ends, checked to run from C:\Program Files\Chopin\guest as USER in the console session.
#      Its log (its standard error) goes to C:\ProgramData\chopin-guest\log\launcher.log, a file only the
#      administrators can remove in a folder only they can change, moved to launcher.log.1 at a boot that finds it past
#      1 MiB.
#   8. The vsock lock checked again, after everything this did: the host relays to the guest's vsock for the rest of
#      the boot on this script's exit 0.
#
# A restored memory checkpoint keeps all of it running; the host doesn't run this again for it.
#
# Exit codes: 0 set up; 1 not (the message says why, on standard error).
param(
	[Parameter(Mandatory)][ValidatePattern('^[A-Za-z0-9._-]{1,20}$')][string]$Owner
)
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Stop-Setup([string]$Message) {
	[Console]::Error.WriteLine("guest-setup: $Message")
	exit 1
}
trap { Stop-Setup $_.Exception.Message }

$Root = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$Guest = Join-Path $env:ProgramFiles 'Chopin\guest'
$Bridge = Join-Path $Guest 'chopin-guest-bridge.exe'
$Launcher = Join-Path $Guest 'chopin-guest-launcher.exe'
$BridgeService = 'ChopinGuestBridge'
$BridgeSid = 'S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932'
$LauncherTask = 'Chopin guest launcher'
$State = Join-Path $env:ProgramData 'chopin-guest'
$Work = 'C:\chopin-work'
$Lock = Join-Path $env:ProgramFiles 'Chopin Guest\vsock-lock.ps1'

$Account = Get-LocalUser -Name $Owner -ErrorAction SilentlyContinue
if (-not $Account) { Stop-Setup "There's no local account $Owner to set this guest up for." }
$OwnerSid = $Account.SID.Value

Add-Type -TypeDefinition @"
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class GuestSetupWin {
	[StructLayout(LayoutKind.Sequential)] struct SecurityAttributes { public int Length; public IntPtr Descriptor; public int Inherit; }
	[StructLayout(LayoutKind.Sequential, Pack = 4)] struct FileInfo { public uint Attributes; public long Created, Accessed, Written; public uint Volume, SizeHigh, SizeLow, Links, IndexHigh, IndexLow; }
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint revision, out IntPtr descriptor, IntPtr size);
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateDirectoryW(string path, ref SecurityAttributes attributes);
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string path, uint access, uint share, ref SecurityAttributes attributes, uint disposition, uint flags, IntPtr template);
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr attributes, uint disposition, uint flags, IntPtr template);
	[DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr file, out FileInfo info);
	[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
	[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
	[DllImport("kernel32.dll")] static extern uint WTSGetActiveConsoleSessionId();
	[DllImport("wtsapi32.dll", SetLastError = true)] static extern bool WTSQuerySessionInformationW(IntPtr server, uint session, int info, out IntPtr buffer, out uint bytes);
	[DllImport("wtsapi32.dll")] static extern void WTSFreeMemory(IntPtr memory);
	static T WithDescriptor<T>(string sddl, Func<SecurityAttributes, T> f) {
		IntPtr descriptor;
		if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out descriptor, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
		try { var a = new SecurityAttributes(); a.Length = Marshal.SizeOf(a); a.Descriptor = descriptor; return f(a); } finally { LocalFree(descriptor); }
	}
	// Makes the folder `path` with the security `sddl`, in the one call that makes it; false where something is there.
	public static bool MakeFolder(string path, string sddl) {
		return WithDescriptor(sddl, a => {
			if (CreateDirectoryW(path, ref a)) return true;
			int error = Marshal.GetLastWin32Error();
			if (error == 183) return false;
			throw new Win32Exception(error, "Couldn't make " + path);
		});
	}
	// Makes the empty file `path` with the security `sddl`, in the one call that makes it; false where something is there.
	public static bool MakeFile(string path, string sddl) {
		return WithDescriptor(sddl, a => {
			// FILE_READ_ATTRIBUTES; CREATE_NEW.
			IntPtr file = CreateFileW(path, 0x80, 0, ref a, 1, 0, IntPtr.Zero);
			if (file != new IntPtr(-1)) { CloseHandle(file); return true; }
			int error = Marshal.GetLastWin32Error();
			if (error == 80) return false;
			throw new Win32Exception(error, "Couldn't make " + path);
		});
	}
	// The attributes of `path` itself, read through a handle that doesn't follow a link there
	// (FILE_FLAG_OPEN_REPARSE_POINT): 0x400 a link, 0x10 a folder.
	public static uint Attributes(string path) {
		// FILE_READ_ATTRIBUTES, any sharing, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT.
		IntPtr file = CreateFileW(path, 0x80, 7, IntPtr.Zero, 3, 0x02200000, IntPtr.Zero);
		if (file == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Couldn't open " + path);
		try { FileInfo info; if (!GetFileInformationByHandle(file, out info)) throw new Win32Exception(Marshal.GetLastWin32Error()); return info.Attributes; } finally { CloseHandle(file); }
	}
	public static uint ConsoleSession() { return WTSGetActiveConsoleSessionId(); }
	static string Text(uint session, int info) {
		IntPtr buffer; uint bytes;
		if (!WTSQuerySessionInformationW(IntPtr.Zero, session, info, out buffer, out bytes)) return null;
		try { return Marshal.PtrToStringUni(buffer); } finally { WTSFreeMemory(buffer); }
	}
	// Who is signed in to `session`, as DOMAIN\user, when its state is WTSActive; null otherwise.
	public static string ActiveUser(uint session) {
		IntPtr buffer; uint bytes;
		// WTSConnectState.
		if (!WTSQuerySessionInformationW(IntPtr.Zero, session, 8, out buffer, out bytes)) return null;
		int state; try { state = Marshal.ReadInt32(buffer); } finally { WTSFreeMemory(buffer); }
		if (state != 0) return null;
		// WTSDomainName, WTSUserName.
		string user = Text(session, 5);
		return string.IsNullOrEmpty(user) ? null : Text(session, 7) + "\\" + user;
	}
}
"@
# A folder at `Path`, checked through a handle that doesn't follow links: a folder, not a link.
function Assert-Folder([string]$Path) {
	$Attributes = [GuestSetupWin]::Attributes($Path)
	if ($Attributes -band 0x400) { Stop-Setup "$Path is a link, which setup never follows." }
	if (-not ($Attributes -band 0x10)) { Stop-Setup "$Path isn't a folder." }
}

# 1. What it installs, as the tools disk's manifest lists it.
$Manifest = Get-Content -Raw -LiteralPath (Join-Path $Root 'manifest.json') | ConvertFrom-Json
function Get-Checked([string]$Path) {
	$Entry = @($Manifest.files | Where-Object { $_.path -ceq $Path })
	if ($Entry.Count -ne 1) { Stop-Setup "The tools disk's manifest.json doesn't list $Path." }
	$File = Join-Path $Root ($Path -replace '/', '\')
	$Bytes = (Get-Item -LiteralPath $File).Length
	if ($Bytes -ne $Entry[0].bytes) { Stop-Setup "$Path on the tools disk has $Bytes bytes, not $($Entry[0].bytes) as its manifest says." }
	$Found = (Get-FileHash -Algorithm SHA256 -LiteralPath $File).Hash.ToLowerInvariant()
	if ($Found -cne $Entry[0].sha256) { Stop-Setup "$Path on the tools disk has the SHA-256 $Found, not $($Entry[0].sha256) as its manifest says." }
	$File
}
$Chopin = Get-Checked 'chopin.exe'
$BridgeSource = Get-Checked 'guest/windows/chopin-guest-bridge.exe'
$LauncherSource = Get-Checked 'guest/windows/chopin-guest-launcher.exe'
# MXC, at the one version the disk carries.
$MxcFiles = @($Manifest.files | ForEach-Object { $_.path } | Where-Object { $_ -clike 'guest/windows/mxc/*/*' })
$MxcVersions = @($MxcFiles | ForEach-Object { $_.Split('/')[3] } | Sort-Object -Unique)
if ($MxcVersions.Count -ne 1 -or $MxcVersions[0] -cnotmatch '^[0-9]+\.[0-9]+\.[0-9]+$') { Stop-Setup "The tools disk's manifest.json lists $(if ($MxcVersions.Count) { "MXC as $($MxcVersions -join ', ')" } else { 'no MXC' }), not one MXC version under guest/windows/mxc/, which the launcher runs every launch with." }
$MxcVersion = $MxcVersions[0]
if (-not ($MxcFiles -ccontains "guest/windows/mxc/$MxcVersion/bin/x64/wxc-exec.exe")) { Stop-Setup "The tools disk's MXC $MxcVersion has no bin/x64/wxc-exec.exe." }
$MxcSources = @($MxcFiles | ForEach-Object { , @($_, (Get-Checked $_)) })
$Mxc = Join-Path $Guest "mxc\$MxcVersion"

# 2. chopin's own setup for the pool user. It makes C:\Program Files\Chopin chopin's own, removing what it doesn't
# carry there, the guest's programs included, which a running bridge or launcher would hold: both stop first, and their
# programs go back in step 4.
$Task = Get-ScheduledTask -TaskName $LauncherTask -ErrorAction SilentlyContinue
if ($Task) { Stop-ScheduledTask -TaskName $LauncherTask }
Get-Process -Name 'chopin-guest-launcher' -ErrorAction SilentlyContinue | Stop-Process -Force
if (Get-Service -Name $BridgeService -ErrorAction SilentlyContinue) { Stop-Service -Name $BridgeService -Force }
& $Chopin windows setup --for $Owner
if ($LASTEXITCODE -ne 0) { Stop-Setup "chopin windows setup --for $Owner exited $LASTEXITCODE$(if ($LASTEXITCODE -in 3010, 194) { ', asking for a restart the guest base should have had when it was built' })." }

# 3. The vsock device shut to SYSTEM and the bridge, before anything listens on it.
function Test-Lock([string]$When) {
	& powershell.exe -NoProfile -ExecutionPolicy Bypass -File $Lock
	if ($LASTEXITCODE -ne 0) { Stop-Setup "The VirtIO socket device isn't shut to all but SYSTEM and $BridgeService $When (vsock-lock.ps1 exited $LASTEXITCODE)." }
}
Test-Lock 'before anything listens on vsock'

# 4. The programs, where only SYSTEM and the administrators can change them; the pool user and the bridge's service
# run them.
# A folder the administrators' alone may change, under one only they may change: made with `Sddl`, or, where it is
# there, checked to be a folder and no link, and given `Sddl` then, as nothing else may change it.
function Set-AdministratorsFolder([string]$Path, [string]$Sddl) {
	if ([GuestSetupWin]::MakeFolder($Path, $Sddl)) { return }
	Assert-Folder $Path
	$Acl = Get-Acl -LiteralPath $Path
	if ($Acl.Owner -notin @('BUILTIN\Administrators', 'NT AUTHORITY\SYSTEM')) { Stop-Setup "$Path belongs to $($Acl.Owner), not the administrators." }
	$Acl.SetSecurityDescriptorSddlForm($Sddl)
	Set-Acl -LiteralPath $Path -AclObject $Acl
}
Assert-Folder (Split-Path -Parent $Guest)
Set-AdministratorsFolder $Guest "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;$OwnerSid)(A;OICI;0x1200a9;;;$BridgeSid)"
Copy-Item -LiteralPath $BridgeSource -Destination $Bridge -Force
Copy-Item -LiteralPath $LauncherSource -Destination $Launcher -Force
foreach ($Pair in $MxcSources) {
	$Target = Join-Path $Mxc ($Pair[0].Substring("guest/windows/mxc/$MxcVersion/".Length) -replace '/', '\')
	New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Target) | Out-Null
	Copy-Item -LiteralPath $Pair[1] -Destination $Target -Force
}

# The service's program quoted, as its path has spaces: unquoted, Windows would try C:\Program.exe first, and the
# launcher, which reads the service's program from its path, refuses the bridge. PowerShell 5.1 drops the quotes of an
# argument it passes on, so sc.exe gets them as they are written here (--%), the path through the environment.
$env:CHOPIN_GUEST_BRIDGE = $Bridge
function Invoke-Sc([string]$What) {
	if ($LASTEXITCODE -ne 0) { Stop-Setup "sc.exe couldn't $What the service $BridgeService (exit $LASTEXITCODE), so it doesn't start." }
}
if (Get-Service -Name $BridgeService -ErrorAction SilentlyContinue) {
	sc.exe --% config ChopinGuestBridge type= own start= demand error= normal obj= "NT AUTHORITY\LocalService" password= "" binPath= "\"%CHOPIN_GUEST_BRIDGE%\"" | Out-Null
	Invoke-Sc 'configure'
} else {
	sc.exe --% create ChopinGuestBridge type= own start= demand error= normal obj= "NT AUTHORITY\LocalService" binPath= "\"%CHOPIN_GUEST_BRIDGE%\"" | Out-Null
	Invoke-Sc 'make'
}
& sc.exe sidtype $BridgeService unrestricted | Out-Null
Invoke-Sc 'give its own SID to'
& sc.exe failure $BridgeService reset= 86400 actions= restart/1000/restart/5000/restart/30000 | Out-Null
Invoke-Sc 'set the restarts of'
# What the service manager will run, as it answers for it.
$Service = Get-CimInstance -ClassName Win32_Service -Filter "Name = '$BridgeService'"
$Want = @{ PathName = "`"$Bridge`""; StartName = 'NT AUTHORITY\LocalService'; StartMode = 'Manual'; ServiceType = 'Own Process' }
foreach ($Name in $Want.Keys) {
	if ($Service.$Name -ne $Want[$Name]) { Stop-Setup "The service manager has $BridgeService's $Name as $($Service.$Name), not $($Want[$Name]), so it doesn't start." }
}
$Sid = (& sc.exe qsidtype $BridgeService | Out-String)
if ($LASTEXITCODE -ne 0 -or $Sid -notmatch 'SERVICE_SID_TYPE:\s+UNRESTRICTED') { Stop-Setup "The service manager doesn't give $BridgeService its own unrestricted SID, so it doesn't start." }
$Restarts = (& sc.exe qfailure $BridgeService | Out-String)
if ($LASTEXITCODE -ne 0 -or ([regex]::Matches($Restarts, 'RESTART -- Delay')).Count -ne 3) { Stop-Setup "The service manager doesn't restart $BridgeService when it fails, so it doesn't start." }
$ServiceKey = "HKLM:\SYSTEM\CurrentControlSet\Services\$BridgeService"
New-Item -Path "$ServiceKey\Parameters" -Force | Out-Null
Set-ItemProperty -LiteralPath "$ServiceKey\Parameters" -Name Owner -Value $OwnerSid
Set-ItemProperty -LiteralPath "$ServiceKey\Parameters" -Name Launcher -Value $Launcher
Set-ItemProperty -LiteralPath "$ServiceKey\Parameters" -Name Logon -Value 'Interactive'

# 5. The bridge's and the launcher's folders, and the work folder.
Assert-Folder $env:ProgramData
Set-AdministratorsFolder $State 'O:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)'
Set-AdministratorsFolder (Join-Path $State 'bridge') "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1301bf;;;$BridgeSid)"
Set-AdministratorsFolder (Join-Path $State 'log') 'O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
# The launcher's own and the work folder, which the pool user may change, and launches the work folder: made once with
# their access, and from then on only checked, never changed here, as setup runs as SYSTEM.
foreach ($Folder in @((Join-Path $State 'launcher'), $Work)) {
	if (-not [GuestSetupWin]::MakeFolder($Folder, "O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;FA;;;$OwnerSid)")) { Assert-Folder $Folder }
}

# 6. The pool user signed in at the console.
Add-Type -TypeDefinition @"
using System; using System.ComponentModel; using System.Runtime.InteropServices;
public static class GuestSetupLsa {
	[StructLayout(LayoutKind.Sequential)] struct Text { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
	[StructLayout(LayoutKind.Sequential)] struct Attributes { public int Length; public IntPtr RootDirectory; public IntPtr ObjectName; public uint Flags; public IntPtr SecurityDescriptor; public IntPtr SecurityQualityOfService; }
	[DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref Attributes attributes, uint access, out IntPtr policy);
	[DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr policy, ref Text key, ref Text data);
	[DllImport("advapi32.dll")] static extern uint LsaNtStatusToWinError(uint status);
	[DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
	public static void Store(string key, string value) {
		var attributes = new Attributes(); attributes.Length = Marshal.SizeOf(attributes);
		IntPtr policy;
		uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x000F0FFF, out policy);
		if (status != 0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
		var name = new Text(); var data = new Text();
		try {
			name.Buffer = Marshal.StringToHGlobalUni(key); name.Length = (ushort)(key.Length * 2); name.MaximumLength = (ushort)(name.Length + 2);
			data.Buffer = Marshal.StringToHGlobalUni(value); data.Length = (ushort)(value.Length * 2); data.MaximumLength = (ushort)(data.Length + 2);
			status = LsaStorePrivateData(policy, ref name, ref data);
			if (status != 0) throw new Win32Exception((int)LsaNtStatusToWinError(status));
		} finally {
			LsaClose(policy);
			if (name.Buffer != IntPtr.Zero) Marshal.FreeHGlobal(name.Buffer);
			if (data.Buffer != IntPtr.Zero) { Marshal.Copy(new byte[data.MaximumLength], 0, data.Buffer, data.MaximumLength); Marshal.FreeHGlobal(data.Buffer); }
		}
	}
}
"@
# Whether the pool user is signed in to the active console session.
function Test-SignedIn {
	$Session = [GuestSetupWin]::ConsoleSession()
	$Session -ne [uint32]::MaxValue -and [GuestSetupWin]::ActiveUser($Session) -ieq "$env:COMPUTERNAME\$Owner"
}
if (-not (Test-SignedIn)) {
	$Bytes = New-Object byte[] 30
	$Random = [Security.Cryptography.RandomNumberGenerator]::Create()
	try { $Random.GetBytes($Bytes) } finally { $Random.Dispose() }
	$Password = [Convert]::ToBase64String($Bytes) + 'Aa1!'
	Set-LocalUser -Name $Owner -Password (ConvertTo-SecureString $Password -AsPlainText -Force)
	[GuestSetupLsa]::Store('DefaultPassword', $Password)
	$Password = $null
	$Winlogon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
	Remove-ItemProperty -LiteralPath $Winlogon -Name DefaultPassword -ErrorAction SilentlyContinue
	Set-ItemProperty -LiteralPath $Winlogon -Name DefaultUserName -Value $Owner
	Set-ItemProperty -LiteralPath $Winlogon -Name DefaultDomainName -Value $env:COMPUTERNAME
	Set-ItemProperty -LiteralPath $Winlogon -Name AutoAdminLogon -Value '1'
	Set-ItemProperty -LiteralPath $Winlogon -Name ForceAutoLogon -Value '1'
	# No first sign-in animation or privacy questions, which would hold the sign-in.
	foreach ($Setting in @(@('HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System', 'EnableFirstLogonAnimation', 0), @('HKLM:\SOFTWARE\Policies\Microsoft\Windows\OOBE', 'DisablePrivacyExperience', 1))) {
		if (-not (Test-Path -LiteralPath $Setting[0])) { New-Item -Path $Setting[0] -Force | Out-Null }
		New-ItemProperty -LiteralPath $Setting[0] -Name $Setting[1] -Value $Setting[2] -PropertyType DWord -Force | Out-Null
	}
	Get-Process -Name LogonUI -ErrorAction SilentlyContinue | Stop-Process -Force
	$Deadline = (Get-Date).AddSeconds(90)
	while (-not (Test-SignedIn)) {
		if ((Get-Date) -gt $Deadline) { Stop-Setup "$Owner isn't signed in to the active console session 90 seconds after its automatic sign-in was turned on." }
		Start-Sleep -Milliseconds 500
	}
}

# 7. The bridge, then the launcher in the pool user's sign-in.
Start-Service -Name $BridgeService
# The launcher's log: a file it may write and read, in a folder only the administrators may change.
$Log = Join-Path $State 'log\launcher.log'
$LogSddl = "O:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x12019f;;;$OwnerSid)"
if (-not [GuestSetupWin]::MakeFile($Log, $LogSddl)) {
	if ([GuestSetupWin]::Attributes($Log) -band 0x410) { Stop-Setup "$Log is a link or a folder." }
	if ((Get-Item -LiteralPath $Log).Length -gt 1MB) {
		Move-Item -LiteralPath $Log -Destination "$Log.1" -Force
		[void][GuestSetupWin]::MakeFile($Log, $LogSddl)
	}
}
$Action = New-ScheduledTaskAction -Execute (Join-Path $env:SystemRoot 'System32\cmd.exe') -Argument "/c `"`"$Launcher`" 2>> `"$Log`"`""
$Principal = New-ScheduledTaskPrincipal -UserId "$env:COMPUTERNAME\$Owner" -LogonType Interactive -RunLevel Limited
$Settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) -MultipleInstances IgnoreNew
Register-ScheduledTask -TaskName $LauncherTask -Action $Action -Principal $Principal -Settings $Settings -Force | Out-Null
Start-ScheduledTask -TaskName $LauncherTask
# Running: the installed launcher, as the pool user, in the active console session.
function Test-LauncherRuns {
	$Session = [GuestSetupWin]::ConsoleSession()
	foreach ($Process in @(Get-CimInstance -ClassName Win32_Process -Filter "Name = 'chopin-guest-launcher.exe'")) {
		if ($Process.ExecutablePath -ieq $Launcher -and $Process.SessionId -eq $Session -and (Invoke-CimMethod -InputObject $Process -MethodName GetOwnerSid).Sid -eq $OwnerSid) { return $true }
	}
	$false
}
$Deadline = (Get-Date).AddSeconds(30)
while (-not (Test-LauncherRuns)) {
	if ((Get-Date) -gt $Deadline) { Stop-Setup "$Launcher isn't running as $Owner in the console session 30 seconds after its task started (task result $((Get-ScheduledTaskInfo -TaskName $LauncherTask).LastTaskResult))." }
	Start-Sleep -Milliseconds 500
}
# 8. The lock again, after all of it.
Test-Lock 'after the bridge and the launcher started'
"guest-setup: set up for $Owner"
