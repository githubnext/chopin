import { execFile, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PROJECTION_PROGRAM, sessionHelper } from "./windows-helper";

/** Where the one-time setup installs the session helper and the checkout projection. */
export const CHOPIN_PROGRAM_FILES = dirname(PROJECTION_PROGRAM);
export const HELPER_PROGRAM = join(CHOPIN_PROGRAM_FILES, "chopin-session-helper.exe");
/** The two programs the setup installs, as a release of chopin carries them. */
export const WINDOWS_PROGRAMS = [
	"chopin-session-helper.exe",
	"chopin-checkout-projection.exe",
] as const;

/** What the one-time Windows setup has done to this machine, as `chopin status` says it. */
export type WindowsSetupReport = {
	/** The session helper's version while it answers, or why it doesn't. */
	helper: { running: true; version: string } | { running: false; detail: string };
	/** Whether Windows' Projected File System, which shows a launch the person's checkout, is on. */
	projectedFileSystem: boolean;
	/**
	 * Whether this Windows refuses NTLM sign-ins to file shares (`Set-SmbClientConfiguration
	 * -BlockNTLM`), which keeps a launch from writing files to a share somewhere, and the servers the
	 * owner excepted. `unsupported` before Windows 11 24H2, where the setting doesn't exist.
	 */
	smbNtlm: { state: "blocked" | "allowed"; exceptions: string[] } | { state: "unsupported" };
};

/** Windows PowerShell's answer to `script`, printed as JSON. */
function powershellJson<T>(
	script: string,
	systemRoot = process.env.SystemRoot || "C:\\Windows",
): Promise<T> {
	return new Promise((resolve, reject) =>
		execFile(
			join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			["-NoProfile", "-NonInteractive", "-Command", `$ErrorActionPreference = 'Stop'; ${script}`],
			{ windowsHide: true, timeout: 120_000 },
			(error, stdout, stderr) => {
				if (error) return reject(new Error(String(stderr).trim() || error.message));
				try {
					resolve(JSON.parse(String(stdout)) as T);
				} catch {
					reject(
						new Error(`PowerShell said nothing readable: ${String(stdout).trim().slice(0, 300)}`),
					);
				}
			},
		)
	);
}

/** What `WindowsSetupReport.smbNtlm` reads, readable without administrator rights. */
const SMB_NTLM = "$c = Get-SmbClientConfiguration; "
	+ "if ($c.PSObject.Properties.Name -notcontains 'BlockNTLM') { @{ state = 'unsupported' } | ConvertTo-Json -Compress } "
	+ "else { @{ state = $(if ($c.BlockNTLM) { 'blocked' } else { 'allowed' }); "
	+ "exceptions = @(\"$($c.BlockNTLMServerExceptionList)\" -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } "
	+ "| ConvertTo-Json -Compress }";

/** Reads what the setup did, as `chopin status` says it. */
export async function windowsSetupReport(): Promise<WindowsSetupReport> {
	let helper: WindowsSetupReport["helper"];
	try {
		helper = { running: true, version: await sessionHelper().status() };
	} catch (error) {
		helper = { running: false, detail: error instanceof Error ? error.message : String(error) };
	}
	// The Projected File System's filter runs once the feature is on.
	let projectedFileSystem = await powershellJson<boolean>(
		"[bool](Get-Service PrjFlt -ErrorAction SilentlyContinue) | ConvertTo-Json",
	).catch(() => false);
	let smbNtlm = await powershellJson<WindowsSetupReport["smbNtlm"]>(SMB_NTLM).catch(() => ({
		state: "unsupported" as const,
	}));
	return { helper, projectedFileSystem, smbNtlm };
}

