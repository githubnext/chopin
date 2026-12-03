import { createHash } from "node:crypto";

/**
 * The administrator's half of `chopin windows setup`. Windows' own powershell.exe runs a small
 * bootstrap with `-EncodedCommand`, whose only input is one base64 literal of the request's JSON.
 * The bootstrap reads the setup script (`SETUP_SCRIPT`) the unelevated chopin wrote, into memory,
 * checks its SHA-256 against the one chopin carries, and runs exactly those bytes; one changed in
 * the meantime runs nothing. (The setup script itself, encoded, would leave no room in Windows'
 * 32,767-character command line.)
 *
 * Nothing the person, their environment or their files say ever reaches PowerShell as code: the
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
 * undo cut short is finished, never refused as a change by hand.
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
	/** The person who asked, by SID: whom the helper serves, and who may read the result. */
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
				"folder",
				"stage",
				"programs",
				"helper",
				"projfs",
				...request.blockNtlm ? ["ntlm"] : [],
			];
		case "allow-ntlm":
			return ["check", "folder", "ntlm"];
		case "smb-exception":
			return ["check", "folder", "exception"];
		case "uninstall":
			return ["check", "folder", "stage", "helper", "programs"];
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
$icacls = Join-Path $sys 'icacls.exe'
$trusted = @('S-1-5-18', 'S-1-5-32-544')
$server = '^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$'
$names = @('chopin-session-helper.exe', 'chopin-checkout-projection.exe')
function Item($p) { Get-Item -LiteralPath $p -Force }
function Link($p) { ((Item $p).Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 }
function Mine($p) { $trusted -contains (Get-Acl -LiteralPath $p).GetOwner([Security.Principal.SecurityIdentifier]).Value }
function Hash($p) { (Get-FileHash -LiteralPath $p -Algorithm SHA256).Hash.ToLowerInvariant() }
function Native($exe, $words) {
	$i = New-Object Diagnostics.ProcessStartInfo $exe
	$i.Arguments = $words; $i.UseShellExecute = $false; $i.CreateNoWindow = $true
	$i.RedirectStandardOutput = $true; $i.RedirectStandardError = $true
	$p = [Diagnostics.Process]::Start($i); $o = $p.StandardOutput.ReadToEnd(); $e = $p.StandardError.ReadToEnd(); $p.WaitForExit()
	if ($p.ExitCode -ne 0) { throw "$(Split-Path $exe -Leaf) $words failed ($($p.ExitCode)): $(($e + $o).Trim())" }
	$o
}
function Links($p) { @((Native (Join-Path $sys 'fsutil.exe') "hardlink list ""$p""") -split "\r?\n" | Where-Object { $_ }).Count }
function Reset($p) { [void](Native $icacls """$p"" /reset /q") }
function Private($p, $more) { $a = New-Object Security.AccessControl.DirectorySecurity; $a.SetSecurityDescriptorSddlForm("O:BAG:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)$more"); $a }
function Gone($p) {
	# Only what is in Program Files\Chopin; a link goes as the link, never what it leads to.
	if (-not $p.StartsWith("$dir\", [StringComparison]::OrdinalIgnoreCase)) { throw "$p isn't chopin's to remove." }
	$i = Item $p
	if (Link $p) { if ($i.PSIsContainer) { [IO.Directory]::Delete($p) } else { [IO.File]::Delete($p) } }
	elseif ($i.PSIsContainer) { foreach ($c in @(Get-ChildItem -LiteralPath $p -Force)) { Gone $c.FullName }; [IO.Directory]::Delete($p) }
	else { if ($i.IsReadOnly -and (Links $p) -eq 1) { $i.IsReadOnly = $false }; [IO.File]::Delete($p) }
}
function Say($c, $more) { $o = @{ c = $c }; if ($more) { $o += $more }; $script:r.said += $o }
function Did($s) { $script:r.done += $s }
function Smb { $c = Get-SmbClientConfiguration; if ($c.PSObject.Properties.Name -notcontains 'BlockNTLM') { return $null }; $c }
# The servers excepted are a set, of names Windows matches whatever their case: sorted, once each.
function List($c) { @(@($c.BlockNTLMServerExceptionList) | ForEach-Object { "$_" -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ } | Sort-Object -Unique) }
function Servers($l) { foreach ($s in $l) { if ("$s" -cnotmatch $server) { throw "The servers excepted include $s, which isn't a server's name or address, so nothing changed." } } }
# MoveFileEx, declared in memory: Add-Type would compile it through a temporary folder the person can write.
$emit = [AppDomain]::CurrentDomain.DefineDynamicAssembly((New-Object Reflection.AssemblyName 'ChopinSetup'), 'Run').DefineDynamicModule('ChopinSetup').DefineType('Kernel32', 'Public, Class')
$emit.DefinePInvokeMethod('MoveFileExW', 'kernel32.dll', 'Public, Static, PinvokeImpl', 'Standard', [bool], [Type[]]@([string], [string], [int]), 'Winapi', 'Unicode').SetImplementationFlags('PreserveSig')
$kernel32 = $emit.CreateType()
function Save($to, $what) {
	$t = "$to.$($in.nonce).new"; $b = [Text.Encoding]::UTF8.GetBytes(($what | ConvertTo-Json -Compress -Depth 4))
	$w = New-Object IO.FileStream($t, 'CreateNew', 'Write', 'None', 4096, 'WriteThrough'); $w.Write($b, 0, $b.Length); $w.Flush($true); $w.Close()
	# MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH: in place, and on the disk, before it returns.
	if (-not $kernel32::MoveFileExW($t, $to, 0x9)) { throw "Windows didn't put $to in place." }
}
function Now($c) { @{ blockNtlm = [bool]$c.BlockNTLM; exceptions = @(List $c) } }
function Wrote { Save $wrote (Now (Smb)) }
function Recorded {
	$b = $null; try { $b = [IO.File]::ReadAllText($record) | ConvertFrom-Json } catch {}
	if (-not $b -or $b.blockNtlm -isnot [bool]) { return $null }
	$l = @($b.exceptions | Where-Object { $_ } | Sort-Object -Unique); Servers $l
	@{ blockNtlm = $b.blockNtlm; exceptions = $l; intent = $b.intent }
}
# What chopin last wrote: ntlm-wrote.json, or before it wrote anything, the setting it found.
function Last($b) { $w = $null; try { $w = [IO.File]::ReadAllText($wrote) | ConvertFrom-Json } catch {}; if ($w) { $w } else { $b } }
# Before each change, the record says what chopin is about to set, beside how the setting was before
# chopin first changed it: a run cut short between the two leaves a setting chopin can tell is its own.
# A setting that is chopin's (Ours), or one with no record, is written down as chopin's first, so an
# intent never hides what an earlier run cut short had set.
function Intend($c, $next) {
	$n = Now $c
	if (Test-Path -LiteralPath $record) {
		$b = Recorded
		# What can't be read is left as it is; allow-ntlm refuses it.
		if (-not $b) { return }
		if (Ours $n (Last $b) $b.intent) { Save $wrote $n }
	} else {
		Servers $n.exceptions
		$b = @{ blockNtlm = $n.blockNtlm; exceptions = $n.exceptions }
		# An ntlm-wrote.json without a record is left from an undo.
		Save $wrote $n
	}
	Save $record @{ blockNtlm = $b.blockNtlm; exceptions = $b.exceptions; intent = $next }
}
# Each part of the setting is what chopin last wrote, or what it was about to write.
function Ours($n, $last, $intent) {
	# The same servers, in any order or case.
	$same = { param($a, $b) (@(@($a) | Sort-Object -Unique) -join ',') -eq (@(@($b) | Sort-Object -Unique) -join ',') }
	($n.blockNtlm -eq $last.blockNtlm -or ($intent -and $n.blockNtlm -eq $intent.blockNtlm)) -and ((& $same $n.exceptions $last.exceptions) -or ($intent -and (& $same $n.exceptions $intent.exceptions)))
}
function Stage {
	$script:step = 'stage'
	$from = "$($in.from)"
	if (-not [IO.Path]::IsPathRooted($from) -or -not (Test-Path -LiteralPath $from -PathType Container)) { throw "$from isn't a folder." }
	$script:stage = Join-Path $dir "stage-$($in.nonce)"
	[void][IO.Directory]::CreateDirectory($stage, (Private $stage ''))
	try {
		foreach ($p in @($in.programs | Where-Object { $_ })) {
			$to = Join-Path $stage $p.name; $src = Join-Path $from $p.name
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
	foreach ($p in @($in.programs | Where-Object { $_ })) {
		$at = Join-Path $dir $p.name
		if ((Test-Path -LiteralPath $at) -and (Hash $at) -ceq $p.sha256) { continue }
		if (Test-Path -LiteralPath $at) { [IO.File]::Move($at, "$at.$($in.nonce).old") }
		[IO.File]::Move((Join-Path $stage $p.name), $at); Reset $at; $changed = $true
	}
	Gone $stage
	Did 'programs'
	$script:step = 'helper'
	$helper = Join-Path $dir 'chopin-session-helper.exe'
	$svc = Get-CimInstance Win32_Service -Filter "Name='ChopinSessionHelper'"
	$was = (Get-ItemProperty 'HKLM:\SOFTWARE\Chopin\SessionHelper' -ErrorAction SilentlyContinue).Owner
	$image = $null; if ($svc -and $svc.ProcessId) { $image = (Get-Process -Id $svc.ProcessId -ErrorAction SilentlyContinue).Path }
	if ($changed -or $oldHelper -or -not $svc -or $svc.State -ne 'Running' -or $image -ne $helper -or $was -cne $owner) {
		$want = (@($in.programs | Where-Object { $_ }) | Where-Object { $_.name -ceq 'chopin-session-helper.exe' }).sha256
		if ((Links $helper) -ne 1 -or (Hash $helper) -cne $want) { throw 'The session helper in place is not the one chopin checked.' }
		[void](Native $helper "install $owner")
		Say 'helper-installed'
	} else { Say 'helper-running' }
	Did 'helper'
	$script:step = 'projfs'
	$f = Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart -WarningAction SilentlyContinue
	Say 'projfs' @{ restart = [bool]$f.RestartNeeded }
	Did 'projfs'
	if ($in.blockNtlm -eq $true) { Block }
}
function Block {
	$script:step = 'ntlm'
	$c = Smb
	if (-not $c) { Say 'ntlm-unsupported'; Did 'ntlm'; return }
	Intend $c @{ blockNtlm = $true; exceptions = @(List $c) }
	Set-SmbClientConfiguration -BlockNTLM $true -Force; Wrote
	Say 'ntlm-blocked'
	Did 'ntlm'
}
function Restore {
	$script:step = 'ntlm'
	if (-not (Test-Path -LiteralPath $record)) { Say 'ntlm-unrecorded'; Did 'ntlm'; return }
	$b = Recorded
	if (-not $b) { throw "What chopin recorded of the NTLM setting before it changed it can't be read, so nothing changed." }
	$l = $b.exceptions
	$c = Smb
	if (-not $c) { throw 'This Windows has no NTLM setting for file shares any more.' }
	# A change the person made since chopin last set it is undone only when they say so. One chopin
	# cut short, an undo too, is finished.
	$n = Now $c
	if (Ours $n (Last $b) $b.intent) { Save $wrote $n }
	elseif (-not $in.force) { Say 'ntlm-changed' @{ now = $n; was = @{ blockNtlm = $b.blockNtlm; exceptions = $l } }; Did 'ntlm'; return }
	Save $record @{ blockNtlm = $b.blockNtlm; exceptions = $l; intent = @{ blockNtlm = $b.blockNtlm; exceptions = $l } }
	Set-SmbClientConfiguration -BlockNTLM $b.blockNtlm -Force
	if ($l.Count) { Set-SmbClientConfiguration -BlockNTLMServerExceptionList ($l -join ',') -Force } else { Reset-SmbClientConfiguration -BlockNTLMServerExceptionList -Force }
	[IO.File]::Delete($record); if (Test-Path -LiteralPath $wrote) { [IO.File]::Delete($wrote) }
	Say 'ntlm-restored' @{ blockNtlm = $b.blockNtlm; exceptions = $l }
	Did 'ntlm'
}
function Exception {
	$script:step = 'exception'
	$c = Smb
	if (-not $c) { Say 'ntlm-unsupported'; Did 'exception'; return }
	$l = List $c; Servers $l
	$name = "$($in.server)"
	$l = @($l | Where-Object { $_ -ne $name })
	if ($in.change -ceq 'add') { $l += $name }
	$l = @($l | Sort-Object -Unique)
	Intend $c @{ blockNtlm = [bool]$c.BlockNTLM; exceptions = @($l) }
	if ($l.Count) { Set-SmbClientConfiguration -BlockNTLMServerExceptionList ($l -join ',') -Force } else { Reset-SmbClientConfiguration -BlockNTLMServerExceptionList -Force }
	Wrote
	Say "exception-$($in.change)" @{ server = $name; on = $c.BlockNTLM -eq $true }
	Did 'exception'
}
function Uninstall {
	Stage
	$script:step = 'helper'
	[void](Native (Join-Path $stage 'chopin-session-helper.exe') 'uninstall')
	Did 'helper'
	$script:step = 'programs'
	foreach ($c in @(Get-ChildItem -LiteralPath $dir -Force -File)) {
		if ($c.Name -clike 'ntlm-*.json' -or $c.Name -ceq 'setup.lock') { continue }
		try { [IO.File]::Delete($c.FullName) } catch { [IO.File]::Move($c.FullName, "$($c.FullName).$($in.nonce).old") }
	}
	Gone $stage
	Say 'uninstalled' @{ recorded = (Test-Path -LiteralPath $record) }
	Did 'programs'
}
try {
	$ps = Join-Path $sys 'WindowsPowerShell\v1.0\powershell.exe'
	if ("$($in.system32)" -cne $sys -or [Diagnostics.Process]::GetCurrentProcess().MainModule.FileName -ne $ps) { throw "This isn't Windows' own PowerShell, so chopin did nothing." }
	$owner = (New-Object Security.Principal.SecurityIdentifier("$($in.owner)")).Value
	if ($owner -cnotmatch '^S-1-5-21-\d+-\d+-\d+-\d+$' -or $owner -cne $in.owner) { throw "$($in.owner) isn't a person's SID." }
	if ($in.server -and "$($in.server)" -cnotmatch $server) { throw "$($in.server) isn't a server's name or address." }
	foreach ($p in @($in.programs | Where-Object { $_ })) { if ($names -cnotcontains $p.name -or "$($p.sha256)" -cnotmatch '^[0-9a-f]{64}$') { throw 'These are not the programs chopin installs.' } }
	Did 'check'
	$step = 'folder'
	$pf = [Environment]::GetFolderPath('ProgramFiles')
	if (Link $pf) { throw "$pf is a link, which chopin never follows." }
	$dir = Join-Path $pf 'Chopin'
	if (Test-Path -LiteralPath $dir) { if (Link $dir) { throw "$dir is a link, which chopin never follows. Have an administrator remove it." } } else { [void][IO.Directory]::CreateDirectory($dir) }
	[IO.Directory]::SetAccessControl($dir, (Private $dir '(A;OICI;0x1200a9;;;BU)'))
	# One run at a time on this machine, by a file only administrators can make, held open alone until
	# this process ends, however it ends: a run another one interleaved with could undo it.
	# It is made afresh, opened by no one else: no one but SYSTEM and the Administrators can open it.
	$hold = Join-Path $dir 'setup.lock'
	$only = New-Object Security.AccessControl.FileSecurity; $only.SetSecurityDescriptorSddlForm('O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)')
	$lock = $null
	for ($i = 0; -not $lock; $i++) {
		try {
			if (Test-Path -LiteralPath $hold) { Gone $hold }
			$lock = New-Object IO.FileStream($hold, 'CreateNew', 'ReadData, WriteData', 'None', 4096, 'None', $only)
		} catch [IO.IOException], [Management.Automation.ItemNotFoundException] {
			# Held by another run, or gone as this one looked: wait, then try again.
			if ($i -ge 120) { throw 'Another Chopin setup is running.' }; Start-Sleep -Milliseconds 500
		}
	}
	$res = Join-Path $dir 'setup'
	$record = Join-Path $dir 'ntlm-before.json'; $wrote = Join-Path $dir 'ntlm-wrote.json'
	$oldHelper = $false
	# What an earlier run or a broken install left: links, what anyone else owns, and anything chopin didn't make go; what is kept takes the folder's access.
	foreach ($c in @(Get-ChildItem -LiteralPath $dir -Force)) {
		$p = $c.FullName
		if ((Link $p) -or -not (Mine $p)) { Gone $p; continue }
		if ($c.PSIsContainer -and $c.Name -ceq 'setup') {
			foreach ($f in @(Get-ChildItem -LiteralPath $p -Force)) { if ((Link $f.FullName) -or -not (Mine $f.FullName) -or $f.PSIsContainer -or $f.LastWriteTimeUtc -lt [DateTime]::UtcNow.AddHours(-1)) { Gone $f.FullName } }
			Reset $p; continue
		}
		if ($c.Name -ceq 'setup.lock' -and -not $c.PSIsContainer) { continue }
		if (-not $c.PSIsContainer -and ($names + @('ntlm-before.json', 'ntlm-wrote.json')) -ccontains $c.Name -and (Links $p) -eq 1) { Reset $p; continue }
		if (-not $c.PSIsContainer -and $c.Name -clike '*.exe.*.old') { try { [IO.File]::Delete($p) } catch { if ($c.Name -clike 'chopin-session-helper.exe.*') { $oldHelper = $true } }; continue }
		Gone $p
	}
	if (-not (Test-Path -LiteralPath $res)) { [void][IO.Directory]::CreateDirectory($res) }
	[IO.Directory]::SetAccessControl($res, (Private $res ''))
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
	$i = [Array]::IndexOf($all, $step); if ($i -ge 0) { $r.left = @($all | Select-Object -Skip $i) }
}
# Only the person who asked reads it, and deletes it once read.
if ($res -and $owner -and (Test-Path -LiteralPath $res)) {
	$a = New-Object Security.AccessControl.FileSecurity; $a.SetSecurityDescriptorSddlForm("O:BAG:BAD:P(A;;FA;;;SY)(A;;FA;;;BA)(A;;FRSD;;;$owner)")
	$b = [Text.Encoding]::UTF8.GetBytes(($r | ConvertTo-Json -Compress -Depth 4))
	$w = [IO.File]::Create((Join-Path $res "$($in.nonce).json"), 4096, 'None', $a); $w.Write($b, 0, $b.Length); $w.Close()
}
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
	"$ErrorActionPreference = 'Stop'",
	"$ProgressPreference = 'SilentlyContinue'",
	"$sys = [Environment]::SystemDirectory",
	"$env:PSModulePath = Join-Path $sys 'WindowsPowerShell\\v1.0\\Modules'",
	`$in = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${REQUEST}')) | ConvertFrom-Json`,
	'$bytes = [IO.File]::ReadAllBytes("$($in.script)")',
	"$sha = [Security.Cryptography.SHA256]::Create()",
	`if (-join ($sha.ComputeHash($bytes) | ForEach-Object { $_.ToString('x2') }) -cne '${HASH}') { exit 4 }`,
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
