import { afterAll, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { windowsPowerShell } from "./windows-elevate";
import { sessionHelper } from "./windows-helper";
import {
	elevatedParameters,
	type ElevatedRequest,
	type ElevatedResult,
	elevatedSteps,
	SETUP_SCRIPT,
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

function powershell(script: string) {
	return execFileSync(windowsPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", script], {
		encoding: "utf8",
	}).trim();
}

const me = run ? powershell("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value") : "";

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
		steps: elevatedSteps(asked),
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

/** Runs the elevated half as `chopin windows …` would have Windows run it, and reads its result. */
function elevated(asked: Asked) {
	let full = request(asked);
	let parameters = elevatedParameters(full).split(" ");
	let ran = spawnSync(windowsPowerShell(), parameters, { encoding: "utf8", timeout: 600_000 });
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

test.skipIf(!run)(
	"setup installs the helper from bytes it checked in Program Files, and it serves its owner",
	async () => {
		let { code, result, said } = elevated({
			action: "setup",
			from: PROGRAMS!,
			programs: programs(),
		});
		expect(result.failed).toBeNull();
		expect(code).toBe(0);
		expect(said).toEqual(["helper-installed", "projfs"]);
		expect(await sessionHelper().status()).toBeString();
		let acl = access(DIR);
		expect(acl).not.toMatch(/BUILTIN\\Users:\(OI\)\(CI\)\((F|M)\)/);
		expect(acl).toContain("NT AUTHORITY\\SYSTEM:(OI)(CI)(F)");
		for (let name of NAMES) expect(existsSync(join(DIR, name))).toBe(true);
		// The lock that keeps runs apart is no one else's to open, so no one else can hold it.
		let lock = access(join(DIR, "setup.lock"));
		expect(lock).toContain("NT AUTHORITY\\SYSTEM:(F)");
		expect(lock).toContain("BUILTIN\\Administrators:(F)");
		expect(lock).not.toMatch(/Users|Everyone|Authenticated|\(I\)/);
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
			expect(one.result.failed).toBeNull();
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
	"a program that isn't the one chopin carries is installed by no one, and nothing changes",
	async () => {
		let from = join(work, "tampered");
		mkdirSync(from);
		for (let name of NAMES) copyFileSync(join(PROGRAMS!, name), join(from, name));
		let before = programs();
		writeFileSync(join(from, "chopin-session-helper.exe"), "not the helper");
		let { code, result } = elevated({ action: "setup", from, programs: before });
		expect(code).toBe(1);
		expect(result.failed).toBe("stage");
		expect(result.left).toEqual(["stage", "programs", "helper", "projfs"]);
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
	"--block-ntlm records the setting first, and allow-ntlm puts exactly that back",
	() => {
		let supported = powershell(
			"[bool]((Get-SmbClientConfiguration).PSObject.Properties.Name -contains 'BlockNTLM')",
		) === "True";
		let { result, said } = elevated({
			action: "setup",
			blockNtlm: true,
			from: PROGRAMS!,
			programs: programs(),
		});
		expect(result.failed).toBeNull();
		if (!supported) {
			expect(said).toContain("ntlm-unsupported");
			expect(existsSync(join(DIR, "ntlm-before.json"))).toBe(false);
			return;
		}
		let recorded = () => JSON.parse(readFileSync(join(DIR, "ntlm-before.json"), "utf8"));
		let was = (record: NtlmState) => ({
			blockNtlm: record.blockNtlm,
			exceptions: record.exceptions,
		});
		let setting = (): NtlmState =>
			JSON.parse(powershell(
				"$c = Get-SmbClientConfiguration; @{ blockNtlm = [bool]$c.BlockNTLM; exceptions = @(@($c.BlockNTLMServerExceptionList) | ForEach-Object { \"$_\" -split ',' } | Where-Object { $_ }) } | ConvertTo-Json -Compress",
			));
		let first = recorded();
		let before = was(first);
		// What chopin is about to set is recorded before it sets it.
		expect(first.intent).toEqual({ blockNtlm: true, exceptions: before.exceptions });
		expect(setting().blockNtlm).toBe(true);
		let added = elevated({ action: "smb-exception", change: "add", server: "nas.example.com" });
		expect(added.said).toEqual(["exception-add"]);
		// The record is the state before chopin's first change, never one after.
		expect(was(recorded())).toEqual(before);
		expect(recorded().intent).toEqual({
			blockNtlm: true,
			exceptions: [...before.exceptions, "nas.example.com"],
		});
		// A change by hand since chopin's is undone only with --force.
		powershell(
			"Set-SmbClientConfiguration -BlockNTLMServerExceptionList 'byhand.example.com' -Force",
		);
		expect(elevated({ action: "allow-ntlm" }).said).toEqual(["ntlm-changed"]);
		// A change cut short before chopin wrote down what it set: the setting is what it intended, so it is chopin's.
		elevated({ action: "smb-exception", change: "add", server: "nas2.example.com" });
		writeFileSync(
			join(DIR, "ntlm-wrote.json"),
			JSON.stringify({ blockNtlm: true, exceptions: ["byhand.example.com"] }),
		);
		expect(elevated({ action: "allow-ntlm" }).said).toEqual(["ntlm-restored"]);
		expect(setting()).toEqual(before);
		expect(existsSync(join(DIR, "ntlm-before.json"))).toBe(false);
		// An undo cut short between its two changes: the next one finishes it, never refuses it.
		elevated({ action: "setup", blockNtlm: true, from: PROGRAMS!, programs: programs() });
		elevated({ action: "smb-exception", change: "add", server: "nas3.example.com" });
		writeFileSync(join(DIR, "ntlm-before.json"), JSON.stringify({ ...before, intent: before }));
		powershell(`Set-SmbClientConfiguration -BlockNTLM $${before.blockNtlm} -Force`);
		expect(elevated({ action: "allow-ntlm" }).said).toEqual(["ntlm-restored"]);
		expect(setting()).toEqual(before);
		expect(existsSync(join(DIR, "ntlm-before.json"))).toBe(false);
		// The servers excepted are a set: written back in a stable order, and the same servers in
		// another order and case are still what chopin set.
		elevated({ action: "setup", blockNtlm: true, from: PROGRAMS!, programs: programs() });
		elevated({ action: "smb-exception", change: "add", server: "nas.example.com" });
		elevated({ action: "smb-exception", change: "add", server: "Alpha.example.com" });
		expect(setting().exceptions.filter(server => /^(alpha|nas)\.example\.com$/i.test(server)))
			.toEqual([
				"Alpha.example.com",
				"nas.example.com",
			]);
		powershell(
			`Set-SmbClientConfiguration -BlockNTLMServerExceptionList '${
				["NAS.EXAMPLE.COM", "alpha.example.com", ...before.exceptions].join(",")
			}' -Force`,
		);
		expect(elevated({ action: "allow-ntlm" }).said).toEqual(["ntlm-restored"]);
		expect(setting()).toEqual(before);
		// Nothing recorded, nothing to put back.
		expect(elevated({ action: "allow-ntlm" }).said).toEqual(["ntlm-unrecorded"]);
	},
	600_000,
);

test.skipIf(!run)(
	"uninstall removes the helper and the programs, with the helper chopin checked",
	async () => {
		let { result, said } = elevated({ action: "uninstall", from: PROGRAMS!, programs: programs() });
		expect(result.failed).toBeNull();
		expect(said).toEqual(["uninstalled"]);
		expect(spawnSync("sc.exe", ["query", "ChopinSessionHelper"]).status).not.toBe(0);
		for (let name of NAMES) expect(existsSync(join(DIR, name))).toBe(false);
		await expect(sessionHelper().status()).rejects.toThrow();
	},
	600_000,
);
