import { createHash } from "node:crypto";

/**
 * The administrator's half of `chopin windows setup`. Windows' own powershell.exe runs a small
 * bootstrap with `-EncodedCommand`, whose only input is one base64 literal of the request's JSON.
 * The bootstrap reads the setup script (`SETUP_SCRIPT`) the unelevated chopin wrote, into memory,
 * checks its SHA-256 against the one chopin carries, and runs exactly those bytes; one changed in
 * the meantime runs nothing. (The setup script itself, encoded, would leave no room in Windows'
 * 32,767-character command line.)
 *
 * Nothing the person, their environment or their files say ever reaches PowerShell as code, and
 * nothing is found by a name they control: before any command runs, the bootstrap sets PATH to
 * System32, PATHEXT to .EXE, the module path to System32's, the temporary folder to one only SYSTEM
 * and the Administrators can open, and turns module autoloading off. It loads each module by its
 * full path, names every command with its module, and runs every program by its full path. The
 * script reads the request with `ConvertFrom-Json`, checks every value, and hands each to a cmdlet
 * or .NET call as a value. It runs only bytes it checked where only administrators can write: it
 * copies the programs from the person's folder into a private staging folder in
 * `Program Files\Chopin` (found with the known-folder API, never a link, owned by the
 * Administrators, SYSTEM and the Administrators writing, everyone else reading), checks each copy's
 * link count and SHA-256 there, and only then puts it in place and runs it, one run at a time on
 * the machine: each holds `Program Files\Chopin\setup.lock`, a file it makes that only SYSTEM and
 * the Administrators can open, until its process ends. It removes nothing outside that folder, and
 * a link there goes as the link, never what it leads to. It writes what it did, step by step, to
 * `Program Files\Chopin\setup\<nonce>.json`, which only the person who asked can read, and
 * delete once read; a failed step says what was done and what is left, and running the same
 * command again finishes it.
 *
 * The NTLM setting is changed only when asked. The first change records what it was in
 * `Program Files\Chopin\ntlm-before.json`, and each change what chopin set (`ntlm-wrote.json`),
 * each written through to the disk and moved into place with `MoveFileEx`'s write-through.
 * `chopin windows allow-ntlm` puts exactly the recorded state back, unless the setting was changed
 * by hand since, which it undoes only with `--force`. Before each change, the record says what chopin
 * is about to set, so a run cut short leaves a setting the next one can tell is chopin's own: an
 * undo cut short is finished, never refused as a change by hand. A change writes down only the part
 * of the setting it changed, so a part changed by hand stays one chopin didn't write.
 */

/** What the unelevated chopin asks of the elevated script. */
export type ElevatedRequest = {
	/** 32 lowercase hex characters naming this run's result file. */
	nonce: string;
	action: "setup" | "allow-ntlm" | "smb-exception" | "uninstall";
	/** The steps this action runs, in order, for a failure to name what is left. */
	steps: string[];
	/** Windows' System32, as the unelevated side found it; the script checks it is its own. */
	system32: string;
	/**
	 * Whom the helper serves, by SID, who may read the result too: the person who asked, or the local
	 * user an administrator's `--for` named.
	 */
	owner: string;
	/** Where the unelevated chopin wrote `SETUP_SCRIPT`, which the bootstrap checks before running. */
	script: string;
	blockNtlm?: boolean;
	force?: boolean;
	change?: "add" | "remove";
	server?: string;
	/** The person's folder holding the programs; never trusted for what is in it. */
	from?: string;
	programs?: Array<{ name: string; sha256: string }>;
};

/** What the elevated script says it did. */
export type ElevatedResult = {
	done: string[];
	/** What it did, as codes and their values, which the unelevated side words. */
	said: Array<{ c: string } & Record<string, unknown>>;
	failed: string | null;
	error: string | null;
	left: string[];
};

/** The steps each action runs, in order. */
export function elevatedSteps(request: Pick<ElevatedRequest, "action" | "blockNtlm">): string[] {
	switch (request.action) {
		case "setup":
			return [
				"check",
				"lock",
				"folder",
				"stage",
				"programs",
				"helper",
				"hns",
				"network",
				"projfs",
				...request.blockNtlm ? ["ntlm"] : [],
			];
		case "allow-ntlm":
			return ["check", "lock", "folder", "ntlm"];
		case "smb-exception":
			return ["check", "lock", "folder", "exception"];
		case "uninstall":
			return ["check", "lock", "folder", "stage", "helper", "programs"];
	}
}

/**
 * The setup script, run by the bootstrap with the request in `$in` and System32 in `$sys`. It is
 * written to a file of the person's, so it is checked by its SHA-256 before it runs.
 */
