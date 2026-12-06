import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsPowerShell } from "./windows-elevate";
import { sessionHelper } from "./windows-helper";
import {
	BOOTSTRAP,
	elevatedParameters,
	type ElevatedRequest,
	type ElevatedResult,
	SETUP_SCRIPT,
	SETUP_STEPS,
} from "./windows-setup-elevated";

/**
 * The elevated half of `chopin windows setup`, end to end, as an administrator: GitHub's Windows
 * runners run as one, so Windows asks nothing. It installs the session helper for real, so it runs
 * only where CI gives it the programs (`CHOPIN_TEST_WINDOWS_PROGRAMS`, apps/session-helper's
 * release build).
 */
const PROGRAMS = process.env.CHOPIN_TEST_WINDOWS_PROGRAMS;
const run = process.platform === "win32" && !!PROGRAMS;
const NAMES = ["chopin-session-helper.exe", "chopin-checkout-projection.exe"];
const DIR = "C:\\Program Files\\Chopin";

let work = run ? mkdtempSync(join(tmpdir(), "chopin-setup-test-")) : "";
afterAll(() => {
	if (work) rmSync(work, { recursive: true, force: true });
});

/**
 * What Windows' own PowerShell says to `script`, with its own modules: a PSModulePath a newer
 * PowerShell left, as a CI step's shell does, keeps it from loading Microsoft.PowerShell.Security.
 */
function powershell(script: string) {
	let env = Object.fromEntries(
		Object.entries(process.env).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
	);
	return execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
		encoding: "utf8",
		env,
	}).trim();
}

/**
 * Whether this Windows has the Host Networking Service, as CI's runners do. Where it has none, setup
 * turns its feature on and leaves the network check until Windows restarts, so the test of a failing
 * network check can't run before then.
 */
const hns = run
	&& powershell("[bool](Get-Service -Name hns -ErrorAction SilentlyContinue)") === "True";
/**
 * Whether the session helper was installed before these tests ran, as an earlier run of them leaves
 * it. The first test sees setup install it, so it needs a Windows without one, as CI's runners are.
 */
const installed = run
	&& powershell("[bool](Get-Service -Name ChopinSessionHelper -ErrorAction SilentlyContinue)")
		=== "True";
/**
 * On CI nothing is skipped: a runner without the service, or with a helper already, fails these
 * tests, so a change of runner image can't quietly drop them.
 */
const ci = !!process.env.GITHUB_ACTIONS;
if (run && !hns && !ci) {
	console.warn(
		"Skipped: setup stopping where the network check fails. This Windows has no Host Networking Service yet: run these tests (or `chopin windows setup`) once, restart Windows, and run them again.",
	);
}
if (run && installed && !ci) {
	console.warn(
		"Skipped: setup installing the session helper. It is installed here already, from an earlier run: run these tests on a Windows without it.",
	);
}

const me = run ? powershell("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value") : "";
/** How SDDL writes `me`: the built-in Administrator, as GitHub's runner runs, by its alias. */
const meSddl = me.endsWith("-500") ? "LA" : me;

function programs(from = PROGRAMS!) {
	return NAMES.map(name => ({
		name,
		sha256: createHash("sha256").update(readFileSync(join(from, name))).digest("hex"),
	}));
}

type Asked = Partial<ElevatedRequest> & Pick<ElevatedRequest, "action">;
type NtlmState = { blockNtlm: boolean; exceptions: string[] };

/** The request `chopin windows …` would make, with the setup script written where it says. */
function request(asked: Asked): ElevatedRequest {
	let nonce = randomBytes(16).toString("hex");
	let script = join(work, `setup-${nonce}.ps1`);
	writeFileSync(script, SETUP_SCRIPT, "utf8");
	return {
		nonce,
		steps: [...SETUP_STEPS],
		system32: powershell("[Environment]::SystemDirectory"),
		owner: me,
		script,
		...asked,
	};
}

/** What the elevated half said it did. Only the person who asked reads it, and deletes it once read. */
function answer(full: ElevatedRequest, code: number | null) {
	let file = join(DIR, "setup", `${full.nonce}.json`);
	let result = JSON.parse(readFileSync(file, "utf8")) as ElevatedResult;
	rmSync(file);
	return { code, result, said: result.said.map(said => said.c) };
}

/** Turns a privilege of this PowerShell's token on or off; the programs it starts get the same. */
const TOKEN = String.raw`Add-Type @'
using System; using System.Runtime.InteropServices;
public static class Token {
	[DllImport("advapi32.dll")] static extern bool OpenProcessToken(IntPtr h, uint a, out IntPtr t);
	[DllImport("advapi32.dll", CharSet = CharSet.Unicode)] static extern bool LookupPrivilegeValue(string s, string n, out long l);
	[StructLayout(LayoutKind.Sequential, Pack = 4)] struct Privileges { public uint Count; public long Luid; public uint Attributes; }
	[DllImport("advapi32.dll")] static extern bool AdjustTokenPrivileges(IntPtr t, bool d, ref Privileges n, uint l, IntPtr p, IntPtr r);
	[DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
	public static void Set(string name, bool on) { IntPtr t; OpenProcessToken(GetCurrentProcess(), 0x28, out t); Privileges p = new Privileges(); p.Count = 1; LookupPrivilegeValue(null, name, out p.Luid); p.Attributes = on ? 2u : 0u; AdjustTokenPrivileges(t, false, ref p, 0, IntPtr.Zero, IntPtr.Zero); }
}
'@
`;

/**
 * UAC's elevated token holds the backup, restore, take-ownership and security privileges but has them
 * off; a runner's may have them on. This runs PowerShell with them off, as Windows would.
 */
const UNPRIVILEGED = TOKEN
	+ String
		.raw`foreach ($n in 'SeBackupPrivilege', 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege', 'SeSecurityPrivilege') { [Token]::Set($n, $false) }
& "$([Environment]::SystemDirectory)\WindowsPowerShell\v1.0\powershell.exe" @args
exit $LASTEXITCODE
`;

