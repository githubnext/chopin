import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { windowsPowerShell } from "./windows-elevate";
import { windowsCommand } from "./windows-setup";

/**
 * `chopin windows setup --for <user>` end to end, as a pool machine's provisioning runs it: an
 * administrator's chopin, which Windows asks nothing, sets the session helper up for a local user of
 * chopin's own. GitHub's Windows runners run as an administrator. It installs the helper for real,
 * so it runs only where CI gives it the programs (`CHOPIN_TEST_WINDOWS_PROGRAMS`), and it makes the
 * local user it needs and removes it after.
 */
const PROGRAMS = process.env.CHOPIN_TEST_WINDOWS_PROGRAMS;
const run = process.platform === "win32" && !!PROGRAMS;
const USER = `chopin-for-${randomBytes(3).toString("hex")}`;

function powershell(script: string) {
	return execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
		encoding: "utf8",
	}).trim();
}

/** Whom the installed helper serves, as its install recorded it. */
function helperOwner() {
	return powershell(
		"(Get-ItemProperty -LiteralPath 'HKLM:\\SOFTWARE\\Chopin\\SessionHelper').Owner",
	);
}

beforeAll(() => {
	if (run) powershell(`New-LocalUser -Name '${USER}' -NoPassword | Out-Null`);
});
afterAll(() => {
	if (!run) return;
	powershell(`Remove-LocalUser -Name '${USER}'`);
	// chopin has no uninstall, as a pool machine's VM goes with its helper: the runner's goes here.
	powershell(
		[
			"$s = Get-Service -Name ChopinSessionHelper -ErrorAction SilentlyContinue",
			"if ($s) { Stop-Service -InputObject $s -Force; $s.WaitForStatus('Stopped', '00:00:30'); sc.exe delete ChopinSessionHelper | Out-Null }",
			"Remove-Item -LiteralPath 'HKLM:\\SOFTWARE\\Chopin\\SessionHelper' -Recurse -Force -ErrorAction SilentlyContinue",
			// Its process may still hold its program for a moment after the service stopped.
			"$dir = 'C:\\Program Files\\Chopin'",
			"foreach ($try in 1..20) { if (-not (Test-Path -LiteralPath $dir)) { break }; try { Remove-Item -LiteralPath $dir -Recurse -Force -ErrorAction Stop } catch { if ($try -eq 20) { throw }; Start-Sleep -Milliseconds 500 } }",
		].join("; "),
	);
	expect(spawnSync("sc.exe", ["query", "ChopinSessionHelper"]).status).not.toBe(0);
});

test.skipIf(!run)(
	"an administrator sets the session helper up for a local user of chopin's own, with no prompt",
	async () => {
		process.exitCode = 0;
		await windowsCommand(["setup", "--for", USER, "--dev-programs", PROGRAMS!]);
		expect(process.exitCode).toBe(0);
		expect(helperOwner()).toBe(powershell(`(Get-LocalUser -Name '${USER}').SID.Value`));
		expect(spawnSync("sc.exe", ["query", "ChopinSessionHelper"], { encoding: "utf8" }).stdout)
			.toContain("RUNNING");
		// Again, as a provisioning run again would: nothing changes.
		await windowsCommand(["setup", "--for", `.\\${USER}`, "--dev-programs", PROGRAMS!]);
		expect(process.exitCode).toBe(0);
		expect(helperOwner()).toBe(powershell(`(Get-LocalUser -Name '${USER}').SID.Value`));
	},
	600_000,
);

test.skipIf(!run)(
	"--for refuses an administrator, an account this computer doesn't have, and another computer's",
	async () => {
		let before = helperOwner();
		powershell(`Add-LocalGroupMember -SID 'S-1-5-32-544' -Member '${USER}'`);
		try {
			await expect(windowsCommand(["setup", "--for", USER, "--dev-programs", PROGRAMS!])).rejects
				.toThrow(`${USER} is an administrator of this computer.`);
		} finally {
			powershell(`Remove-LocalGroupMember -SID 'S-1-5-32-544' -Member '${USER}'`);
		}
		await expect(windowsCommand(["setup", "--for", `${USER}x`, "--dev-programs", PROGRAMS!]))
			.rejects.toThrow(`This computer has no local account named ${USER}x.`);
		await expect(
			windowsCommand(["setup", "--for", `NOT-THIS-PC\\${USER}`, "--dev-programs", PROGRAMS!]),
		).rejects.toThrow("isn't a local account of this computer");
		// Nothing was asked of Windows.
		expect(helperOwner()).toBe(before);
	},
	600_000,
);
