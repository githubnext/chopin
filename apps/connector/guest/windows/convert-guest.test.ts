import { describe, expect, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join } from "node:path";

let script = join(import.meta.dir, "convert-guest.sh");

/** Evaluates `convert-guest.sh`'s `checks=(...)` array in Bash and returns each `<expr> ~~ <reason>` entry. */
async function extractChecks(): Promise<string[]> {
	let text = await readFile(script, "utf8");
	let start = text.indexOf("\nchecks=(\n");
	expect(start).toBeGreaterThanOrEqual(0);
	let end = text.indexOf("\n)\n", start);
	expect(end).toBeGreaterThan(start);
	let block = text.slice(start + 1, end + 2);
	let proc = Bun.spawn(
		[
			"bash",
			"-euo",
			"pipefail",
			"-c",
			'vsock_lock="vsock_lock_stub"\neval "$1"\nprintf "%s\\0" "${checks[@]}"',
			"_",
			block,
		],
		{ stdout: "pipe", stderr: "pipe" },
	);
	let [stdout, stderr, code] = await Promise.all([
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
		proc.exited,
	]);
	expect(stderr).toBe("");
	expect(code).toBe(0);
	return stdout.split("\0").slice(0, -1);
}

describe.skipIf(process.platform === "win32")("convert-guest.sh", () => {
	test("passes bash syntax check", async () => {
		let proc = Bun.spawn(["bash", "-n", script], { stdout: "pipe", stderr: "pipe" });
		let [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
		expect(stderr).toBe("");
		expect(code).toBe(0);
	}, 15_000);

	// A cold PowerShell start on a shared parallel runner can exceed Bun's five-second default.
	test(
		"accepts both D:P and D:PAI on C:\\ProgramData\\agent-desktop and rejects unprotected DACLs, wrong owners, broader Users rights, and extra ACEs",
		async () => {
			let checks = await extractChecks();
			let entry = checks.find(item => item.includes("GetSecurityDescriptorSddlForm"));
			expect(entry).toBeDefined();
			let [expr] = entry!.split(" ~~ ");
			expect(expr).toBeDefined();

			// Must use case-sensitive -cmatch against a single-quoted regex (so PowerShell never interpolates `$`).
			let matched =
				/^\(Get-Acl C:\\ProgramData\\agent-desktop -ErrorAction Stop\)\.GetSecurityDescriptorSddlForm\("Owner, Access"\) -cmatch '([^']+)'$/
					.exec(
						expr!,
					);
			expect(matched).not.toBeNull();
			let pattern = matched![1]!;
			expect(pattern).toBe(
				String.raw`^O:BAD:P(AI)?\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)\(A;;0x1200a9;;;BU\)$`,
			);

			// Encoded PowerShell command sent via qga.py stays well under qga.py's 2 KiB limit.
			let fullPs =
				`$ProgressPreference = 'SilentlyContinue'\nif (${expr}) { exit 0 } else { exit 1 }`;
			let encodedBytes = Buffer.from(fullPs, "utf16le").toString("base64").length;
			expect(encodedBytes).toBeLessThan(1500);

			let regex = new RegExp(pattern);
			let valid = [
				"O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
				"O:BAD:PAI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
			];
			let invalid = [
				"O:BAD:AI(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
				"O:BAD:(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
				"O:BAD:PAR(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
				"O:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)",
				"O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1301bf;;;BU)",
				"O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;0x1200a9;;;BU)",
				"O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;;0x1200a9;;;BU)(A;OICI;FA;;;S-1-5-21-1-2-3-1001)",
				"O:BAD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)",
				"o:bad:p(a;oici;fa;;;sy)(a;oici;fa;;;ba)(a;;0x1200a9;;;bu)",
				"",
			];
			for (let sddl of valid) {
				expect(regex.test(sddl), `expected valid SDDL to match: ${sddl}`).toBe(true);
			}
			for (let sddl of invalid) {
				expect(regex.test(sddl), `expected invalid SDDL to fail: ${sddl}`).toBe(false);
			}

			let pwsh = Bun.which("pwsh");
			if (pwsh) {
				let cases = [
					...valid.map(s => [s, "PASS"] as const),
					...invalid.map(s => [s, "FAIL"] as const),
				];
				let psProgram = [
					"$ErrorActionPreference = 'Stop'",
					"class FakeAcl {",
					"  [string]$V",
					"  FakeAcl([string]$v) { $this.V = $v }",
					"  [string] GetSecurityDescriptorSddlForm([string]$s) { return $this.V }",
					"}",
					"function Get-Acl { param($Path, $ErrorAction) return [FakeAcl]::new($global:TestSddl) }",
					...cases.map(
						([sddl]) => `$global:TestSddl = '${sddl}'; if (${expr}) { 'PASS' } else { 'FAIL' }`,
					),
				].join("\n");
				let proc = Bun.spawn([
					pwsh,
					"-NoLogo",
					"-NoProfile",
					"-NonInteractive",
					"-Command",
					psProgram,
				], {
					env: {
						...process.env,
						POWERSHELL_TELEMETRY_OPTOUT: "1",
						POWERSHELL_UPDATECHECK: "Off",
					},
					stdout: "pipe",
					stderr: "pipe",
				});
				let [stdout, stderr, code] = await Promise.all([
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
					proc.exited,
				]);
				expect(stderr).toBe("");
				expect(code).toBe(0);
				expect(stdout.trim().split(/\r?\n/)).toEqual(cases.map(([, want]) => want));
			}
		},
		30_000,
	);
});