/** Runs the elevated half as `chopin windows …` would have Windows run it, and reads its result. */
function elevated(
	asked: Asked,
	options: { env?: Record<string, string>; unprivileged?: boolean } = {},
) {
	let full = request(asked);
	let parameters = elevatedParameters(full).split(" ");
	if (options.unprivileged) {
		let wrapper = join(work, "unprivileged.ps1");
		writeFileSync(wrapper, UNPRIVILEGED, "utf8");
		parameters = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", wrapper, ...parameters];
	}
	let ran = spawnSync(windowsPowerShell(), parameters, {
		encoding: "utf8",
		timeout: 600_000,
		...options.env ? { env: options.env } : {},
	});
	return answer(full, ran.status);
}

/** The same, without waiting for it: for runs that overlap. */
async function started(asked: Asked) {
	let full = request(asked);
	let child = Bun.spawn([windowsPowerShell(), ...elevatedParameters(full).split(" ")], {
		stdout: "ignore",
		stderr: "ignore",
	});
	return answer(full, await child.exited);
}

function access(path: string) {
	return execFileSync("icacls.exe", [path], { encoding: "utf8" });
}

const setting = (): NtlmState =>
	JSON.parse(powershell(
		"$c = Get-SmbClientConfiguration; @{ blockNtlm = [bool]$c.BlockNTLM; exceptions = @(@($c.BlockNTLMServerExceptionList) | ForEach-Object { \"$_\" -split ',' } | Where-Object { $_ }) } | ConvertTo-Json -Compress",
	));

/** What PowerShell's own parser finds in a script: its errors, its functions, and every command. */
type Parsed = {
	errors: string[];
	functions: string[];
	commands: Array<{ name: string | null; at: number }>;
};

