import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync } from "node:fs";
import {
	appendFile,
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, join, sep } from "node:path";
import { clearLeftovers, takeLock, tryLock } from "./file-lock";
import {
	cached,
	type Downloader,
	imageName,
	type ImageRecipe,
	installInputs,
	NODE_RELEASE,
} from "./images";
import { processStart, type StartProbe } from "./workspace";
import { background } from "./background";
import { notPrepared } from "./mxc-tools";

/** The Node.js every Windows tools directory runs its agent on: the Linux images' version, for Windows. */
export const NODE_WINDOWS_RELEASE = {
	version: NODE_RELEASE.version,
	file: `node-v${NODE_RELEASE.version}-win-x64.zip`,
	sha256: "e612af99f626ab415ea225af6bce5c971feb448cb5cae250bb1c3fa50c5f7d9f",
} as const;

/**
 * Git for Windows, with the Git Bash an agent's `bash` tool runs: its whole tree as a tarball, which
 * Windows' own `tar` unpacks, hard links and all, by SHA-256.
 */
export const GIT_WINDOWS_RELEASE = {
	version: "2.56.1.2",
	url:
		"https://github.com/git-for-windows/git/releases/download/v2.56.1.windows.2/Git-2.56.1.2-64-bit.tar.bz2",
	sha256: "72af905d9b890c0d3f9d5107dad790cc9a6218d9fd66514556cb790e5ea91875",
} as const;

function defaultSystemRoot() {
	return process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows";
}

function defaultProgramData() {
	return process.env.ProgramData || process.env.PROGRAMDATA || "C:\\ProgramData";
}

/**
 * A connector's shared folder in ProgramData, named by its state directory: holds `tools\` beside
 * per-launch folders (`launches\`, `planners\`). Not under the user's profile, which the separate
 * account an isolation session runs as can't read.
 */
export function windowsChopinRoot(base: string, programData = defaultProgramData()) {
	return join(programData, `chopin-${createHash("sha256").update(base).digest("hex").slice(0, 8)}`);
}

/**
 * Where a connector keeps its Windows tools directories: its own `tools` subfolder under
 * `windowsChopinRoot(base)`, separate from `launches\` and other connector data so pruning and ACL
 * changes on tools never touch anything else.
 */
export function windowsToolsRoot(base: string, programData = defaultProgramData()) {
	return join(windowsChopinRoot(base, programData), "tools");
}

/** Subfolders inside a Windows tools root: finished directories, build staging, and connector metadata. */
function layoutOf(root: string) {
	return {
		ready: join(root, "ready"),
		stage: join(root, "stage"),
		meta: join(root, "meta"),
	};
}

/**
 * Why `name` is not a path component Windows Win32 APIs can round-trip without `\\?\`, or undefined
 * when it is valid. Rejects trailing ASCII spaces or dots, reserved DOS device names (bare or with
 * extensions), control characters, and reserved Win32 characters.
 */
export function invalidWindowsName(name: string): string | undefined {
	if (!name || name === "." || name === "..") return "empty or relative component";
	if (name.endsWith(" ")) return "ends with a space";
	if (name.endsWith(".")) return "ends with a dot";
	for (let index = 0; index < name.length; index++) {
		let code = name.charCodeAt(index);
		if (code < 0x20) return "contains a control character";
	}
	if (/[<>:"/\\|?*]/.test(name)) return "contains a character Windows forbids in filenames";
	let stem = name.split(".")[0]!.replace(/ +$/, "").toUpperCase();
	if (/^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9\u00b9\u00b2\u00b3])$/.test(stem)) {
		return "is a reserved Windows device name";
	}
	return undefined;
}

/**
 * The build that makes `recipe`'s tools directory, run by Windows PowerShell 5.1 in a session of
 * its own whose agent user may write the directory and its scratch, once the connector has unpacked
 * Node and Git for Windows into it. Each install command is checked as PowerShell, then invoked as
 * its own step script (`& $chopin_step`) so an `exit 0` ends only that command instead of silently
 * skipping later commands, while environment variables and working directory persist and a throw or
 * nonzero exit stops the build naming the command.
 */
export function windowsBuildScript(recipe: ImageRecipe): string {
	let count = recipe.install.length;
	let commands = recipe.install.map(command =>
		`'${Buffer.from(command, "utf8").toString("base64")}'`
	);
	return [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
		"if ($env:HTTPS_PROXY) {",
		"\t$global:PSDefaultParameterValues['Invoke-WebRequest:Proxy'] = $env:HTTPS_PROXY",
		"\t$global:PSDefaultParameterValues['Invoke-RestMethod:Proxy'] = $env:HTTPS_PROXY",
		"\t[Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy($env:HTTPS_PROXY, $true)",
		"}",
		'function chopin-fail([string]$words, [int]$code = 1) { [Console]::Error.WriteLine("chopin: $words"); exit $code }',
		"& node --version",
		'if ($LASTEXITCODE -ne 0) { chopin-fail "Node doesn\'t run (exit $LASTEXITCODE)" }',
		"& git --version",
		'if ($LASTEXITCODE -ne 0) { chopin-fail "git doesn\'t run (exit $LASTEXITCODE)" }',
		`$chopin_commands = @(${commands.join(", ")})`,
		`for ($chopin_at = 1; $chopin_at -le ${count}; $chopin_at++) {`,
		"\t$chopin_source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($chopin_commands[$chopin_at - 1]))",
		`\ttry { [void][scriptblock]::Create($chopin_source) } catch { chopin-fail "install command $chopin_at of ${count} isn't PowerShell: $($_.Exception.Message)" }`,
		"\t$chopin_step = Join-Path $env:TEMP (\"chopin-step-$chopin_at-\" + [guid]::NewGuid().ToString('N') + '.ps1')",
		"\t[IO.File]::WriteAllText($chopin_step, $chopin_source, [Text.UTF8Encoding]::new($true))",
		"\t$global:LASTEXITCODE = 0",
		"\ttry {",
		"\t\t& $chopin_step",
		`\t} catch { chopin-fail "install command $chopin_at of ${count} failed: $($_.Exception.Message)" }`,
		"\tfinally { Remove-Item -LiteralPath $chopin_step -Force -ErrorAction SilentlyContinue }",
		`\tif ($global:LASTEXITCODE -ne 0) { chopin-fail "install command $chopin_at of ${count} failed (exit $global:LASTEXITCODE)" $global:LASTEXITCODE }`,
		"}",
		"exit 0",
	].join("\r\n");
}

/**
 * A tools directory's key: what it is made from, which a change of any part of changes. Its Node.js
 * and Git for Windows, its install commands, what the folder they read holds (`from`, its
 * `installInputs` digest) and the build that runs them. Sixteen hex digits, short for Windows'
 * limits on a path's length.
 */
export function windowsToolsKey(recipe: ImageRecipe, from?: string): string {
	return createHash("sha256")
		.update(JSON.stringify({
			engine: "windows-tools",
			node: NODE_WINDOWS_RELEASE.sha256,
			git: GIT_WINDOWS_RELEASE.sha256,
			install: recipe.install,
			...from === undefined ? {} : { from },
			build: windowsBuildScript(recipe),
		}))
		.digest("hex")
		.slice(0, 16);
}

/** What a session of a tools directory is given (see `windowsToolsStore`). */
export type WindowsTools = {
	key: string;
	/** The directory, read-only to every session. */
	root: string;
	/** Folders put first on a session's PATH, in order. */
	path: string[];
	/** Variables every session gets, from the directory's `.chopin\env.json`. */
	environment: Record<string, string>;
	/** Writable homes a session gets, seeded from the directory (see `seedHomes`). */
	homes: Record<string, Home>;
};

/** A writable home: the folder of the directory it is seeded from, and its parts linked, not copied. */
export type Home = { from: string; link: string[] };

/** What the build of a tools directory recorded in `<root>\meta\<key>.json`. */
type ToolsRecord = {
	key: string;
	path: string[];
	environment: Record<string, string>;
	homes: Record<string, Home>;
	programs: string[];
	recipes?: ImageRecipe[];
	node?: string;
	git?: string;
};

/** The variables the directory may not set: the session's own, Windows defaults, and proxy rules. */
const RESERVED = new Set([
	"PATH",
	"PATHEXT",
	"COMSPEC",
	"SYSTEMROOT",
	"SYSTEMDRIVE",
	"WINDIR",
	"PROGRAMDATA",
	"PROGRAMFILES",
	"COMMONPROGRAMFILES",
	"ALLUSERSPROFILE",
	"PUBLIC",
	"USERPROFILE",
	"USERNAME",
	"USERDOMAIN",
	"USERDOMAIN_ROAMINGPROFILE",
	"COMPUTERNAME",
	"OS",
	"PSMODULEPATH",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"HOME",
	"HOMEDRIVE",
	"HOMEPATH",
	"HTTPS_PROXY",
	"HTTP_PROXY",
	"NO_PROXY",
	"ALL_PROXY",
	"NODE_USE_ENV_PROXY",
]);

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `value` as a path inside the directory, by `/` or `\`, or why it isn't one. With `glob`, a part may
 * be `*`, any one part.
 */
function inside(value: string, what: string, glob = false): string {
	let parts = value.split(/[\\/]+/).filter(part => part !== "" && part !== ".");
	let wrong = !parts.length || /^[A-Za-z]:/.test(value) || /^[\\/]/.test(value)
		|| parts.some(part =>
			part === ".." || (!(glob && part === "*") && invalidWindowsName(part) !== undefined)
		);
	if (wrong) {
		throw new Error(
			`${what} names ${JSON.stringify(value)}, which isn't a folder inside the tools directory.`,
		);
	}
	return parts.join(sep);
}

/**
 * What the directory at `root` says of the sessions it is given, from what its install wrote under
 * `.chopin`: folders for PATH (`path.txt`), variables (`env.json`, `{image}` standing for the
 * directory) and writable homes (`homes.json`), each checked. Throws with the words of the first
 * thing wrong.
 */
export async function readToolsDeclarations(root: string) {
	let read = (name: string) => readFile(join(root, ".chopin", name), "utf8").catch(() => undefined);
	let folder = async (path: string, what: string) => {
		let info = await lstat(join(root, path)).catch(() => undefined);
		if (!info?.isDirectory() || info.isSymbolicLink()) {
			throw new Error(`${what} names ${path}, which the install didn't make as a folder.`);
		}
		return path;
	};
	let path: string[] = [];
	for (let line of (await read("path.txt"))?.split(/\r?\n/) ?? []) {
		if (line.trim()) {
			path.push(await folder(inside(line.trim(), ".chopin\\path.txt"), ".chopin\\path.txt"));
		}
	}
	let environment: Record<string, string> = {};
	let envNames = new Map<string, string>();
	let env = await read("env.json");
	if (env !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(env);
		} catch {
			throw new Error(".chopin\\env.json isn't JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(".chopin\\env.json isn't an object of variables.");
		}
		for (let [name, value] of Object.entries(parsed)) {
			let upper = name.toUpperCase();
			if (!NAME.test(name) || RESERVED.has(upper)) {
				throw new Error(`.chopin\\env.json sets ${name}, which a tools directory may not set.`);
			}
			let earlier = envNames.get(upper);
			if (earlier !== undefined) {
				throw new Error(`.chopin\\env.json sets ${name} twice (already set as ${earlier}).`);
			}
			if (typeof value !== "string") {
				throw new Error(`.chopin\\env.json gives ${name} a value that isn't text.`);
			}
			envNames.set(upper, name);
			environment[name] = value;
		}
	}
	let homes: Record<string, Home> = {};
	let homeNames = new Map<string, string>();
	let homesText = await read("homes.json");
	if (homesText !== undefined) {
		let parsed: unknown;
		try {
			parsed = JSON.parse(homesText);
		} catch {
			throw new Error(".chopin\\homes.json isn't JSON.");
		}
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error(".chopin\\homes.json isn't an object of homes.");
		}
		for (let [name, value] of Object.entries(parsed)) {
			let upper = name.toUpperCase();
			if (!NAME.test(name) || RESERVED.has(upper)) {
				throw new Error(`.chopin\\homes.json names ${name}, which a tools directory may not set.`);
			}
			let earlier = homeNames.get(upper);
			if (earlier !== undefined) {
				throw new Error(`.chopin\\homes.json names ${name} twice (already named ${earlier}).`);
			}
			let conflict = envNames.get(upper);
			if (conflict !== undefined && conflict !== name) {
				throw new Error(
					`.chopin\\homes.json names ${name}, which .chopin\\env.json already sets as ${conflict}.`,
				);
			}
			let home = value as { from?: unknown; link?: unknown };
			if (!home || typeof home.from !== "string") {
				throw new Error(`.chopin\\homes.json gives ${name} no folder (from) to seed it.`);
			}
			let link = home.link ?? [];
			if (!Array.isArray(link) || link.some(item => typeof item !== "string")) {
				throw new Error(`.chopin\\homes.json gives ${name} a link list that isn't text.`);
			}
			let from = await folder(
				inside(home.from, `.chopin\\homes.json's ${name}`),
				`.chopin\\homes.json's ${name}`,
			);
			homeNames.set(upper, name);
			homes[name] = {
				from,
				link: (link as string[]).map(item =>
					inside(item, `.chopin\\homes.json's ${name} link`, true)
				),
			};
		}
	}
	return { path, environment, homes };
}

/**
 * What a session's PATH starts with for the directory at `root` that declares `path`. Leaves
 * `git\usr\bin` off the Windows PATH so MSYS2 `tar`/`find`/`sort` don't shadow Windows' own in
 * System32; `git\bin\bash.exe` prepends `/usr/bin` inside Git Bash on its own.
 */
export function toolsPath(root: string, path: readonly string[]) {
	return [
		...path.map(item => join(root, item)),
		root,
		join(root, "node"),
		join(root, "git", "cmd"),
		join(root, "git", "bin"),
	];
}

/** What Windows runs a bare program name as, in the order it tries them. */
const PROGRAM_EXTENSIONS = [".com", ".exe", ".bat", ".cmd"];

/** Which of `programs` none of `folders` holds as a program Windows runs. */
export async function missingPrograms(folders: readonly string[], programs: readonly string[]) {
	let missing: string[] = [];
	for (let program of programs) {
		let found = false;
		for (let folder of folders) {
			for (let extension of PROGRAM_EXTENSIONS) {
				let names = program.toLowerCase().endsWith(extension)
					? [program]
					: [`${program}${extension}`];
				for (let name of names) {
					if ((await stat(join(folder, name)).catch(() => undefined))?.isFile()) found = true;
				}
			}
			if (found) break;
		}
		if (!found) missing.push(program);
	}
	return missing;
}

/** Windows' own folders a session's PATH ends with. */
export function windowsPath(systemRoot = defaultSystemRoot()) {
	return [
		join(systemRoot, "System32"),
		systemRoot,
		join(systemRoot, "System32", "Wbem"),
		join(systemRoot, "System32", "WindowsPowerShell", "v1.0"),
	];
}

/**
 * A tools build, run the way a launch runs: in an isolation session of its own, as its own agent
 * user, behind the helper's network compartment and with the proxy variables a launch gets.
 */
export type ToolsBuild = {
	/** The command line, as Windows parses one. */
	commandLine: string;
	cwd: string;
	/** Laid over the agent user's own environment. */
	environment: Record<string, string>;
	/**
	 * Lets the session's agent user, by its SID, change what the build writes. Called once the
	 * session is provisioned, before anything in it starts.
	 */
	lend(agentSid: string): Promise<void>;
};