/** The lines `chopin status` says of the Windows setup. */
export function windowsSetupWords(report: WindowsSetupReport): string[] {
	let ntlm = report.smbNtlm.state === "unsupported"
		? "this Windows can't refuse NTLM sign-ins to file shares (it needs Windows 11 24H2 or later), so a launch could write files to a share somewhere"
		: report.smbNtlm.state === "blocked"
		? `refused${
			report.smbNtlm.exceptions.length ? `, except to ${report.smbNtlm.exceptions.join(", ")}` : ""
		}`
		: "allowed: a launch could write files to a share somewhere. Run `chopin windows setup --block-ntlm` to refuse them";
	return [
		`Session helper: ${
			report.helper.running
				? `running (${report.helper.version})`
				: report.helper.detail.includes("chopin windows setup")
				? report.helper.detail
				: `${report.helper.detail} Run \`chopin windows setup\`.`
		}`,
		`Projected File System: ${
			report.projectedFileSystem
				? "on"
				: "off, so a Planner can't read your checkout. Run `chopin windows setup`."
		}`,
		`NTLM sign-ins to file shares: ${ntlm}`,
	];
}

/** This user's SID, which the helper is installed for. */
function ownSid(): Promise<string> {
	return powershellJson<string>(
		"([Security.Principal.WindowsIdentity]::GetCurrent()).User.Value | ConvertTo-Json",
	);
}

/**
 * Runs this chopin again as an administrator, which Windows asks the person to allow, with `args`,
 * and answers what it said, which it writes to a file since an elevated process has a console of
 * its own.
 */
async function elevated(args: string[]): Promise<{ code: number; said: string }> {
	let said = join(tmpdir(), `chopin-setup-${randomBytes(6).toString("hex")}.txt`);
	let quoted = [...args, "--said", said].map(arg => `'${arg.replaceAll("'", "''")}'`).join(",");
	let self = process.execPath;
	let script = Bun.isStandaloneExecutable
		? `$p = Start-Process -FilePath '${self}' -ArgumentList @(${quoted}) -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`
		: `$p = Start-Process -FilePath '${self}' -ArgumentList @('${
			process.argv[1]
		}',${quoted}) -Verb RunAs -Wait -PassThru -WindowStyle Hidden; exit $p.ExitCode`;
	let code = await new Promise<number>(resolve =>
		spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
			stdio: "ignore",
			windowsHide: true,
		})
			.once("close", code => resolve(code ?? 1))
			.once("error", () => resolve(1))
	);
	let text = existsSync(said) ? readFileSync(said, "utf8") : "";
	rmSync(said, { force: true });
	if (code !== 0 && !text) {
		text = "Windows didn't run chopin as an administrator (the prompt was refused?).";
	}
	return { code, said: text };
}

/**
 * A folder holding the programs the setup installs: a released chopin carries them (see
 * `windowsPrograms` in `scripts/build-binaries.ts`) and writes them out; one run from source takes
 * them from `CHOPIN_WINDOWS_PROGRAMS`, or `apps/session-helper`'s release build.
 */
async function programsFrom(): Promise<string> {
	if (Bun.isStandaloneExecutable) {
		let files = Bun.embeddedFiles as Array<Blob & { name: string }>;
		let into = join(tmpdir(), `chopin-programs-${randomBytes(6).toString("hex")}`);
		mkdirSync(into, { recursive: true });
		for (let name of WINDOWS_PROGRAMS) {
			let found = files.find(file => file.name.startsWith(name.replace(/\.exe$/, "")));
			if (!found) {
				throw new Error(`This chopin carries no ${name}. Install chopin again from its release.`);
			}
			await Bun.write(join(into, name), found);
		}
		return into;
	}
	let from = process.env.CHOPIN_WINDOWS_PROGRAMS
		|| join(import.meta.dir, "..", "..", "session-helper", "target", "release");
	for (let name of WINDOWS_PROGRAMS) {
		if (!existsSync(join(from, name))) throw new Error(`There is no ${name} in ${from}.`);
	}
	return from;
}

/**
 * What the setup does as an administrator, once: installs the session helper and the checkout
 * projection in `CHOPIN_PROGRAM_FILES` and starts the helper for `owner`; turns on the Projected
 * File System; and, when `blockNtlm` is given, refuses NTLM sign-ins to file shares where this
 * Windows can. Answers what it did, line by line.
 */
export async function setupElevated(
	options: { owner: string; from: string; blockNtlm?: boolean },
): Promise<string[]> {
	let said: string[] = [];
	mkdirSync(CHOPIN_PROGRAM_FILES, { recursive: true });
	// A running helper holds its program, which is replaced while it's stopped.
	await powershellJson(
		"Stop-Service ChopinSessionHelper -ErrorAction SilentlyContinue; $true | ConvertTo-Json",
	);
	for (let name of WINDOWS_PROGRAMS) {
		copyFileSync(join(options.from, name), join(CHOPIN_PROGRAM_FILES, name));
	}
	await new Promise<void>((resolve, reject) =>
		execFile(
			HELPER_PROGRAM,
			["install", options.owner],
			{ windowsHide: true },
			(error, _out, stderr) =>
				error
					? reject(
						new Error(
							`The session helper didn't install: ${String(stderr).trim() || error.message}`,
						),
					)
					: resolve(),
		)
	);
	said.push(`Installed and started the session helper, for ${options.owner}.`);
	let restart = await powershellJson<boolean>(
		"(Enable-WindowsOptionalFeature -Online -FeatureName Client-ProjFS -NoRestart -WarningAction SilentlyContinue).RestartNeeded | ConvertTo-Json",
	);
	said.push(
		`Turned on the Projected File System${restart ? "; it works after Windows restarts" : ""}.`,
	);
	if (options.blockNtlm) {
		let smb = await powershellJson<WindowsSetupReport["smbNtlm"]>(SMB_NTLM);
		if (smb.state === "unsupported") {
			said.push(
				"This Windows can't refuse NTLM sign-ins to file shares (it needs Windows 11 24H2 or later), so nothing changed: a launch could still write files to a share somewhere.",
			);
		} else {
			await powershellJson(
				"Set-SmbClientConfiguration -BlockNTLM $true -Force; $true | ConvertTo-Json",
			);
			said.push("NTLM sign-ins to file shares are refused now, except to the servers you add.");
		}
	}
	return said;
}