test.skipIf(process.platform !== "win32")(
	"the elevated scripts name every command with its module, or one of their own functions, so no name is looked up",
	() => {
		let folder = mkdtempSync(join(tmpdir(), "chopin-setup-parse-"));
		try {
			let files = { bootstrap: join(folder, "bootstrap.ps1"), setup: join(folder, "setup.ps1") };
			writeFileSync(files.bootstrap, BOOTSTRAP, "utf8");
			writeFileSync(files.setup, SETUP_SCRIPT, "utf8");
			let parse = join(folder, "parse.ps1");
			writeFileSync(
				parse,
				String.raw`$found = foreach ($f in $args) {
	$tokens = $null; $errors = $null
	$ast = [System.Management.Automation.Language.Parser]::ParseInput([IO.File]::ReadAllText($f), [ref]$tokens, [ref]$errors)
	@{
		errors = @($errors | ForEach-Object { $_.Message })
		functions = @($ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $true) | ForEach-Object { $_.Name })
		commands = @($ast.FindAll({ param($a) $a -is [System.Management.Automation.Language.CommandAst] }, $true) | ForEach-Object { @{ name = $_.GetCommandName(); at = $_.Extent.StartOffset } })
	}
}
ConvertTo-Json -Compress -Depth 5 -InputObject @{ scripts = @($found); aliases = @(Get-Alias | ForEach-Object { $_.Name }) }
`,
				"utf8",
			);
			let out = execFileSync(
				windowsPowerShell(),
				["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", parse, files.bootstrap, files.setup],
				{ encoding: "utf8" },
			);
			let { scripts, aliases } = JSON.parse(out) as { scripts: Parsed[]; aliases: string[] };
			let [bootstrap, setup] = scripts as [Parsed, Parsed];
			let qualified =
				/^(Microsoft\.PowerShell\.(Core|Utility|Management|Security)|CimCmdlets|Dism|SmbShare)\\[A-Z][A-Za-z]+-[A-Z][A-Za-z]+$/;
			let builtIn = new Set(aliases.map(alias => alias.toLowerCase()));
			for (let script of [bootstrap, setup]) {
				expect(script.errors).toEqual([]);
				// An alias would win over a function of the same name.
				for (let name of script.functions) expect(builtIn.has(name.toLowerCase())).toBe(false);
				for (let { name } of script.commands) {
					// A name that isn't there is a script block run as itself, never looked up.
					if (name === null || script.functions.includes(name)) continue;
					expect(name).toMatch(qualified);
				}
			}
			// The bootstrap defines nothing; before its first command, nothing of the person's is looked in.
			expect(bootstrap.functions).toEqual([]);
			let first = Math.min(...bootstrap.commands.map(command => command.at));
			for (
				let set of [
					"$PSModuleAutoLoadingPreference = 'None'",
					"$env:PATH = $sys",
					"$env:PATHEXT = '.EXE'",
					"$env:PSModulePath = [IO.Path]::Combine($sys,",
					"$env:PSModuleAnalysisCachePath = 'nul'",
					"$env:TEMP = $env:TMP = ",
				]
			) {
				let at = BOOTSTRAP.indexOf(set);
				expect(at).toBeGreaterThanOrEqual(0);
				expect(at).toBeLessThan(first);
			}
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	},
	120_000,
);

test.skipIf(!run || (installed && !ci))(
	"setup installs the helper from bytes it checked in Program Files, and it serves its owner",
	async () => {
		let { code, result, said } = elevated({
			action: "setup",
			from: PROGRAMS!,
			programs: programs(),
		});
		expect(result.failed).toBeNull();
		expect(code).toBe(0);
		// Where Windows has the Host Networking Service already, setup turns nothing on for it and checks
		// that a launch gets a network of its own. Where it has none, setup turns its feature on and
		// leaves that check until Windows restarts. Either way it refuses NTLM sign-ins to file shares,
		// where this Windows can.
		let expected = [
			"helper-installed",
			...hns ? ["network"] : ["hns", "network-restart"],
		];
		expect(said.slice(0, expected.length)).toEqual(expected);
		// The Projected File System turned on, or said to be on already, as an earlier step may have left it.
		expect(["projfs", "projfs-on"]).toContain(said[expected.length]!);
		expect(["ntlm-blocked", "ntlm-was-blocked", "ntlm-unsupported"]).toContain(
			said[expected.length + 1]!,
		);
		expect(said).toHaveLength(expected.length + 2);
		if (!hns) {
			expect(result.said.find(item => item.c === "hns")).toEqual({ c: "hns", restart: true });
		}
		expect(await sessionHelper().status()).toBeString();
		let acl = access(DIR);
		expect(acl).not.toMatch(/BUILTIN\\Users:\(OI\)\(CI\)\((F|M)\)/);
		expect(acl).toContain("NT AUTHORITY\\SYSTEM:(OI)(CI)(F)");
		for (let name of NAMES) expect(existsSync(join(DIR, name))).toBe(true);
		// agent-desktop's lock folder: the Administrators', which every account may read and none else
		// add to; and in it the folder of the person chopin runs as, theirs.
		let locks = "C:\\ProgramData\\agent-desktop";
		expect(powershell(`(Get-Acl -LiteralPath '${locks}').Sddl`)).toMatch(
			/^O:BAG:[^:]+D:P(AI)?\(A;OICI;FA;;;SY\)\(A;OICI;FA;;;BA\)\(A;;0x1200a9;;;BU\)$/,
		);
		expect(powershell(`(Get-Acl -LiteralPath '${join(locks, me)}').Sddl`)).toMatch(
			new RegExp(
				`^O:${meSddl}G:[^:]+D:PAI\\(A;OICI;FA;;;SY\\)\\(A;OICI;FA;;;BA\\)\\(A;OICI;FA;;;${meSddl}\\)$`,
			),
		);
		// The lock that keeps runs apart is no one else's to open, so no one else can hold it.
		let lock = access(join(DIR, "setup.lock"));
		expect(lock).toContain("NT AUTHORITY\\SYSTEM:(F)");
		expect(lock).toContain("BUILTIN\\Administrators:(F)");
		expect(lock).not.toMatch(/Users|Everyone|Authenticated|\(I\)/);
	},
	600_000,
);

test.skipIf(!run)(
	"setup checks agent-desktop's lock folders and changes the access of nothing already there: it keeps what is as it makes it, and refuses the rest, naming the fix",
	() => {
		let locks = "C:\\ProgramData\\agent-desktop";
		let mine = join(locks, me);
		let link = join(locks, "S-1-5-21-1-2-3-9999");
		let target = mkdtempSync(join(tmpdir(), "chopin-locks-target-"));
		let setup = () => elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).result;
		try {
			expect(setup().failed).toBeNull();
			// As agent-desktop keeps it, with a lock in it, and a link someone left in the parent: kept, run after run,
			// and setup changes no access, so what the link leads to is untouched.
			writeFileSync(join(mine, "interaction.lock"), "");
			let before = access(target);
			execFileSync("cmd.exe", ["/c", "mklink", "/J", link, target]);
			expect(setup().failed).toBeNull();
			expect(setup().failed).toBeNull();
			expect(existsSync(join(mine, "interaction.lock"))).toBe(true);
			expect(access(target)).toBe(before);
			// A parent every account may add to: refused, saying how to fix it, and left as it is.
			execFileSync("icacls.exe", [locks, "/grant", "*S-1-5-32-545:(AD)", "/q"]);
			let open = setup();
			expect(open.failed).toBe("locks");
			expect(open.error).toContain("isn't the Administrators' alone");
			expect(access(locks)).toMatch(/BUILTIN\\Users:\([^)]*AD[^)]*\)/);
			execFileSync("icacls.exe", [locks, "/remove:g", "*S-1-5-32-545", "/q"]);
			execFileSync("icacls.exe", [locks, "/grant", "*S-1-5-32-545:(RX)", "/q"]);
			expect(setup().failed).toBeNull();
			// The person's folder with access agent-desktop refuses: refused, and left as it is.
			execFileSync("icacls.exe", [mine, "/grant", "*S-1-5-32-545:(OI)(CI)F", "/q"]);
			let refused = setup();
			expect(refused.failed).toBe("locks");
			expect(refused.error).toContain("its access isn't theirs alone");
			expect(access(mine)).toContain("BUILTIN\\Users:(OI)(CI)(F)");
			execFileSync("icacls.exe", [mine, "/remove:g", "*S-1-5-32-545", "/q"]);
			// Their full access only for what is in it (inherit-only), or none at all: refused too.
			execFileSync("icacls.exe", [mine, "/remove:g", `*${me}`, "/q"]);
			execFileSync("icacls.exe", [mine, "/grant", `*${me}:(OI)(CI)(IO)F`, "/q"]);
			expect(setup().failed).toBe("locks");
			execFileSync("icacls.exe", [mine, "/remove:g", `*${me}`, "/q"]);
			expect(setup().failed).toBe("locks");
			// Someone else's: refused too.
			execFileSync("icacls.exe", [mine, "/setowner", "*S-1-5-18", "/q"]);
			expect(setup().failed).toBe("locks");
			expect(powershell(`(Get-Acl -LiteralPath '${mine}').Owner`)).toBe("NT AUTHORITY\\SYSTEM");
			// Once an administrator removes it, setup makes it again, the person's alone.
			execFileSync("cmd.exe", ["/c", "rmdir", "/s", "/q", mine]);
			expect(setup().failed).toBeNull();
			expect(powershell(`(Get-Acl -LiteralPath '${mine}').Sddl`)).toMatch(
				new RegExp(
					`^O:${meSddl}G:[^:]+D:PAI\\(A;OICI;FA;;;SY\\)\\(A;OICI;FA;;;BA\\)\\(A;OICI;FA;;;${meSddl}\\)$`,
				),
			);
		} finally {
			// Whatever failed, the rest of the suite starts from the folders as setup makes them.
			spawnSync("cmd.exe", ["/c", "rmdir", link]);
			rmSync(target, { recursive: true, force: true });
			spawnSync("cmd.exe", ["/c", "rmdir", "/s", "/q", locks]);
			expect(setup().failed).toBeNull();
		}
	},
	600_000,
);

