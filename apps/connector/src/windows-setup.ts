import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, win32 } from "node:path";
import {
	runAsAdministrator,
	runElevated,
	systemDirectory,
	windowsPowerShell,
} from "./windows-elevate";
import { setExitCode } from "./exit";
import { sessionHelper } from "./windows-helper";
import {
	elevatedParameters,
	type ElevatedRequest,
	type ElevatedResult,
	elevatedSteps,
	SETUP_SCRIPT,
} from "./windows-setup-elevated";
import {
	poolSignInWords,
	SIGN_IN_FACTS,
	type SignInFacts,
	signInOf,
	type WindowsSignIn,
} from "./windows-signin";

/** The programs' SHA-256 by name, as `scripts/build-binaries.ts` embeds them in a release. */
declare const CHOPIN_WINDOWS_PROGRAM_HASHES: string | undefined;

/** The two programs the setup installs, as a release of chopin carries them. */
export const WINDOWS_PROGRAMS = [
	"chopin-session-helper.exe",
	"chopin-checkout-projection.exe",
] as const;

/** A file-share server's name or address, as the NTLM exceptions take one: exact, no wildcard. */
export const SERVER = /^[A-Za-z0-9][A-Za-z0-9.:-]{0,252}$/;

/** What the one-time Windows setup has done to this machine, as `chopin status` says it. */
export type WindowsSetupReport = {
	/** The session helper's version while it answers, or why it doesn't. */
	helper: { running: true; version: string } | { running: false; detail: string };
	/** Whether the checkout projection is installed beside it. */
	projection: boolean;
	/** Whether Windows' Projected File System, which shows a launch the person's checkout, is on. */
	projectedFileSystem: boolean;
	/**
	 * Whether this Windows refuses NTLM sign-ins to file shares (`Set-SmbClientConfiguration
	 * -BlockNTLM`), which keeps a launch from writing files to a share somewhere, the servers the
	 * owner excepted, and whether chopin changed it (`chopin windows allow-ntlm` puts it back).
	 * `unsupported` before Windows 11 24H2, where the setting doesn't exist.
	 */
	smbNtlm:
		| { state: "blocked" | "allowed"; exceptions: string[]; changedByChopin: boolean }
		| { state: "unsupported" }
		| { state: "unreadable"; error: string };
	/** The sign-in `chopin status` runs in, which a pool machine's chopin runs in too (see `windows-signin.ts`). */
	signIn?: WindowsSignIn;
};

/**
 * Windows PowerShell's answer to `script`, a constant, printed as JSON; run as this user. `given`
 * reaches it as `$in`, decoded from one base64 literal, which no quote can be in: never as code.
 */
