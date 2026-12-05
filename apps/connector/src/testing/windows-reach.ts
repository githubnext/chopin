import { execFile } from "node:child_process";
import { join } from "node:path";
import { windowsPowerShell } from "../windows-elevate";

/**
 * What one account is asked to do with a path: read a file, list a folder, write a file, or start a
 * program in a folder, as a launch's session starts its program in the folder it runs in.
 */
export type Reach = { kind: "read" | "list" | "write" | "start"; path: string };

/** Whether it could, and if not, the kind of error Windows gave. */
export type Reached = Reach & { ok: boolean; error?: string };

/**
 * Signs in as the local account `user` with `password` (its interactive sign-in, else its network
 * one) and tries each of `checks` as that account, impersonating it in a PowerShell of its own:
 * what an isolation session's agent account may read, list and write of what chopin keeps, and in
 * which folders a program of its starts (`cmd.exe`, ending at once, started with its token). The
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
	[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
	struct StartupInfo {
		public int cb; public string reserved; public string desktop; public string title;
		public int x, y, xSize, ySize, xCountChars, yCountChars, fillAttribute, flags;
		public short showWindow, reserved2; public IntPtr reserved3, input, output, error;
	}
	[StructLayout(LayoutKind.Sequential)]
	struct ProcessInformation { public IntPtr process, thread; public int processId, threadId; }
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
	static extern bool CreateProcessWithTokenW(IntPtr token, int logonFlags, string application, string commandLine, int flags, IntPtr environment, string folder, ref StartupInfo startup, out ProcessInformation process);
	[DllImport("kernel32.dll")]
	static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
	[DllImport("kernel32.dll")]
	static extern bool GetExitCodeProcess(IntPtr process, out uint code);
	[DllImport("kernel32.dll")]
	static extern bool CloseHandle(IntPtr handle);
	// cmd.exe, which ends at once, started with the account's token in folder: "" once it ran and
	// ended well, else why not. Windows opens the folder as the account, as the program starts.
	public static string StartIn(IntPtr token, string folder) {
		var startup = new StartupInfo();
		startup.cb = Marshal.SizeOf(typeof(StartupInfo));
		ProcessInformation process;
		string cmd = Environment.SystemDirectory + "\\cmd.exe";
		// CREATE_NO_WINDOW
		if (!CreateProcessWithTokenW(token, 0, cmd, "cmd.exe /c exit 0", 0x08000000, IntPtr.Zero, folder, ref startup, out process)) {
			return "Win32 " + Marshal.GetLastWin32Error();
		}
		WaitForSingleObject(process.process, 30000);
		uint code;
		GetExitCodeProcess(process.process, out code);
		CloseHandle(process.process);
		CloseHandle(process.thread);
		return code == 0 ? "" : "exit 0x" + code.ToString("x8");
	}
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
		# A start goes after, as the caller: a start with a token takes the caller's own rights.
		if ($check.kind -eq 'start') { $out += $null; continue }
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
$index = 0
foreach ($check in $checks) {
	if ($check.kind -eq 'start') {
		$why = [ChopinLogon]::StartIn($token, $check.path)
		$results[$index] = if ($why) { @{ kind = 'start'; path = $check.path; ok = $false; error = $why } } else { @{ kind = 'start'; path = $check.path; ok = $true } }
	}
	$index++
}
$handle.Dispose()
ConvertTo-Json -Compress -Depth 3 -InputObject @($results)
`;