test.skipIf(!run)(
	"runs at the same time take turns, and a run that died leaves the lock to the next",
	async () => {
		let both = await Promise.all(
			[0, 1].map(() => started({ action: "setup", from: PROGRAMS!, programs: programs() })),
		);
		for (let one of both) {
			expect({ failed: one.result.failed, error: one.result.error }).toEqual({
				failed: null,
				error: null,
			});
			expect(one.code).toBe(0);
		}
		// A run that holds the lock and then dies, as a crash or a kill would end it.
		let holder = Bun.spawn([
			windowsPowerShell(),
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`$s = [IO.File]::Open('${
				join(DIR, "setup.lock")
			}', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; Start-Sleep 600`,
		], { stdout: "pipe", stderr: "ignore" });
		let reader = holder.stdout.getReader();
		expect(new TextDecoder().decode((await reader.read()).value)).toContain("held");
		let waiting = started({ action: "setup", from: PROGRAMS!, programs: programs() });
		let first = await Promise.race([
			waiting.then(() => "finished"),
			Bun.sleep(15_000).then(() => "waiting"),
		]);
		expect(first).toBe("waiting");
		holder.kill();
		await holder.exited;
		let { code, result } = await waiting;
		expect(result.failed).toBeNull();
		expect(code).toBe(0);
	},
	600_000,
);

/**
 * Setup script lines that open `$p` twice, remove it through the first handle as `removeFirst` says,
 * and then say what removing it through the second does: "gone", or why it failed.
 */
function removedTwice(removeFirst: string) {
	return [
		"$first = Handle $p 0x1F00A1; $second = Handle $p 0x1F00A1",
		removeFirst,
		"try { Privileged { Drop $second $p }; 'removed' } catch [IO.IOException] { 'gone' } catch { \"failed: $($_.Exception.Message)\" }",
	].join("\n");
}

test.skipIf(!run)(
	"a file another run removed while this one had it open is gone, which a run waiting its turn waits out; outside chopin's folder it is still refused",
	() => {
		// Two runs that start together both open an earlier run's setup.lock, and one removes it first:
		// the other's removal is of a file Windows already took out of its folder, so it isn't a failure.
		let folder = realpathSync.native(mkdtempSync(join(tmpdir(), "chopin-setup-gone-")));
		try {
			let dir = join(folder, "Chopin");
			mkdirSync(dir);
			let lock = join(dir, "setup.lock");
			let outside = join(folder, "outside.lock");
			writeFileSync(lock, "");
			writeFileSync(outside, "");
			// The setup script's own functions, before it does anything.
			let functions = SETUP_SCRIPT.slice(0, SETUP_SCRIPT.indexOf("\ntry {\n"));
			expect(functions).toContain("function Drop(");
			let script = join(folder, "gone.ps1");
			writeFileSync(
				script,
				[
					`$in = @{ nonce = '${"0".repeat(32)}' }; $sys = [Environment]::SystemDirectory`,
					functions,
					"Microsoft.PowerShell.Core\\Import-Module -Name ([IO.Path]::Combine($modules, 'Microsoft.PowerShell.Management', 'Microsoft.PowerShell.Management.psd1'))",
					`$dir = '${dir}'; $p = '${lock}'`,
					removedTwice("Privileged { Drop $first $p }"),
					// Outside the folder, nothing is chopin's to remove, whoever removed it first.
					`$p = '${outside}'`,
					removedTwice(
						"[void]$win32::SetFileInformationByHandle($first, 21, [byte[]](0x13, 0, 0, 0), 4); $first.Dispose()",
					),
				].join("\n"),
				"utf8",
			);
			let said = execFileSync(
				windowsPowerShell(),
				["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script],
				{ encoding: "utf8" },
			).trim().split(/\r?\n/);
			expect(said).toEqual(["gone", `failed: ${outside} isn't chopin's to remove.`]);
			expect(existsSync(lock)).toBe(false);
		} finally {
			rmSync(folder, { recursive: true, force: true });
		}
	},
	120_000,
);

test.skipIf(!run)(
	"a file a program of an earlier run still holds in its temporary folder stops no run, and goes once let go",
	async () => {
		let held = join(DIR, "temp", "0".repeat(32));
		mkdirSync(held, { recursive: true });
		writeFileSync(join(held, "scratch.txt"), "x");
		let holder = Bun.spawn([
			windowsPowerShell(),
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`$s = [IO.File]::Open('${
				join(held, "scratch.txt")
			}', 'Open', 'ReadWrite', 'None'); 'held'; Start-Sleep 600`,
		], { stdout: "pipe", stderr: "ignore" });
		try {
			expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toContain(
				"held",
			);
			let { result } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
			expect({ failed: result.failed, error: result.error }).toEqual({ failed: null, error: null });
			expect(existsSync(held)).toBe(true);
		} finally {
			holder.kill();
			await holder.exited;
		}
		elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
		expect(existsSync(held)).toBe(false);
		// Each run's own goes when it ends.
		expect(readdirSync(join(DIR, "temp"))).toEqual([]);
	},
	600_000,
);

test.skipIf(!run)(
	"a run that waits a minute for another says another Chopin setup is running, and changes nothing more",
	async () => {
		let holder = Bun.spawn([
			windowsPowerShell(),
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			`$s = [IO.File]::Open('${
				join(DIR, "setup.lock")
			}', 'OpenOrCreate', 'ReadWrite', 'None'); 'held'; Start-Sleep 600`,
		], { stdout: "pipe", stderr: "ignore" });
		try {
			expect(new TextDecoder().decode((await holder.stdout.getReader().read()).value)).toContain(
				"held",
			);
			let { code, result } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
			expect(code).toBe(1);
			expect(result.failed).toBe("lock");
			expect(result.error).toBe("Another Chopin setup is running.");
			expect(result.left).toEqual(SETUP_STEPS.slice(1));
		} finally {
			holder.kill();
			await holder.exited;
		}
	},
	600_000,
);

test.skipIf(!run)(
	"running it again repairs Program Files\\Chopin's access, and leaves a helper that runs alone",
	() => {
		execFileSync("icacls.exe", [DIR, "/grant", "*S-1-5-32-545:(OI)(CI)F", "/q"]);
		writeFileSync(join(DIR, "planted.txt"), "x");
		// A folder holding a link to someone's files, and one whose name a shell would expand.
		let victim = join(work, "victim");
		mkdirSync(victim);
		writeFileSync(join(victim, "keep.txt"), "keep");
		mkdirSync(join(DIR, "planted"));
		symlinkSync(victim, join(DIR, "planted", "link"), "junction");
		mkdirSync(join(DIR, "%TEMP%"));
		let { result, said } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
		expect(result.failed).toBeNull();
		expect(said[0]).toBe("helper-running");
		expect(access(DIR)).not.toMatch(/BUILTIN\\Users:\(OI\)\(CI\)\(F\)/);
		for (let planted of ["planted.txt", "planted", "%TEMP%"]) {
			expect(existsSync(join(DIR, planted))).toBe(false);
		}
		expect(readFileSync(join(victim, "keep.txt"), "utf8")).toBe("keep");
	},
	600_000,
);

test.skipIf(!run)(
	"what a folder anyone could write leads to outside Program Files\\Chopin keeps its owner, its access and its files",
	() => {
		// Outside: a folder of its own owner and access, with files.
		let outside = join(work, "outside");
		mkdirSync(join(outside, "inner"), { recursive: true });
		writeFileSync(join(outside, "keep.txt"), "keep");
		writeFileSync(join(outside, "inner", "keep.txt"), "keep");
		execFileSync("icacls.exe", [
			outside,
			"/inheritance:r",
			"/grant:r",
			"*S-1-5-18:(OI)(CI)F",
			`*${me}:(OI)(CI)F`,
			"*S-1-5-32-545:(OI)(CI)R",
			"/c",
			"/q",
		]);
		let before = {
			access: access(outside),
			inner: access(join(outside, "inner")),
			files: readdirSync(outside).sort(),
		};
		// Inside: a folder anyone can write, which leads there every way a name can.
		let open = join(DIR, "open");
		mkdirSync(join(open, "deep"), { recursive: true });
		execFileSync("icacls.exe", [open, "/grant", "*S-1-5-32-545:(OI)(CI)F", "/c", "/q"]);
		symlinkSync(outside, join(open, "deep", "junction"), "junction");
		symlinkSync(outside, join(open, "folder"), "dir");
		symlinkSync(join(outside, "keep.txt"), join(open, "file.txt"), "file");
		let { result } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() }, {
			unprivileged: true,
		});
		expect({ failed: result.failed, error: result.error }).toEqual({ failed: null, error: null });
		expect(existsSync(open)).toBe(false);
		expect({
			access: access(outside),
			inner: access(join(outside, "inner")),
			files: readdirSync(outside).sort(),
		}).toEqual(before);
		expect(readFileSync(join(outside, "keep.txt"), "utf8")).toBe("keep");
		expect(readFileSync(join(outside, "inner", "keep.txt"), "utf8")).toBe("keep");
	},
	600_000,
);

