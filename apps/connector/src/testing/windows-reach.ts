import { execFile } from "node:child_process";
import { join } from "node:path";
import { windowsPowerShell } from "../windows-elevate";

/** What one account is asked to do with a path: read a file, list a folder, or write a file. */
export type Reach = { kind: "read" | "list" | "write"; path: string };

/** Whether it could, and if not, the kind of error Windows gave. */
export type Reached = Reach & { ok: boolean; error?: string };

/**
 * Signs in as the local account `user` with `password` (its interactive sign-in, else its network
 * one) and tries each of `checks` as that account, impersonating it in a PowerShell of its own:
 * what an isolation session's agent account may read, list and write of what chopin keeps. The
 * password reaches PowerShell in its environment alone, never on a command line, and is never
 * printed. For tests on a Windows machine an administrator made `user` on.
 */
export function reachAs(user: string, password: string, checks: Reach[]): Promise<Reached[]> {
	return new Promise((resolve, reject) => {
		execFile(
			windowsPowerShell(),
			["-NoProfile", "-NonInteractive", "-Command", REACH_AS],
			{
				windowsHide: true,
				timeout: 120_000,
				env: {
					...process.env,
					...windowsModules(),
					CHOPIN_REACH_USER: user,
					CHOPIN_REACH_PASSWORD: password,
					CHOPIN_REACH_CHECKS: JSON.stringify(checks),
				},
			},
			(error, stdout, stderr) => {
				if (error) return reject(new Error(String(stderr).trim() || error.message));
				try {
					resolve(JSON.parse(String(stdout)) as Reached[]);
				} catch {
					reject(new Error(`PowerShell said nothing readable: ${String(stdout).slice(0, 300)}`));
				}
			},
		);
	});
}

/**
 * Windows PowerShell's own module path, for a Windows PowerShell started from PowerShell 7 (as CI's
 * steps run), whose modules it would find first and can't load.
 */
export function windowsModules() {
	let system = join(process.env.SystemRoot || "C:\\Windows", "System32");
	return { PSModulePath: join(system, "WindowsPowerShell", "v1.0", "Modules") };
}

const REACH_AS = String.raw`$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class ChopinLogon {
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
	public static extern bool LogonUser(string user, string domain, string password, int type, int provider, out IntPtr token);
}
'@
$token = [IntPtr]::Zero
# LOGON32_LOGON_INTERACTIVE, else LOGON32_LOGON_NETWORK: either gives a token for local files.
$signed = [ChopinLogon]::LogonUser($env:CHOPIN_REACH_USER, '.', $env:CHOPIN_REACH_PASSWORD, 2, 0, [ref]$token)
if (-not $signed) { $signed = [ChopinLogon]::LogonUser($env:CHOPIN_REACH_USER, '.', $env:CHOPIN_REACH_PASSWORD, 3, 0, [ref]$token) }
if (-not $signed) { throw "Windows didn't sign $env:CHOPIN_REACH_USER in ($([Runtime.InteropServices.Marshal]::GetLastWin32Error()))." }
$env:CHOPIN_REACH_PASSWORD = $null
$handle = [Microsoft.Win32.SafeHandles.SafeAccessTokenHandle]::new($token)
# Windows PowerShell's ConvertFrom-Json gives an array as one object, which foreach takes apart.
$checks = ConvertFrom-Json $env:CHOPIN_REACH_CHECKS
$results = [Security.Principal.WindowsIdentity]::RunImpersonated($handle, [Func[object]]{
	$out = @()
	foreach ($check in $checks) {
		try {
			switch ($check.kind) {
				'read' { [void][IO.File]::ReadAllBytes($check.path) }
				'list' { [void][IO.Directory]::GetFileSystemEntries($check.path) }
				'write' { [IO.File]::WriteAllText($check.path, 'x') }
			}
			$out += @{ kind = $check.kind; path = $check.path; ok = $true }
		} catch {
			$e = $_.Exception
			while ($e.InnerException) { $e = $e.InnerException }
			$out += @{ kind = $check.kind; path = $check.path; ok = $false; error = $e.GetType().Name }
		}
	}
	,$out
})
$handle.Dispose()
ConvertTo-Json -Compress -Depth 3 -InputObject @($results)
`;