/** Adds `server` to, or removes it from, the servers NTLM sign-ins to file shares are still allowed to. */
export async function smbExceptionElevated(
	change: "add" | "remove",
	server: string,
): Promise<string[]> {
	let smb = await powershellJson<WindowsSetupReport["smbNtlm"]>(SMB_NTLM);
	if (smb.state === "unsupported") {
		return ["This Windows has no NTLM setting for file shares to change."];
	}
	let now = new Set(smb.exceptions.map(item => item.toLowerCase()));
	if (change === "add") now.add(server.toLowerCase());
	else now.delete(server.toLowerCase());
	// The cmdlet takes the servers as one comma-separated string, and no empty one: none is its
	// registry value gone.
	await powershellJson(
		now.size
			? `Set-SmbClientConfiguration -BlockNTLMServerExceptionList '${
				[...now].join(",")
			}' -Force; $true | ConvertTo-Json`
			: "Remove-ItemProperty 'HKLM:\\SYSTEM\\CurrentControlSet\\Services\\LanmanWorkstation\\Parameters' "
				+ "-Name BlockNTLMServerExceptionList -ErrorAction SilentlyContinue; $true | ConvertTo-Json",
	);
	return [
		change === "add"
			? `NTLM sign-ins to ${server} are allowed again. A launch can reach it too.`
			: `NTLM sign-ins to ${server} are refused again.`,
	];
}

const SERVER = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;

/** `chopin windows …`: the one-time setup, and the file-share exceptions. */
export async function windowsCommand(args: string[]): Promise<void> {
	if (process.platform !== "win32") throw new Error("chopin windows runs on Windows only.");
	let [action, ...rest] = args;
	let saidAt = rest.indexOf("--said");
	let said = saidAt >= 0 ? rest[saidAt + 1] : undefined;
	let plain = rest.filter((_, at) => saidAt < 0 || (at !== saidAt && at !== saidAt + 1));
	// The elevated half, which `elevated` runs: it writes what it did for the half that asked.
	if (said) {
		let lines: string[];
		try {
			if (action === "setup") {
				let owner = plain[plain.indexOf("--owner") + 1] ?? "";
				lines = await setupElevated({
					owner,
					from: await programsFrom(),
					blockNtlm: plain.includes("--block-ntlm"),
				});
			} else if (action === "smb-exception" && (plain[0] === "add" || plain[0] === "remove")) {
				lines = await smbExceptionElevated(plain[0], plain[1] ?? "");
			} else throw new Error("Usage: chopin windows setup | smb-exception add|remove <server>");
		} catch (error) {
			await Bun.write(said, `${error instanceof Error ? error.message : String(error)}\n`);
			process.exitCode = 1;
			return;
		}
		await Bun.write(said, `${lines.join("\n")}\n`);
		return;
	}
	if (action === "setup" && plain.every(arg => arg === "--block-ntlm")) {
		let result = await elevated(["windows", "setup", "--owner", await ownSid(), ...plain]);
		console.log(result.said.trim());
		if (result.code !== 0) process.exitCode = 1;
		return;
	}
	if (
		action === "smb-exception" && (plain[0] === "add" || plain[0] === "remove")
		&& SERVER.test(plain[1] ?? "")
	) {
		let result = await elevated(["windows", "smb-exception", plain[0], plain[1]!]);
		console.log(result.said.trim());
		if (result.code !== 0) process.exitCode = 1;
		return;
	}
	if (action === "smb-exception" && plain[0] === "list") {
		let smb = await powershellJson<WindowsSetupReport["smbNtlm"]>(SMB_NTLM);
		console.log(
			smb.state === "unsupported"
				? "This Windows has no NTLM setting for file shares."
				: smb.exceptions.length
				? smb.exceptions.join("\n")
				: "No servers are excepted.",
		);
		return;
	}
	throw new Error(
		"Usage: chopin windows setup [--block-ntlm] | smb-exception add <server> | smb-exception remove <server> | smb-exception list",
	);
}