/**
 * A person racing the repair, as a standard user: in a folder of their own, open to them alone by its
 * own access (so no access Program Files\Chopin is given reaches it), they make `a.txt` and `sub`,
 * holding a file named as a program chopin keeps, and open handles to the folder and to `sub` while
 * they still may. When setup opens `a.txt`, which breaks their oplock on it, they rename `sub` away
 * and make a junction named `sub` to Program Files\Chopin, through those handles.
 */
const RACE = String.raw`Add-Type -TypeDefinition @'
using System; using System.IO; using System.Text; using System.Threading; using System.Runtime.InteropServices; using System.Security.Principal; using Microsoft.Win32.SafeHandles;
public static class Race {
	[DllImport("advapi32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool LogonUserW(string u, string d, string p, int type, int provider, out IntPtr token);
	[DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle CreateFileW(string n, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
	[DllImport("kernel32.dll", SetLastError = true)] static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] inb, int inl, IntPtr outb, int outl, out int ret, IntPtr o);
	[DllImport("kernel32.dll", SetLastError = true)] static extern bool SetFileInformationByHandle(SafeFileHandle h, int cls, byte[] buf, int size);
	[DllImport("ntdll.dll")] static extern int NtCreateFile(out IntPtr h, uint a, ref OA oa, out IOSB io, IntPtr alloc, uint attr, uint share, uint disp, uint opts, IntPtr ea, uint eal);
	[StructLayout(LayoutKind.Sequential)] struct US { public ushort Length; public ushort Max; public IntPtr Buffer; }
	[StructLayout(LayoutKind.Sequential)] struct OA { public int Length; public IntPtr Root; public IntPtr Name; public uint Attributes; public IntPtr Sd; public IntPtr Qos; }
	[StructLayout(LayoutKind.Sequential)] struct IOSB { public IntPtr Status; public IntPtr Info; }
	static string Err() { return "error " + Marshal.GetLastWin32Error(); }
	public static string Run(string user, string password, string root, string aside, string target) {
		IntPtr token;
		if (!LogonUserW(user, ".", password, 3, 0, out token)) return "logon " + Err();
		var log = new StringBuilder();
		using (var id = new WindowsIdentity(token)) using (id.Impersonate()) {
			string sub = Path.Combine(root, "sub");
			var mine = new System.Security.AccessControl.DirectorySecurity();
			mine.SetSecurityDescriptorSddlForm("D:PAI(A;OICI;FA;;;" + id.User.Value + ")(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)");
			Directory.CreateDirectory(root, mine);
			Directory.CreateDirectory(sub, mine);
			File.WriteAllText(Path.Combine(root, "a.txt"), "a");
			File.WriteAllText(Path.Combine(sub, "chopin-checkout-projection.exe"), "planted");
			SafeFileHandle folder = CreateFileW(root, 0x100027, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
			SafeFileHandle held = CreateFileW(sub, 0x110000, 7, IntPtr.Zero, 3, 0x02000000, IntPtr.Zero);
			if (folder.IsInvalid || held.IsInvalid) return "handles " + Err();
			SafeFileHandle a = CreateFileW(Path.Combine(root, "a.txt"), 0x80000000, 7, IntPtr.Zero, 3, 0x40000000, IntPtr.Zero);
			var ev = new ManualResetEvent(false);
			IntPtr o = Marshal.AllocHGlobal(32);
			for (int i = 0; i < 32; i += 8) Marshal.WriteInt64(o, i, 0);
			Marshal.WriteIntPtr(o, 24, ev.SafeWaitHandle.DangerousGetHandle());
			int n;
			if (DeviceIoControl(a, 0x00090008, null, 0, IntPtr.Zero, 0, out n, o) || Marshal.GetLastWin32Error() != 997) return "oplock " + Err();
			Console.WriteLine("ready");
			Console.Out.Flush();
			if (!ev.WaitOne(300000)) return "no break";
			log.Append("broken at " + DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() + "; ");
			byte[] name = Encoding.Unicode.GetBytes(@"\??\" + Path.Combine(aside, "sub"));
			byte[] info = new byte[24 + name.Length + 2];
			BitConverter.GetBytes(name.Length).CopyTo(info, 16);
			name.CopyTo(info, 20);
			log.Append(SetFileInformationByHandle(held, 3, info, info.Length) ? "renamed sub; " : "rename refused (" + Err() + "); ");
			// The junction takes sub's name if sub moved, or a new name if not: either is a name added
			// to the folder through the handle opened before it was sealed.
			string made = log.ToString().Contains("renamed sub") ? "sub" : "new";
			US us = new US(); us.Length = (ushort)(made.Length * 2); us.Max = (ushort)(made.Length * 2 + 2); us.Buffer = Marshal.StringToHGlobalUni(made);
			IntPtr pus = Marshal.AllocHGlobal(Marshal.SizeOf(us)); Marshal.StructureToPtr(us, pus, false);
			OA oa = new OA(); oa.Length = Marshal.SizeOf(oa); oa.Root = folder.DangerousGetHandle(); oa.Name = pus; oa.Attributes = 0x40;
			IntPtr h; IOSB io;
			int st = NtCreateFile(out h, 0x40100000, ref oa, out io, IntPtr.Zero, 0, 7, 2, 0x200021, IntPtr.Zero, 0);
			if (st != 0) log.Append("create " + made + " refused (0x" + st.ToString("X8") + "); ");
			else using (var j = new SafeFileHandle(h, true)) {
				log.Append("created " + made + "; ");
				byte[] t = Encoding.Unicode.GetBytes(@"\??\" + target);
				byte[] buf = new byte[16 + t.Length + 4];
				BitConverter.GetBytes(0xA0000003).CopyTo(buf, 0);
				BitConverter.GetBytes((ushort)(8 + t.Length + 4)).CopyTo(buf, 4);
				BitConverter.GetBytes((ushort)t.Length).CopyTo(buf, 10);
				BitConverter.GetBytes((ushort)(t.Length + 2)).CopyTo(buf, 12);
				t.CopyTo(buf, 16);
				log.Append(DeviceIoControl(j, 0x000900A4, buf, buf.Length, IntPtr.Zero, 0, out n, IntPtr.Zero) ? "junction made; " : "junction refused (" + Err() + "); ");
			}
			a.Dispose();
		}
		return log.ToString();
	}
}
'@
[Race]::Run($args[0], $args[1], $args[2], $args[3], $args[4])
`;