export const SETUP_SCRIPT = String.raw`if ("$($in.nonce)" -cnotmatch '^[0-9a-f]{32}$') { exit 3 }
$r = [ordered]@{ done = @(); said = @(); failed = $null; error = $null; left = @() }
$all = @($in.steps)
$step = 'check'
$res = $null
$tmp = $null
$modules = [IO.Path]::Combine($sys, 'WindowsPowerShell\v1.0\Modules')
$fsutil = [IO.Path]::Combine($sys, 'fsutil.exe')
$trusted = @('S-1-5-18', 'S-1-5-32-544')
$server = '^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$'
$names = @('chopin-session-helper.exe', 'chopin-checkout-projection.exe')
# Every command is named with its module, every program by its full path: nothing is found by a name
# the person's PATH or modules could answer.
function Item($p) { Microsoft.PowerShell.Management\Get-Item -LiteralPath $p -Force }
function Exists($p) { Microsoft.PowerShell.Management\Test-Path -LiteralPath $p }
function Link($p) { ((Item $p).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 }
function Mine($p) { try { $trusted -contains (Microsoft.PowerShell.Security\Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value } catch { $false } }
function Hash($p) { (Microsoft.PowerShell.Utility\Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Native($exe, $words) {
	$i = [Diagnostics.ProcessStartInfo]::new($exe)
	$i.Arguments = $words; $i.UseShellExecute = $false; $i.CreateNoWindow = $true
	$i.RedirectStandardOutput = $true; $i.RedirectStandardError = $true
	$p = [Diagnostics.Process]::Start($i)
	# Both streams are read at once, so a full pipe never stops the program.
	$e = $p.StandardError.ReadToEndAsync(); $o = $p.StandardOutput.ReadToEnd(); $p.WaitForExit()
	if ($p.ExitCode -ne 0) { throw "$([IO.Path]::GetFileName($exe)) $words failed ($($p.ExitCode)): $(($e.Result + $o).Trim())" }
	$o
}
# Every name a file has on its volume.
function Names($p) { $v = [IO.Path]::GetPathRoot($p).TrimEnd('\'); @((Native $fsutil "hardlink list ""$p""") -split "\r?\n" | Microsoft.PowerShell.Core\Where-Object { $_ } | Microsoft.PowerShell.Core\ForEach-Object { $v + $_.Trim() }) }
function Links($p) { @(Names $p).Count }
function Private($more) { $a = [Security.AccessControl.DirectorySecurity]::new(); $a.SetSecurityDescriptorSddlForm("O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)$more"); $a }
# Win32 calls, declared in memory: Add-Type would compile them through a temporary folder.
$emit = [AppDomain]::CurrentDomain.DefineDynamicAssembly([Reflection.AssemblyName]::new('ChopinSetup'), 'Run').DefineDynamicModule('ChopinSetup').DefineType('Win32', 'Public, Class')
$handle = [Microsoft.Win32.SafeHandles.SafeFileHandle]
foreach ($f in @(
	@('kernel32.dll', 'MoveFileExW', [bool], @([string], [string], [int])),
	@('ntdll.dll', 'NtCreateFile', [int], @([IntPtr].MakeByRefType(), [int], [IntPtr], [IntPtr], [IntPtr], [int], [int], [int], [int], [IntPtr], [int])),
	@('kernel32.dll', 'GetFinalPathNameByHandleW', [int], @($handle, [Text.StringBuilder], [int], [int])),
	@('kernel32.dll', 'GetFileInformationByHandleEx', [bool], @($handle, [int], [byte[]], [int])),
	@('kernel32.dll', 'SetFileInformationByHandle', [bool], @($handle, [int], [byte[]], [int])),
	@('kernel32.dll', 'GetCurrentProcess', [IntPtr], @()),
	@('advapi32.dll', 'SetSecurityInfo', [int], @($handle, [int], [int], [byte[]], [byte[]], [byte[]], [byte[]])),
	@('advapi32.dll', 'OpenProcessToken', [bool], @([IntPtr], [int], [IntPtr].MakeByRefType())),
	@('advapi32.dll', 'LookupPrivilegeValueW', [bool], @([string], [string], [byte[]])),
	@('advapi32.dll', 'AdjustTokenPrivileges', [bool], @([IntPtr], [bool], [byte[]], [int], [IntPtr], [IntPtr])),
	@('kernel32.dll', 'CloseHandle', [bool], @([IntPtr]))
)) {
	# Each as DllImport(dll, SetLastError = true, CharSet = Unicode) would declare it.
	$import = [Runtime.InteropServices.DllImportAttribute]
	$method = $emit.DefineMethod($f[1], 'Public, Static, PinvokeImpl', $f[2], [Type[]]$f[3])
	$method.SetCustomAttribute([Reflection.Emit.CustomAttributeBuilder]::new($import.GetConstructor([Type[]]@([string])), [object[]]@($f[0]), [Reflection.FieldInfo[]]@($import.GetField('SetLastError'), $import.GetField('CharSet')), [object[]]@($true, [Runtime.InteropServices.CharSet]::Unicode)))
	$method.SetImplementationFlags('PreserveSig')
}
$win32 = $emit.CreateType()
# A privilege the Administrators' token holds, turned on or off.
function Privilege($name, $on) {
	$t = [IntPtr]::Zero
	if (-not $win32::OpenProcessToken($win32::GetCurrentProcess(), 0x28, [ref]$t)) { throw "Windows wouldn't let chopin change its privileges." }
	try {
		$l = [byte[]]::new(8); $b = [byte[]]::new(16)
		if (-not $win32::LookupPrivilegeValueW($null, $name, $l)) { throw "Windows has no $name." }
		[BitConverter]::GetBytes([int]1).CopyTo($b, 0); $l.CopyTo($b, 4); [BitConverter]::GetBytes([int]$(if ($on) { 2 } else { 0 })).CopyTo($b, 12)
		# ERROR_NOT_ALL_ASSIGNED: the token doesn't hold it.
		if (-not $win32::AdjustTokenPrivileges($t, $false, $b, 0, [IntPtr]::Zero, [IntPtr]::Zero) -or [Runtime.InteropServices.Marshal]::GetLastWin32Error() -eq 1300) { throw "Windows wouldn't let chopin use $name." }
	} finally { [void]$win32::CloseHandle($t) }
}
# The backup, restore and take-ownership privileges, on only while chopin works through handles
# (Seal, Keep, Gone): no program it starts, and nothing else it does, has them.
function Privileged($work) {
	$privileges = @('SeBackupPrivilege', 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege')
	try { foreach ($n in $privileges) { Privilege $n $true }; & $work }
	finally { foreach ($n in $privileges) { Privilege $n $false } }
}
# A handle to the file or folder itself: a link is opened as the link, never what it leads to
# (FILE_OPEN_REPARSE_POINT), and with the backup and restore privileges on, one that shuts the
# Administrators out opens too (FILE_OPEN_FOR_BACKUP_INTENT). Under a folder's handle, a name is
# opened in that very folder, never found again by its path (the openat pattern). One in use or gone
# is an IOException, which a waiting run waits out.
function Open($under, $name, $access) {
	$m = [Runtime.InteropServices.Marshal]
	$path = if ($under) { $name } else { "\??\$name" }
	$text = $m::StringToHGlobalUni($path); $us = $m::AllocHGlobal(16); $oa = $m::AllocHGlobal(48); $io = $m::AllocHGlobal(16)
	try {
		$m::WriteInt16($us, 0, [int16]($path.Length * 2)); $m::WriteInt16($us, 2, [int16]($path.Length * 2 + 2)); $m::WriteInt32($us, 4, 0); $m::WriteIntPtr($us, 8, $text)
		for ($i = 0; $i -lt 48; $i += 8) { $m::WriteInt64($oa, $i, 0) }
		$m::WriteInt32($oa, 0, 48); $m::WriteIntPtr($oa, 16, $us)
		if ($under) { $m::WriteIntPtr($oa, 8, $under.DangerousGetHandle()) }
		# OBJ_CASE_INSENSITIVE.
		$m::WriteInt32($oa, 24, 0x40)
		$raw = [IntPtr]::Zero
		# SYNCHRONIZE; FILE_OPEN; FILE_OPEN_REPARSE_POINT, FILE_OPEN_FOR_BACKUP_INTENT and FILE_SYNCHRONOUS_IO_NONALERT.
		$e = $win32::NtCreateFile([ref]$raw, $access -bor 0x100000, $oa, $io, [IntPtr]::Zero, 0, 7, 1, 0x204020, [IntPtr]::Zero, 0)
	} finally { $m::FreeHGlobal($text); $m::FreeHGlobal($us); $m::FreeHGlobal($oa); $m::FreeHGlobal($io) }
	# STATUS_SHARING_VIOLATION, OBJECT_NAME_NOT_FOUND, OBJECT_PATH_NOT_FOUND and DELETE_PENDING.
	if (@(0xC0000043, 0xC0000034, 0xC000003A, 0xC0000056) -contains $e) { throw [IO.IOException]::new("$name is in use, or gone.") }
	if ($e) { throw "Windows wouldn't open $name (0x$('{0:X8}' -f $e))." }
	[Microsoft.Win32.SafeHandles.SafeFileHandle]::new($raw, $true)
}
function Handle($p, $access) { Open $null $p $access }
# Where it really is, every link on the way followed.
function Final($h) {
	$b = [Text.StringBuilder]::new(32768); $n = $win32::GetFinalPathNameByHandleW($h, $b, 32768, 0)
	if ($n -le 0 -or $n -ge 32768) { throw "Windows wouldn't say where a file chopin opened is." }
	"$b" -replace '^\\\\\?\\', ''
}
function Attributes($h) { $b = [byte[]]::new(40); if (-not $win32::GetFileInformationByHandleEx($h, 0, $b, 40)) { throw "Windows wouldn't say what a file chopin opened is." }; [BitConverter]::ToUInt32($b, 32) }
# Owned by the Administrators, with exactly this access and none inherited.
function Secure($h, $sddl) {
	$d = [Security.AccessControl.RawSecurityDescriptor]::new($sddl)
	$o = [byte[]]::new($d.Owner.BinaryLength); $d.Owner.GetBinaryForm($o, 0)
	$a = [byte[]]::new($d.DiscretionaryAcl.BinaryLength); $d.DiscretionaryAcl.GetBinaryForm($a, 0)
	# OWNER, DACL and PROTECTED_DACL_SECURITY_INFORMATION.
	$e = $win32::SetSecurityInfo($h, 1, 0x80000005, $o, $null, $a, $null)
	if ($e) { throw "Windows wouldn't make $(Final $h) the Administrators' (error $e)." }
}
# A folder made SYSTEM's and the Administrators': never a link, and where its name says.
function Seal($p, $more) {
	Privileged {
		$h = Handle $p 0xE0080
		try {
			if (((Attributes $h) -band 0x410) -ne 0x10 -or (Final $h) -ne $p) { throw "$p is a link, which chopin never follows." }
			Secure $h "O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)$more"
		} finally { $h.Dispose() }
	}
}
# A file chopin keeps in Program Files\Chopin, with the folder's access: never a link, never a folder,
# and where its name says.
function Keep($p) {
	Privileged {
		$h = Handle $p 0xE0080
		try {
			if (((Attributes $h) -band 0x410) -or (Final $h) -ne $p) { throw "$p isn't a file chopin keeps." }
			Secure $h 'O:BAG:BAD:PAI(A;;FA;;;SY)(A;;FA;;;BA)(A;;0x1200a9;;;BU)'
		} finally { $h.Dispose() }
	}
}
# Removes what is in Program Files\Chopin and only that, by a handle to it: a link goes as the link,
# never what it leads to. A folder is sealed before it is looked in, and each thing in it is opened
# under the folder's own handle, so what is removed is what was looked at, wherever its name points by
# then. Every handle must be exactly where its name says. A read-only file's flag, which its other
# names share, is left as it is.
function Gone($p) { Privileged { Drop (Handle $p 0x1F00A1) $p } }
function Drop($h, $p) {
	try {
		if (-not $p.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase) -or (Final $h) -ne $p) { throw "$p isn't chopin's to remove." }
		if (((Attributes $h) -band 0x410) -eq 0x10) {
			Secure $h 'O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)'
			foreach ($c in @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $p -Force)) { Drop (Open $h $c.Name 0x1F00A1) "$p\$($c.Name)" }
		}
		# FILE_DISPOSITION_FLAG_DELETE, POSIX_SEMANTICS and IGNORE_READONLY_ATTRIBUTE.
		if (-not $win32::SetFileInformationByHandle($h, 21, [byte[]](0x13, 0, 0, 0), 4)) { throw "Windows wouldn't remove $p." }
	} finally { $h.Dispose() }
}
function Say($c, $more) { $o = @{ c = $c }; if ($more) { $o += $more }; $script:r.said += $o }
function Did($s) { $script:r.done += $s }
function Smb { $c = SmbShare\Get-SmbClientConfiguration; if ($c.PSObject.Properties.Name -notcontains 'BlockNTLM') { return $null }; $c }
# The servers excepted are a set, of names Windows matches whatever their case: sorted, once each.
function Unique($l) { @($l | Microsoft.PowerShell.Core\ForEach-Object { "$_".Trim() } | Microsoft.PowerShell.Core\Where-Object { $_ } | Microsoft.PowerShell.Utility\Sort-Object -Unique) }
function List($c) { Unique (@($c.BlockNTLMServerExceptionList) | Microsoft.PowerShell.Core\ForEach-Object { "$_" -split ',' }) }
function Servers($l) { foreach ($s in $l) { if ("$s" -cnotmatch $server) { throw "The servers excepted include $s, which isn't a server's name or address, so nothing changed." } } }
function Save($to, $what) {
	$t = "$to.$($in.nonce).new"; $b = [Text.Encoding]::UTF8.GetBytes((Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject $what -Compress -Depth 4))
	$w = [IO.FileStream]::new($t, [IO.FileMode]::CreateNew, [IO.FileAccess]::Write, [IO.FileShare]::None, 4096, [IO.FileOptions]::WriteThrough); $w.Write($b, 0, $b.Length); $w.Flush($true); $w.Close()
	# MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH: in place, and on the disk, before it returns.
	if (-not $win32::MoveFileExW($t, $to, 0x9)) { throw "Windows didn't put $to in place." }
}
function Read($p) { try { Microsoft.PowerShell.Utility\ConvertFrom-Json ([IO.File]::ReadAllText($p)) } catch { $null } }
function Now($c) { @{ blockNtlm = [bool]$c.BlockNTLM; exceptions = @(List $c) } }
function Recorded {
	$b = Read $record
	if (-not $b -or $b.blockNtlm -isnot [bool]) { throw "What chopin recorded of the NTLM setting before it changed it ($record) can't be read, so nothing changed." }
	$l = @(Unique $b.exceptions); Servers $l
	@{ blockNtlm = $b.blockNtlm; exceptions = $l; intent = $b.intent }
}
# What chopin last wrote of each part: ntlm-wrote.json, or before it wrote anything, the setting it found.
function Last($b) {
	$w = Read $wrote
	if ($w -and $w.blockNtlm -is [bool]) { return @{ blockNtlm = $w.blockNtlm; exceptions = @(Unique $w.exceptions) } }
	@{ blockNtlm = $b.blockNtlm; exceptions = @($b.exceptions) }
}
# Before chopin changes one part of the setting, the record says what it is about to set: that part as
# the change makes it, the other as chopin last wrote it. A run cut short between the two leaves a
# setting chopin can tell is its own, and a part changed by hand stays one chopin didn't write. The
# setting as it is is written down as chopin's first when it is chopin's (Ours), or there is no record,
# so an intent never hides what a run cut short had set. Answers the intent.
function Intend($c, $part, $value) {
	$n = Now $c
	if (Exists $record) {
		$b = Recorded
		if (Ours $n (Last $b) $b.intent) { Save $wrote $n }
	} else {
		Servers $n.exceptions
		$b = @{ blockNtlm = $n.blockNtlm; exceptions = $n.exceptions }
		# An ntlm-wrote.json without a record is left from an undo.
		Save $wrote $n
	}
	$next = Last $b; $next[$part] = $value
	Save $record @{ blockNtlm = $b.blockNtlm; exceptions = $b.exceptions; intent = $next }
	$next
}
# Each part of the setting is what chopin last wrote, or what it was about to write.
function Ours($n, $last, $intent) {
	$same = { param($a, $b) (@(Unique $a) -join ',') -eq (@(Unique $b) -join ',') }
	($n.blockNtlm -eq $last.blockNtlm -or ($intent -and $n.blockNtlm -eq $intent.blockNtlm)) -and ((& $same $n.exceptions $last.exceptions) -or ($intent -and (& $same $n.exceptions $intent.exceptions)))
}
function Stage {
	$script:step = 'stage'
	$from = "$($in.from)"
	if (-not [IO.Path]::IsPathRooted($from) -or -not (Microsoft.PowerShell.Management\Test-Path -LiteralPath $from -PathType Container)) { throw "$from isn't a folder." }
	$script:stage = [IO.Path]::Combine($dir, "stage-$($in.nonce)")
	[void][IO.Directory]::CreateDirectory($stage, (Private ''))
	try {
		foreach ($p in $programs) {
			$to = [IO.Path]::Combine($stage, $p.name); $src = [IO.Path]::Combine($from, $p.name)
			if (Link $src) { throw "$src is a link." }
			[IO.File]::Copy($src, $to, $false)
			if ((Links $to) -ne 1 -or (Hash $to) -cne $p.sha256) { throw "$($p.name) isn't the program this chopin carries, so nothing was installed." }
		}
	} catch { Gone $stage; throw }
	Did 'stage'
}
function Install {
	Stage
	$script:step = 'programs'
	$changed = $false
	foreach ($p in $programs) {
		$at = [IO.Path]::Combine($dir, $p.name)
		if ((Exists $at) -and (Hash $at) -ceq $p.sha256) { continue }
		if (Exists $at) { [IO.File]::Move($at, "$at.$($in.nonce).old") }
		[IO.File]::Move([IO.Path]::Combine($stage, $p.name), $at); Keep $at; $changed = $true
	}
	Gone $stage
	Did 'programs'
	$script:step = 'helper'
	$helper = [IO.Path]::Combine($dir, 'chopin-session-helper.exe')
	$svc = CimCmdlets\Get-CimInstance -ClassName Win32_Service -Filter "Name='ChopinSessionHelper'"
	$was = (Microsoft.PowerShell.Management\Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Chopin\SessionHelper' -ErrorAction SilentlyContinue).Owner
	$image = $null; if ($svc -and $svc.ProcessId) { $image = (Microsoft.PowerShell.Management\Get-Process -Id $svc.ProcessId -ErrorAction SilentlyContinue).Path }
	# Running, but configured otherwise than the helper's install makes it, is installed again.
	$as = $svc -and $svc.StartMode -ceq 'Auto' -and $svc.StartName -eq 'LocalSystem' -and $svc.PathName -eq """$helper"" service"
	if ($changed -or $oldHelper -or -not $as -or $svc.State -ne 'Running' -or $image -ne $helper -or $was -cne $owner) {
		$want = ($programs | Microsoft.PowerShell.Core\Where-Object { $_.name -ceq 'chopin-session-helper.exe' }).sha256
		# Held open, sharing only reading, from its check until it has run: no one can change it between.
		$guard = [IO.File]::Open($helper, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
		try {
			if ((Links $helper) -ne 1 -or (Hash $helper) -cne $want) { throw 'The session helper in place is not the one chopin checked.' }
			[void](Native $helper "install $owner")
		} finally { $guard.Dispose() }
		Say 'helper-installed'
	} else { Say 'helper-running' }
	Did 'helper'
	$script:step = 'hns'
	# The Host Networking Service gives each launch its network. Where Windows has none, its feature
	# is turned on, which works once Windows restarts: setup never restarts it.
	$restart = $false
	if (-not (Microsoft.PowerShell.Management\Get-Service -Name hns -ErrorAction SilentlyContinue)) {
		$feature = Dism\Enable-WindowsOptionalFeature -Online -FeatureName Containers-HNS -All -NoRestart -WarningAction SilentlyContinue
		$restart = [bool]$feature.RestartNeeded
		Say 'hns' @{ restart = $restart }
	}
	Did 'hns'
	$script:step = 'network'
	if ($restart) { Say 'network-restart' } else {
		# Whether Windows gives a launch a network of its own here: the helper chopin checked makes one and deletes it again.
		$want = ($programs | Microsoft.PowerShell.Core\Where-Object { $_.name -ceq 'chopin-session-helper.exe' }).sha256
		$guard = [IO.File]::Open($helper, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::Read)
		try {
			if ((Links $helper) -ne 1 -or (Hash $helper) -cne $want) { throw 'The session helper in place is not the one chopin checked.' }
			try { [void](Native $helper 'probe') } catch { throw ($_.Exception.Message -replace '^chopin-session-helper\.exe probe failed \(\d+\): ', '') }
		} finally { $guard.Dispose() }
		Say 'network'
	}
	Did 'network'
	$script:step = 'projfs'
	$f = Dism\Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart -WarningAction SilentlyContinue
	Say 'projfs' @{ restart = [bool]$f.RestartNeeded }
	Did 'projfs'
	if ($in.blockNtlm -eq $true) { Block }
}
function Block {
	$script:step = 'ntlm'
	$c = Smb
	if (-not $c) { Say 'ntlm-unsupported'; Did 'ntlm'; return }
	$next = Intend $c 'blockNtlm' $true
	SmbShare\Set-SmbClientConfiguration -BlockNTLM $true -Force
	Save $wrote $next
	Say 'ntlm-blocked'
	Did 'ntlm'
}
function Restore {
	$script:step = 'ntlm'
	if (-not (Exists $record)) { Say 'ntlm-unrecorded'; Did 'ntlm'; return }
	$b = Recorded
	$l = $b.exceptions
	$c = Smb
	if (-not $c) { throw 'This Windows has no NTLM setting for file shares any more.' }
	# A change the person made since chopin last set it is undone only when they say so. One chopin
	# cut short, an undo too, is finished.
	$n = Now $c
	if (Ours $n (Last $b) $b.intent) { Save $wrote $n }
	elseif (-not $in.force) { Say 'ntlm-changed' @{ now = $n; was = @{ blockNtlm = $b.blockNtlm; exceptions = $l } }; Did 'ntlm'; return }
	Save $record @{ blockNtlm = $b.blockNtlm; exceptions = $l; intent = @{ blockNtlm = $b.blockNtlm; exceptions = $l } }
	SmbShare\Set-SmbClientConfiguration -BlockNTLM $b.blockNtlm -Force
	if ($l.Count) { SmbShare\Set-SmbClientConfiguration -BlockNTLMServerExceptionList ($l -join ',') -Force } else { SmbShare\Reset-SmbClientConfiguration -BlockNTLMServerExceptionList -Force }
	Gone $record; if (Exists $wrote) { Gone $wrote }
	Say 'ntlm-restored' @{ blockNtlm = $b.blockNtlm; exceptions = $l }
	Did 'ntlm'
}
function Exception {
	$script:step = 'exception'
	$c = Smb
	if (-not $c) { Say 'ntlm-unsupported'; Did 'exception'; return }
	$l = List $c; Servers $l
	$name = "$($in.server)"
	$l = @($l | Microsoft.PowerShell.Core\Where-Object { $_ -ne $name })
	if ($in.change -ceq 'add') { $l += $name }
	$l = @(Unique $l)
	$next = Intend $c 'exceptions' $l
	if ($l.Count) { SmbShare\Set-SmbClientConfiguration -BlockNTLMServerExceptionList ($l -join ',') -Force } else { SmbShare\Reset-SmbClientConfiguration -BlockNTLMServerExceptionList -Force }
	Save $wrote $next
	Say "exception-$($in.change)" @{ server = $name; on = $c.BlockNTLM -eq $true }
	Did 'exception'
}
function Uninstall {
	Stage
	try {
		$script:step = 'helper'
		[void](Native ([IO.Path]::Combine($stage, 'chopin-session-helper.exe')) 'uninstall')
		Did 'helper'
		$script:step = 'programs'
		foreach ($c in @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $dir -Force -File)) {
			if ($c.Name -clike 'ntlm-*.json' -or $c.Name -ceq 'setup.lock') { continue }
			try { Gone $c.FullName } catch { [IO.File]::Move($c.FullName, "$($c.FullName).$($in.nonce).old") }
		}
	} finally { if (Exists $stage) { Gone $stage } }
	Say 'uninstalled' @{ recorded = (Exists $record) }
	Did 'programs'
}
try {
	foreach ($m in @('Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Security', 'CimCmdlets', 'Dism', 'SmbShare')) { Microsoft.PowerShell.Core\Import-Module -Name ([IO.Path]::Combine($modules, $m, "$m.psd1")) }
	$ps = [IO.Path]::Combine($sys, 'WindowsPowerShell\v1.0\powershell.exe')
	if ("$($in.system32)" -cne $sys -or [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName -ne $ps) { throw "This isn't Windows' own PowerShell, so chopin did nothing." }
	$owner = [Security.Principal.SecurityIdentifier]::new("$($in.owner)").Value
	if ($owner -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$' -or $owner -cne $in.owner) { throw "$($in.owner) isn't a person's SID." }
	if ($in.server -and "$($in.server)" -cnotmatch $server) { throw "$($in.server) isn't a server's name or address." }
	$programs = @($in.programs | Microsoft.PowerShell.Core\Where-Object { $_ })
	foreach ($p in $programs) { if ($names -cnotcontains $p.name -or "$($p.sha256)" -cnotmatch '^[0-9a-f]{64}$') { throw 'These are not the programs chopin installs.' } }
	# Setup and uninstall are given both programs, once each.
	if (@('setup', 'uninstall') -ccontains $in.action -and ($programs.Count -ne $names.Count -or @(Unique ($programs | Microsoft.PowerShell.Core\ForEach-Object { $_.name })).Count -ne $names.Count)) { throw 'These are not the programs chopin installs.' }
	Did 'check'
	$step = 'lock'
	$pf = [Environment]::GetFolderPath('ProgramFiles')
	if (Link $pf) { throw "$pf is a link, which chopin never follows." }
	$dir = [IO.Path]::Combine($pf, 'Chopin')
	if (Exists $dir) { if (Link $dir) { throw "$dir is a link, which chopin never follows. Have an administrator remove it." } } else { [void][IO.Directory]::CreateDirectory($dir, (Private '(A;OICI;0x1200a9;;;BU)')) }
	Seal $dir '(A;OICI;0x1200a9;;;BU)'
	# Where it says what it did, readable by no one else, made before anything else can go wrong.
	$at = [IO.Path]::Combine($dir, 'setup')
	if ((Exists $at) -and ((Link $at) -or -not (Mine $at) -or -not (Item $at).PSIsContainer)) { Gone $at }
	if (Exists $at) { Seal $at '' } else { [void][IO.Directory]::CreateDirectory($at, (Private '')) }
	$res = $at
	# One run at a time on this machine, by a file only administrators can make, held open alone until
	# this process ends, however it ends: a run another one interleaved with could undo it. It is made
	# afresh, so no one but SYSTEM and the Administrators can open it.
	$hold = [IO.Path]::Combine($dir, 'setup.lock')
	$only = [Security.AccessControl.FileSecurity]::new(); $only.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)')
	$lock = $null
	for ($i = 0; -not $lock; $i++) {
		try {
			if (Exists $hold) { Gone $hold }
			$lock = [IO.FileStream]::new($hold, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]'ReadData, WriteData', [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $only)
		} catch [IO.IOException], [Management.Automation.ItemNotFoundException] {
			# Held by another run, or gone as this one looked: wait, then try again.
			if ($i -ge 120) { throw 'Another Chopin setup is running.' }; [Threading.Thread]::Sleep(500)
		}
	}
	Did 'lock'
	$step = 'folder'
	$record = [IO.Path]::Combine($dir, 'ntlm-before.json'); $wrote = [IO.Path]::Combine($dir, 'ntlm-wrote.json')
	$temp = [IO.Path]::Combine($dir, 'temp')
	$oldHelper = $false
	# What an earlier run or a broken install left: links, what anyone else owns, and anything chopin didn't make go; what is kept takes the folder's access.
	foreach ($c in @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $dir -Force)) {
		$p = $c.FullName
		if ((Link $p) -or -not (Mine $p)) { Gone $p; continue }
		if ($c.PSIsContainer -and $c.Name -ceq 'setup') {
			foreach ($f in @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $p -Force)) { if ((Link $f.FullName) -or -not (Mine $f.FullName) -or $f.PSIsContainer -or $f.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddHours(-1)) { Gone $f.FullName } }
			continue
		}
		if ($c.PSIsContainer -and $c.Name -ceq 'temp') {
			# Earlier runs' temporary folders, sealed before they are looked in. One a program of theirs
			# still holds open goes next time: it is SYSTEM's and the Administrators' alone either way.
			Seal $p ''
			foreach ($f in @(Microsoft.PowerShell.Management\Get-ChildItem -LiteralPath $p -Force)) {
				if ((Link $f.FullName) -or -not (Mine $f.FullName)) { Gone $f.FullName } else { try { Gone $f.FullName } catch {} }
			}
			continue
		}
		if ($c.Name -ceq 'setup.lock' -and -not $c.PSIsContainer) { continue }
		if (-not $c.PSIsContainer -and ($names + @('ntlm-before.json', 'ntlm-wrote.json')) -ccontains $c.Name -and (Links $p) -eq 1) { Keep $p; continue }
		if (-not $c.PSIsContainer -and $c.Name -clike '*.exe.*.old') { try { Gone $p } catch { if ($c.Name -clike 'chopin-session-helper.exe.*') { $oldHelper = $true } }; continue }
		Gone $p
	}
	# The temporary folder of this run and the programs it starts: theirs alone, and new.
	if (-not (Exists $temp)) { [void][IO.Directory]::CreateDirectory($temp, (Private '')) }
	$tmp = [IO.Path]::Combine($temp, $in.nonce)
	[void][IO.Directory]::CreateDirectory($tmp, (Private ''))
	$env:TEMP = $tmp; $env:TMP = $tmp
	Did 'folder'
	switch ("$($in.action)") {
		'setup' { Install }
		'allow-ntlm' { Restore }
		'smb-exception' { Exception }
		'uninstall' { Uninstall }
		default { throw 'chopin asked for nothing it knows.' }
	}
} catch {
	$r.failed = $step; $r.error = $_.Exception.Message
	$i = [Array]::IndexOf($all, $step); if ($i -ge 0) { $r.left = @($all[$i..($all.Count - 1)]) }
}
if ($tmp) { try { Gone $tmp } catch {} }
# Only the person who asked reads it, and deletes it once read. Before there is a folder for it to
# be in, the exit code says which step stopped: 5, checking what was asked; 6, making the folder chopin's.
if (-not $res) { if ($r.failed -ceq 'check') { exit 5 }; exit 6 }
$a = [Security.AccessControl.FileSecurity]::new(); $a.SetSecurityDescriptorSddlForm("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRSD;;;$owner)")
$b = [Text.Encoding]::UTF8.GetBytes((Microsoft.PowerShell.Utility\ConvertTo-Json -InputObject $r -Compress -Depth 4))
$w = [IO.File]::Create([IO.Path]::Combine($res, "$($in.nonce).json"), 4096, [IO.FileOptions]::None, $a); $w.Write($b, 0, $b.Length); $w.Close()
if ($r.failed) { exit 1 }
exit 0
`;

