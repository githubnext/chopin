# Shut a Planner's Windows guest's VirtIO socket device to all but SYSTEM and the ChopinGuestBridge service, or check
# that it is shut.
#
# prepare-guest.ps1 installs it in C:\Program Files\Chopin Guest. The first-boot task runs it with -Set at the
# conversion's Cloud Hypervisor boot, where Windows first installs the device; the conversion runs it without -Set there
# and in a new copy's boot. Each cold boot of a guest must run it without -Set before anything listens on vsock:
#
#   powershell.exe -NoProfile -ExecutionPolicy Bypass -File "C:\Program Files\Chopin Guest\vsock-lock.ps1" [-Set]
#
# The host reaches the guest's launcher over vsock, through the VirtIO socket driver (viosock), which opens its device
# to every account: a launch could then make vsock sockets, reach the host, or take the port the host connects to. The
# device's own security property, which Windows applies whenever the device starts and keeps across boots, shuts it:
# D:P(A;;GA;;;SY)(A;;GWGR;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932), full access for SYSTEM, and
# for the service SID of ChopinGuestBridge (S-1-5-80- and the SHA-1 of the service's name) read and write only: what
# making a vsock socket asks of the device, and nothing that would let it change who may use the device. Windows
# stores the setting in that form, GWGR. It holds while the device stays in PCI slot 5.
#
# With -Set, once Windows has installed the device, it sets that property where it differs and restarts the device
# where the property differed or isn't in force yet, so the setting is in force at once; Windows refuses the restart
# while anything holds the device open, and the script fails then. Then, as without -Set, it checks.
#
# It checks, as SYSTEM and without changing the device's security, that the setting is in force: the property; the
# device's own owner and DACL as an open handle reads them (owned by SYSTEM or the administrators, whom Windows lets
# change it anyway; exactly SYSTEM with full access and that service SID with read and write, protected); that
# SYSTEM can make a vsock socket; and that a throwaway account in BUILTIN\Agent Users alone, as the account of each
# launch's isolation session is, can't: Winsock answers it access denied (10013). The account is deleted however that
# ends, so each check writes to Windows' account database, never to the device.
#
# Exit codes: 0 set, or shut; 1 not, or the check failed (the message says which).
param([switch]$Set)
$ErrorActionPreference = 'Stop'
$Sddl = 'D:P(A;;GA;;;SY)(A;;GWGR;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932)'

function Stop-Lock([string]$Message) {
	[Console]::Error.WriteLine("vsock-lock: $Message")
	exit 1
}