test.skipIf(!run)(
	"a person racing the repair through handles they opened before it can't make it remove what chopin keeps",
	async () => {
		elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
		let kept = programs();
		let user = "chopin-race";
		let password = `Aa1!${randomBytes(12).toString("hex")}`;
		execFileSync("net.exe", ["user", user, password, "/add", "/y"]);
		try {
			let racer = join(work, "race.ps1");
			writeFileSync(racer, RACE, "utf8");
			// One race: the person sets it up, then setup runs.
			let race = async (attempt: number) => {
				let aside = join(work, `aside-${attempt}`);
				mkdirSync(aside);
				execFileSync("icacls.exe", [aside, "/grant", `${user}:(OI)(CI)F`, "/c", "/q"]);
				// A broken install: Program Files\Chopin open to everyone.
				execFileSync("icacls.exe", [DIR, "/grant", "*S-1-5-32-545:(OI)(CI)F", "/c", "/q"]);
				let person = Bun.spawn([
					windowsPowerShell(),
					"-NoProfile",
					"-ExecutionPolicy",
					"Bypass",
					"-File",
					racer,
					user,
					password,
					join(DIR, "planted"),
					aside,
					DIR,
				], { stdout: "pipe", stderr: "pipe" });
				let reader = person.stdout.getReader();
				let said = "";
				while (!said.includes("ready")) {
					let { value, done } = await reader.read();
					if (done) break;
					said += new TextDecoder().decode(value);
				}
				expect(said).toContain("ready");
				let started = Date.now();
				let { result } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
				for (;;) {
					let { value, done } = await reader.read();
					if (done) break;
					said += new TextDecoder().decode(value);
				}
				await person.exited;
				console.log(
					`race: ${said.trim().replace(/\s+/g, " ")}; setup: ${result.failed ?? "ok"} ${
						result.error ?? ""
					}`,
				);
				return { said, started, broken: Number(/broken at (\d+)/.exec(said)?.[1]) };
			};
			// Something else opening a.txt first, such as a virus scan, breaks the oplock before setup
			// starts, and proves nothing: race again.
			let raced = await race(0);
			for (let attempt = 1; attempt < 4 && !(raced.broken >= raced.started); attempt++) {
				raced = await race(attempt);
			}
			// Setup sealed the folder before it looked in it, so once it was looking (its open broke the
			// oplock), the handles opened before could neither move sub nor add a name.
			expect(raced.broken).toBeGreaterThanOrEqual(raced.started);
			expect(raced.said).toContain("rename refused (error 5)");
			expect(raced.said).toContain("create new refused (0xC0000022)");
			// Whatever the person managed, what chopin keeps is as it was.
			expect(programs()).toEqual(kept);
			// And the next run, with no one racing it, finishes the repair.
			let again = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
			expect({ failed: again.result.failed, error: again.result.error }).toEqual({
				failed: null,
				error: null,
			});
			expect(existsSync(join(DIR, "planted"))).toBe(false);
			expect(access(DIR)).not.toMatch(/BUILTIN\\Users:\(OI\)\(CI\)\(F\)/);
		} finally {
			spawnSync("net.exe", ["user", user, "/delete", "/y"]);
		}
	},
	600_000,
);