function powershellJson<T>(script: string, given?: unknown): Promise<T> {
	let values = given === undefined
		? ""
		: `$in = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${
			Buffer.from(JSON.stringify(given), "utf8").toString("base64")
		}'))); `;
	return new Promise((resolve, reject) =>
		execFile(
			windowsPowerShell(),
			[
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`$ErrorActionPreference = 'Stop'; ${values}${script}`,
			],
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

/** What this user's machine says, without administrator rights. */
type MachineInfo = {
	sid: string;
	/** Whether this process runs elevated. */
	elevated: boolean;
	programFiles: string;
	projection: boolean;
	projectedFileSystem: boolean;
	ntlmRecorded: boolean;
	signIn: SignInFacts;
	smb:
		| WindowsSetupReport["smbNtlm"]
		| ({ state: "blocked" | "allowed" } & Pick<NtlmState, "exceptions">);
};

/** The NTLM setting for file shares: whether it refuses, and to which servers it still allows. */
type NtlmState = { blockNtlm: boolean; exceptions: string[] };

const MACHINE_INFO = [
	// Windows' own modules, whatever the person's module path says.
	"$env:PSModulePath = [IO.Path]::Combine([Environment]::SystemDirectory, 'WindowsPowerShell\\v1.0\\Modules')",
	"$id = [Security.Principal.WindowsIdentity]::GetCurrent()",
	"$pf = [Environment]::GetFolderPath('ProgramFiles')",
	"$dir = Join-Path $pf 'Chopin'",
	"$f = Get-Service PrjFlt -ErrorAction SilentlyContinue",
	"$smb = try { $c = Get-SmbClientConfiguration; if ($c.PSObject.Properties.Name -notcontains 'BlockNTLM') { @{ state = 'unsupported' } } "
	+ "else { @{ state = $(if ($c.BlockNTLM) { 'blocked' } else { 'allowed' }); exceptions = @(@($c.BlockNTLMServerExceptionList) "
	+ "| ForEach-Object { \"$_\" -split ',' } | ForEach-Object { $_.Trim() } | Where-Object { $_ }) } } } "
	+ "catch { @{ state = 'unreadable'; error = $_.Exception.Message } }",
	"@{ sid = $id.User.Value; elevated = ([Security.Principal.WindowsPrincipal]$id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator); "
	+ "programFiles = $pf; projection = (Test-Path -LiteralPath (Join-Path $dir 'chopin-checkout-projection.exe')); "
	+ "projectedFileSystem = [bool]($f -and $f.StartType -ne 'Disabled'); "
	+ "ntlmRecorded = (Test-Path -LiteralPath (Join-Path $dir 'ntlm-before.json')); "
	+ `signIn = ${SIGN_IN_FACTS}; smb = $smb } | ConvertTo-Json -Compress -Depth 4`,
].join("; ");

function machineInfo() {
	return powershellJson<MachineInfo>(MACHINE_INFO);
}

/** The Windows sign-in this chopin runs in (see `windows-signin.ts`). */
export async function windowsSignIn(): Promise<WindowsSignIn> {
	return signInOf(
		await powershellJson<SignInFacts>(
			`$id = [Security.Principal.WindowsIdentity]::GetCurrent(); ${SIGN_IN_FACTS} | ConvertTo-Json -Compress`,
		),
	);
}

/** Reads what the setup did, as `chopin status` says it. */
export async function windowsSetupReport(): Promise<WindowsSetupReport> {
	let [helper, info] = await Promise.all([
		sessionHelper().status().then(
			(version): WindowsSetupReport["helper"] => ({ running: true, version }),
			(error): WindowsSetupReport["helper"] => ({
				running: false,
				detail: error instanceof Error ? error.message : String(error),
			}),
		),
		machineInfo().catch((): undefined => undefined),
	]);
	if (!info) {
		return {
			helper,
			projection: false,
			projectedFileSystem: false,
			smbNtlm: { state: "unreadable", error: "Windows PowerShell didn't answer." },
		};
	}
	let smb = info.smb;
	return {
		helper,
		projection: info.projection,
		projectedFileSystem: info.projectedFileSystem,
		signIn: signInOf(info.signIn),
		smbNtlm: smb.state === "blocked" || smb.state === "allowed"
			? { state: smb.state, exceptions: smb.exceptions, changedByChopin: info.ntlmRecorded }
			: smb.state === "unreadable"
			? { state: "unreadable", error: smb.error }
			: { state: "unsupported" },
	};
}

/**
 * The lines `chopin status` says of the Windows setup, and on a pool machine of the sign-in its
 * chopin runs in.
 */
export function windowsSetupWords(
	report: WindowsSetupReport,
	machine: { pool?: boolean } = {},
): string[] {
	let smb = report.smbNtlm;
	let ntlm = smb.state === "unsupported"
		? "this Windows can't refuse NTLM sign-ins to file shares (it needs Windows 11 24H2 or later), so a launch could write files to a share somewhere"
		: smb.state === "unreadable"
		? `couldn't be read (${smb.error})`
		: smb.state === "blocked"
		? `refused${smb.exceptions.length ? `, except to ${smb.exceptions.join(", ")}` : ""}${
			smb.changedByChopin
				? "; chopin windows setup --block-ntlm did this, and `chopin windows allow-ntlm` puts back what was there before"
				: ""
		}`
		: `allowed: a launch could write files to a share somewhere. Run \`chopin windows setup --block-ntlm\` to refuse them`;
	return [
		`Session helper: ${
			report.helper.running
				? `running (${report.helper.version})`
				: report.helper.detail.includes("chopin windows setup")
				? report.helper.detail
				: `${report.helper.detail} Run \`chopin windows setup\`.`
		}`,
		`Checkout projection: ${
			report.projection
				? "installed"
				: "not installed, so a Planner can't read your checkout. Run `chopin windows setup`."
		}`,
		`Projected File System: ${
			report.projectedFileSystem
				? "on"
				: "off, so a Planner can't read your checkout. Run `chopin windows setup`."
		}`,
		`NTLM sign-ins to file shares: ${ntlm}`,
		`Teammates' launches: ${machine.pool ? WINDOWS_POOL_GUESTS : WINDOWS_GUESTS}`,
		...machine.pool && report.signIn
			? [
				`Sign-in: ${
					poolSignInWords(report.signIn).join(" ")
					|| `${report.signIn.account}, a local account Windows signs in by itself when it starts`
				}`,
			]
			: [],
	];
}

/**
 * Why a Windows machine takes no teammate's launch (`runsGuestLaunches`), as `chopin status` says it:
 * a launch's account reaches what the machine lets every signed-in account reach.
 */
export const WINDOWS_GUESTS =
	"not taken here. On Windows, a launch's account can read and write the folders this machine lets every signed-in account reach (C:\\ gives every account Modify on each folder made at its top), so a teammate's launch could reach yours. Teammates' work runs on their own machines, or on a Linux one; your own launches here run as before.";

/**
 * Why a pool machine takes them, as its `chopin status` says it (`runsGuestLaunches`): it holds no
 * one's folders, and each launch's are lent to its own account alone.
 */
export const WINDOWS_POOL_GUESTS =
	"taken here, each in a Windows session of its own: this pool machine runs one document's launches, holds no one's folders, and lends each launch's folders to that launch's account alone.";

/**
 * A local account's name, as `--for` takes one: `<name>`, `.\<name>` or `<computer>\<name>`, the
 * name as Windows allows one (at most 20 characters, none of `"/\[]:;|=,+*?<>@`), never an option.
 */
const LOCAL_USER =
	/^(?:(?:\.|[A-Za-z0-9_][A-Za-z0-9._-]{0,14})\\)?(?![-. ]+$|-)[^"/\\[\]:;|=,+*?<>@\p{Cc}]{1,20}$/u;

/** What `chopin windows …` was asked, its arguments checked. */
export type WindowsCommand =
	| {
		action: "setup";
		blockNtlm: boolean;
		devPrograms?: string;
		/** `--for <user>`: an administrator sets it up for that local user, with no prompt. */
		forUser?: string;
	}
	| { action: "allow-ntlm"; force: boolean }
	| { action: "uninstall"; devPrograms?: string }
	| { action: "smb-exception"; change: "add" | "remove"; server: string }
	| { action: "smb-exception-list" };

export const WINDOWS_USAGE =
	"Usage: chopin windows setup [--block-ntlm] [--for <local user>] | allow-ntlm [--force] | uninstall | smb-exception add <server> | smb-exception remove <server> | smb-exception list";

/** Reads `chopin windows …`'s arguments, refusing any it doesn't take, or takes twice. */
export function parseWindowsCommand(args: string[]): WindowsCommand {
	let [action, ...rest] = args;
	let usage = () => new Error(WINDOWS_USAGE);
	// `--dev-programs <folder>`, a developer's: the programs to install from a folder, not a release.
	let devPrograms: string | undefined;
	let at = rest.indexOf("--dev-programs");
	if (at >= 0 && (action === "setup" || action === "uninstall")) {
		let folder = rest[at + 1];
		if (!folder || folder.startsWith("--") || !win32.isAbsolute(folder)) {
			throw new Error("--dev-programs takes the absolute path of a folder.");
		}
		devPrograms = folder;
		rest = rest.filter((_, index) => index !== at && index !== at + 1);
	}
	if (action === "setup") {
		let forUser: string | undefined;
		let named = rest.indexOf("--for");
		if (named >= 0) {
			let user = rest[named + 1];
			if (user === undefined || rest.lastIndexOf("--for") !== named) throw usage();
			if (!LOCAL_USER.test(user)) {
				throw new Error(
					`${user} isn't a local account's name: give it as <name>, .\\<name> or <computer>\\<name>.`,
				);
			}
			forUser = user;
			rest = rest.filter((_, index) => index !== named && index !== named + 1);
		}
		let blockNtlm = rest.length === 1 && rest[0] === "--block-ntlm";
		if (rest.length && !blockNtlm) throw usage();
		return {
			action,
			blockNtlm,
			...devPrograms ? { devPrograms } : {},
			...forUser === undefined ? {} : { forUser },
		};
	}
	if (action === "allow-ntlm" && (!rest.length || rest.length === 1 && rest[0] === "--force")) {
		return { action, force: rest.length === 1 };
	}
	if (action === "uninstall" && !rest.length) {
		return { action, ...devPrograms ? { devPrograms } : {} };
	}
	if (action === "smb-exception") {
		let [change, server, ...more] = rest;
		if (change === "list" && server === undefined) return { action: "smb-exception-list" };
		if ((change === "add" || change === "remove") && server !== undefined && !more.length) {
			if (!SERVER.test(server)) {
				throw new Error(
					`${server} isn't a server's name or address: give its exact name or address, without wildcards.`,
				);
			}
			return { action, change, server };
		}
	}
	throw usage();
}

/** What the elevated step is given in a folder of the person's own, which it trusts for nothing. */
type Given = {
	/** The setup script, checked by its SHA-256 before it runs. */
	script: string;
	/** The folder of the programs to install, and their SHA-256. */
	from?: string;
	programs?: Array<{ name: string; sha256: string }>;
	done(): void;
};

/**
 * Writes the setup script, and for `setup` and `uninstall` the programs this release of chopin
 * carries with the SHA-256 the build embedded, to a temporary folder of the person's. A developer's
 * `--dev-programs <folder>` takes the programs from that folder instead, checked against their own
 * SHA-256: said plainly, and never without the flag.
 */
async function given(withPrograms: boolean, devPrograms?: string): Promise<Given> {
	let work = mkdtempSync(join(tmpdir(), "chopin-setup-"));
	let done = () => rmSync(work, { recursive: true, force: true });
	try {
		let script = join(work, "setup.ps1");
		writeFileSync(script, SETUP_SCRIPT, "utf8");
		if (!withPrograms) return { script, done };
		if (devPrograms) {
			let programs = WINDOWS_PROGRAMS.map(name => {
				let path = join(devPrograms, name);
				if (!existsSync(path)) throw new Error(`There is no ${name} in ${devPrograms}.`);
				return { name, sha256: createHash("sha256").update(readFileSync(path)).digest("hex") };
			});
			console.log(
				`Developer mode: installing the programs in ${devPrograms}, checked against their own SHA-256, not a release's.`,
			);
			return { script, from: devPrograms, programs, done };
		}
		let hashes = typeof CHOPIN_WINDOWS_PROGRAM_HASHES === "string"
			? JSON.parse(CHOPIN_WINDOWS_PROGRAM_HASHES) as Record<string, string>
			: undefined;
		if (!Bun.isStandaloneExecutable || !hashes) {
			throw new Error(
				"This chopin carries no programs to install, as a release does. As a developer, give --dev-programs <folder> (apps/session-helper's release build).",
			);
		}
		let files = Bun.embeddedFiles as Array<Blob & { name: string }>;
		let programs = [];
		for (let name of WINDOWS_PROGRAMS) {
			let found = files.find(file => file.name.startsWith(name.replace(/\.exe$/, "")));
			let sha256 = hashes[name];
			if (!found || !sha256) {
				throw new Error(`This chopin carries no ${name}. Install chopin again from its release.`);
			}
			await Bun.write(join(work, name), found);
			programs.push({ name, sha256 });
		}
		return { script, from: work, programs, done };
	} catch (error) {
		done();
		throw error;
	}
}

/** What each step of the elevated script is, in the person's words. */
const STEPS: Record<string, string> = {
	check: "checking what it was asked",
	lock: "making sure no other Chopin setup runs at the same time",
	folder: "making C:\\Program Files\\Chopin chopin's own",
	stage: "checking the programs this chopin carries",
	programs: "putting the programs in place",
	helper: "the session helper",
	hns: "turning on the Host Networking Service (the Windows feature Containers-HNS)",
	network: "checking that Windows makes each launch a network of its own",
	projfs: "turning on the Projected File System",
	ntlm: "the NTLM setting for file shares",
	exception: "the file-share servers NTLM sign-ins are allowed to",
};

/** The NTLM setting in words. */
function ntlmWords(state: NtlmState) {
	return `${state.blockNtlm ? "refused" : "allowed"}${
		state.exceptions.length ? `, except to ${state.exceptions.join(", ")}` : ""
	}`;
}

/**
 * What the elevated script said it did, in the person's words, whether that was a refusal (nothing
 * done, which the exit code says), and whether it works only once Windows restarts.
 */
export function saidWords(
	said: ElevatedResult["said"][number],
	action: ElevatedRequest["action"],
	/** Whom the helper serves: the person who asked, or the user `--for` named. */
	who = "you",
): { line: string; refused?: boolean; restart?: boolean } {
	switch (said.c) {
		case "helper-installed":
			return { line: `Installed and started the session helper, for ${who}.` };
		case "helper-running":
			return { line: `The session helper was already installed and running, for ${who}.` };
		case "hns":
			return {
				line:
					`Turned on the Windows feature Containers-HNS, which gives each launch a network of its own${
						said.restart ? "; it works after Windows restarts" : ""
					}.`,
				...said.restart ? { restart: true } : {},
			};
		case "network":
			return { line: "Windows makes each launch a network of its own here." };
		case "network-restart":
			return {
				line:
					"Whether Windows makes each launch a network of its own is checked once Windows restarts.",
				restart: true,
			};
		case "projfs":
			return {
				line: `Turned on the Projected File System${
					said.restart ? "; it works after Windows restarts" : ""
				}.`,
				...said.restart ? { restart: true } : {},
			};
		case "ntlm-unsupported":
			return {
				line: action === "smb-exception"
					? "This Windows has no NTLM setting for file shares to change, so nothing changed."
					: "This Windows can't refuse NTLM sign-ins to file shares (it needs Windows 11 24H2 or later), so nothing changed: a launch could still write files to a share somewhere.",
			};
		case "ntlm-blocked":
			return {
				line:
					"NTLM sign-ins to file shares are refused now, except to the servers you add. `chopin windows allow-ntlm` puts back what was there before.",
			};
		case "ntlm-unrecorded":
			return {
				line:
					"chopin hasn't changed NTLM sign-ins to file shares on this Windows, so there's nothing to put back. Nothing changed.",
				refused: true,
			};
		case "ntlm-changed":
			return {
				line: `NTLM sign-ins to file shares were changed since chopin last set them: they are ${
					ntlmWords(said.now as NtlmState)
				} now. \`chopin windows allow-ntlm --force\` makes them ${
					ntlmWords(said.was as NtlmState)
				} again, as before chopin changed them, which undoes that change too. Nothing changed.`,
				refused: true,
			};
		case "ntlm-restored":
			return {
				line: `NTLM sign-ins to file shares are as they were before chopin changed them: ${
					ntlmWords(said as unknown as NtlmState)
				}.`,
			};
		case "exception-add":
			return {
				line: said.on
					? `NTLM sign-ins to ${said.server} are allowed again. A launch can reach it too.`
					: `${said.server} is on the list, which counts once NTLM sign-ins to file shares are refused (\`chopin windows setup --block-ntlm\`).`,
			};
		case "exception-remove":
			return {
				line: said.on
					? `NTLM sign-ins to ${said.server} are refused again.`
					: `${said.server} is off the list. NTLM sign-ins to file shares aren't refused on this Windows, though: \`chopin windows setup --block-ntlm\` refuses them.`,
			};
		case "uninstalled":
			return {
				line:
					`Removed the session helper and the checkout projection. The Projected File System stays on${
						said.recorded
							? ", and NTLM sign-ins to file shares stay as setup left them: `chopin windows allow-ntlm` puts them back"
							: ""
					}.`,
			};
		default:
			return { line: `(${said.c})` };
	}
}

/** A local account `--for` named, as Windows has it. */
type LocalAccount =
	| { local: false }
	| { local: true; found: false }
	| { local: true; found: true; name: string; sid: string; admin: boolean };

/**
 * The local account `user` names (`<name>`, `.\<name>` or `<computer>\<name>`): its name, its SID,
 * and whether it is in the Administrators group, as Windows' account manager says.
 */
function localAccount(user: string) {
	return powershellJson<LocalAccount>(
		[
			"Add-Type -AssemblyName System.DirectoryServices.AccountManagement",
			"$n = \"$($in.user)\"; $parts = $n -split '\\\\', 2",
			"if ($parts.Count -eq 2) { if ($parts[0] -ne '.' -and $parts[0] -ne [Environment]::MachineName) { @{ local = $false } | ConvertTo-Json -Compress; return }; $n = $parts[1] }",
			"$c = [DirectoryServices.AccountManagement.PrincipalContext]::new([DirectoryServices.AccountManagement.ContextType]::Machine)",
			"$u = [DirectoryServices.AccountManagement.UserPrincipal]::FindByIdentity($c, [DirectoryServices.AccountManagement.IdentityType]::SamAccountName, $n)",
			"if (-not $u) { @{ local = $true; found = $false } | ConvertTo-Json -Compress; return }",
			"@{ local = $true; found = $true; name = $u.SamAccountName; sid = $u.Sid.Value; "
			+ "admin = [bool](@($u.GetGroups() | ForEach-Object { $_.Sid.Value }) -contains 'S-1-5-32-544') } | ConvertTo-Json -Compress",
		].join("; "),
		{ user },
	);
}

/**
 * The user `--for` names, refused unless it is a local account of this computer and not an
 * administrator: the session helper serves it, and a pool machine runs chopin as it.
 */
async function forAccount(user: string) {
	let account = await localAccount(user);
	if (!account.local) {
		throw new Error(
			`${user} isn't a local account of this computer. chopin windows setup --for sets chopin up for a local user of its own: give that user's name.`,
		);
	}
	if (!account.found) throw new Error(`This computer has no local account named ${user}.`);
	if (account.admin) {
		throw new Error(
			`${account.name} is an administrator of this computer. chopin runs as a local user that isn't one: take ${account.name} out of the Administrators group, or give another user.`,
		);
	}
	return { name: account.name, sid: account.sid };
}

/** `ERROR_CANCELLED`'s exit, for a person who said no to Windows' prompt. */
export const DECLINED_EXIT = 2;

/**
 * `ERROR_SUCCESS_REBOOT_REQUIRED`'s exit, as Windows' own installers end: done, and what it turned
 * on works once Windows restarts, which setup never does itself.
 */
export const RESTART_EXIT = 3010;

/** The `chopin windows setup` command as it was given, for the person to run again. */
export function setupCommand(command: Extract<WindowsCommand, { action: "setup" }>) {
	let quoted = (word: string) => /\s/.test(word) ? `"${word}"` : word;
	return [
		"chopin windows setup",
		...command.forUser === undefined ? [] : [`--for ${quoted(command.forUser)}`],
		...command.blockNtlm ? ["--block-ntlm"] : [],
		...command.devPrograms === undefined ? [] : [`--dev-programs ${quoted(command.devPrograms)}`],
	].join(" ");
}

/**
 * What the elevated step's result says, line by line in the person's words (`error` for standard
 * error), and the exit code it ends with: 1 when it was refused or stopped, `RESTART_EXIT` when what
 * it turned on needs Windows to restart, after which `again`, the command as it was given, runs
 * again; else 0.
 */
export function elevatedOutcome(
	result: ElevatedResult,
	action: ElevatedRequest["action"],
	who?: string,
	again = "chopin windows setup",
): { lines: Array<{ text: string; error?: true }>; code: number } {
	let lines: Array<{ text: string; error?: true }> = [];
	let refused = false;
	let restart = false;
	for (let said of result.said) {
		let words = saidWords(said, action, who);
		if (words.restart) restart = true;
		if (words.refused) {
			refused = true;
			lines.push({ text: words.line, error: true });
		} else lines.push({ text: words.line });
	}
	if (!result.failed) {
		if (refused) return { lines, code: 1 };
		if (!restart) return { lines, code: 0 };
		lines.push({ text: `Restart Windows to finish setting up, then run \`${again}\` again.` });
		return { lines, code: RESTART_EXIT };
	}
	lines.push({
		text: `It stopped at ${STEPS[result.failed] ?? result.failed}: ${result.error}`,
		error: true,
	});
	let done = result.done.filter(step => step !== "check").map(step => STEPS[step] ?? step);
	let left = result.left.map(step => STEPS[step] ?? step);
	if (done.length) lines.push({ text: `Done: ${done.join("; ")}.`, error: true });
	if (left.length) {
		lines.push({
			text: `Not done: ${left.join("; ")}. Running the same command again finishes it.`,
			error: true,
		});
	}
	return { lines, code: 1 };
}

/**
 * Asks Windows to run the elevated step for `request` (see `windows-setup-elevated.ts`), which the
 * person allows or not, and says what it did; a chopin elevated already runs it itself, with no
 * prompt. The session helper serves `owner`: the person who asked, unless `--for` named another.
 * Answers the exit code.
 */
async function elevate(
	request: Omit<ElevatedRequest, "nonce" | "steps" | "system32" | "owner">,
	info: MachineInfo,
	owner: { sid: string; name?: string } = { sid: info.sid },
	/** The command as it was given, which a restart asks to run again. */
	again?: string,
): Promise<number> {
	let system32 = systemDirectory();
	let full: ElevatedRequest = {
		...request,
		nonce: randomBytes(16).toString("hex"),
		steps: elevatedSteps(request),
		system32,
		owner: owner.sid,
	};
	let ran = await (info.elevated ? runElevated : runAsAdministrator)(
		windowsPowerShell(system32),
		elevatedParameters(full),
		system32,
	);
	if (ran.declined) {
		console.error(
			"Windows setup needs an administrator's approval, which wasn't given, so nothing was changed.",
		);
		return DECLINED_EXIT;
	}
	if (ran.code === 4) {
		console.error(
			"The setup script chopin wrote was changed before Windows ran it, so nothing was changed.",
		);
		return 1;
	}
	// Before C:\Program Files\Chopin is chopin's, the elevated step has nowhere to say why it stopped.
	if (ran.code === 5) {
		console.error(
			"Windows' PowerShell refused what chopin asked of it, so nothing was changed. Install chopin again from its release, then run the same command again.",
		);
		return 1;
	}
	if (ran.code === 6) {
		console.error(
			"chopin couldn't make C:\\Program Files\\Chopin its own: it, or Program Files, is a link, or something there stopped it. Have an administrator look at that folder, then run the same command again.",
		);
		return 1;
	}
	// Written by the elevated step alone, for this person alone, who deletes it once read.
	let file = join(info.programFiles, "Chopin", "setup", `${full.nonce}.json`);
	let result: ElevatedResult | undefined;
	try {
		result = JSON.parse(readFileSync(file, "utf8")) as ElevatedResult;
		rmSync(file, { force: true });
	} catch { /* It ended before it could say. */ }
	if (!result) {
		console.error(
			`Windows' PowerShell ended (exit ${ran.code}) before it could say what it did, so chopin can't tell what changed. Run the same command again.`,
		);
		return 1;
	}
	let outcome = elevatedOutcome(result, request.action, owner.name, again);
	for (let line of outcome.lines) {
		if (line.error) console.error(line.text);
		else console.log(line.text);
	}
	return outcome.code;
}

/** `chopin windows …`: the one-time setup, its undoing, and the file-share exceptions. */
export async function windowsCommand(args: string[]): Promise<void> {
	if (process.platform !== "win32") throw new Error("chopin windows runs on Windows only.");
	let command = parseWindowsCommand(args);
	let info = await machineInfo();
	if (command.action === "smb-exception-list") {
		let smb = info.smb;
		if (smb.state === "unreadable") {
			console.error(`The NTLM setting for file shares couldn't be read (${smb.error}).`);
			setExitCode(1);
			return;
		}
		console.log(
			smb.state === "unsupported"
				? "This Windows has no NTLM setting for file shares."
				: smb.exceptions.length
				? smb.exceptions.join("\n")
				: "No servers are excepted.",
		);
		return;
	}
	if (command.action === "smb-exception" && info.smb.state === "unsupported") {
		console.log("This Windows has no NTLM setting for file shares to change, so nothing changed.");
		return;
	}
	if (command.action === "allow-ntlm" && !info.ntlmRecorded) {
		console.error(saidWords({ c: "ntlm-unrecorded" }, "allow-ntlm").line);
		setExitCode(1);
		return;
	}
	let forUser = command.action === "setup" ? command.forUser : undefined;
	if (command.action === "setup" && forUser === undefined && info.elevated) {
		throw new Error(
			"Run chopin windows setup from your own shell, not an elevated one: the session helper serves whoever runs it, and Windows asks an administrator to approve the setup. To set it up for a local user of chopin's own from an administrator's shell, give --for <user>.",
		);
	}
	if (forUser !== undefined && !info.elevated) {
		throw new Error(
			"chopin windows setup --for <user> runs in an administrator's elevated shell, or as SYSTEM, where Windows asks nothing. Run it there, or run chopin windows setup from that user's own shell.",
		);
	}
	// Before anything is written or asked of Windows.
	let owner = forUser === undefined ? undefined : await forAccount(forUser);
	let withPrograms = command.action === "setup" || command.action === "uninstall";
	let files = await given(
		withPrograms,
		withPrograms && "devPrograms" in command ? command.devPrograms : undefined,
	);
	let code: number;
	try {
		let base = {
			script: files.script,
			...files.from ? { from: files.from, programs: files.programs } : {},
		};
		code = await elevate(
			command.action === "setup"
				? { ...base, action: "setup", ...command.blockNtlm ? { blockNtlm: true } : {} }
				: command.action === "uninstall"
				? { ...base, action: "uninstall" }
				: command.action === "allow-ntlm"
				? { ...base, action: "allow-ntlm", ...command.force ? { force: true } : {} }
				: { ...base, action: "smb-exception", change: command.change, server: command.server },
			info,
			owner,
			command.action === "setup" ? setupCommand(command) : undefined,
		);
	} finally {
		files.done();
	}
	if (code !== 0) setExitCode(code);
}