Add-Type -TypeDefinition @"
using System; using System.ComponentModel; using System.Runtime.InteropServices; using System.Security.Principal; using System.Text;
using Microsoft.Win32.SafeHandles;
public static class ChopinVsock {
	[StructLayout(LayoutKind.Sequential)] struct DeviceInfo { public int Size; public Guid ClassGuid; public int Instance; public IntPtr Reserved; }
	[DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr SetupDiGetClassDevs(IntPtr guid, string enumerator, IntPtr parent, int flags);
	[DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool SetupDiOpenDeviceInfo(IntPtr set, string id, IntPtr parent, int flags, ref DeviceInfo info);
	[DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool SetupDiSetDeviceRegistryProperty(IntPtr set, ref DeviceInfo info, int property, byte[] value, int size);
	[DllImport("setupapi.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool SetupDiGetDeviceRegistryProperty(IntPtr set, ref DeviceInfo info, int property, out int type, byte[] value, int size, out int needed);
	[DllImport("setupapi.dll")] static extern bool SetupDiDestroyDeviceInfoList(IntPtr set);
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
	[DllImport("ws2_32.dll", SetLastError = true)] static extern int WSAStartup(ushort version, byte[] data);
	[DllImport("ws2_32.dll", SetLastError = true)] static extern IntPtr socket(int family, int type, int protocol);
	[DllImport("ws2_32.dll")] static extern int closesocket(IntPtr socket);
	[DllImport("ws2_32.dll")] static extern int WSAGetLastError();
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
	[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
	[DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
	[DllImport("advapi32.dll")] static extern uint GetSecurityInfo(IntPtr handle, int type, int information, IntPtr owner, IntPtr group, out IntPtr dacl, IntPtr sacl, out IntPtr descriptor);
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr descriptor, int revision, int information, out IntPtr text, IntPtr length);
	// The device's security (SPDRP_SECURITY_SDS), or "" when it has none. It only reads: PowerShell passes $null to a
	// string parameter as "", so reading and setting are two methods, never one with a null meaning "read".
	public static string GetSecurity(string instance) {
		IntPtr set = SetupDiGetClassDevs(IntPtr.Zero, null, IntPtr.Zero, 6);
		try {
			var info = new DeviceInfo(); info.Size = Marshal.SizeOf(info);
			if (!SetupDiOpenDeviceInfo(set, instance, IntPtr.Zero, 0, ref info)) throw new Win32Exception(Marshal.GetLastWin32Error(), instance);
			var read = new byte[1024]; int type, needed;
			if (!SetupDiGetDeviceRegistryProperty(set, ref info, 0x18, out type, read, read.Length, out needed)) return "";
			return Encoding.Unicode.GetString(read, 0, needed).TrimEnd('\0');
		} finally { SetupDiDestroyDeviceInfoList(set); }
	}
	// Sets the device's security, which Windows applies whenever the device starts. Refuses anything but a protected
	// DACL with entries, so it never writes a descriptor with no DACL, which would open the device to everyone.
	public static void SetSecurity(string instance, string sddl) {
		if (sddl == null || !sddl.StartsWith("D:P(")) throw new ArgumentException("not a protected DACL: " + sddl);
		IntPtr set = SetupDiGetClassDevs(IntPtr.Zero, null, IntPtr.Zero, 6);
		try {
			var info = new DeviceInfo(); info.Size = Marshal.SizeOf(info);
			if (!SetupDiOpenDeviceInfo(set, instance, IntPtr.Zero, 0, ref info)) throw new Win32Exception(Marshal.GetLastWin32Error(), instance);
			byte[] value = Encoding.Unicode.GetBytes(sddl + "\0");
			if (!SetupDiSetDeviceRegistryProperty(set, ref info, 0x18, value, value.Length)) throw new Win32Exception(Marshal.GetLastWin32Error());
		} finally { SetupDiDestroyDeviceInfoList(set); }
	}
	// The owner and DACL of the device itself, as an open handle to it reads them: O:...D:...
	public static string DeviceSecurity() {
		IntPtr handle = CreateFile("\\\\.\\Viosock", 0x20000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero);
		if (handle == new IntPtr(-1)) throw new Win32Exception(Marshal.GetLastWin32Error(), "the VirtIO socket device can't be opened");
		try {
			IntPtr dacl, descriptor, text;
			uint error = GetSecurityInfo(handle, 6, 5, IntPtr.Zero, IntPtr.Zero, out dacl, IntPtr.Zero, out descriptor);
			if (error != 0) throw new Win32Exception((int)error);
			try {
				if (!ConvertSecurityDescriptorToStringSecurityDescriptor(descriptor, 1, 5, out text, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error());
				try { return Marshal.PtrToStringUni(text); } finally { LocalFree(text); }
			} finally { LocalFree(descriptor); }
		} finally { CloseHandle(handle); }
	}
	// Makes a vsock (AF_VSOCK, 40) stream socket and closes it: 0 when it could, else the Winsock error.
	public static int Vsock() {
		WSAStartup(0x0202, new byte[512]);
		IntPtr s = socket(40, 1, 0);
		if (s == new IntPtr(-1)) return WSAGetLastError();
		closesocket(s);
		return 0;
	}
	// The same, signed in as the account.
	public static int VsockAs(string user, string password) {
		IntPtr token;
		if (!LogonUser(user, ".", password, 2, 0, out token)) throw new Win32Exception(Marshal.GetLastWin32Error());
		using (var handle = new SafeAccessTokenHandle(token)) { return WindowsIdentity.RunImpersonated(handle, () => Vsock()); }
	}
}
"@

# The device, installed: Windows' first install of it would clear a security set before it ends.
$Deadline = (Get-Date).AddMinutes(2)
do {
	$Devices = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object { $_.InstanceId -like 'PCI\VEN_1AF4&DEV_1053*' -and $_.Status -eq 'OK' })
	$Installed = $Devices.Count -eq 1 -and (Get-PnpDeviceProperty -InstanceId $Devices[0].InstanceId -KeyName DEVPKEY_Device_InstallState).Data -eq 0 -and
		(Get-Service VirtioSocketWSP -ErrorAction SilentlyContinue).Status -eq 'Running'
	if (-not $Installed) { Start-Sleep -Seconds 2 }
} while (-not $Installed -and (Get-Date) -lt $Deadline)
if (-not $Installed) { Stop-Lock "the guest has $($Devices.Count) working VirtIO socket devices, not 1 installed with its Winsock service running: give the guest one with cloud-hypervisor --vsock in PCI slot 5." }
$Instance = $Devices[0].InstanceId

# Whether the device's own security, as an open handle to it reads it (O:...D:..., GA mapped to its full access FA and
# GWGR to 0x12019f), is owned by SYSTEM or the administrators and allows exactly SYSTEM full access and the service
# read and write, protected.
function Test-Shut([string]$Security) {
	if ($Security -cnotmatch '^O:(SY|BA)(D:P\(.*)$') { return $false }
	[string[]]$Aces = @([regex]::Matches($Matches[2], '\(([^)]*)\)') | ForEach-Object { $_.Groups[1].Value })
	[Array]::Sort($Aces, [StringComparer]::Ordinal)
	($Aces -join '|') -ceq 'A;;0x12019f;;;S-1-5-80-2474300742-88980291-1742570303-4175324640-1920377932|A;;FA;;;SY'
}
# Whether the setting is in force: false too where the device can't be opened to read it.
function Test-InForce { try { Test-Shut ([ChopinVsock]::DeviceSecurity()) } catch { $false } }

# The setting where it differs, and a restart where it isn't in force: set before, by an earlier -Set that couldn't
# restart the device, it is in force only from the device's next start.
if ($Set -and ([ChopinVsock]::GetSecurity($Instance) -cne $Sddl -or -not (Test-InForce))) {
	if ([ChopinVsock]::GetSecurity($Instance) -cne $Sddl) { [ChopinVsock]::SetSecurity($Instance, $Sddl) }
	& pnputil.exe /restart-device $Instance | Out-Null
	if ($LASTEXITCODE -ne 0) { Stop-Lock "Windows didn't restart the VirtIO socket device (pnputil exited $($LASTEXITCODE)): something holds it open, so its security is in force only from the next boot." }
	$Deadline = (Get-Date).AddSeconds(30)
	while ((Get-PnpDevice -InstanceId $Instance).Status -ne 'OK' -and (Get-Date) -lt $Deadline) { Start-Sleep -Seconds 1 }
}
$Now = [ChopinVsock]::GetSecurity($Instance)
if ($Now -cne $Sddl) { Stop-Lock "the VirtIO socket device's security is '$Now', not $($Sddl): run this script with -Set." }
$Security = [ChopinVsock]::DeviceSecurity()
if (-not (Test-Shut $Security)) { Stop-Lock "the VirtIO socket device's owner and DACL are $($Security): its setting isn't in force: run this script with -Set." }
$Mine = [ChopinVsock]::Vsock()
if ($Mine -ne 0) { Stop-Lock "SYSTEM couldn't make a vsock socket (Winsock error $Mine): the VirtIO socket driver isn't working." }

$Probe = 'chopin-vsock-' + [guid]::NewGuid().ToString('N').Substring(0, 6)
$Bytes = New-Object byte[] 30
[Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($Bytes)
$Password = [Convert]::ToBase64String($Bytes) + 'Aa1!'
$Account = $null
try {
	$Account = New-LocalUser -Name $Probe -Password (ConvertTo-SecureString $Password -AsPlainText -Force) -AccountNeverExpires -Description 'Chopin guest: a check of the vsock device'
	Add-LocalGroupMember -SID 'S-1-5-32-586' -Member $Account
	$Refused = [ChopinVsock]::VsockAs($Probe, $Password)
} catch {
	$Refused = $null
	$Failed = $_.Exception.Message
} finally {
	$Password = $null
	if ($Account) {
		try { Remove-LocalUser -SID $Account.SID -ErrorAction Stop } catch { Stop-Lock "the account $Probe, made for the check, couldn't be deleted: $($_.Exception.Message)" }
	}
}
if ($null -eq $Refused) { Stop-Lock "the check as a launch account couldn't run: $Failed" }
if ($Refused -ne 10013) { Stop-Lock "a launch account (BUILTIN\Agent Users) got Winsock answer $Refused, not 10013 (access denied), making a vsock socket." }
"VirtIO socket device $Instance shut: $Security"
exit 0