/** Runs one build to its end, its session gone; resolves with its exit code and what it printed. */
export type ToolsRunner = (build: ToolsBuild) => Promise<{ code: number | null; output: string }>;

/** How the root's owner and access are made and checked (`icaclsAccess` on Windows). */
export type ToolsAccess = {
	/**
	 * Creates `root` (and its `ready`, `stage`, and `meta` layout, plus its `chopin-<id>` parent
	 * when applicable) without following links, verifies no path is a reparse point or owned by
	 * another user, and sets their protected ACLs. Throws, saying why, for a hijacked or
	 * foreign-owned path.
	 */
	secure(root: string): Promise<void>;
	/**
	 * Creates `directory` atomically with a protected private ACL (connector, SYSTEM, Administrators
	 * only — never readable by Users or app containers while building).
	 */
	prepare?(directory: string): Promise<void>;
	/**
	 * Lets the agent user `sid` change `folders` (Modify) and read `readOnly` folders (RX), without
	 * following links.
	 */
	lend(folders: string[], sid: string, readOnly?: string[]): Promise<void>;
	/**
	 * Inspects `from` handle-relatively without modifying it (refusing reparse points,
	 * unroundtrippable Win32 names, unexpected staging write/ACL grants, external hard links, and
	 * foreign open handles), copies file contents (main data stream only, no hard links, no copied
	 * ACLs) into a fresh private temporary directory beside `into`, verifies sizes and SHA-256
	 * hashes, normalizes ownership, atomically renames into `into` while still private (retrying
	 * transient scanner locks), unprotects `into` to inherit `ready\`'s read-only policy, and
	 * verifies every published entry's descriptor. Throws, saying why, when it can't.
	 */
	publish(from: string, into: string, agentSid?: string): Promise<void>;
	/** Removes `path` recursively without following links, supporting extended-length `\\?\` paths. */
	remove?(path: string): Promise<void>;
};

export type WindowsToolsOptions = {
	/** The connector's state directory, where downloads are cached. */
	base: string;
	/** Where the directories are kept (`windowsToolsRoot`). */
	root: string;
	run: ToolsRunner;
	download: Downloader;
	access: ToolsAccess;
	/** Hears that a directory is being built, which takes minutes: the recipes it is for. */
	building?: (recipes: ImageRecipe[]) => void;
	/** Hears that another chopin is building or checking one, and waits for it. */
	waiting?: (recipes: ImageRecipe[]) => void;
	/** Hears about non-fatal warnings, such as a locked `.dead-*` leftover an admin must clean up. */
	warn?: (message: string) => void;
	/** How a lock's process is read (`processStart`). */
	probe?: StartProbe;
	/** Windows' own folder; the host's unless said. */
	systemRoot?: string;
	/** The Node.js and Git for Windows archives a build unpacks; the pinned ones unless said. */
	pins?: { node: Pin; git: Pin };
	/** Unpacks them (`windowsTar`). */
	unpack?: Unpacker;
	/** Ends the sessions chopins that are gone left running, before what their builds left is cleared. */
	sweep?: () => Promise<void>;
	/**
	 * A pool machine prepared for its image (`chopin init`): it builds no directory, and refuses to
	 * start when one isn't there.
	 */
	prepared?: boolean;
};

/** Unpacks an archive into a folder. */
export type Unpacker = (archive: string, into: string) => Promise<void>;

/**
 * Unpacks with Windows' own `tar` (bsdtar), which reads `.zip` and `.tar.bz2`, hard links included.
 * Symbolic links are left out: making one takes a privilege a standard user doesn't have, and the
 * ones Git for Windows carries (`dev/fd`, `etc/mtab`) name POSIX paths its runtime emulates.
 */
export function windowsTar(systemRoot = defaultSystemRoot()): Unpacker {
	let tar = join(systemRoot, "System32", "tar.exe");
	return async (archive, into) => {
		let links = symbolicLinks(await runTar(tar, ["-tvf", archive], archive));
		await runTar(
			tar,
			["-xf", archive, "-C", into, ...links.flatMap(name => ["--exclude", name])],
			archive,
		);
	};
}

/** The names of the symbolic links in a `tar -tv` listing. */
export function symbolicLinks(listing: string): string[] {
	return listing.split(/\r?\n/).flatMap(line => {
		let link = /^l\S*\s+\d+\s+\S+\s+\S+\s+\d+\s+\S+\s+\d+\s+\S+\s(.+?) -> /.exec(line);
		return link ? [link[1]!] : [];
	});
}

