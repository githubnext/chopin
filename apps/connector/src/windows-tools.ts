import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	appendFile,
	copyFile,
	lstat,
	mkdir,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	cached,
	type Downloader,
	imageName,
	type ImageRecipe,
	installInputs,
	lockImage,
	NODE_RELEASE,
} from "./images";
import { processStart, staleLock, type StartProbe } from "./workspace";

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

/**
 * Where a connector keeps its Windows tools directories: a folder of its own in ProgramData, named by
 * its state directory. Not under the user's profile, which the separate account an isolation
 * session runs as can't read.
 */
export function windowsToolsRoot(
	base: string,
	programData = process.env.ProgramData || process.env.PROGRAMDATA || "C:\\ProgramData",
) {
	return join(programData, `chopin-${createHash("sha256").update(base).digest("hex").slice(0, 8)}`);
}

/**
 * The build that makes `recipe`'s tools directory, run by Windows PowerShell 5.1 in a session of
 * its own whose agent user may write the directory and its scratch, once the connector has unpacked
 * Node and Git for Windows into it. It runs the install commands one after another in the same
 * session, each read on its own so one that doesn't parse is named, stopping at the first that
 * throws or leaves a nonzero exit code, and says which.
 */
export function windowsBuildScript(recipe: ImageRecipe): string {
	let count = recipe.install.length;
	let commands = recipe.install.map(command =>
		`'${Buffer.from(command, "utf8").toString("base64")}'`
	);
	return [
		"$ErrorActionPreference = 'Stop'",
		"$ProgressPreference = 'SilentlyContinue'",
		'function chopin-fail([string]$words, [int]$code = 1) { [Console]::Error.WriteLine("chopin: $words"); exit $code }',
		"& node --version",
		'if ($LASTEXITCODE -ne 0) { chopin-fail "Node doesn\'t run (exit $LASTEXITCODE)" }',
		"& git --version",
		'if ($LASTEXITCODE -ne 0) { chopin-fail "git doesn\'t run (exit $LASTEXITCODE)" }',
		`$chopin_commands = @(${commands.join(", ")})`,
		`for ($chopin_at = 1; $chopin_at -le ${count}; $chopin_at++) {`,
		"\t$chopin_source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($chopin_commands[$chopin_at - 1]))",
		`\ttry { $chopin_block = [scriptblock]::Create($chopin_source) } catch { chopin-fail "install command $chopin_at of ${count} isn't PowerShell: $($_.Exception.Message)" }`,
		"\t$global:LASTEXITCODE = 0",
		`\ttry { . $chopin_block } catch { chopin-fail "install command $chopin_at of ${count} failed: $($_.Exception.Message)" }`,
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

/** What the build of a tools directory recorded in `<root>\<key>.json`. */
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

/** The variables the directory may not set: the session's own. */
const RESERVED = new Set([
	"PATH",
	"COMSPEC",
	"SYSTEMROOT",
	"WINDIR",
	"USERPROFILE",
	"APPDATA",
	"LOCALAPPDATA",
	"TEMP",
	"TMP",
	"HOME",
	"HOMEDRIVE",
	"HOMEPATH",
]);

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * `value` as a path inside the directory, by `/` or `\`, or why it isn't one. With `glob`, a part may
 * be `*`, any one part.
 */
function inside(value: string, what: string, glob = false): string {
	let parts = value.split(/[\\/]+/).filter(part => part !== "" && part !== ".");
	let wrong = !parts.length || /^[A-Za-z]:/.test(value) || /^[\\/]/.test(value)
		|| parts.some(part => part === ".." || (!(glob && part === "*") && /[:*?"<>|]/.test(part)));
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
		let info = await stat(join(root, path)).catch(() => undefined);
		if (!info?.isDirectory()) {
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
			if (!NAME.test(name) || RESERVED.has(name.toUpperCase())) {
				throw new Error(`.chopin\\env.json sets ${name}, which a tools directory may not set.`);
			}
			if (typeof value !== "string") {
				throw new Error(`.chopin\\env.json gives ${name} a value that isn't text.`);
			}
			environment[name] = value;
		}
	}
	let homes: Record<string, Home> = {};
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
			if (!NAME.test(name) || RESERVED.has(name.toUpperCase())) {
				throw new Error(`.chopin\\homes.json names ${name}, which a tools directory may not set.`);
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

/** What a session's PATH starts with for the directory at `root` that declares `path`. */
export function toolsPath(root: string, path: readonly string[]) {
	return [
		...path.map(item => join(root, item)),
		root,
		join(root, "node"),
		join(root, "git", "cmd"),
		join(root, "git", "bin"),
		join(root, "git", "usr", "bin"),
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
export function windowsPath(
	systemRoot = process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
) {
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
	 * Makes `root` the connector's own: it alone, SYSTEM and Administrators may change it, and every
	 * user and app container may read it, everything in it inheriting that. Throws, saying why, for
	 * a root another user owns.
	 */
	secure(root: string): Promise<void>;
	/** Lets the agent user `sid` change `folders` and everything in them. */
	lend(folders: string[], sid: string): Promise<void>;
	/**
	 * Takes `folder` back once its build's session has ended: everything in it gets the root's access
	 * again, which lets no agent user change anything. Throws, saying why, when it can't.
	 */
	reclaim(folder: string): Promise<void>;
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
};

/** Unpacks an archive into a folder. */
export type Unpacker = (archive: string, into: string) => Promise<void>;

/**
 * Unpacks with Windows' own `tar` (bsdtar), which reads `.zip` and `.tar.bz2`, hard links included.
 * Symbolic links are left out: making one takes a privilege a standard user doesn't have, and the
 * ones Git for Windows carries (`dev/fd`, `etc/mtab`) name POSIX paths its runtime emulates.
 */
export function windowsTar(systemRoot = process.env.SystemRoot || "C:\\Windows"): Unpacker {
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

/** Writes `<key>.json` whole: a chopin reads the record before it or after it, never half. */
async function writeRecord(root: string, key: string, record: ToolsRecord) {
	let temporary = join(root, `${key}.json-${process.pid}-${randomBytes(4).toString("hex")}`);
	await writeFile(temporary, JSON.stringify(record));
	await rename(temporary, join(root, `${key}.json`));
}

function toolsOf(root: string, record: ToolsRecord): WindowsTools {
	let directory = join(root, record.key);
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

/** The directory `<root>\<key>`, as its build recorded it. */
function recorded(root: string, key: string): ToolsRecord | undefined {
	try {
		let record = JSON.parse(readFileSync(join(root, `${key}.json`), "utf8")) as ToolsRecord;
		if (record.key !== key || !Array.isArray(record.path) || !Array.isArray(record.programs)) {
			return undefined;
		}
		if (!statSync(join(root, key)).isDirectory()) return undefined;
		return { ...record, environment: record.environment ?? {}, homes: record.homes ?? {} };
	} catch {
		return undefined;
	}
}

/**
 * The tools directory each program of `recipes` runs with: one per key, so recipes with the same
 * install share one, built once and checked for all their programs. A directory is found where it
 * was built before, and checked for any program it wasn't checked for then; otherwise it is built
 * at `<root>\<key>`, in place, since Windows tools keep the paths they were installed at, and
 * recorded in `<root>\<key>.json` once it passed. One build of a key runs at a time: in this
 * process every caller shares the one under way, and across the chopins on a root one holds
 * `<key>.lock` while another waits for it and finds the directory made.
 */
export async function windowsToolsStore(
	recipes: Map<string, ImageRecipe>,
	options: WindowsToolsOptions,
): Promise<WindowsToolsStore> {
	await mkdir(options.root, { recursive: true });
	await options.access.secure(options.root);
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
			flight = ensureTools(key, group.recipes, group.inputs, options).finally(() =>
				flights.delete(key)
			);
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

/** The command line Windows PowerShell runs `script` with, read from a file. */
export function powershellCommand(script: string, systemRoot = "C:\\Windows") {
	let powershell = join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
	return `${commandWord(powershell)} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File ${
		commandWord(script)
	}`;
}

/**
 * A path as a session's `cmd /c` passes it on: quoted only when it has to be, since `cmd /c` drops
 * the first and last quote of a line that starts with one.
 */
function commandWord(path: string) {
	return /^[^\s"&|<>^()%!,;=]+$/.test(path) ? path : `"${path}"`;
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
	let systemRoot = options.systemRoot ?? process.env.SystemRoot ?? process.env.SYSTEMROOT
		?? "C:\\Windows";
	let release = await lockImage(
		join(root, `${key}.lock`),
		() => options.waiting?.(recipes),
		options.probe ?? processStart(),
	);
	let directory = join(root, key);
	let scratch = join(root, `${key}.build`);
	let given = join(root, `${key}.in`);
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
		options.building?.(recipes);
		// What a build that didn't finish left: never a directory's record, so never in use. Its
		// session may have outlived its chopin and still hold it, so such sessions end first.
		let left = [directory, scratch, given];
		if (left.some(path => existsSync(path))) await options.sweep?.();
		for (let path of left) await setAside(path);
		await mkdir(directory);
		await mkdir(scratch);
		await mkdir(given);
		let recipe = recipes[0]!;
		// Node and Git for Windows, checked by their SHA-256, are unpacked here by Windows' own tar:
		// nothing of theirs runs until the build does, in its session.
		let pins = options.pins ?? WINDOWS_TOOLS_PINS;
		let unpack = options.unpack ?? windowsTar(systemRoot);
		let node = await cached(options.base, pins.node.url, pins.node.sha256, options.download);
		let unpacked = join(scratch, "node-unpacked");
		await mkdir(unpacked);
		await unpack(node, unpacked);
		let [top, ...more] = await readdir(unpacked);
		if (!top || more.length) {
			throw new Error("The Node.js archive isn't one folder, as the pinned one is.");
		}
		await rename(join(unpacked, top), join(directory, "node"));
		await rm(unpacked, { recursive: true, force: true });
		let git = await cached(options.base, pins.git.url, pins.git.sha256, options.download);
		await mkdir(join(directory, "git"));
		await unpack(git, join(directory, "git"));
		// The repositories a session clones are its own, whoever Windows says owns their folders.
		await mkdir(join(directory, "git", "etc"), { recursive: true });
		await appendFile(join(directory, "git", "etc", "gitconfig"), "\n[safe]\n\tdirectory = *\n");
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
			Path: [...toolsPath(directory, []), ...windowsPath(systemRoot)].join(";"),
			npm_config_prefix: directory,
			npm_config_update_notifier: "false",
			npm_config_fund: "false",
			npm_config_audit: "false",
			CHOPIN_BUILD: scratch,
		});
		let result = await options.run({
			commandLine: powershellCommand(script, systemRoot),
			cwd: scratch,
			environment,
			lend: sid => options.access.lend([directory, scratch], sid),
		});
		if (result.code !== 0) {
			throw new Error(`Couldn't build ${name} (exit ${result.code}):\n${lastLines(result.output)}`);
		}
		// Its session has ended, so nothing changes it from here on: it must lead nowhere outside
		// itself, and then no agent user may change anything in it.
		await selfContained(directory);
		await options.access.reclaim(directory);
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
		if (!recorded(root, key)) await rm(directory, { recursive: true, force: true }).catch(() => {});
		throw error;
	} finally {
		await rm(scratch, { recursive: true, force: true }).catch(() => {});
		await rm(given, { recursive: true, force: true }).catch(() => {});
		await release();
	}
}

/**
 * Moves what an unfinished build left out of the way, then removes it if it can. A session's agent
 * user owns what it made and may have shut the connector out of a folder in it, which only an
 * administrator can then remove; moving the whole aside needs no access to what is inside.
 */
async function setAside(path: string) {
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
	await rm(aside, { recursive: true, force: true }).catch(() => {});
}

/**
 * Refuses a built directory that leads outside itself: a junction or symbolic link to elsewhere,
 * or a file also linked from elsewhere. Its build's agent user made all of it, and neither chopin,
 * which reads and copies from it, nor a session may be led past it.
 */
export async function selfContained(directory: string) {
	let links = new Map<bigint, { nlink: bigint; seen: bigint; path: string }>();
	let walk = async (folder: string) => {
		let entries = await readdir(folder, { withFileTypes: true }).catch(error => {
			throw new Error(`Couldn't look through ${folder}, which its build made: ${error.message}`);
		});
		// The entry's own type, not lstat's alone: Bun's lstat reads a junction to a volume path
		// (`\\?\Volume{…}\…`) as the folder it leads to, while the entry knows it is a link.
		for (let entry of entries) {
			let path = join(folder, entry.name);
			let info = await lstat(path, { bigint: true });
			if (entry.isSymbolicLink() || info.isSymbolicLink()) {
				let target = await readlink(path).then(to => resolve(dirname(path), to), () => undefined);
				let inside = target === undefined ? ".." : relative(directory, target);
				if (inside.startsWith("..") || isAbsolute(inside)) {
					throw new Error(
						`${path} leads outside the tools directory${target ? `, to ${target}` : ""}.`,
					);
				}
			} else if (info.isDirectory()) {
				await walk(path);
			} else if (info.nlink > 1n) {
				let link = links.get(info.ino) ?? { nlink: info.nlink, seen: 0n, path };
				link.seen++;
				links.set(info.ino, link);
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
 * Removes the tools directories and unfinished builds no key in `keep` or `inUse` (the keys live
 * sessions run with) names, and leaves a key another chopin holds the lock of. A directory Windows
 * still holds a file of goes on a later prune.
 */
export async function pruneWindowsTools(
	root: string,
	keep: readonly string[],
	inUse: readonly string[] = [],
	probe: StartProbe = processStart(),
) {
	let names: string[];
	try {
		names = await readdir(root);
	} catch {
		return;
	}
	let held = new Set<string>();
	for (let name of names) {
		if (name.endsWith(".lock") && !await staleLock(join(root, name), probe)) {
			held.add(name.slice(0, -".lock".length));
		}
	}
	let kept = new Set([...keep, ...inUse]);
	for (let name of names) {
		let key = basename(name).split(".")[0]!;
		if (held.has(key)) continue;
		if (kept.has(key) && (name === key || name === `${key}.json`)) continue;
		if (name.includes(".lock-") || name.includes(".json-")) {
			let made = await stat(join(root, name)).then(info => info.mtimeMs, () => 0);
			if (Date.now() - made < 60_000) continue;
		}
		await rm(join(root, name), { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * A Windows PowerShell script that prints, a line each, the parts of `folder`, it included, whose
 * access isn't all inherited: protected from what their folder gives, holding entries of their
 * own, or unreadable. It looks at links but doesn't follow them. It reads 90,000 in 5 s, where
 * `icacls /t` takes 90.
 */
export function ownAccessScript(folder: string) {
	return `
$ErrorActionPreference = 'Stop'
$sid = [Security.Principal.SecurityIdentifier]
$own = New-Object Collections.Generic.List[string]
function check([string]$path, [bool]$folder) {
	try {
		$acl = if ($folder) { [IO.Directory]::GetAccessControl($path, 'Access') } else { [IO.File]::GetAccessControl($path, 'Access') }
		if ($acl.AreAccessRulesProtected -or $acl.GetAccessRules($true, $false, $sid).Count) { $own.Add($path) }
	} catch { $own.Add($path) }
}
$folders = New-Object Collections.Generic.Stack[string]
$folders.Push('${folder.replaceAll("'", "''")}')
check $folders.Peek() $true
while ($folders.Count) {
	$at = $folders.Pop()
	try { $entries = [IO.Directory]::GetFileSystemEntries($at) } catch { $own.Add($at); continue }
	foreach ($entry in $entries) {
		$attributes = [IO.File]::GetAttributes($entry)
		$isFolder = [bool]($attributes -band [IO.FileAttributes]::Directory)
		check $entry $isFolder
		if ($isFolder -and -not ($attributes -band [IO.FileAttributes]::ReparsePoint)) { $folders.Push($entry) }
	}
}
$own`;
}

/** Runs a Windows program and answers what it printed, or throws with its words. */
type Command = (
	program: string,
	args: string[],
) => { status: number | null; stdout: string; stderr: string };

const command: Command = (program, args) => {
	let result = spawnSync(program, args, { encoding: "utf8", windowsHide: true });
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? (result.error?.message ?? ""),
	};
};

/**
 * The root's owner and access, made and checked with Windows' own tools: `whoami` names the
 * connector's user, PowerShell reads the root's owner, and `icacls` sets its access. A root another
 * user owns is refused rather than taken: what is in it may be theirs. One the Administrators group or
 * SYSTEM owns is the connector's to use, as everything is theirs anyway.
 */
export function icaclsAccess(
	run: Command = command,
	systemRoot = process.env.SystemRoot || "C:\\Windows",
): ToolsAccess {
	let tool = (name: string) => join(systemRoot, "System32", name);
	let ownAccess = (folder: string) => {
		let found = run(tool("WindowsPowerShell\\v1.0\\powershell.exe"), [
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			ownAccessScript(folder),
		]);
		if (found.status !== 0) {
			throw new Error(
				`Couldn't read who may change ${folder}: ${(found.stderr || found.stdout).trim()}`,
			);
		}
		return found.stdout.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
	};
	return {
		async secure(root) {
			let me = run(tool("whoami.exe"), ["/user", "/fo", "csv", "/nh"]);
			let sid = /"(S-1-[0-9-]+)"/.exec(me.stdout)?.[1];
			if (me.status !== 0 || !sid) {
				throw new Error(
					`Couldn't tell which Windows user chopin runs as: ${(me.stderr || me.stdout).trim()}`,
				);
			}
			let owner = run(tool("WindowsPowerShell\\v1.0\\powershell.exe"), [
				"-NoProfile",
				"-NonInteractive",
				"-Command",
				`(Get-Acl -LiteralPath '${
					root.replaceAll("'", "''")
				}').GetOwner([Security.Principal.SecurityIdentifier]).Value`,
			]);
			let found = owner.stdout.trim();
			if (owner.status !== 0 || !/^S-1-[0-9-]+$/.test(found)) {
				throw new Error(`Couldn't read who owns ${root}: ${(owner.stderr || owner.stdout).trim()}`);
			}
			// What an elevated administrator makes, the Administrators group owns: as trusted as SYSTEM.
			if (found !== sid && found !== "S-1-5-32-544" && found !== "S-1-5-18") {
				throw new Error(
					`${root}, where chopin keeps the tools its Windows sessions run, belongs to another Windows user (${found}). Have an administrator remove it, then run chopin again.`,
				);
			}
			let set = run(tool("icacls.exe"), [
				root,
				"/inheritance:r",
				"/grant:r",
				`*${sid}:(OI)(CI)F`,
				"*S-1-5-18:(OI)(CI)F",
				"*S-1-5-32-544:(OI)(CI)F",
				"*S-1-5-32-545:(OI)(CI)RX",
				// As Program Files does: the app containers a tool starts (Chrome's renderers) read it too.
				"*S-1-15-2-1:(OI)(CI)RX",
				"*S-1-15-2-2:(OI)(CI)RX",
				"/q",
			]);
			if (set.status !== 0) {
				throw new Error(`Couldn't make ${root} chopin's own: ${(set.stderr || set.stdout).trim()}`);
			}
		},
		async lend(folders, sid) {
			for (let folder of folders) {
				let lent = run(tool("icacls.exe"), [folder, "/grant", `*${sid}:(OI)(CI)M`, "/q"]);
				if (lent.status !== 0) {
					throw new Error(
						`Couldn't let the build write ${folder}: ${(lent.stderr || lent.stdout).trim()}`,
					);
				}
			}
		},
		async reclaim(folder) {
			// The folder's own access goes back to what the root gives, which Windows carries down to
			// everything that inherits it (16 s for 90,000 files, where resetting each takes 130 s).
			let reset = run(tool("icacls.exe"), [folder, "/reset", "/q"]);
			if (reset.status !== 0) {
				throw new Error(
					`Couldn't take ${folder} back from the session that built it: ${
						(reset.stderr || reset.stdout).trim()
					}`,
				);
			}
			// What the build's agent user made is its own, so it may have given parts of it access
			// of their own; those are reset one by one, each alone (`/t` would follow junctions, and
			// for a file search every folder below), and then nothing may have any left.
			let own = ownAccess(folder);
			for (let path of own) {
				let fixed = run(tool("icacls.exe"), [path, "/reset", "/c", "/q"]);
				let failed = Number(/Failed processing (\d+) files/.exec(fixed.stdout)?.[1] ?? NaN);
				if (fixed.status !== 0 || failed !== 0) {
					throw new Error(
						`Couldn't take ${path} back from the session that built it: ${
							(fixed.stderr || fixed.stdout).trim()
						}`,
					);
				}
			}
			let left = own.length ? ownAccess(folder) : [];
			if (left.length) {
				throw new Error(`${left.join(", ")} still has access of its own after its build.`);
			}
		},
	};
}