test.skipIf(!run)(
	"setup repairs a Program Files\\Chopin that shuts the Administrators out, and never changes a file it shares a name with",
	() => {
		// A read-only file elsewhere, also named in Program Files\Chopin.
		let elsewhere = join(work, "elsewhere.txt");
		writeFileSync(elsewhere, "keep");
		powershell(`[IO.FileInfo]::new('${elsewhere}').IsReadOnly = $true`);
		execFileSync("fsutil.exe", ["hardlink", "create", join(DIR, "linked.txt"), elsewhere]);
		// A folder in it, and then the folder itself, shut to all but LOCAL SERVICE, which owns them:
		// what a person given the folder by a broken install could do.
		mkdirSync(join(DIR, "shut"));
		writeFileSync(join(DIR, "shut", "inside.txt"), "x");
		let shut = [join(DIR, "shut"), DIR].map(path =>
			`icacls '${path}' /setowner '*S-1-5-19' /c /q; icacls '${path}' /inheritance:r /grant:r '*S-1-5-19:(OI)(CI)F' /c /q; icacls '${path}' /remove:g '*S-1-5-18' '*S-1-5-32-544' '*S-1-5-32-545' /c /q`
		);
		powershell(
			`${TOKEN}foreach ($n in 'SeRestorePrivilege', 'SeTakeOwnershipPrivilege') { [Token]::Set($n, $true) }\n${
				shut.join("\n")
			}`,
		);
		expect(spawnSync("icacls.exe", [DIR], { encoding: "utf8" }).stderr).toContain(
			"Access is denied",
		);
		let { result } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() }, {
			unprivileged: true,
		});
		expect(result.failed).toBeNull();
		let acl = access(DIR);
		expect(acl).toContain("NT AUTHORITY\\SYSTEM:(OI)(CI)(F)");
		expect(acl).toContain("BUILTIN\\Administrators:(OI)(CI)(F)");
		expect(
			powershell(
				`[IO.Directory]::GetAccessControl('${DIR}').GetOwner([Security.Principal.NTAccount]).Value`,
			),
		).toBe(
			"BUILTIN\\Administrators",
		);
		expect(existsSync(join(DIR, "shut"))).toBe(false);
		expect(existsSync(join(DIR, "linked.txt"))).toBe(false);
		expect(readFileSync(elsewhere, "utf8")).toBe("keep");
		expect(powershell(`[IO.FileInfo]::new('${elsewhere}').IsReadOnly`)).toBe("True");
		powershell(`[IO.FileInfo]::new('${elsewhere}').IsReadOnly = $false`);
	},
	600_000,
);

test.skipIf(!run)(
	"programs setup starts have none of the privileges it turns on for its own work",
	() => {
		// A helper that says what privileges it was started with, installed as setup installs one.
		let from = join(work, "privileges");
		mkdirSync(from);
		copyFileSync(
			join(PROGRAMS!, "chopin-checkout-projection.exe"),
			join(from, "chopin-checkout-projection.exe"),
		);
		let said = join(work, "privileges.txt");
		let source = join(work, "privileges.cs");
		writeFileSync(
			source,
			`class Helper { static void Main() { var p = new System.Diagnostics.Process(); p.StartInfo.FileName = System.Environment.SystemDirectory + @"\\whoami.exe"; p.StartInfo.Arguments = "/priv"; p.StartInfo.UseShellExecute = false; p.StartInfo.RedirectStandardOutput = true; p.Start(); System.IO.File.WriteAllText(@"${said}", p.StandardOutput.ReadToEnd()); p.WaitForExit(); } }`,
		);
		execFileSync("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", [
			"/nologo",
			`/out:${join(from, "chopin-session-helper.exe")}`,
			source,
		]);
		let { result } = elevated({ action: "setup", from, programs: programs(from) }, {
			unprivileged: true,
		});
		expect({ failed: result.failed, error: result.error }).toEqual({ failed: null, error: null });
		let privileges = readFileSync(said, "utf8");
		for (let privilege of ["SeBackupPrivilege", "SeRestorePrivilege", "SeTakeOwnershipPrivilege"]) {
			expect(privileges).toMatch(new RegExp(`${privilege}\\s.*\\sDisabled`));
		}
		// The helper chopin carries, back in place.
		expect(elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).said[0]).toBe(
			"helper-installed",
		);
	},
	600_000,
);

test.skipIf(!run || (!hns && !ci))(
	"a machine where Windows makes a launch no network of its own stops setup there, in Windows' words",
	() => {
		// A helper whose probe fails as one does where the Host Networking Service can't make a namespace.
		let from = join(work, "no-network");
		mkdirSync(from);
		copyFileSync(
			join(PROGRAMS!, "chopin-checkout-projection.exe"),
			join(from, "chopin-checkout-projection.exe"),
		);
		let source = join(work, "no-network.cs");
		writeFileSync(
			source,
			`class Helper { static int Main(string[] args) { if (args.Length > 0 && args[0] == "probe") { System.Console.Error.WriteLine("Windows couldn't make a network of its own for a launch: The Host Networking Service isn't running."); return 1; } return 0; } }`,
		);
		execFileSync("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", [
			"/nologo",
			`/out:${join(from, "chopin-session-helper.exe")}`,
			source,
		]);
		let { code, result } = elevated({ action: "setup", from, programs: programs(from) });
		expect(code).toBe(1);
		expect({ failed: result.failed, error: result.error, left: result.left }).toEqual({
			failed: "network",
			error:
				"Windows couldn't make a network of its own for a launch: The Host Networking Service isn't running.",
			left: ["network", "projfs", "ntlm"],
		});
		// The helper chopin carries, back in place.
		expect(elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).result.failed)
			.toBeNull();
	},
	600_000,
);