/** `SETUP_SCRIPT`'s SHA-256, as the bootstrap checks it. */
export function setupScriptHash() {
	return createHash("sha256").update(SETUP_SCRIPT, "utf8").digest("hex");
}

/** Where the request's base64 and the setup script's SHA-256 go: the bootstrap's only values. */
const REQUEST = "@REQUEST@";
const HASH = "@HASH@";

/**
 * What Windows runs: it reads the setup script into memory, checks its SHA-256, and runs exactly
 * the bytes it checked, the request decoded from its one literal.
 */
export const BOOTSTRAP = [
	// Before any command runs: nothing the person's environment says is looked in for a program or a
	// module, and the modules are loaded by their full paths, never found by name.
	"$ErrorActionPreference = 'Stop'",
	"$ProgressPreference = 'SilentlyContinue'",
	"$PSModuleAutoLoadingPreference = 'None'",
	"$sys = [Environment]::SystemDirectory",
	"$env:PATH = $sys",
	"$env:PATHEXT = '.EXE'",
	"$env:PSModulePath = [IO.Path]::Combine($sys, 'WindowsPowerShell\\v1.0\\Modules')",
	"$env:PSModuleAnalysisCachePath = 'nul'",
	// Program Files\Chopin\temp, which the setup script makes SYSTEM's and the Administrators' alone.
	"$env:TEMP = $env:TMP = [IO.Path]::Combine([Environment]::GetFolderPath('ProgramFiles'), 'Chopin', 'temp')",
	"Microsoft.PowerShell.Core\\Import-Module -Name ([IO.Path]::Combine($env:PSModulePath, 'Microsoft.PowerShell.Utility', 'Microsoft.PowerShell.Utility.psd1'))",
	`$in = Microsoft.PowerShell.Utility\\ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${REQUEST}')))`,
	'$bytes = [IO.File]::ReadAllBytes("$($in.script)")',
	`if ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($bytes)).Replace('-', '').ToLowerInvariant() -cne '${HASH}') { exit 4 }`,
	". ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString($bytes)))",
].join("\n");

/** The request as the bootstrap's one literal: base64 of its UTF-8 JSON, which no quote can be in. */
export function requestLiteral(request: ElevatedRequest) {
	return Buffer.from(JSON.stringify(request), "utf8").toString("base64");
}

/** The bootstrap, with the setup script's SHA-256 and `request` in its literals. */
export function bootstrap(request: ElevatedRequest) {
	return BOOTSTRAP.replace(HASH, setupScriptHash()).replace(REQUEST, requestLiteral(request));
}

/** The longest command line Windows starts a program with. */
const COMMAND_LINE = 32_767;

/** powershell.exe's arguments for the bootstrap: no profile, no prompt, the bootstrap encoded. */
export function elevatedParameters(request: ElevatedRequest) {
	let encoded = Buffer.from(bootstrap(request), "utf16le").toString("base64");
	let parameters = `-NoProfile -NonInteractive -EncodedCommand ${encoded}`;
	// powershell.exe's own path and a space come first.
	if (parameters.length + request.system32.length + 50 > COMMAND_LINE) {
		throw new Error("What chopin's setup would ask of Windows is too long for one command line.");
	}
	return parameters;
}