/** Runs `tar` and resolves with what it printed, or says what went wrong. */
function runTar(tar: string, args: string[], archive: string) {
	return new Promise<string>((resolve, reject) => {
		let child = spawn(tar, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
		let output = "";
		let errors = "";
		child.stdout.on("data", chunk => output += chunk);
		child.stderr.on("data", chunk => errors += chunk);
		child.once("error", reject);
		child.once("close", code =>
			code === 0
				? resolve(output)
				: reject(new Error(`tar couldn't unpack ${archive}: ${errors.trim().slice(-2000)}`)));
	});
}

/** An archive a build downloads, checked by its SHA-256. */
export type Pin = { url: string; sha256: string };

/** The archives every build unpacks: the pinned Node.js and Git for Windows. */
export const WINDOWS_TOOLS_PINS = {
	node: {
		url: `https://nodejs.org/dist/v${NODE_WINDOWS_RELEASE.version}/${NODE_WINDOWS_RELEASE.file}`,
		sha256: NODE_WINDOWS_RELEASE.sha256,
	},
	git: { url: GIT_WINDOWS_RELEASE.url, sha256: GIT_WINDOWS_RELEASE.sha256 },
} as const;

/** The tools directories a machine's sessions run with (see `windowsToolsStore`). */
export type WindowsToolsStore = {
	/** Every directory, made where it isn't, by program; fails with the words of a build that failed. */
	ready(): Promise<Map<string, WindowsTools>>;
	/** Whether a session of `program` has a directory here. */
	has(program: string): boolean;
	/** `program`'s directory as it is on disk now, checked for its programs, or undefined if it isn't. */
	found(program: string): WindowsTools | undefined;
	/**
	 * `program`'s directory: found, or made. Every caller that asks while it is being made waits on that
	 * one build, and a build that fails fails them all with its words.
	 */
	tools(program: string): Promise<WindowsTools>;
	/** The directories' keys, which pruning keeps. */
	keys(): string[];
};

function sentence(text: string) {
	return text.charAt(0).toUpperCase() + text.slice(1);
}

function isRetryableWindowsFsError(error: unknown) {
	let code = (error as NodeJS.ErrnoException | undefined)?.code;
	return code === "EPERM" || code === "EACCES" || code === "EBUSY";
}

/**
 * Writes `<root>\meta\<key>.json` whole: a chopin reads the record before it or after it, never
 * half. Retries Windows sharing collisions (`EPERM`/`EACCES`/`EBUSY`) when overwriting a record
 * another chopin concurrently reads.
 */
async function writeRecord(
	root: string,
	key: string,
	record: ToolsRecord,
	ops: { rename?: typeof rename } = {},
) {
	let renameFile = ops.rename ?? rename;
	let meta = layoutOf(root).meta;
	let temporary = join(meta, `${key}.json-${process.pid}-${randomBytes(4).toString("hex")}`);
	let destination = join(meta, `${key}.json`);
	await writeFile(temporary, JSON.stringify(record));
	try {
		for (let attempt = 0;; attempt++) {
			try {
				await renameFile(temporary, destination);
				return;
			} catch (error) {
				if (!isRetryableWindowsFsError(error) || attempt >= 10) throw error;
				await Bun.sleep(Math.min(10 * 2 ** attempt, 250));
			}
		}
	} catch (error) {
		await rm(temporary, { force: true }).catch(() => {});
		throw error;
	}
}

function toolsOf(root: string, record: ToolsRecord): WindowsTools {
	let directory = join(layoutOf(root).ready, record.key);
	return {
		key: record.key,
		root: directory,
		path: toolsPath(directory, record.path),
		environment: Object.fromEntries(
			Object.entries(record.environment).map((
				[name, value],
			) => [name, value.replaceAll("{image}", directory)]),
		),
		homes: record.homes,
	};
}

/** The directory `<root>\ready\<key>`, as its build recorded it in `<root>\meta\<key>.json`. */
function recorded(root: string, key: string): ToolsRecord | undefined {
	try {
		let { meta, ready } = layoutOf(root);
		let record = JSON.parse(readFileSync(join(meta, `${key}.json`), "utf8")) as ToolsRecord;
		if (record.key !== key || !Array.isArray(record.path) || !Array.isArray(record.programs)) {
			return undefined;
		}
		let info = lstatSync(join(ready, key));
		if (!info.isDirectory() || info.isSymbolicLink()) return undefined;
		return { ...record, environment: record.environment ?? {}, homes: record.homes ?? {} };
	} catch {
		return undefined;
	}
}

let reparseCheck: Promise<((path: string) => boolean) | undefined> | undefined;

function windowsReparseCheck() {
	if (process.platform !== "win32" || typeof Bun === "undefined") return Promise.resolve(undefined);
	return reparseCheck ??= import("./windows-host").then(mod => mod.isReparsePoint, () => undefined);
}

/** Non-following existence check: true even for dangling junctions or reparse points. */
async function pathExists(path: string): Promise<boolean> {
	let isReparse = await windowsReparseCheck();
	if (isReparse?.(path)) return true;
	return lstat(path).then(() => true, () => false);
}

/** Ensures a directory exists without following a symlink or Windows reparse point at `path`. */
async function ensureNonLinkDir(path: string) {
	let isReparse = await windowsReparseCheck();
	if (isReparse?.(path)) throw new Error(`${path} is a reparse point, not a real directory.`);
	try {
		let info = await lstat(path);
		if (info.isSymbolicLink() || !info.isDirectory()) {
			throw new Error(`${path} is not a real directory.`);
		}
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		await mkdir(path, { recursive: true });
	}
}

/**
 * The tools directory each program of `recipes` runs with: one per key, so recipes with the same
 * install share one, built once and checked for all their programs. A directory is found at
 * `<root>\ready\<key>` if it was built before, and checked for any program it wasn't checked for
 * then; otherwise it is built inside private staging (`<root>\stage\<key>.build\out`) and
 * published by copying verified file contents into fresh connector-owned files under
 * `<root>\ready\<key>.tmp-*`, atomically renaming into `<root>\ready\<key>` while private,
 * unprotecting to inherit `ready\`'s read-only policy, and verifying every published entry before
 * writing `<root>\meta\<key>.json` (so recipes should stay relocatable or reference `{image}` in
 * `.chopin\env.json` rather than baking `$env:npm_config_prefix`). One build of a key runs at a
 * time: in this process every caller shares the one under way, and across chopins on a root one
 * holds `<root>\meta\<key>.lock`.
 */
export async function windowsToolsStore(
	recipes: Map<string, ImageRecipe>,
	options: WindowsToolsOptions,
): Promise<WindowsToolsStore> {
	// Secure creates and verifies the root (and parent/subfolders) BEFORE any filesystem call on it.
	await options.access.secure(options.root);
	let layout = layoutOf(options.root);
	for (let folder of [options.root, layout.ready, layout.stage, layout.meta]) {
		await ensureNonLinkDir(folder);
	}
	let groups = new Map<string, { recipes: ImageRecipe[]; programs: string[]; inputs?: string }>();
	for (let [program, recipe] of recipes) {
		let inputs = recipe.from === undefined
			? undefined
			: await installInputs(recipe.from).catch(error => {
				throw new Error(
					`Couldn't read ${recipe.from}, the folder --install-from names for ${recipe.name}'s tools: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
		let key = windowsToolsKey(recipe, inputs);
		let group = groups.get(key) ?? { recipes: [], programs: [], ...inputs ? { inputs } : {} };
		group.recipes.push(recipe);
		group.programs.push(program);
		groups.set(key, group);
	}
	let keyOf = new Map(
		[...groups].flatMap(([key, group]) => group.programs.map(program => [program, key] as const)),
	);
	let flights = new Map<string, Promise<WindowsTools>>();
	let made = (key: string) => {
		let flight = flights.get(key);
		if (!flight) {
			let group = groups.get(key)!;
			flight = ensureTools(key, group.recipes, group.inputs, options);
			let done = () => flights.delete(key);
			background("forget a tools build", flight.then(done, done));
			flights.set(key, flight);
		}
		return flight;
	};
	let found = (program: string) => {
		let key = keyOf.get(program);
		if (key === undefined || flights.has(key)) return undefined;
		let record = recorded(options.root, key);
		let wanted = groups.get(key)!.recipes.flatMap(recipe => recipe.programs);
		return record && wanted.every(item => record.programs.includes(item))
			? toolsOf(options.root, record)
			: undefined;
	};
	return {
		async ready() {
			let all = new Map<string, WindowsTools>();
			for (let [key, group] of groups) {
				let tools = await made(key);
				for (let program of group.programs) all.set(program, tools);
			}
			return all;
		},
		has: program => keyOf.has(program),
		found,
		async tools(program) {
			let key = keyOf.get(program);
			if (key === undefined) throw new Error(`No recipe makes tools with ${program}.`);
			return found(program) ?? await made(key);
		},
		keys: () => [...groups.keys()],
	};
}

/** The words of a build's last lines, for a failure. */
function lastLines(output: string) {
	return output.trim().split(/\r?\n/).slice(-12).join("\n");
}

/**
 * The command line Windows PowerShell runs `script` with, passed via `-EncodedCommand` so `script`
 * is immune to `cmd /c` outer-quote stripping, `%VAR%` expansion, spaces, ampersands, and
 * PowerShell 5.1 Unicode quote delimiters whether invoked directly or through `cmd /c`.
 */
export function powershellCommand(script: string, systemRoot = "C:\\Windows") {
	let powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	let scriptB64 = Buffer.from(script, "utf8").toString("base64");
	let runner = [
		"$ProgressPreference = 'SilentlyContinue'",
		"$ErrorActionPreference = 'Stop'",
		"$global:LASTEXITCODE = 0",
		`& ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${scriptB64}')))`,
		"exit $global:LASTEXITCODE",
	].join("; ");
	let encoded = Buffer.from(runner, "utf16le").toString("base64");
	return `${
		commandWord(powershell)
	} -NoProfile -NonInteractive -OutputFormat Text -ExecutionPolicy Bypass -EncodedCommand ${encoded}`;
}

/** Quotes an executable path only when needed; `-EncodedCommand` ensures the line never ends in `"`. */
function commandWord(path: string) {
	return /^[^\s"&|<>^()%!,;=]+$/.test(path) ? path : `"${path}"`;
}

async function removeTree(path: string, access?: ToolsAccess) {
	if (access?.remove) {
		await access.remove(path);
		return;
	}
	await rm(path, { recursive: true, force: true });
}

async function ensureTools(
	key: string,
	recipes: ImageRecipe[],
	inputs: string | undefined,
	options: WindowsToolsOptions,
): Promise<WindowsTools> {
	let programs = [...new Set(recipes.flatMap(recipe => recipe.programs))];
	let name = imageName(recipes).replace(/image/g, "tools");
	let root = options.root;
	let { ready, stage, meta } = layoutOf(root);
	let systemRoot = options.systemRoot ?? defaultSystemRoot();
	let warn = options.warn ?? ((message: string) => console.warn(message));
	let probe = options.probe ?? processStart();
	let release = await takeLock(join(meta, `${key}.lock`), {
		probe,
		waiting: () => options.waiting?.(recipes),
	});
	let directory = join(ready, key);
	let stageBuild = join(stage, `${key}.build`);
	let stageOut = join(stageBuild, "out");
	let stageWork = join(stageBuild, "work");
	let given = join(stage, `${key}.in`);
	try {
		let found = recorded(root, key);
		if (found) {
			let unchecked = programs.filter(program => !found.programs.includes(program));
			if (!unchecked.length) return toolsOf(root, found);
			let tools = toolsOf(root, found);
			let missing = await missingPrograms([...tools.path, ...windowsPath(systemRoot)], unchecked);
			if (missing.length) {
				throw new Error(
					`${sentence(name)} has no ${missing.join(" or ")}: check its install commands.`,
				);
			}
			await writeRecord(root, key, { ...found, programs: [...found.programs, ...unchecked] });
			return tools;
		}
		if (options.prepared) throw new Error(notPrepared(name));
		options.building?.(recipes);
		// What a build that didn't finish left: never a directory's record, so never in use. Its
		// session may have outlived its chopin and still hold it, so such sessions end first.
		// Uses non-following checks so a dangling junction still triggers sweep and cleanup.
		let staleTmps = (await readdir(ready).catch(() => [] as string[]))
			.filter(entry => entry.startsWith(`${key}.tmp-`))
			.map(entry => join(ready, entry));
		let left = [directory, ...staleTmps, stageBuild, given];
		let hasLeftover = false;
		for (let path of left) {
			if (await pathExists(path)) {
				hasLeftover = true;
				break;
			}
		}
		if (hasLeftover) await options.sweep?.();
		for (let path of left) await setAside(path, options.access, warn);
		// The build writes ONLY inside private staging (`stage\<key>.build`); nothing in-progress
		// ever lives under `ready\`.
		if (options.access.prepare) await options.access.prepare(stageBuild);
		else await mkdir(stageBuild);
		await mkdir(stageOut);
		await mkdir(stageWork);
		await mkdir(given);
		let recipe = recipes[0]!;
		// Node and Git for Windows, checked by their SHA-256, are unpacked here by Windows' own tar:
		// nothing of theirs runs until the build does, in its session.
		let pins = options.pins ?? WINDOWS_TOOLS_PINS;
		let unpack = options.unpack ?? windowsTar(systemRoot);
		let node = await cached(options.base, pins.node.url, pins.node.sha256, options.download);
		let unpacked = join(stageWork, "node-unpacked");
		await mkdir(unpacked);
		await unpack(node, unpacked);
		let [top, ...more] = await readdir(unpacked);
		if (!top || more.length) {
			throw new Error("The Node.js archive isn't one folder, as the pinned one is.");
		}
		await rename(join(unpacked, top), join(stageOut, "node"));
		await removeTree(unpacked, options.access);
		let git = await cached(options.base, pins.git.url, pins.git.sha256, options.download);
		await mkdir(join(stageOut, "git"));
		await unpack(git, join(stageOut, "git"));
		// The repositories a session clones are its own, whoever Windows says owns their folders.
		await mkdir(join(stageOut, "git", "etc"), { recursive: true });
		await appendFile(join(stageOut, "git", "etc", "gitconfig"), "\n[safe]\n\tdirectory = *\n");
		let script = join(given, "build.ps1");
		await writeFile(script, windowsBuildScript(recipe));
		let environment: Record<string, string> = {};
		if (recipe.from !== undefined) {
			let copy = join(given, "from");
			await mkdir(copy);
			let copied = await installInputs(recipe.from, copy).catch(error => {
				throw new Error(
					`Couldn't read ${recipe.from}, the folder --install-from names for ${name}: ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			});
			if (copied !== inputs) {
				throw new Error(
					`${recipe.from} changed while chopin copied it for ${name}. Run this command again once it is done changing.`,
				);
			}
			environment.CHOPIN_INSTALL_FROM = copy;
		}
		// Each once: Windows reads names regardless of case, and .NET's Start-Process refuses an
		// environment that holds two spellings of one. `Path` is spelled as Windows spells it, so it
		// replaces the agent user's own.
		Object.assign(environment, {
			Path: [...toolsPath(stageOut, []), ...windowsPath(systemRoot)].join(";"),
			npm_config_prefix: stageOut,
			npm_config_update_notifier: "false",
			npm_config_fund: "false",
			npm_config_audit: "false",
			CHOPIN_BUILD: stageWork,
		});
		let buildAgentSid: string | undefined;
		let result = await options.run({
			commandLine: powershellCommand(script, systemRoot),
			cwd: stageWork,
			environment,
			lend: async sid => {
				buildAgentSid = sid;
				await options.access.lend([stageBuild], sid, [given]);
			},
		});
		if (result.code !== 0) {
			throw new Error(`Couldn't build ${name} (exit ${result.code}):\n${lastLines(result.output)}`);
		}
		// Never publish the build's own files: walk `stageOut` handle-relatively without mutating
		// staging (refusing reparse points, unroundtrippable names, unexpected staging write/ACL
		// grants, external hard links, and lingering foreign handles), copy main data streams into a
		// fresh private `ready\<key>.tmp-*`, verify sizes and SHA-256 hashes, atomically rename into
		// `ready\<key>` while still private, then unprotect and verify every published entry.
		await options.access.publish(stageOut, directory, buildAgentSid);
		await selfContained(directory);
		let declared = await readToolsDeclarations(directory).catch(error => {
			throw new Error(
				`${sentence(name)} was built, but ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		});
		let missing = await missingPrograms([
			...toolsPath(directory, declared.path),
			...windowsPath(systemRoot),
		], programs);
		if (missing.length) {
			throw new Error(
				`${sentence(name)} was built, but has no ${
					missing.join(" or ")
				}: check its install commands.`,
			);
		}
		let record: ToolsRecord = {
			key,
			...declared,
			programs,
			recipes,
			node: NODE_WINDOWS_RELEASE.version,
			git: GIT_WINDOWS_RELEASE.version,
		};
		await writeRecord(root, key, record);
		return toolsOf(root, record);
	} catch (error) {
		if (!recorded(root, key)) {
			await removeTree(directory, options.access).catch(() => {});
		}
		throw error;
	} finally {
		for (let path of [stageBuild, given]) {
			if (!await pathExists(path)) continue;
			try {
				await removeTree(path, options.access);
			} catch {
				// A build agent may have shut chopin out of a folder inside staging: move it aside to
				// `.dead-*` and warn so it never blocks the next build.
				await setAside(path, options.access, warn).catch(() => {});
			}
		}
		await release();
	}
}

/**
 * Moves what an unfinished build left out of the way, then removes it if it can. A session's agent
 * user owns what it made and may have shut the connector out of a folder in it, which only an
 * administrator can then remove; moving the whole aside needs no access to what is inside. When
 * removal fails, warns so an administrator knows to clean up the `.dead-*` folder.
 */
async function setAside(path: string, access: ToolsAccess, warn: (message: string) => void) {
	let aside = `${path}.dead-${randomBytes(4).toString("hex")}`;
	try {
		await rename(path, aside);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw new Error(
			`Couldn't clear ${path}, which a build that didn't finish left: ${
				error instanceof Error ? error.message : String(error)
			}. A session still running may hold it; chopin ends such sessions when it starts again.`,
			{ cause: error },
		);
	}
	try {
		await removeTree(aside, access);
	} catch (error) {
		warn(
			`Couldn't remove leftover ${aside} (${
				error instanceof Error ? error.message : String(error)
			}). Have an administrator remove it to reclaim disk space.`,
		);
	}
}

/**
 * Refuses a built directory that contains any reparse point (junction, symlink, mount point,
 * AF_UNIX socket, or any other tag — including on `directory` itself), any entry whose name Win32
 * cannot round-trip (trailing space or dot, reserved DOS device name, `\\?\`-only characters), or
 * any file also linked from outside the directory. On Windows, runs a Win32 `\\?\` non-following
 * walk so long paths, trailing spaces/dots, and arbitrary reparse tags are never hidden by Win32
 * path normalization or `lstat`.
 */
export async function selfContained(
	directory: string,
	options: { run?: Command; systemRoot?: string } = {},
) {
	if (process.platform === "win32" && !options.run) {
		let result = await runWindowsAccess(command, options.systemRoot ?? defaultSystemRoot(), {
			op: "inspect",
			folder: directory,
		});
		if (!result.ok) throw new Error(result.error);
		return;
	}
	if (options.run) {
		let result = await runWindowsAccess(options.run, options.systemRoot ?? defaultSystemRoot(), {
			op: "inspect",
			folder: directory,
		});
		if (!result.ok) throw new Error(result.error);
		return;
	}
	let rootInfo = await lstat(directory).catch(error => {
		throw new Error(`Couldn't inspect ${directory}, which its build made: ${error.message}`);
	});
	if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) {
		throw new Error(`${directory} is a link or not a directory.`);
	}
	let links = new Map<string, { nlink: bigint; seen: bigint; path: string }>();
	let walk = async (folder: string) => {
		let entries = await readdir(folder, { withFileTypes: true }).catch(error => {
			throw new Error(`Couldn't look through ${folder}, which its build made: ${error.message}`);
		});
		for (let entry of entries) {
			let path = join(folder, entry.name);
			let badName = invalidWindowsName(entry.name);
			if (badName) {
				throw new Error(`${path} has a name Windows can't round-trip (${badName}).`);
			}
			let info = await lstat(path, { bigint: true });
			if (entry.isSymbolicLink() || info.isSymbolicLink()) {
				throw new Error(
					`${path} is a link or reparse point, which a tools directory may not hold.`,
				);
			}
			if (info.isDirectory()) {
				await walk(path);
			} else if (info.isFile()) {
				if (info.nlink > 1n) {
					let id = `${info.dev}:${info.ino}`;
					let link = links.get(id) ?? { nlink: info.nlink, seen: 0n, path };
					if (info.nlink > link.nlink) link.nlink = info.nlink;
					link.seen++;
					links.set(id, link);
				}
			} else {
				throw new Error(`${path} is neither a regular file nor a directory.`);
			}
		}
	};
	await walk(directory);
	for (let link of links.values()) {
		if (link.seen < link.nlink) {
			throw new Error(`${link.path} is also linked from outside the tools directory.`);
		}
	}
}

/** Whether the path `parts` matches the glob `pattern`, whose `*` is any one part. */
function matches(parts: readonly string[], pattern: readonly string[]) {
	return parts.length === pattern.length
		&& parts.every((part, at) => pattern[at] === "*" || pattern[at] === part);
}

/** Whether some glob of `patterns` names a path under `parts`, so the folder is walked, not copied whole. */
function leads(parts: readonly string[], patterns: readonly (readonly string[])[]) {
	return patterns.some(pattern =>
		pattern.length > parts.length && matches(parts, pattern.slice(0, parts.length))
	);
}

/**
 * Makes each writable home `tools` declares in `into`, seeded from the directory: each folder its
 * `link` globs name is a junction to the carried one, read-only as the directory is, and the rest is
 * copied. Resolves with the variables that point at them, which win over the directory's own. A new
 * toolchain or tool lands in the home, and the carried ones are shared, not copied.
 */
export async function seedHomes(
	tools: WindowsTools,
	into: string,
): Promise<Record<string, string>> {
	let set: Record<string, string> = {};
	for (let [name, home] of Object.entries(tools.homes)) {
		let source = join(tools.root, home.from);
		let target = join(into, name);
		let patterns = home.link.map(item => item.split(sep));
		let walk = async (parts: string[]) => {
			let from = join(source, ...parts);
			let to = join(target, ...parts);
			await mkdir(to, { recursive: true });
			for (let entry of await readdir(from, { withFileTypes: true })) {
				let path = [...parts, entry.name];
				if (entry.isDirectory() && patterns.some(pattern => matches(path, pattern))) {
					await symlink(join(from, entry.name), join(to, entry.name), "junction");
				} else if (entry.isDirectory()) {
					if (leads(path, patterns)) await walk(path);
					else await copyTree(join(from, entry.name), join(to, entry.name));
				} else if (entry.isFile()) {
					await copyFile(join(from, entry.name), join(to, entry.name));
				}
			}
		};
		await walk([]);
		set[name] = target;
	}
	return set;
}

/** Copies a folder's files and folders, never what a link leads to. */
async function copyTree(from: string, to: string) {
	await mkdir(to, { recursive: true });
	for (let entry of await readdir(from, { withFileTypes: true })) {
		if (entry.isDirectory()) await copyTree(join(from, entry.name), join(to, entry.name));
		else if (entry.isFile()) await copyFile(join(from, entry.name), join(to, entry.name));
	}
}

/**
 * Removes tools directories and unfinished builds under `root` (`ready/`, `stage/`, `meta/`) that
 * no key in `keep` or `inUse` names. Acquires a per-key try-lock (`tryLock` from `file-lock.ts`)
 * before removing any key's artifacts and respects `.lock.takeover`, so pruning never races a
 * concurrent build or stale-lock takeover. Never follows reparse points at `root` or its
 * subfolders. Reports and returns any leftover paths (such as locked `.dead-*` folders) that could
 * not be removed.
 */
export async function pruneWindowsTools(
	root: string,
	keep: readonly string[],
	inUse: readonly string[] = [],
	probe: StartProbe = processStart(),
	options: { access?: ToolsAccess; warn?: (message: string) => void } = {},
): Promise<string[]> {
	let isReparse = await windowsReparseCheck();
	if (isReparse?.(root)) return [];
	let rootInfo = await lstat(root).catch(() => undefined);
	if (!rootInfo || rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return [];
	let layout = layoutOf(root);
	for (let sub of [layout.ready, layout.stage, layout.meta]) {
		if (isReparse?.(sub)) return [];
		let info = await lstat(sub).catch(() => undefined);
		if (info && (info.isSymbolicLink() || !info.isDirectory())) return [];
	}
	let list = (dir: string) => readdir(dir).catch(() => [] as string[]);
	let [readyNames, stageNames, metaNames] = await Promise.all([
		list(layout.ready),
		list(layout.stage),
		list(layout.meta),
	]);
	let keys = new Set<string>();
	for (let name of [...readyNames, ...stageNames, ...metaNames]) {
		let key = basename(name).split(".")[0];
		if (key) keys.add(key);
	}
	let kept = new Set([...keep, ...inUse]);
	let warn = options.warn ?? ((message: string) => console.warn(message));
	let remaining: string[] = [];
	let tryDelete = async (path: string) => {
		try {
			await removeTree(path, options.access);
		} catch (error) {
			remaining.push(path);
			warn(
				`Couldn't remove ${path} while pruning Windows tools (${
					error instanceof Error ? error.message : String(error)
				}). Have an administrator remove it if it persists.`,
			);
		}
	};
	let metaExists = existsSync(layout.meta);
	// In name order, whatever order its folders list them in, so a run of it goes the same way on every
	// file system.
	for (let key of [...keys].sort()) {
		if (!metaExists) await mkdir(layout.meta, { recursive: true }).catch(() => {});
		let lockPath = join(layout.meta, `${key}.lock`);
		let release = await tryLock(lockPath, probe);
		if (!release) continue;
		try {
			await clearLeftovers(lockPath, probe);
			let [curReady, curStage, curMeta] = await Promise.all([
				list(layout.ready),
				list(layout.stage),
				list(layout.meta),
			]);
			let isKey = (name: string) => basename(name).split(".")[0] === key;
			if (!kept.has(key)) {
				// Remove record first so no reader sees a directory being removed as recorded.
				if (curMeta.includes(`${key}.json`)) {
					await tryDelete(join(layout.meta, `${key}.json`));
				}
			}
			for (let name of curReady.filter(isKey)) {
				if (kept.has(key) && name === key) continue;
				await tryDelete(join(layout.ready, name));
			}
			for (let name of curStage.filter(isKey)) {
				await tryDelete(join(layout.stage, name));
			}
			for (let name of curMeta.filter(isKey)) {
				if (
					name === `${key}.lock`
					|| name.startsWith(`${key}.lock.takeover`)
					|| name.startsWith(`${key}.lock-`)
				) continue;
				if (kept.has(key) && name === `${key}.json`) continue;
				if (name.includes(".json-")) {
					let made = await lstat(join(layout.meta, name)).then(info => info.mtimeMs, () => 0);
					if (Date.now() - made < 60_000) continue;
				}
				await tryDelete(join(layout.meta, name));
			}
		} finally {
			await release();
		}
	}
	return remaining;
}

export type CommandResult = { status: number | null; stdout: string; stderr: string };

/** Runs a Windows program and answers what it printed. */
export type Command = (
	program: string,
	args: string[],
	input?: string,
) => CommandResult | Promise<CommandResult>;

const command: Command = (program, args, input) =>
	new Promise<CommandResult>(resolve => {
		let child = spawn(program, args, {
			stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"],
			windowsHide: true,
		});
		let stdout = "";
		let stderr = "";
		child.stdout?.setEncoding("utf8");
		child.stderr?.setEncoding("utf8");
		child.stdout?.on("data", chunk => {
			stdout += chunk;
		});
		child.stderr?.on("data", chunk => {
			stderr += chunk;
		});
		let settled = false;
		let finish = (result: CommandResult) => {
			if (settled) return;
			settled = true;
			resolve(result);
		};
		child.once("error", error => {
			finish({ status: null, stdout, stderr: stderr || error.message });
		});
		child.once("close", code => {
			finish({ status: code, stdout, stderr });
		});
		if (input !== undefined && child.stdin) {
			child.stdin.on("error", () => {});
			child.stdin.end(input, "utf8");
		}
	});

/** Request sent to the Win32 C# access helper. */
export type WindowsAccessRequest =
	| { op: "secure"; root: string }
	| { op: "prepare"; directory: string }
	| { op: "lend"; write: string[]; read: string[]; sid: string }
	| { op: "publish"; from: string; into: string; agentSid?: string }
	| { op: "inspect"; folder: string }
	| { op: "remove"; path: string };

/**
 * Native Win32 helper compiled inside Windows PowerShell 5.1. Every path uses the `\\?\`
 * extended-length prefix (no 260-char MAX_PATH limit, no trailing-space/dot stripping, no DOS
 * device translation), every open passes `FILE_FLAG_OPEN_REPARSE_POINT` / `FILE_OPEN_REPARSE_POINT`
 * (never follows junctions, symlinks, or mount points), every ACL check inspects binary ACEs via
 * `GetSecurityInfo` + `GetAclInformation` + `GetAce` (zero localized tool output parsing), and
 * `Publish` walks and copies handle-relatively via `GetFileInformationByHandleEx(FileFullDirectoryInfo)`
 * and `NtOpenFile(RootDirectory = hParent)` (keeping each verified directory handle open until its
 * children are opened), copying only verified main-data-stream bytes into fresh connector-owned
 * files under private `ready\<key>.tmp-*`, atomically renaming into `ready\<key>` while private
 * (retrying transient scanner locks), then unprotecting and verifying every published entry.
 */
const WIN32_TOOLS_CS = String.raw`
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

public static class ChopinWinTools {
	const uint FILE_ATTRIBUTE_READONLY = 0x00000001u;
	const uint FILE_ATTRIBUTE_DIRECTORY = 0x00000010u;
	const uint FILE_ATTRIBUTE_NORMAL = 0x00000080u;
	const uint FILE_ATTRIBUTE_REPARSE_POINT = 0x00000400u;
	const uint FILE_SHARE_NONE = 0x00000000u;
	const uint FILE_SHARE_READ = 0x00000001u;
	const uint FILE_SHARE_ALL = 0x00000007u;
	const uint CREATE_NEW = 1u;
	const uint OPEN_EXISTING = 3u;
	const uint NO_FOLLOW = 0x02200000u; // FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT
	const uint FILE_READ_DATA = 0x00000001u;
	const uint FILE_READ_ATTRIBUTES = 0x00000080u;
	const uint READ_CONTROL = 0x00020000u;
	const uint WRITE_DAC = 0x00040000u;
	const uint WRITE_OWNER = 0x00080000u;
	const uint SYNCHRONIZE = 0x00100000u;
	const uint GENERIC_READ_WRITE = 0xC0000000u;
	const uint READ_METADATA = FILE_READ_ATTRIBUTES | READ_CONTROL;
	const uint READ_INSPECT = FILE_READ_DATA | FILE_READ_ATTRIBUTES | READ_CONTROL;
	const uint FILE_SEQUENTIAL_ONLY = 0x00000004u;
	const uint FILE_SYNCHRONOUS_IO_NONALERT = 0x00000020u;
	const uint FILE_OPEN_FOR_BACKUP_INTENT = 0x00004000u;
	const uint FILE_OPEN_REPARSE_POINT = 0x00200000u;
	const uint NT_OPEN_DIR_OPTS = FILE_OPEN_REPARSE_POINT | FILE_OPEN_FOR_BACKUP_INTENT | FILE_SYNCHRONOUS_IO_NONALERT;
	const uint NT_OPEN_FILE_OPTS = NT_OPEN_DIR_OPTS | FILE_SEQUENTIAL_ONLY;
	const int FILE_FULL_DIRECTORY_INFO = 14;
	const uint OWNER_SECURITY_INFORMATION = 0x00000001u;
	const uint DACL_SECURITY_INFORMATION = 0x00000004u;
	const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000u;
	const uint UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000u;
	const int SE_FILE_OBJECT = 1;
	const ushort SE_DACL_PROTECTED = 0x1000;
	const byte ACCESS_ALLOWED_ACE_TYPE = 0;
	const byte ACCESS_DENIED_ACE_TYPE = 1;
	const byte OBJECT_INHERIT_ACE = 0x01;
	const byte CONTAINER_INHERIT_ACE = 0x02;
	const byte INHERITED_ACE = 0x10;
	const uint RIGHTS_FULL = 0x001F01FFu;
	const uint RIGHTS_RX = 0x001200A9u;
	// FILE_WRITE_DATA|FILE_APPEND_DATA|FILE_WRITE_EA|FILE_DELETE_CHILD|FILE_WRITE_ATTRIBUTES|
	// DELETE|WRITE_DAC|WRITE_OWNER|GENERIC_ALL|GENERIC_WRITE
	const uint WRITE_OR_ACL_MASK = 0x500D0156u;
	const int ERROR_FILE_NOT_FOUND = 2;
	const int ERROR_PATH_NOT_FOUND = 3;
	const int ERROR_ACCESS_DENIED = 5;
	const int ERROR_NO_MORE_FILES = 18;
	const int ERROR_SHARING_VIOLATION = 32;
	const int ERROR_ALREADY_EXISTS = 183;
	const int STATUS_ACCESS_DENIED = unchecked((int)0xC0000022);
	const int STATUS_OBJECT_NAME_NOT_FOUND = unchecked((int)0xC0000034);
	const int STATUS_SHARING_VIOLATION = unchecked((int)0xC0000043);
	const int STATUS_DELETE_PENDING = unchecked((int)0xC0000056);
	const int FIND_FIRST_EX_LARGE_FETCH = 2;
	static readonly IntPtr INVALID_HANDLE = new IntPtr(-1);

	const string SID_SYSTEM = "S-1-5-18";
	const string SID_ADMINS = "S-1-5-32-544";
	const string SID_USERS = "S-1-5-32-545";
	const string SID_APP_PACKAGES = "S-1-15-2-1";
	const string SID_RESTRICTED_APP_PACKAGES = "S-1-15-2-2";

	[StructLayout(LayoutKind.Sequential)]
	struct SECURITY_ATTRIBUTES {
		public int nLength;
		public IntPtr lpSecurityDescriptor;
		public bool bInheritHandle;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct FILETIME { public uint Low; public uint High; }

	[StructLayout(LayoutKind.Sequential)]
	struct BY_HANDLE_FILE_INFORMATION {
		public uint dwFileAttributes;
		public FILETIME ftCreationTime;
		public FILETIME ftLastAccessTime;
		public FILETIME ftLastWriteTime;
		public uint dwVolumeSerialNumber;
		public uint nFileSizeHigh;
		public uint nFileSizeLow;
		public uint nNumberOfLinks;
		public uint nFileIndexHigh;
		public uint nFileIndexLow;
	}

	[StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
	struct WIN32_FIND_DATAW {
		public uint dwFileAttributes;
		public FILETIME ftCreationTime;
		public FILETIME ftLastAccessTime;
		public FILETIME ftLastWriteTime;
		public uint nFileSizeHigh;
		public uint nFileSizeLow;
		public uint dwReserved0;
		public uint dwReserved1;
		[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)]
		public string cFileName;
		[MarshalAs(UnmanagedType.ByValTStr, SizeConst = 14)]
		public string cAlternateFileName;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct ACL_SIZE_INFORMATION {
		public uint AceCount;
		public uint AceBytesInUse;
		public uint AceBytesFree;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct ACE_HEADER {
		public byte AceType;
		public byte AceFlags;
		public ushort AceSize;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct IO_STATUS_BLOCK {
		public IntPtr Status;
		public IntPtr Information;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct UNICODE_STRING {
		public ushort Length;
		public ushort MaximumLength;
		public IntPtr Buffer;
	}

	[StructLayout(LayoutKind.Sequential)]
	struct OBJECT_ATTRIBUTES {
		public int Length;
		public IntPtr RootDirectory;
		public IntPtr ObjectName;
		public uint Attributes;
		public IntPtr SecurityDescriptor;
		public IntPtr SecurityQualityOfService;
	}

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern IntPtr CreateFileW(string path, uint access, uint share, IntPtr sa, uint disp, uint flags, IntPtr tmpl);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool GetFileInformationByHandle(IntPtr h, out BY_HANDLE_FILE_INFORMATION info);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool GetFileInformationByHandleEx(IntPtr h, int infoClass, IntPtr buf, uint bufLen);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool ReadFile(IntPtr h, byte[] buf, uint toRead, out uint read, IntPtr overlapped);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool WriteFile(IntPtr h, byte[] buf, uint toWrite, out uint written, IntPtr overlapped);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool SetFilePointerEx(IntPtr h, long distance, out long newPos, uint moveMethod);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool CreateDirectoryW(string path, ref SECURITY_ATTRIBUTES sa);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool CreateDirectoryW(string path, IntPtr sa);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool MoveFileExW(string existingName, string newName, uint flags);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool RemoveDirectoryW(string path);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool DeleteFileW(string path);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool SetFileAttributesW(string path, uint attrs);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern IntPtr FindFirstFileExW(string path, int infoLevel, out WIN32_FIND_DATAW data, int searchOp, IntPtr filter, int flags);

	[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool FindNextFileW(IntPtr h, out WIN32_FIND_DATAW data);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool FindClose(IntPtr h);

	[DllImport("kernel32.dll", SetLastError = true)]
	static extern bool CloseHandle(IntPtr h);

	[DllImport("kernel32.dll")]
	static extern IntPtr LocalFree(IntPtr h);

	[DllImport("ntdll.dll")]
	static extern int NtQueryInformationFile(IntPtr h, out IO_STATUS_BLOCK iosb, IntPtr info, uint len, int infoClass);

	[DllImport("ntdll.dll")]
	static extern int NtOpenFile(out IntPtr fileHandle, uint desiredAccess, ref OBJECT_ATTRIBUTES objectAttributes, out IO_STATUS_BLOCK iosb, uint shareAccess, uint openOptions);

	[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string sddl, uint rev, out IntPtr sd, out uint sz);

	[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool ConvertStringSidToSidW(string sid, out IntPtr pSid);

	[DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
	static extern bool ConvertSidToStringSidW(IntPtr pSid, out IntPtr str);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool GetSecurityDescriptorDacl(IntPtr sd, out bool present, out IntPtr dacl, out bool defaulted);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool GetSecurityDescriptorControl(IntPtr sd, out ushort control, out uint rev);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern uint GetSecurityInfo(IntPtr h, int objType, uint secInfo, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern uint SetSecurityInfo(IntPtr h, int objType, uint secInfo, IntPtr owner, IntPtr group, IntPtr dacl, IntPtr sacl);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool SetKernelObjectSecurity(IntPtr h, uint secInfo, IntPtr sd);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool GetAclInformation(IntPtr dacl, out ACL_SIZE_INFORMATION info, uint len, int infoClass);

	[DllImport("advapi32.dll", SetLastError = true)]
	static extern bool GetAce(IntPtr dacl, uint index, out IntPtr ace);

	static string CurrentUserSid() {
		return WindowsIdentity.GetCurrent().User.Value;
	}

	static string NormalizePath(string raw) {
		if (string.IsNullOrEmpty(raw)) throw new Exception("Empty Windows path.");
		string p = raw.Replace('/', '\\');
		if (p.StartsWith(@"\\?\")) p = p.Substring(4);
		while (p.Length > 3 && p.EndsWith(@"\") && !(p.Length == 3 && p[1] == ':')) {
			p = p.Substring(0, p.Length - 1);
		}
		if (!Regex.IsMatch(p, @"^[A-Za-z]:\\") && !p.StartsWith(@"\\")) {
			throw new Exception("Path is not absolute: " + raw);
		}
		string[] parts = p.Substring(p.StartsWith(@"\\") ? 2 : 3).Split('\\');
		foreach (string part in parts) {
			if (part == "." || part == "..") throw new Exception("Path contains relative segments: " + raw);
		}
		return p;
	}

	static string ToExtended(string p) {
		if (p.StartsWith(@"\\?\")) return p;
		if (p.StartsWith(@"\\")) return @"\\?\UNC\" + p.Substring(2);
		return @"\\?\" + p;
	}

	static string ParentOf(string p) {
		int idx = p.LastIndexOf('\\');
		if (idx <= 2) return idx == 2 && p[1] == ':' ? p.Substring(0, 3) : null;
		return p.Substring(0, idx);
	}

	static string LeafOf(string p) {
		int idx = p.LastIndexOf('\\');
		return idx < 0 ? p : p.Substring(idx + 1);
	}

	static readonly Regex ReservedDevice = new Regex(
		@"^(CON|PRN|AUX|NUL|CONIN\$|CONOUT\$|(COM|LPT)[1-9\u00b9\u00b2\u00b3])$",
		RegexOptions.IgnoreCase | RegexOptions.CultureInvariant
	);

	static string InvalidName(string name) {
		if (string.IsNullOrEmpty(name) || name == "." || name == "..") return "empty or relative component";
		if (name.EndsWith(" ")) return "ends with a space";
		if (name.EndsWith(".")) return "ends with a dot";
		for (int i = 0; i < name.Length; i++) {
			char c = name[i];
			if (c < 0x20) return "contains a control character";
			if (c == '<' || c == '>' || c == ':' || c == '"' || c == '/' || c == '\\' || c == '|' || c == '?' || c == '*') {
				return "contains a character Windows forbids in filenames";
			}
		}
		int dot = name.IndexOf('.');
		string stem = (dot >= 0 ? name.Substring(0, dot) : name).TrimEnd(' ');
		if (ReservedDevice.IsMatch(stem)) return "is a reserved Windows device name";
		return null;
	}

	static List<string> FullSids(string meSid) {
		var list = new List<string> { meSid };
		if (!string.Equals(meSid, SID_SYSTEM, StringComparison.OrdinalIgnoreCase)) list.Add(SID_SYSTEM);
		if (!string.Equals(meSid, SID_ADMINS, StringComparison.OrdinalIgnoreCase)) list.Add(SID_ADMINS);
		return list;
	}

	static string BuildSddl(string header, List<string> fullSids, string fullFlags, List<string> rxSids, string rxFlags, string extra = "") {
		string s = header;
		foreach (string sid in fullSids) s += "(A;" + fullFlags + ";FA;;;" + sid + ")";
		foreach (string sid in rxSids) s += "(A;" + rxFlags + ";0x1200a9;;;" + sid + ")";
		return s + extra;
	}

	static string PrivateProtectedSddl(string meSid) {
		return BuildSddl("D:P", FullSids(meSid), "OICI", new List<string>(), "");
	}

	static string ListableProtectedSddl(string meSid) {
		return BuildSddl("D:P", FullSids(meSid), "OICI", new List<string> { SID_USERS }, "");
	}

	static string ReadyProtectedSddl(string meSid) {
		return BuildSddl("D:P", FullSids(meSid), "OICI", new List<string> { SID_USERS, SID_APP_PACKAGES, SID_RESTRICTED_APP_PACKAGES }, "OICI");
	}

	static IntPtr MakeSd(string sddl) {
		IntPtr sd; uint sz;
		if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(sddl, 1, out sd, out sz)) {
			throw new Exception("Couldn't build Windows security descriptor (win32 error " + Marshal.GetLastWin32Error() + ").");
		}
		return sd;
	}

	static IntPtr OpenNoFollow(string path, uint access, uint share, out BY_HANDLE_FILE_INFORMATION info, out int err) {
		IntPtr h = CreateFileW(ToExtended(path), access, share, IntPtr.Zero, OPEN_EXISTING, NO_FOLLOW, IntPtr.Zero);
		if (h == INVALID_HANDLE) {
			err = Marshal.GetLastWin32Error();
			info = default(BY_HANDLE_FILE_INFORMATION);
			return INVALID_HANDLE;
		}
		if (!GetFileInformationByHandle(h, out info)) {
			err = Marshal.GetLastWin32Error();
			CloseHandle(h);
			return INVALID_HANDLE;
		}
		err = 0;
		return h;
	}

	static string SidToString(IntPtr pSid) {
		IntPtr str;
		if (!ConvertSidToStringSidW(pSid, out str)) {
			throw new Exception("Couldn't format SID (win32 error " + Marshal.GetLastWin32Error() + ").");
		}
		try { return Marshal.PtrToStringUni(str); }
		finally { LocalFree(str); }
	}

	struct AceInfo {
		public byte Type;
		public byte Flags;
		public uint Mask;
		public string Sid;
	}

	struct DescriptorInfo {
		public string Owner;
		public bool Protected;
		public bool DaclPresent;
		public List<AceInfo> Aces;
	}

	static DescriptorInfo ReadDescriptor(IntPtr h, string path) {
		IntPtr pOwner, pGroup, pDacl, pSacl, pSd;
		uint err = GetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, out pOwner, out pGroup, out pDacl, out pSacl, out pSd);
		if (err != 0) throw new Exception("Couldn't read security descriptor of " + path + " (win32 error " + err + ").");
		try {
			ushort control; uint rev;
			if (!GetSecurityDescriptorControl(pSd, out control, out rev)) {
				throw new Exception("Couldn't read descriptor control of " + path + " (win32 error " + Marshal.GetLastWin32Error() + ").");
			}
			var result = new DescriptorInfo {
				Owner = SidToString(pOwner),
				Protected = (control & SE_DACL_PROTECTED) != 0,
				DaclPresent = pDacl != IntPtr.Zero,
				Aces = new List<AceInfo>()
			};
			if (pDacl != IntPtr.Zero) {
				ACL_SIZE_INFORMATION aclInfo;
				if (!GetAclInformation(pDacl, out aclInfo, (uint)Marshal.SizeOf(typeof(ACL_SIZE_INFORMATION)), 2)) {
					throw new Exception("Couldn't read ACL of " + path + " (win32 error " + Marshal.GetLastWin32Error() + ").");
				}
				for (uint i = 0; i < aclInfo.AceCount; i++) {
					IntPtr pAce;
					if (!GetAce(pDacl, i, out pAce)) {
						throw new Exception("Couldn't read ACE of " + path + " (win32 error " + Marshal.GetLastWin32Error() + ").");
					}
					var hdr = (ACE_HEADER)Marshal.PtrToStructure(pAce, typeof(ACE_HEADER));
					uint mask = (uint)Marshal.ReadInt32(pAce, 4);
					string sid = hdr.AceType <= 1 ? SidToString(new IntPtr(pAce.ToInt64() + 8)) : "";
					result.Aces.Add(new AceInfo { Type = hdr.AceType, Flags = hdr.AceFlags, Mask = mask, Sid = sid });
				}
			}
			return result;
		} finally {
			LocalFree(pSd);
		}
	}

	static bool IsTrustedOwner(string owner, string meSid) {
		return string.Equals(owner, meSid, StringComparison.OrdinalIgnoreCase)
			|| string.Equals(owner, SID_ADMINS, StringComparison.OrdinalIgnoreCase)
			|| string.Equals(owner, SID_SYSTEM, StringComparison.OrdinalIgnoreCase);
	}

	static void VerifyExistingNotReparseDir(string path) {
		BY_HANDLE_FILE_INFORMATION info; int err;
		IntPtr h = OpenNoFollow(path, READ_CONTROL, FILE_SHARE_ALL, out info, out err);
		if (h == INVALID_HANDLE) throw new Exception("Couldn't open " + path + " (win32 error " + err + ").");
		try {
			if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
				throw new Exception(path + " is a reparse point, which chopin refuses to follow.");
			}
			if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
				throw new Exception(path + " is not a directory.");
			}
		} finally { CloseHandle(h); }
	}

	static void EnsureOwnedDir(string path, string sddl, string meSid, bool allowExisting) {
		IntPtr sd = MakeSd(sddl);
		try {
			var sa = new SECURITY_ATTRIBUTES {
				nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)),
				lpSecurityDescriptor = sd,
				bInheritHandle = false
			};
			if (CreateDirectoryW(ToExtended(path), ref sa)) {
				VerifyExistingNotReparseDir(path);
				return;
			}
			int mkErr = Marshal.GetLastWin32Error();
			if (mkErr != ERROR_ALREADY_EXISTS) {
				throw new Exception("Couldn't create " + path + " (win32 error " + mkErr + ").");
			}
			if (!allowExisting) {
				throw new Exception(path + " already exists.");
			}
			BY_HANDLE_FILE_INFORMATION info; int err;
			IntPtr h = OpenNoFollow(path, READ_CONTROL | WRITE_DAC, FILE_SHARE_ALL, out info, out err);
			if (h == INVALID_HANDLE) {
				if (err == ERROR_ACCESS_DENIED) {
					IntPtr hr = OpenNoFollow(path, READ_CONTROL, FILE_SHARE_ALL, out info, out err);
					if (hr != INVALID_HANDLE) {
						try {
							if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
								throw new Exception(path + " is a reparse point, which chopin refuses to follow.");
							}
							if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
								throw new Exception(path + " is not a directory.");
							}
							var d = ReadDescriptor(hr, path);
							if (!IsTrustedOwner(d.Owner, meSid)) {
								throw new Exception(path + ", where chopin keeps the tools its Windows sessions run, belongs to another Windows user (" + d.Owner + "). Have an administrator remove it, then run chopin again.");
							}
						} finally { CloseHandle(hr); }
					}
					throw new Exception("Couldn't open " + path + " to secure it: Access is denied (win32 error 5).");
				}
				throw new Exception("Couldn't open " + path + " (win32 error " + err + ").");
			}
			try {
				if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
					throw new Exception(path + " is a reparse point, which chopin refuses to follow.");
				}
				if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
					throw new Exception(path + " is not a directory.");
				}
				var desc = ReadDescriptor(h, path);
				if (!IsTrustedOwner(desc.Owner, meSid)) {
					throw new Exception(path + ", where chopin keeps the tools its Windows sessions run, belongs to another Windows user (" + desc.Owner + "). Have an administrator remove it, then run chopin again.");
				}
				if (!SetKernelObjectSecurity(h, DACL_SECURITY_INFORMATION, sd)) {
					throw new Exception("Couldn't make " + path + " chopin's own (win32 error " + Marshal.GetLastWin32Error() + ").");
				}
			} finally { CloseHandle(h); }
		} finally { LocalFree(sd); }
	}

	public static string Secure(string rawRoot) {
		string root = NormalizePath(rawRoot);
		string meSid = CurrentUserSid();
		string parent = ParentOf(root);
		if (parent != null) {
			string grand = ParentOf(parent);
			if (grand != null && Regex.IsMatch(LeafOf(parent), @"^chopin-[0-9a-f]{8}$", RegexOptions.IgnoreCase)) {
				VerifyExistingNotReparseDir(grand);
				EnsureOwnedDir(parent, ListableProtectedSddl(meSid), meSid, true);
			} else {
				VerifyExistingNotReparseDir(parent);
			}
		}
		EnsureOwnedDir(root, ListableProtectedSddl(meSid), meSid, true);
		EnsureOwnedDir(root + @"\ready", ReadyProtectedSddl(meSid), meSid, true);
		EnsureOwnedDir(root + @"\stage", PrivateProtectedSddl(meSid), meSid, true);
		EnsureOwnedDir(root + @"\meta", PrivateProtectedSddl(meSid), meSid, true);
		return meSid;
	}

	public static string Prepare(string rawDir) {
		string dir = NormalizePath(rawDir);
		string meSid = CurrentUserSid();
		string parent = ParentOf(dir);
		if (parent != null) VerifyExistingNotReparseDir(parent);
		EnsureOwnedDir(dir, PrivateProtectedSddl(meSid), meSid, false);
		return dir;
	}

	static void ApplyProtectedWithAgent(string rawFolder, string meSid, string agentSid, string agentRights) {
		string folder = NormalizePath(rawFolder);
		string sddl = BuildSddl("D:P", FullSids(meSid), "OICI", new List<string>(), "", "(A;OICI;" + agentRights + ";;;" + agentSid + ")");
		IntPtr sd = MakeSd(sddl);
		try {
			bool pres, def; IntPtr pDacl;
			if (!GetSecurityDescriptorDacl(sd, out pres, out pDacl, out def)) {
				throw new Exception("Couldn't extract DACL for " + folder + ".");
			}
			BY_HANDLE_FILE_INFORMATION info; int err;
			IntPtr h = OpenNoFollow(folder, READ_CONTROL | WRITE_DAC, FILE_SHARE_ALL, out info, out err);
			if (h == INVALID_HANDLE) throw new Exception("Couldn't let the build access " + folder + " (win32 error " + err + ").");
			try {
				if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
					throw new Exception(folder + " is a reparse point, which chopin refuses to lend.");
				}
				if ((info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
					throw new Exception(folder + " is not a directory.");
				}
				var desc = ReadDescriptor(h, folder);
				if (!IsTrustedOwner(desc.Owner, meSid)) {
					throw new Exception(folder + " belongs to another Windows user (" + desc.Owner + ").");
				}
				uint setErr = SetSecurityInfo(h, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, pDacl, IntPtr.Zero);
				if (setErr != 0) {
					throw new Exception("Couldn't let the build access " + folder + " (win32 error " + setErr + ").");
				}
			} finally { CloseHandle(h); }
		} finally { LocalFree(sd); }
	}

	public static string Lend(string[] writeFolders, string[] readFolders, string agentSid) {
		if (string.IsNullOrEmpty(agentSid) || !Regex.IsMatch(agentSid, @"^S-1-[0-9-]+$")) {
			throw new Exception("Invalid Windows SID: " + agentSid);
		}
		string meSid = CurrentUserSid();
		if (writeFolders != null) {
			foreach (string f in writeFolders) {
				if (!string.IsNullOrEmpty(f)) ApplyProtectedWithAgent(f, meSid, agentSid, "0x1301bf");
			}
		}
		if (readFolders != null) {
			foreach (string f in readFolders) {
				if (!string.IsNullOrEmpty(f)) ApplyProtectedWithAgent(f, meSid, agentSid, "0x1200a9");
			}
		}
		return agentSid;
	}

	static bool ContainsSid(List<string> sids, string sid) {
		foreach (string item in sids) {
			if (string.Equals(item, sid, StringComparison.OrdinalIgnoreCase)) return true;
		}
		return false;
	}

	static bool MatchesExpectedAces(List<AceInfo> aces, List<string> fullSids, List<string> rxSids, byte expectedFlags) {
		int expectedCount = fullSids.Count + rxSids.Count;
		if (aces.Count != expectedCount) return false;
		var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
		foreach (var ace in aces) {
			if (ace.Type != ACCESS_ALLOWED_ACE_TYPE) return false;
			if (ace.Flags != expectedFlags) return false;
			bool isFull = ContainsSid(fullSids, ace.Sid);
			bool isRx = ContainsSid(rxSids, ace.Sid);
			if (isFull && ace.Mask == RIGHTS_FULL) {
				if (!seen.Add("F:" + ace.Sid)) return false;
			} else if (isRx && ace.Mask == RIGHTS_RX) {
				if (!seen.Add("R:" + ace.Sid)) return false;
			} else {
				return false;
			}
		}
		return seen.Count == expectedCount;
	}

	static void SetOwnerTo(IntPtr h, IntPtr pMeSid, string path) {
		uint err = SetSecurityInfo(h, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION, pMeSid, IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
		if (err != 0) throw new Exception("Couldn't reset owner of " + path + " (win32 error " + err + ").");
	}

	class LinkTracker {
		public uint Nlink;
		public uint Seen;
		public string Path;
	}

	struct DirEntry {
		public string Name;
		public uint Attrs;
		public long Size;
		public uint EaSize;
	}

	class DirNode {
		public IntPtr Handle;
		public string SrcPath;
		public string RelPath;
		public int RefCount;
	}

	class FileCopyJob {
		public DirNode Parent;
		public string Name;
		public string SrcDisplay;
		public string Dst;
		public long ExpectedSize;
	}

	static void ReleaseDir(DirNode node) {
		if (node == null) return;
		if (Interlocked.Decrement(ref node.RefCount) == 0) {
			IntPtr h = Interlocked.Exchange(ref node.Handle, INVALID_HANDLE);
			if (h != INVALID_HANDLE) CloseHandle(h);
		}
	}

	static IntPtr OpenChildNoFollow(
		IntPtr rootDir,
		string singleName,
		string displayPath,
		uint desiredAccess,
		uint shareAccess,
		uint openOptions,
		out BY_HANDLE_FILE_INFORMATION info
	) {
		if (string.IsNullOrEmpty(singleName) || singleName == "." || singleName == ".."
			|| singleName.IndexOf('\\') >= 0 || singleName.IndexOf('/') >= 0 || singleName.IndexOf('\0') >= 0) {
			throw new Exception("Refused non-single-component relative name: " + displayPath);
		}
		byte[] nameBytes = Encoding.Unicode.GetBytes(singleName);
		if (nameBytes.Length > 65534) {
			throw new Exception("Name too long: " + displayPath);
		}
		IntPtr pBuf = Marshal.AllocHGlobal(nameBytes.Length);
		IntPtr pUni = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(UNICODE_STRING)));
		IntPtr h = INVALID_HANDLE;
		try {
			Marshal.Copy(nameBytes, 0, pBuf, nameBytes.Length);
			var uni = new UNICODE_STRING {
				Length = (ushort)nameBytes.Length,
				MaximumLength = (ushort)nameBytes.Length,
				Buffer = pBuf
			};
			Marshal.StructureToPtr(uni, pUni, false);
			var oa = new OBJECT_ATTRIBUTES {
				Length = Marshal.SizeOf(typeof(OBJECT_ATTRIBUTES)),
				RootDirectory = rootDir,
				ObjectName = pUni,
				Attributes = 0u,
				SecurityDescriptor = IntPtr.Zero,
				SecurityQualityOfService = IntPtr.Zero
			};
			IO_STATUS_BLOCK iosb;
			int st = NtOpenFile(out h, desiredAccess, ref oa, out iosb, shareAccess, openOptions);
			if (st < 0) {
				if (st == STATUS_ACCESS_DENIED) {
					throw new Exception("Access denied opening " + displayPath + " (ntstatus 0xC0000022).");
				}
				if (st == STATUS_SHARING_VIOLATION) {
					throw new Exception(displayPath + " is still open for writing by another process.");
				}
				if (st == STATUS_DELETE_PENDING) {
					throw new Exception(displayPath + " is being deleted by another process.");
				}
				if (st == STATUS_OBJECT_NAME_NOT_FOUND) {
					throw new Exception(displayPath + " vanished during publish.");
				}
				throw new Exception("Couldn't open " + displayPath + " (ntstatus 0x" + st.ToString("X8") + ").");
			}
			if (!GetFileInformationByHandle(h, out info)) {
				int err = Marshal.GetLastWin32Error();
				CloseHandle(h);
				throw new Exception("Couldn't stat " + displayPath + " (win32 error " + err + ").");
			}
			return h;
		} finally {
			Marshal.FreeHGlobal(pUni);
			Marshal.FreeHGlobal(pBuf);
		}
	}

	static List<DirEntry> EnumerateDirHandle(IntPtr hDir, string displayPath, IntPtr buf, uint bufSize) {
		var entries = new List<DirEntry>();
		while (GetFileInformationByHandleEx(hDir, FILE_FULL_DIRECTORY_INFO, buf, bufSize)) {
			int off = 0;
			while (true) {
				int next = Marshal.ReadInt32(buf, off);
				long eof = Marshal.ReadInt64(buf, off + 40);
				uint attrs = (uint)Marshal.ReadInt32(buf, off + 56);
				int nameLen = Marshal.ReadInt32(buf, off + 60);
				uint ea = (uint)Marshal.ReadInt32(buf, off + 64);
				string name = Marshal.PtrToStringUni(new IntPtr(buf.ToInt64() + off + 68), nameLen / 2);
				if (name != "." && name != "..") {
					entries.Add(new DirEntry { Name = name, Attrs = attrs, Size = eof, EaSize = ea });
				}
				if (next == 0) break;
				off += next;
			}
		}
		int endErr = Marshal.GetLastWin32Error();
		if (endErr != ERROR_NO_MORE_FILES && endErr != ERROR_FILE_NOT_FOUND) {
			throw new Exception("Couldn't read " + displayPath + " (win32 error " + endErr + ").");
		}
		return entries;
	}

	static void VerifyStagingDescriptor(IntPtr h, string path, List<string> allowedWriteSids) {
		var desc = ReadDescriptor(h, path);
		if (!ContainsSid(allowedWriteSids, desc.Owner)) {
			throw new Exception(path + " in build stage belongs to unexpected owner " + desc.Owner + ".");
		}
		if (!desc.DaclPresent) {
			throw new Exception(path + " in build stage has a null DACL (world-writable).");
		}
		foreach (var ace in desc.Aces) {
			if (ace.Type == ACCESS_DENIED_ACE_TYPE) continue;
			if (ace.Type != ACCESS_ALLOWED_ACE_TYPE) {
				throw new Exception(path + " in build stage carries an unsupported ACE type (" + ace.Type + ").");
			}
			if ((ace.Mask & WRITE_OR_ACL_MASK) != 0 && !ContainsSid(allowedWriteSids, ace.Sid)) {
				throw new Exception(
					path + " in build stage grants write or ACL rights (0x" + ace.Mask.ToString("X8") + ") to unexpected SID " + ace.Sid + "."
				);
			}
		}
	}

	static long FindForeignProcessId(IntPtr h, string path, long myPid, IntPtr reuseBuf, int reuseSize) {
		if (reuseBuf != IntPtr.Zero) {
			IO_STATUS_BLOCK iosb;
			int status = NtQueryInformationFile(h, out iosb, reuseBuf, (uint)reuseSize, 47);
			if (status == 0) {
				long count = (long)(uint)Marshal.ReadInt32(reuseBuf, 0);
				int headerSize = IntPtr.Size;
				for (long i = 0; i < count; i++) {
					long pid = Marshal.ReadIntPtr(reuseBuf, headerSize + (int)(i * IntPtr.Size)).ToInt64();
					if (pid != 0 && pid != myPid) return pid;
				}
				return 0;
			}
			if (status != unchecked((int)0xC0000004) && status != unchecked((int)0x80000005)) {
				throw new Exception("Couldn't check open handles on " + path + " (ntstatus 0x" + status.ToString("X8") + ").");
			}
		}
		int bufSize = Math.Max(reuseSize * 2, 8192);
		for (int grow = 0; grow < 8; grow++) {
			IntPtr buf = Marshal.AllocHGlobal(bufSize);
			try {
				IO_STATUS_BLOCK iosb;
				int status = NtQueryInformationFile(h, out iosb, buf, (uint)bufSize, 47);
				if (status == unchecked((int)0xC0000004) || status == unchecked((int)0x80000005)) {
					bufSize *= 2;
					continue;
				}
				if (status != 0) {
					throw new Exception("Couldn't check open handles on " + path + " (ntstatus 0x" + status.ToString("X8") + ").");
				}
				long count = (long)(uint)Marshal.ReadInt32(buf, 0);
				int headerSize = IntPtr.Size;
				for (long i = 0; i < count; i++) {
					long pid = Marshal.ReadIntPtr(buf, headerSize + (int)(i * IntPtr.Size)).ToInt64();
					if (pid != 0 && pid != myPid) return pid;
				}
				return 0;
			} finally {
				Marshal.FreeHGlobal(buf);
			}
		}
		throw new Exception("Couldn't check open handles on " + path + " (too many handles).");
	}

	static readonly int[] HandleRetryDelaysMs = new int[] { 10, 20, 40, 80, 150 };

	static void AssertNoForeignHandles(IntPtr h, string path, long myPid, IntPtr reuseBuf, int reuseSize) {
		// Progressive brief retry avoids false failures from transient scanner reads while reliably
		// catching lingering build or concurrent-launch handles (including WRITE_DAC-only handles).
		for (int attempt = 0; attempt <= HandleRetryDelaysMs.Length; attempt++) {
			long foreign = FindForeignProcessId(h, path, myPid, reuseBuf, reuseSize);
			if (foreign == 0) return;
			if (attempt == HandleRetryDelaysMs.Length) {
				throw new Exception(path + " is still open in another process (PID " + foreign + ").");
			}
			Thread.Sleep(HandleRetryDelaysMs[attempt]);
		}
	}

	static bool BytesEqual(byte[] a, byte[] b) {
		if (a == null || b == null || a.Length != b.Length) return false;
		for (int i = 0; i < a.Length; i++) {
			if (a[i] != b[i]) return false;
		}
		return true;
	}

	static void RunParallel(int count, Action<int> body) {
		if (count <= 0) return;
		int workers = Math.Min(count, Math.Min(Math.Max(Environment.ProcessorCount * 2, 16), 32));
		if (workers == 1) {
			for (int i = 0; i < count; i++) body(i);
			return;
		}
		int next = -1;
		Exception firstError = null;
		var threads = new Thread[workers];
		for (int w = 0; w < workers; w++) {
			threads[w] = new Thread(() => {
				while (true) {
					if (Volatile.Read(ref firstError) != null) return;
					int idx = Interlocked.Increment(ref next);
					if (idx >= count) return;
					try {
						body(idx);
					} catch (Exception ex) {
						Interlocked.CompareExchange(ref firstError, ex, null);
						return;
					}
				}
			});
			threads[w].IsBackground = true;
			threads[w].Start();
		}
		for (int w = 0; w < workers; w++) threads[w].Join();
		if (firstError != null) throw firstError;
	}

	static void VerifyPublishedEntry(string entry, bool isDir, string meSid, List<string> fullSids, List<string> rxSids) {
		BY_HANDLE_FILE_INFORMATION info; int err;
		IntPtr h = OpenNoFollow(entry, READ_METADATA, FILE_SHARE_ALL, out info, out err);
		if (h == INVALID_HANDLE) {
			throw new Exception("Couldn't inspect " + entry + " (win32 error " + err + ").");
		}
		try {
			if ((info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
				throw new Exception(entry + " is a reparse point, which a tools directory may not hold.");
			}
			bool hIsDir = (info.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
			if (hIsDir != isDir) throw new Exception(entry + " changed type during verification.");
			if (!isDir && info.nNumberOfLinks != 1) {
				throw new Exception(entry + " has unexpected hard links (" + info.nNumberOfLinks + ") after publish.");
			}
			var desc = ReadDescriptor(h, entry);
			if (!string.Equals(desc.Owner, meSid, StringComparison.OrdinalIgnoreCase)) {
				throw new Exception(entry + " is owned by " + desc.Owner + " instead of " + meSid + " after publish.");
			}
			byte expectedFlags = isDir ? (byte)(OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE | INHERITED_ACE) : INHERITED_ACE;
			if (desc.Protected || !desc.DaclPresent || !MatchesExpectedAces(desc.Aces, fullSids, rxSids, expectedFlags)) {
				throw new Exception(entry + " does not match the read-only policy after publish.");
			}
		} finally { CloseHandle(h); }
	}

	static void InspectTree(string folder) {
		var links = new Dictionary<string, LinkTracker>();
		var stack = new Stack<DirNode>();
		IntPtr enumBuf = Marshal.AllocHGlobal(65536);
		try {
			BY_HANDLE_FILE_INFORMATION rInfo; int rErr;
			IntPtr hRoot = OpenNoFollow(folder, READ_INSPECT | SYNCHRONIZE, FILE_SHARE_ALL, out rInfo, out rErr);
			if (hRoot == INVALID_HANDLE) {
				throw new Exception("Couldn't inspect " + folder + " (win32 error " + rErr + ").");
			}
			if ((rInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
				CloseHandle(hRoot);
				throw new Exception(folder + " is a reparse point, which a tools directory may not be.");
			}
			if ((rInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
				CloseHandle(hRoot);
				throw new Exception(folder + " is not a directory.");
			}
			stack.Push(new DirNode { Handle = hRoot, SrcPath = folder, RelPath = "", RefCount = 1 });

			while (stack.Count > 0) {
				var dir = stack.Pop();
				try {
					var entries = EnumerateDirHandle(dir.Handle, dir.SrcPath, enumBuf, 65536);
					foreach (var e in entries) {
						string entry = dir.SrcPath + @"\" + e.Name;
						string bad = InvalidName(e.Name);
						if (bad != null) {
							throw new Exception(entry + " has a name Windows can't round-trip (" + bad + ").");
						}
						if ((e.Attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
							throw new Exception(entry + " is a reparse point (tag 0x" + e.EaSize.ToString("X8") + "), which a tools directory may not hold.");
						}
						if ((e.Attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
							BY_HANDLE_FILE_INFORMATION cInfo;
							IntPtr hChild = OpenChildNoFollow(dir.Handle, e.Name, entry, READ_INSPECT | SYNCHRONIZE, FILE_SHARE_ALL, NT_OPEN_DIR_OPTS, out cInfo);
							if ((cInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
								CloseHandle(hChild);
								throw new Exception(entry + " is a reparse point, which a tools directory may not hold.");
							}
							if ((cInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
								CloseHandle(hChild);
								throw new Exception(entry + " changed type during verification.");
							}
							stack.Push(new DirNode { Handle = hChild, SrcPath = entry, RelPath = "", RefCount = 1 });
						} else {
							BY_HANDLE_FILE_INFORMATION fInfo;
							IntPtr hFile = OpenChildNoFollow(dir.Handle, e.Name, entry, READ_METADATA | SYNCHRONIZE, FILE_SHARE_ALL, NT_OPEN_FILE_OPTS, out fInfo);
							try {
								if ((fInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
									throw new Exception(entry + " is a reparse point, which a tools directory may not hold.");
								}
								if ((fInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
									throw new Exception(entry + " changed type during verification.");
								}
								if (fInfo.nNumberOfLinks > 1) {
									string fid = fInfo.dwVolumeSerialNumber + ":" + fInfo.nFileIndexHigh + ":" + fInfo.nFileIndexLow;
									LinkTracker tr;
									if (!links.TryGetValue(fid, out tr)) {
										tr = new LinkTracker { Nlink = fInfo.nNumberOfLinks, Seen = 0, Path = entry };
										links[fid] = tr;
									} else if (fInfo.nNumberOfLinks > tr.Nlink) {
										tr.Nlink = fInfo.nNumberOfLinks;
									}
									tr.Seen++;
								}
							} finally { CloseHandle(hFile); }
						}
					}
				} finally {
					ReleaseDir(dir);
				}
			}

			foreach (var tr in links.Values) {
				if (tr.Seen < tr.Nlink) {
					throw new Exception(tr.Path + " is also linked from outside the tools directory.");
				}
			}
		} finally {
			while (stack.Count > 0) ReleaseDir(stack.Pop());
			Marshal.FreeHGlobal(enumBuf);
		}
	}

	public static string Inspect(string rawFolder) {
		string folder = NormalizePath(rawFolder);
		InspectTree(folder);
		return "ok";
	}

	public static string Publish(string rawFrom, string rawInto, string agentSid) {
		string srcRoot = NormalizePath(rawFrom);
		string dstRoot = NormalizePath(rawInto);
		string meSid = CurrentUserSid();
		long myPid = Process.GetCurrentProcess().Id;
		List<string> fullSids = FullSids(meSid);
		List<string> rxSids = new List<string> { SID_USERS, SID_APP_PACKAGES, SID_RESTRICTED_APP_PACKAGES };
		List<string> allowedWriteSids = FullSids(meSid);
		if (!string.IsNullOrEmpty(agentSid)) {
			if (!Regex.IsMatch(agentSid, @"^S-1-[0-9-]+$")) {
				throw new Exception("Invalid Windows SID: " + agentSid);
			}
			if (!ContainsSid(allowedWriteSids, agentSid)) allowedWriteSids.Add(agentSid);
		}

		// Verify destination parent (ready) is a real directory with the expected read-only policy.
		string readyParent = ParentOf(dstRoot);
		if (readyParent == null) throw new Exception(dstRoot + " has no parent directory.");
		{
			BY_HANDLE_FILE_INFORMATION pInfo; int pErr;
			IntPtr hp = OpenNoFollow(readyParent, READ_CONTROL, FILE_SHARE_ALL, out pInfo, out pErr);
			if (hp == INVALID_HANDLE) throw new Exception("Couldn't open parent " + readyParent + " (win32 error " + pErr + ").");
			try {
				if ((pInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (pInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
					throw new Exception(readyParent + " is not a real directory.");
				}
				var pDesc = ReadDescriptor(hp, readyParent);
				if (!IsTrustedOwner(pDesc.Owner, meSid) || !pDesc.Protected || !pDesc.DaclPresent
					|| !MatchesExpectedAces(pDesc.Aces, fullSids, rxSids, OBJECT_INHERIT_ACE | CONTAINER_INHERIT_ACE)) {
					throw new Exception(readyParent + " does not carry chopin's protected read-only policy.");
				}
			} finally { CloseHandle(hp); }
		}

		// Refuse if destination already exists (never overwrite an existing ready\<key>).
		{
			BY_HANDLE_FILE_INFORMATION dInfo; int dErr;
			IntPtr hd = OpenNoFollow(dstRoot, READ_CONTROL, FILE_SHARE_ALL, out dInfo, out dErr);
			if (hd != INVALID_HANDLE) {
				CloseHandle(hd);
				throw new Exception(dstRoot + " already exists.");
			}
			if (dErr != ERROR_FILE_NOT_FOUND && dErr != ERROR_PATH_NOT_FOUND) {
				throw new Exception("Couldn't check " + dstRoot + " before publish (win32 error " + dErr + ").");
			}
		}

		IntPtr mainNtBuf = Marshal.AllocHGlobal(4096);
		IntPtr enumBuf = Marshal.AllocHGlobal(65536);
		string tmpRoot = dstRoot + ".tmp-" + Guid.NewGuid().ToString("N").Substring(0, 8);
		bool renamed = false;
		bool verified = false;
		IntPtr pMeSid = IntPtr.Zero;
		IntPtr sdEmpty = IntPtr.Zero;
		var dirStack = new Stack<DirNode>();
		var jobQueue = new Queue<FileCopyJob>();
		try {
			// Open stage root handle-relatively from its verified parent (no reparse point on
			// stage, <key>.build, or out\), keeping hSrcRoot open for the handle-relative walk.
			IntPtr hSrcRoot;
			{
				string srcParent = ParentOf(srcRoot);
				if (srcParent == null) throw new Exception(srcRoot + " has no parent directory.");
				string srcGrand = ParentOf(srcParent);
				bool parentIsBuildDir = srcGrand != null && string.Equals(LeafOf(srcGrand), "stage", StringComparison.OrdinalIgnoreCase);
				if (parentIsBuildDir) VerifyExistingNotReparseDir(srcGrand);
				BY_HANDLE_FILE_INFORMATION spInfo; int spErr;
				IntPtr hParent = OpenNoFollow(srcParent, READ_INSPECT | SYNCHRONIZE, FILE_SHARE_ALL, out spInfo, out spErr);
				if (hParent == INVALID_HANDLE) {
					throw new Exception("Couldn't open staging parent " + srcParent + " (win32 error " + spErr + ").");
				}
				try {
					if ((spInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
						throw new Exception(srcParent + " is a reparse point, which a tools directory may not be.");
					}
					if ((spInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
						throw new Exception(srcParent + " is not a directory.");
					}
					if (parentIsBuildDir) {
						VerifyStagingDescriptor(hParent, srcParent, allowedWriteSids);
					}
					BY_HANDLE_FILE_INFORMATION sInfo;
					hSrcRoot = OpenChildNoFollow(hParent, LeafOf(srcRoot), srcRoot, READ_INSPECT | SYNCHRONIZE, FILE_SHARE_READ, NT_OPEN_DIR_OPTS, out sInfo);
					try {
						if ((sInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
							throw new Exception(srcRoot + " is a reparse point, which a tools directory may not be.");
						}
						if ((sInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
							throw new Exception(srcRoot + " is not a directory.");
						}
						AssertNoForeignHandles(hSrcRoot, srcRoot, myPid, mainNtBuf, 4096);
						VerifyStagingDescriptor(hSrcRoot, srcRoot, allowedWriteSids);
					} catch {
						CloseHandle(hSrcRoot);
						throw;
					}
				} finally { CloseHandle(hParent); }
			}
			dirStack.Push(new DirNode { Handle = hSrcRoot, SrcPath = srcRoot, RelPath = "", RefCount = 1 });

			if (!ConvertStringSidToSidW(meSid, out pMeSid)) {
				throw new Exception("Couldn't convert user SID (win32 error " + Marshal.GetLastWin32Error() + ").");
			}
			sdEmpty = MakeSd("D:");
			bool pres, def; IntPtr pEmptyDacl;
			if (!GetSecurityDescriptorDacl(sdEmpty, out pres, out pEmptyDacl, out def)) {
				throw new Exception("Couldn't build empty DACL.");
			}

			// Create brand-new temporary directory in ready\ with private protected ACL.
			// It stays private through the atomic rename to dstRoot so no other launch can open
			// read handles on it to block MoveFileExW.
			EnsureOwnedDir(tmpRoot, PrivateProtectedSddl(meSid), meSid, false);

			// Steps 1 & 2 (overlapped, strictly handle-relative):
			// Walk stage root using GetFileInformationByHandleEx(FileFullDirectoryInfo) and
			// NtOpenFile(RootDirectory = hParent, singleName, FILE_OPEN_REPARSE_POINT). Each
			// verified directory handle stays open (FILE_SHARE_READ) until every direct child
			// directory and file has been opened relative to it, eliminating intermediate-junction
			// path re-resolution by construction.
			var relDirs = new List<string> { "" };
			var relFiles = new List<string>();
			var links = new Dictionary<string, LinkTracker>();
			object linksGate = new object();
			object queueGate = new object();
			const int MAX_QUEUED_JOBS = 4096;
			bool walkDone = false;
			Exception firstError = null;
			byte[] emptyBytes = new byte[0];
			int workers = Math.Min(Math.Max(Environment.ProcessorCount, 8), 16);
			var threads = new Thread[workers];
			for (int w = 0; w < workers; w++) {
				threads[w] = new Thread(() => {
					byte[] buf = new byte[256 * 1024];
					IntPtr tNtBuf = Marshal.AllocHGlobal(4096);
					var localLinks = new Dictionary<string, LinkTracker>();
					try {
						using (SHA256 shaSrc = SHA256.Create())
						using (SHA256 shaDst = SHA256.Create()) {
							while (true) {
								FileCopyJob job;
								lock (queueGate) {
									while (jobQueue.Count == 0 && !walkDone && Volatile.Read(ref firstError) == null) {
										Monitor.Wait(queueGate);
									}
									if (Volatile.Read(ref firstError) != null) break;
									if (jobQueue.Count == 0) break;
									job = jobQueue.Dequeue();
									if (jobQueue.Count < MAX_QUEUED_JOBS) Monitor.PulseAll(queueGate);
								}
								IntPtr hSrc = INVALID_HANDLE;
								IntPtr hDst = INVALID_HANDLE;
								try {
									BY_HANDLE_FILE_INFORMATION sInfo;
									try {
										hSrc = OpenChildNoFollow(
											job.Parent.Handle,
											job.Name,
											job.SrcDisplay,
											READ_INSPECT | SYNCHRONIZE,
											FILE_SHARE_READ,
											NT_OPEN_FILE_OPTS,
											out sInfo
										);
									} finally {
										ReleaseDir(job.Parent);
									}
									if ((sInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
										throw new Exception(job.SrcDisplay + " is a reparse point, which a tools directory may not hold.");
									}
									if ((sInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) != 0) {
										throw new Exception(job.SrcDisplay + " changed type before copy.");
									}
									AssertNoForeignHandles(hSrc, job.SrcDisplay, myPid, tNtBuf, 4096);
									VerifyStagingDescriptor(hSrc, job.SrcDisplay, allowedWriteSids);
									if (sInfo.nNumberOfLinks > 1) {
										string fid = sInfo.dwVolumeSerialNumber + ":" + sInfo.nFileIndexHigh + ":" + sInfo.nFileIndexLow;
										LinkTracker tr;
										if (!localLinks.TryGetValue(fid, out tr)) {
											tr = new LinkTracker { Nlink = sInfo.nNumberOfLinks, Seen = 0, Path = job.SrcDisplay };
											localLinks[fid] = tr;
										} else if (sInfo.nNumberOfLinks > tr.Nlink) {
											tr.Nlink = sInfo.nNumberOfLinks;
										}
										tr.Seen++;
									}
									long actualSize = ((long)sInfo.nFileSizeHigh << 32) | sInfo.nFileSizeLow;
									if (actualSize != job.ExpectedSize) {
										throw new Exception(job.SrcDisplay + " changed size before copy.");
									}
									hDst = CreateFileW(ToExtended(job.Dst), GENERIC_READ_WRITE, FILE_SHARE_NONE, IntPtr.Zero, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, IntPtr.Zero);
									if (hDst == INVALID_HANDLE) {
										throw new Exception("Couldn't create " + job.Dst + " (win32 error " + Marshal.GetLastWin32Error() + ").");
									}
									shaSrc.Initialize();
									long totalRead = 0;
									while (true) {
										uint got;
										if (!ReadFile(hSrc, buf, (uint)buf.Length, out got, IntPtr.Zero)) {
											throw new Exception("Couldn't read " + job.SrcDisplay + " (win32 error " + Marshal.GetLastWin32Error() + ").");
										}
										if (got == 0) break;
										shaSrc.TransformBlock(buf, 0, (int)got, null, 0);
										uint writtenTotal = 0;
										while (writtenTotal < got) {
											uint wrote;
											if (writtenTotal == 0) {
												if (!WriteFile(hDst, buf, got, out wrote, IntPtr.Zero)) {
													throw new Exception("Couldn't write " + job.Dst + " (win32 error " + Marshal.GetLastWin32Error() + ").");
												}
											} else {
												byte[] rem = new byte[got - writtenTotal];
												Buffer.BlockCopy(buf, (int)writtenTotal, rem, 0, rem.Length);
												if (!WriteFile(hDst, rem, (uint)rem.Length, out wrote, IntPtr.Zero)) {
													throw new Exception("Couldn't write " + job.Dst + " (win32 error " + Marshal.GetLastWin32Error() + ").");
												}
											}
											if (wrote == 0) throw new Exception("Short write to " + job.Dst + ".");
											writtenTotal += wrote;
										}
										totalRead += got;
									}
									shaSrc.TransformFinalBlock(emptyBytes, 0, 0);
									if (totalRead != actualSize) {
										throw new Exception(job.SrcDisplay + " changed size while copying.");
									}
									byte[] srcHash = shaSrc.Hash;
									CloseHandle(hSrc);
									hSrc = INVALID_HANDLE;

									long rewound;
									if (!SetFilePointerEx(hDst, 0, out rewound, 0) || rewound != 0) {
										throw new Exception("Couldn't rewind " + job.Dst + " for hash verification.");
									}
									shaDst.Initialize();
									long totalVerify = 0;
									while (true) {
										uint got;
										if (!ReadFile(hDst, buf, (uint)buf.Length, out got, IntPtr.Zero)) {
											throw new Exception("Couldn't verify " + job.Dst + " (win32 error " + Marshal.GetLastWin32Error() + ").");
										}
										if (got == 0) break;
										shaDst.TransformBlock(buf, 0, (int)got, null, 0);
										totalVerify += got;
									}
									shaDst.TransformFinalBlock(emptyBytes, 0, 0);
									if (totalVerify != totalRead || !BytesEqual(srcHash, shaDst.Hash)) {
										throw new Exception(job.Dst + " failed size/hash verification after copy.");
									}
								} catch (Exception ex) {
									Interlocked.CompareExchange(ref firstError, ex, null);
									lock (queueGate) { Monitor.PulseAll(queueGate); }
									return;
								} finally {
									if (hSrc != INVALID_HANDLE) CloseHandle(hSrc);
									if (hDst != INVALID_HANDLE) CloseHandle(hDst);
								}
							}
						}
						if (Volatile.Read(ref firstError) == null && localLinks.Count > 0) {
							lock (linksGate) {
								foreach (var kv in localLinks) {
									LinkTracker existing;
									if (links.TryGetValue(kv.Key, out existing)) {
										existing.Seen += kv.Value.Seen;
										if (kv.Value.Nlink > existing.Nlink) existing.Nlink = kv.Value.Nlink;
									} else {
										links[kv.Key] = kv.Value;
									}
								}
							}
						}
					} finally {
						Marshal.FreeHGlobal(tNtBuf);
					}
				});
				threads[w].IsBackground = true;
				threads[w].Start();
			}

			try {
				while (dirStack.Count > 0 && Volatile.Read(ref firstError) == null) {
					var dir = dirStack.Pop();
					try {
						var entries = EnumerateDirHandle(dir.Handle, dir.SrcPath, enumBuf, 65536);
						foreach (var e in entries) {
							if (Volatile.Read(ref firstError) != null) break;
							string srcEntry = dir.SrcPath + @"\" + e.Name;
							string relEntry = dir.RelPath.Length == 0 ? e.Name : dir.RelPath + @"\" + e.Name;
							string dstEntry = tmpRoot + @"\" + relEntry;
							string bad = InvalidName(e.Name);
							if (bad != null) {
								throw new Exception(srcEntry + " has a name Windows can't round-trip (" + bad + ").");
							}
							if ((e.Attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
								throw new Exception(srcEntry + " is a reparse point (tag 0x" + e.EaSize.ToString("X8") + "), which a tools directory may not hold.");
							}
							if ((e.Attrs & FILE_ATTRIBUTE_DIRECTORY) != 0) {
								BY_HANDLE_FILE_INFORMATION cInfo;
								IntPtr hChild = OpenChildNoFollow(dir.Handle, e.Name, srcEntry, READ_INSPECT | SYNCHRONIZE, FILE_SHARE_READ, NT_OPEN_DIR_OPTS, out cInfo);
								try {
									if ((cInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
										throw new Exception(srcEntry + " is a reparse point, which a tools directory may not hold.");
									}
									if ((cInfo.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) == 0) {
										throw new Exception(srcEntry + " changed type during stage walk.");
									}
									AssertNoForeignHandles(hChild, srcEntry, myPid, mainNtBuf, 4096);
									VerifyStagingDescriptor(hChild, srcEntry, allowedWriteSids);
									if (!CreateDirectoryW(ToExtended(dstEntry), IntPtr.Zero)) {
										throw new Exception("Couldn't create " + dstEntry + " (win32 error " + Marshal.GetLastWin32Error() + ").");
									}
								} catch {
									CloseHandle(hChild);
									throw;
								}
								relDirs.Add(relEntry);
								dirStack.Push(new DirNode { Handle = hChild, SrcPath = srcEntry, RelPath = relEntry, RefCount = 1 });
							} else {
								var job = new FileCopyJob {
									Parent = dir,
									Name = e.Name,
									SrcDisplay = srcEntry,
									Dst = dstEntry,
									ExpectedSize = e.Size
								};
								lock (queueGate) {
									while (jobQueue.Count >= MAX_QUEUED_JOBS && Volatile.Read(ref firstError) == null) {
										Monitor.Wait(queueGate);
									}
									if (Volatile.Read(ref firstError) != null) break;
									Interlocked.Increment(ref dir.RefCount);
									jobQueue.Enqueue(job);
									Monitor.Pulse(queueGate);
								}
								relFiles.Add(relEntry);
							}
						}
					} finally {
						ReleaseDir(dir);
					}
				}
			} catch (Exception ex) {
				Interlocked.CompareExchange(ref firstError, ex, null);
			} finally {
				lock (queueGate) {
					walkDone = true;
					Monitor.PulseAll(queueGate);
				}
				for (int w = 0; w < workers; w++) threads[w].Join();
				while (jobQueue.Count > 0) ReleaseDir(jobQueue.Dequeue().Parent);
				while (dirStack.Count > 0) ReleaseDir(dirStack.Pop());
			}
			if (firstError != null) throw firstError;

			// Refuse external hard links (stage was never mutated, and tmpRoot is deleted in finally).
			foreach (var tr in links.Values) {
				if (tr.Seen < tr.Nlink) {
					throw new Exception(tr.Path + " is also linked from outside the tools directory.");
				}
			}

			// Step 3: When elevated, Windows defaults new objects' owner to Administrators (S-1-5-32-544);
			// normalize owner to meSid in parallel while tmpRoot is still private. Standard users already
			// own every fresh object (0 work).
			bool needOwnerReset;
			{
				BY_HANDLE_FILE_INFORMATION tInfo; int tErr;
				IntPtr ht = OpenNoFollow(tmpRoot, READ_CONTROL, FILE_SHARE_ALL, out tInfo, out tErr);
				if (ht == INVALID_HANDLE) throw new Exception("Couldn't inspect " + tmpRoot + " (win32 error " + tErr + ").");
				try {
					needOwnerReset = !string.Equals(ReadDescriptor(ht, tmpRoot).Owner, meSid, StringComparison.OrdinalIgnoreCase);
				} finally { CloseHandle(ht); }
			}
			if (needOwnerReset) {
				int totalEntries = relDirs.Count + relFiles.Count;
				RunParallel(totalEntries, idx => {
					string rel = idx < relDirs.Count ? relDirs[idx] : relFiles[idx - relDirs.Count];
					string entry = rel.Length == 0 ? tmpRoot : tmpRoot + @"\" + rel;
					BY_HANDLE_FILE_INFORMATION oInfo; int oErr;
					IntPtr ho = OpenNoFollow(entry, READ_CONTROL | WRITE_OWNER, FILE_SHARE_ALL, out oInfo, out oErr);
					if (ho == INVALID_HANDLE) throw new Exception("Couldn't open " + entry + " to set owner (win32 error " + oErr + ").");
					try {
						SetOwnerTo(ho, pMeSid, entry);
					} finally { CloseHandle(ho); }
				});
			}

			// Step 4: Atomic rename ready\<key>.tmp-* -> ready\<key> WHILE STILL PRIVATE, retrying
			// transient win32 errors 5/32 (e.g. Windows Defender real-time scanner finishing on new files).
			int[] renameDelaysMs = new int[] { 25, 50, 100, 200, 400, 800, 1500, 3000 };
			for (int attempt = 0; attempt <= renameDelaysMs.Length; attempt++) {
				if (MoveFileExW(ToExtended(tmpRoot), ToExtended(dstRoot), 0)) {
					renamed = true;
					break;
				}
				int moveErr = Marshal.GetLastWin32Error();
				if ((moveErr != ERROR_ACCESS_DENIED && moveErr != ERROR_SHARING_VIOLATION) || attempt == renameDelaysMs.Length) {
					throw new Exception("Couldn't move published tools into " + dstRoot + " (win32 error " + moveErr + ").");
				}
				Thread.Sleep(renameDelaysMs[attempt]);
			}

			// Step 5: Unprotect dstRoot so ready's exact 6 inherited read-only ACEs propagate to every entry.
			{
				BY_HANDLE_FILE_INFORMATION tInfo; int tErr;
				IntPtr ht = OpenNoFollow(dstRoot, READ_CONTROL | WRITE_DAC, FILE_SHARE_ALL, out tInfo, out tErr);
				if (ht == INVALID_HANDLE) throw new Exception("Couldn't publish " + dstRoot + " (win32 error " + tErr + ").");
				try {
					if ((tInfo.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) != 0) {
						throw new Exception(dstRoot + " became a reparse point.");
					}
					uint pubErr = SetSecurityInfo(ht, SE_FILE_OBJECT, DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION, IntPtr.Zero, IntPtr.Zero, pEmptyDacl, IntPtr.Zero);
					if (pubErr != 0) throw new Exception("Couldn't publish " + dstRoot + " (win32 error " + pubErr + ").");
				} finally { CloseHandle(ht); }
			}

			// Step 6: Verify every fresh directory and file at its final path carries the exact inherited
			// read-only policy, connector ownership, zero reparse points, and nlink == 1.
			RunParallel(relDirs.Count + relFiles.Count, idx => {
				bool isDir = idx < relDirs.Count;
				string rel = isDir ? relDirs[idx] : relFiles[idx - relDirs.Count];
				string entry = rel.Length == 0 ? dstRoot : dstRoot + @"\" + rel;
				VerifyPublishedEntry(entry, isDir, meSid, fullSids, rxSids);
			});
			verified = true;
			return "ok";
		} finally {
			while (jobQueue.Count > 0) ReleaseDir(jobQueue.Dequeue().Parent);
			while (dirStack.Count > 0) ReleaseDir(dirStack.Pop());
			Marshal.FreeHGlobal(enumBuf);
			Marshal.FreeHGlobal(mainNtBuf);
			if (!renamed) {
				try { RemovePathRecursive(tmpRoot); } catch {}
			} else if (!verified) {
				try { RemovePathRecursive(dstRoot); } catch {}
			}
			if (pMeSid != IntPtr.Zero) LocalFree(pMeSid);
			if (sdEmpty != IntPtr.Zero) LocalFree(sdEmpty);
		}
	}

	class DeleteLeaf {
		public string Ext;
		public string Path;
		public uint Attrs;
	}

	static void DeleteLeafNow(DeleteLeaf leaf) {
		if ((leaf.Attrs & FILE_ATTRIBUTE_READONLY) != 0) {
			SetFileAttributesW(leaf.Ext, leaf.Attrs & ~FILE_ATTRIBUTE_READONLY);
		}
		bool isDirLink = (leaf.Attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 && (leaf.Attrs & FILE_ATTRIBUTE_DIRECTORY) != 0;
		bool ok = isDirLink ? RemoveDirectoryW(leaf.Ext) : DeleteFileW(leaf.Ext);
		if (!ok) {
			int derr = Marshal.GetLastWin32Error();
			if (derr != ERROR_FILE_NOT_FOUND && derr != ERROR_PATH_NOT_FOUND) {
				throw new Exception("Couldn't remove " + leaf.Path + " (win32 error " + derr + ").");
			}
		}
	}

	static void RemovePathRecursive(string path) {
		string ext = ToExtended(path);
		BY_HANDLE_FILE_INFORMATION info; int err;
		IntPtr h = OpenNoFollow(path, READ_METADATA, FILE_SHARE_ALL, out info, out err);
		if (h == INVALID_HANDLE) {
			if (err == ERROR_FILE_NOT_FOUND || err == ERROR_PATH_NOT_FOUND) return;
			if (DeleteFileW(ext) || RemoveDirectoryW(ext)) return;
			throw new Exception("Couldn't remove " + path + " (win32 error " + err + ").");
		}
		uint attrs = info.dwFileAttributes;
		CloseHandle(h);
		if ((attrs & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (attrs & FILE_ATTRIBUTE_DIRECTORY) == 0) {
			DeleteLeafNow(new DeleteLeaf { Ext = ext, Path = path, Attrs = attrs });
			return;
		}
		var dirs = new List<DeleteLeaf>();
		var leaves = new List<DeleteLeaf>();
		var stack = new Stack<string>();
		dirs.Add(new DeleteLeaf { Ext = ext, Path = path, Attrs = attrs });
		stack.Push(path);
		while (stack.Count > 0) {
			string dir = stack.Pop();
			WIN32_FIND_DATAW fd;
			IntPtr hf = FindFirstFileExW(ToExtended(dir) + @"\*", 1, out fd, 0, IntPtr.Zero, FIND_FIRST_EX_LARGE_FETCH);
			if (hf == INVALID_HANDLE) {
				int ferr = Marshal.GetLastWin32Error();
				if (ferr == ERROR_FILE_NOT_FOUND || ferr == ERROR_NO_MORE_FILES) continue;
				throw new Exception("Couldn't read " + dir + " while removing it (win32 error " + ferr + ").");
			}
			try {
				do {
					string name = fd.cFileName;
					if (name == "." || name == "..") continue;
					string child = dir + @"\" + name;
					string childExt = ToExtended(child);
					uint a = fd.dwFileAttributes;
					if ((a & FILE_ATTRIBUTE_REPARSE_POINT) != 0 || (a & FILE_ATTRIBUTE_DIRECTORY) == 0) {
						// Never enter reparse points; delete the link or regular file directly.
						leaves.Add(new DeleteLeaf { Ext = childExt, Path = child, Attrs = a });
					} else {
						dirs.Add(new DeleteLeaf { Ext = childExt, Path = child, Attrs = a });
						stack.Push(child);
					}
				} while (FindNextFileW(hf, out fd));
			} finally { FindClose(hf); }
		}
		RunParallel(leaves.Count, idx => DeleteLeafNow(leaves[idx]));
		for (int i = dirs.Count - 1; i >= 0; i--) {
			var d = dirs[i];
			if ((d.Attrs & FILE_ATTRIBUTE_READONLY) != 0) {
				SetFileAttributesW(d.Ext, d.Attrs & ~FILE_ATTRIBUTE_READONLY);
			}
			if (!RemoveDirectoryW(d.Ext)) {
				int rerr = Marshal.GetLastWin32Error();
				if (rerr != ERROR_FILE_NOT_FOUND && rerr != ERROR_PATH_NOT_FOUND) {
					throw new Exception("Couldn't remove " + d.Path + " (win32 error " + rerr + ").");
				}
			}
		}
	}

	public static string Remove(string rawPath) {
		string path = NormalizePath(rawPath);
		RemovePathRecursive(path);
		return "ok";
	}
}
`;

const WIN32_TOOLS_CS_B64 = Buffer.from(WIN32_TOOLS_CS, "utf8").toString("base64");

/**
 * Builds the PowerShell 5.1 script that runs one `WindowsAccessRequest` via `ChopinWinTools` and
 * emits a single UTF-8 JSON line (`{ ok: true }` or `{ ok: false, error: "..." }`). Both the C#
 * source and the request payload travel as Base64 so paths containing quotes, Unicode quote
 * delimiters, `%VAR%`, spaces, or non-ASCII characters never undergo shell parsing or OEM code-page
 * conversion.
 */
export function windowsAccessScript(request: WindowsAccessRequest): string {
	let reqB64 = Buffer.from(JSON.stringify(request), "utf8").toString("base64");
	return [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)",
		`$req = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${reqB64}')) | ConvertFrom-Json`,
		`Add-Type -Language CSharp -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${WIN32_TOOLS_CS_B64}')))`,
		"try {",
		"\t$res = switch ($req.op) {",
		"\t\t'secure'  { [ChopinWinTools]::Secure([string]$req.root) }",
		"\t\t'prepare' { [ChopinWinTools]::Prepare([string]$req.directory) }",
		"\t\t'lend'    { [ChopinWinTools]::Lend([string[]]@($req.write), [string[]]@($req.read), [string]$req.sid) }",
		"\t\t'publish' { [ChopinWinTools]::Publish([string]$req.from, [string]$req.into, [string]$req.agentSid) }",
		"\t\t'inspect' { [ChopinWinTools]::Inspect([string]$req.folder) }",
		"\t\t'remove'  { [ChopinWinTools]::Remove([string]$req.path) }",
		"\t\tdefault   { throw ('Unknown operation: ' + $req.op) }",
		"\t}",
		"\t[Console]::Out.WriteLine((@{ ok = $true; result = $res } | ConvertTo-Json -Compress -Depth 4))",
		"} catch {",
		"\t$msg = if ($_.Exception.InnerException) { $_.Exception.InnerException.Message } else { $_.Exception.Message }",
		"\t[Console]::Out.WriteLine((@{ ok = $false; error = $msg } | ConvertTo-Json -Compress))",
		"\texit 1",
		"}",
	].join("\n");
}

/** Tiny ASCII bootstrap passed via `-EncodedCommand` that executes the full pure-ASCII script from stdin. */
const STDIN_RUNNER_ENCODED = Buffer.from(
	"$ProgressPreference = 'SilentlyContinue'; $ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); & ([scriptblock]::Create([Console]::In.ReadToEnd()))",
	"utf16le",
).toString("base64");

async function runWindowsAccess(
	run: Command,
	systemRoot: string,
	request: WindowsAccessRequest,
): Promise<{ ok: true; result?: string } | { ok: false; error: string }> {
	let script = windowsAccessScript(request);
	let out = await run(
		join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
		[
			"-NoProfile",
			"-NonInteractive",
			"-OutputFormat",
			"Text",
			"-EncodedCommand",
			STDIN_RUNNER_ENCODED,
		],
		script,
	);
	let lines = out.stdout.split(/\r?\n/).filter(line => line.length > 0);
	let last = lines.at(-1);
	if (last) {
		try {
			let parsed = JSON.parse(last) as { ok?: unknown; result?: string; error?: string };
			if (parsed.ok === true && out.status === 0) return { ok: true, result: parsed.result };
			if (parsed.ok === false && typeof parsed.error === "string") {
				return { ok: false, error: parsed.error };
			}
		} catch { /* Fall through to raw stderr/stdout. */ }
	}
	return {
		ok: false,
		error: (out.stderr || out.stdout || `exit ${out.status}`).trim(),
	};
}

/**
 * The root's owner and access, made and checked with native Win32 security APIs through Windows
 * PowerShell 5.1 (`ChopinWinTools`): non-following handle opens (`FILE_FLAG_OPEN_REPARSE_POINT` /
 * `FILE_OPEN_REPARSE_POINT`), `\\?\` extended-length paths, UTF-8 JSON output, and numeric Win32
 * error checks (no localized tool-output parsing).
 */
export function icaclsAccess(
	run: Command = command,
	systemRoot = defaultSystemRoot(),
): ToolsAccess {
	let call = async (request: WindowsAccessRequest, context: string) => {
		let result = await runWindowsAccess(run, systemRoot, request);
		if (!result.ok) throw new Error(result.error || context);
	};
	return {
		async secure(root) {
			await call({ op: "secure", root }, `Couldn't make ${root} chopin's own.`);
		},
		async prepare(directory) {
			await call({ op: "prepare", directory }, `Couldn't prepare ${directory}.`);
		},
		async lend(folders, sid, readOnly = []) {
			await call(
				{ op: "lend", write: folders, read: readOnly, sid },
				`Couldn't let the build access ${[...folders, ...readOnly].join(", ")}.`,
			);
		},
		async publish(from, into, agentSid) {
			await call(
				{ op: "publish", from, into, ...(agentSid ? { agentSid } : {}) },
				`Couldn't publish ${into} from ${from}.`,
			);
		},
		async remove(path) {
			await call({ op: "remove", path }, `Couldn't remove ${path}.`);
		},
	};
}