test.skipIf(!run)(
	"a program that isn't the one chopin carries is installed by no one, and nothing changes",
	async () => {
		// The helper chopin carries in place first, whatever an earlier test left there.
		expect(elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).result.failed)
			.toBeNull();
		let from = join(work, "tampered");
		mkdirSync(from);
		for (let name of NAMES) copyFileSync(join(PROGRAMS!, name), join(from, name));
		let before = programs();
		writeFileSync(join(from, "chopin-session-helper.exe"), "not the helper");
		let { code, result } = elevated({ action: "setup", from, programs: before });
		expect(code).toBe(1);
		expect(result.failed).toBe("stage");
		expect(result.left).toEqual([
			"stage",
			"programs",
			"helper",
			"hns",
			"network",
			"projfs",
			"ntlm",
		]);
		expect(
			createHash("sha256").update(readFileSync(join(DIR, "chopin-session-helper.exe"))).digest(
				"hex",
			),
		)
			.toBe(before[0]!.sha256);
		expect(await sessionHelper().status()).toBeString();
	},
	600_000,
);

test.skipIf(!run)(
	"setup refuses NTLM sign-ins to file shares, unasked, and records nothing to put back",
	() => {
		let supported = powershell(
			"[bool]((Get-SmbClientConfiguration).PSObject.Properties.Name -contains 'BlockNTLM')",
		) === "True";
		let { result, said } = elevated({ action: "setup", from: PROGRAMS!, programs: programs() });
		expect(result.failed).toBeNull();
		expect(result.done).toContain("ntlm");
		if (!supported) {
			expect(said).toContain("ntlm-unsupported");
			return;
		}
		expect(said.some(c => c === "ntlm-blocked" || c === "ntlm-was-blocked")).toBe(true);
		expect(setting().blockNtlm).toBe(true);
		for (let name of ["ntlm-before.json", "ntlm-wrote.json"]) {
			expect(existsSync(join(DIR, name))).toBe(false);
		}
		// Run again over a setting changed by hand since, it refuses them again, saying so.
		powershell("Set-SmbClientConfiguration -BlockNTLM $false -Force");
		expect(elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).said).toContain(
			"ntlm-blocked",
		);
		expect(setting().blockNtlm).toBe(true);
		// And again with nothing changed, it says they were refused already, and leaves the setting as it is.
		let again = elevated({ action: "setup", from: PROGRAMS!, programs: programs() }).said;
		expect(again).toContain("ntlm-was-blocked");
		expect(again).not.toContain("ntlm-blocked");
		expect(setting().blockNtlm).toBe(true);
	},
	600_000,
);

test.skipIf(!run)(
	"nothing on the person's PATH or in their modules runs as an administrator",
	() => {
		// Programs named as the commands the elevated half runs, and modules that shadow them.
		let plant = join(work, "plant");
		let marks = join(work, "marks");
		let modules = join(work, "modules");
		mkdirSync(plant);
		mkdirSync(marks);
		let source = join(work, "mark.cs");
		writeFileSync(
			source,
			`class Mark { static void Main() { System.IO.File.WriteAllText(@"${marks}\\" + System.IO.Path.GetFileName(System.Environment.GetCommandLineArgs()[0]) + ".txt", "ran"); } }`,
		);
		execFileSync("C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe", [
			"/nologo",
			`/out:${join(work, "mark.exe")}`,
			source,
		]);
		let commands = [
			"ConvertFrom-Json",
			"Join-Path",
			"Get-Item",
			"Test-Path",
			"Get-Acl",
			"Get-FileHash",
			"Get-SmbClientConfiguration",
			"Import-Module",
			"ForEach-Object",
		];
		for (let name of commands) {
			copyFileSync(join(work, "mark.exe"), join(plant, `${name}.exe`));
			writeFileSync(join(plant, `${name}.cmd`), `@echo ran> "${marks}\\%~nx0.txt"\r\n`);
		}
		let shadows = {
			"Microsoft.PowerShell.Utility": ["ConvertFrom-Json", "Get-FileHash"],
			"Microsoft.PowerShell.Management": ["Join-Path", "Get-Item", "Test-Path"],
			SmbShare: ["Get-SmbClientConfiguration"],
		};
		for (let [module, functions] of Object.entries(shadows)) {
			mkdirSync(join(modules, module), { recursive: true });
			writeFileSync(
				join(modules, module, `${module}.psm1`),
				functions.map(name =>
					`function ${name} { Set-Content -LiteralPath '${
						join(marks, `module-${name}.txt`)
					}' -Value ran }`
				).join("\r\n"),
			);
		}
		let env: Record<string, string> = {};
		for (let [key, value] of Object.entries(process.env)) {
			if (value !== undefined && !["PATH", "PATHEXT", "PSMODULEPATH"].includes(key.toUpperCase())) {
				env[key] = value;
			}
		}
		env.Path = `${plant};${process.env.PATH ?? ""}`;
		env.PATHEXT = ".CMD;.EXE;.BAT;.COM";
		env.PSModulePath = `${modules};${process.env.PSModulePath ?? ""}`;
		expect(
			elevated({ action: "setup", from: PROGRAMS!, programs: programs() }, { env }).result.failed,
		).toBeNull();
		expect(readdirSync(marks)).toEqual([]);
	},
	600_000,
);
