import { afterAll, describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import {
	chmod,
	cp,
	link,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { takeLock, tryLock } from "./file-lock";
import { builtInRecipe, type ImageRecipe, installInputs, powershellWord } from "./images";
import { isReparsePoint } from "./windows-host";
import { holds, processStart } from "./workspace";
import {
	type Command,
	icaclsAccess,
	invalidWindowsName,
	missingPrograms,
	type Pin,
	powershellCommand,
	pruneWindowsTools,
	readToolsDeclarations,
	seedHomes,
	selfContained,
	symbolicLinks,
	type ToolsAccess,
	type ToolsBuild,
	type WindowsAccessRequest,
	windowsBuildScript,
	windowsChopinRoot,
	windowsPath,
	windowsTar,
	windowsToolsKey,
	windowsToolsRoot,
	windowsToolsStore,
} from "./windows-tools";

let scratch = await mkdtemp(join(tmpdir(), "chopin-windows-tools-"));
afterAll(async () => {
	if (process.platform === "win32") {
		await icaclsAccess().remove?.(scratch).catch(() => {});
	}
	await rm(scratch, { recursive: true, force: true }).catch(() => {});
});

let made = 0;
async function fresh(name: string) {
	let path = join(scratch, `${name}-${made++}`);
	await mkdir(path, { recursive: true });
	return path;
}

const recipe: ImageRecipe = {
	name: "my-agent",
	install: ["npm install -g my-agent@1.2.3", '& "$env:CHOPIN_INSTALL_FROM\\image-install.ps1"'],
	programs: ["my-agent"],
};

/** The SID a stand-in session's agent user has. */
const agentSid = "S-1-5-21-9-9-9-1005";

/** Stand-ins for the pinned archives, checked by SHA-256 as the real ones are. */
const fakeArchives = { node: "node archive", git: "git archive" };
const pins = Object.fromEntries(
	Object.entries(fakeArchives).map(([name, content]) => [
		name,
		{
			url: `https://example.test/${name}`,
			sha256: createHash("sha256").update(content).digest("hex"),
		},
	]),
) as { node: Pin; git: Pin };

/** Decodes the UTF-8 JSON request embedded in `windowsAccessScript`. */
function decodeAccessRequest(script: string): WindowsAccessRequest {
	let match = /FromBase64String\('([A-Za-z0-9+/=]+)'\)\) \| ConvertFrom-Json/.exec(script);
	if (!match) throw new Error(`Couldn't decode request from script: ${script.slice(0, 200)}`);
	return JSON.parse(Buffer.from(match[1]!, "base64").toString("utf8")) as WindowsAccessRequest;
}

/** Decodes the script path embedded in `powershellCommand`'s `-EncodedCommand`. */
function decodePowershellCommand(commandLine: string) {
	let enc = /-EncodedCommand ([A-Za-z0-9+/=]+)$/.exec(commandLine);
	if (!enc) throw new Error(`Missing -EncodedCommand in: ${commandLine}`);
	let decoded = Buffer.from(enc[1]!, "base64").toString("utf16le");
	let pathB64 = /FromBase64String\('([A-Za-z0-9+/=]+)'\)/.exec(decoded);
	return {
		decoded,
		scriptPath: pathB64 ? Buffer.from(pathB64[1]!, "base64").toString("utf8") : undefined,
	};
}

describe("powershellWord", () => {
	test("leaves plain words and quotes special tokens, commas, --/--%, and all PowerShell single quotes", () => {
		expect(powershellWord("npm")).toBe("npm");
		expect(powershellWord("C:\\chopin\\agent")).toBe("C:\\chopin\\agent");
		expect(powershellWord("@github/copilot@1.0.114")).toBe("'@github/copilot@1.0.114'");
		expect(powershellWord("it's")).toBe("'it''s'");
		expect(powershellWord("a b")).toBe("'a b'");
		expect(powershellWord("a,b")).toBe("'a,b'");
		expect(powershellWord("--")).toBe("'--'");
		expect(powershellWord("--%")).toBe("'--%'");
		expect(powershellWord("x\u2018y\u2019z\u201aw\u201bv")).toBe(
			"'x\u2018\u2018y\u2019\u2019z\u201a\u201aw\u201b\u201bv'",
		);
	});
});

describe("builtInRecipe on Windows", () => {
	test("installs a built-in agent with its Windows PowerShell commands, or npm with PowerShell's quoting", () => {
		expect(builtInRecipe("atomic-acp", "win32")).toEqual({
			name: "Atomic",
			install: [
				"npm install -g '@bastani/atomic@0.11.0-alpha.1' '@bastani/atomic-acp@0.0.31-alpha.1'",
			],
			programs: ["atomic-acp", "atomic"],
		});
		expect(builtInRecipe("copilot", "win32")?.install).toEqual([
			"npm install -g '@github/copilot@1.0.114'",
		]);
		expect(builtInRecipe("copilot", "linux")?.install).toEqual([
			"npm install -g @github/copilot@1.0.114",
		]);
	});
});

describe("windowsBuildScript", () => {
	test("runs each install command as its own step script so early exit 0 never skips later commands", () => {
		let script = windowsBuildScript(recipe);
		for (let command of recipe.install) {
			expect(script).toContain(`'${Buffer.from(command, "utf8").toString("base64")}'`);
		}
		expect(script).toContain("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)");
		expect(script).toContain(
			"$global:PSDefaultParameterValues['Invoke-WebRequest:Proxy'] = $env:HTTPS_PROXY",
		);
		expect(script).toContain(
			"$global:PSDefaultParameterValues['Invoke-RestMethod:Proxy'] = $env:HTTPS_PROXY",
		);
		expect(script).toContain(
			"[Net.WebRequest]::DefaultWebProxy = New-Object Net.WebProxy($env:HTTPS_PROXY, $true)",
		);
		expect(script).toContain("for ($chopin_at = 1; $chopin_at -le 2; $chopin_at++)");
		expect(script).toContain("install command $chopin_at of 2 isn't PowerShell");
		expect(script).toContain("& $chopin_step");
		expect(script).toContain("install command $chopin_at of 2 failed (exit $global:LASTEXITCODE)");
		expect(script.indexOf("& node --version")).toBeLessThan(script.indexOf("$chopin_commands"));
		expect(script.indexOf("& git --version")).toBeLessThan(script.indexOf("$chopin_commands"));
	});
});

describe("powershellCommand", () => {
	test("encodes the script path so spaces, %VAR%, quotes, and Unicode never collide with cmd /c or PowerShell", () => {
		let plain = powershellCommand(
			"C:\\ProgramData\\chopin-0123abcd\\tools\\stage\\k.in\\build.ps1",
		);
		expect(plain).toStartWith(
			`${
				join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
			} -NoProfile -NonInteractive -OutputFormat Text -ExecutionPolicy Bypass -EncodedCommand `,
		);
		expect(decodePowershellCommand(plain).scriptPath).toBe(
			"C:\\ProgramData\\chopin-0123abcd\\tools\\stage\\k.in\\build.ps1",
		);

		let trickyScript = "C:\\Users\\Jo Smith\\a%TEMP%b\\it's\u2018here\u2019&c^d\\build.ps1";
		let bothSpaced = powershellCommand(trickyScript, "C:\\My Windows");
		expect(bothSpaced).toStartWith(
			`"${join("C:\\My Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")}" `,
		);
		// Never both starts and ends with a double quote (which would trigger cmd /c outer-quote stripping).
		expect(bothSpaced.endsWith('"')).toBe(false);
		expect(decodePowershellCommand(bothSpaced).scriptPath).toBe(trickyScript);
	});
});

describe("windowsToolsKey", () => {
	test("changes with the install commands and the folder they read, and nothing else", () => {
		let key = windowsToolsKey(recipe);
		expect(key).toMatch(/^[0-9a-f]{16}$/);
		expect(windowsToolsKey({ ...recipe, name: "other", programs: ["x"] })).toBe(key);
		expect(windowsToolsKey({ ...recipe, install: ["npm install -g my-agent@1.2.4"] })).not.toBe(
			key,
		);
		expect(windowsToolsKey(recipe, "digest-a")).not.toBe(windowsToolsKey(recipe, "digest-b"));
		expect(windowsToolsKey(recipe, "digest-a")).not.toBe(key);
	});
});

describe("symbolicLinks", () => {
	test("names the symbolic links in a tar listing, and nothing else", () => {
		let listing = [
			"drwxr-xr-x  0 0      0           0 Nov 20 10:12 dev/",
			"lrwxrwxrwx  0 0      0           0 Nov 20 10:12 dev/fd -> /proc/self/fd",
			"-rw-r--r--  0 0      0         512 Nov 20  2025 etc/bash.bashrc",
			"lrwxrwxrwx  0 0      0           0 Nov 20 10:12 etc/mtab -> /proc/mounts",
			"lrwxrwxrwx  0 0      0           0 Nov 20 10:12 a dir/with space -> x",
			"hrw-r--r--  0 0      0           0 Nov 20 10:12 usr/bin/b.exe link to usr/bin/a.exe",
		].join("\r\n");
		expect(symbolicLinks(listing)).toEqual(["dev/fd", "etc/mtab", "a dir/with space"]);
	});
});

describe("windowsChopinRoot and windowsToolsRoot", () => {
	test("places tools in its own subfolder under chopin-<id>, separate from launches", () => {
		let parent = windowsChopinRoot("/state/one", "/ProgramData");
		let one = windowsToolsRoot("/state/one", "/ProgramData");
		expect(parent).toMatch(/^[/\\]ProgramData[/\\]chopin-[0-9a-f]{8}$/);
		expect(one).toBe(join(parent, "tools"));
		expect(windowsToolsRoot("/state/one", "/ProgramData")).toBe(one);
		expect(windowsToolsRoot("/state/two", "/ProgramData")).not.toBe(one);
	});
});

describe("invalidWindowsName", () => {
	test("accepts ordinary names and rejects trailing space/dot, DOS devices, and Win32-forbidden characters", () => {
		for (let ok of ["node.exe", ".chopin", "my folder", "com10.txt", "console.exe", "a.b.c"]) {
			expect(invalidWindowsName(ok)).toBeUndefined();
		}
		for (
			let bad of [
				"",
				".",
				"..",
				"sub ",
				"sub.",
				"a.exe.",
				"NUL",
				"nul.txt",
				"CON",
				"prn.exe",
				"aux .txt",
				"COM1",
				"com9.dll",
				"COM\u00b2",
				"LPT1.txt",
				"lpt\u00b3",
				"CONIN$",
				"CONOUT$",
				"a:stream",
				"a*b",
				"a?b",
				"a\nb",
				"a\0b",
			]
		) {
			expect(invalidWindowsName(bad)).toBeDefined();
		}
	});
});

describe("readToolsDeclarations", () => {
	test("reads PATH folders, variables and homes the install declared", async () => {
		let root = await fresh("declared");
		for (let folder of ["bin", "elan/bin", "elan/toolchains/v4", "verifiers/checker/1.0.0"]) {
			await mkdir(join(root, folder), { recursive: true });
		}
		await mkdir(join(root, ".chopin"));
		await writeFile(join(root, ".chopin", "path.txt"), "elan\\bin\r\n\r\nbin\n");
		await writeFile(
			join(root, ".chopin", "env.json"),
			JSON.stringify({ CHROME_PATH: "{image}\\chrome.exe", ELAN_HOME: "{image}\\elan" }),
		);
		await writeFile(
			join(root, ".chopin", "homes.json"),
			JSON.stringify({
				ELAN_HOME: { from: "elan", link: ["bin", "toolchains/*"] },
				VERIFIERS_HOME: { from: "verifiers", link: ["*/*"] },
			}),
		);
		expect(await readToolsDeclarations(root)).toEqual({
			path: [join("elan", "bin"), "bin"],
			environment: { CHROME_PATH: "{image}\\chrome.exe", ELAN_HOME: "{image}\\elan" },
			homes: {
				ELAN_HOME: { from: "elan", link: ["bin", join("toolchains", "*")] },
				VERIFIERS_HOME: { from: "verifiers", link: [join("*", "*")] },
			},
		});
	});

	test("declares nothing when the install wrote nothing", async () => {
		expect(await readToolsDeclarations(await fresh("empty"))).toEqual({
			path: [],
			environment: {},
			homes: {},
		});
	});

	for (
		let [what, files, words] of [
			[
				"a PATH folder outside",
				{ "path.txt": "..\\outside" },
				"isn't a folder inside the tools directory",
			],
			["a drive path", { "path.txt": "C:\\Windows" }, "isn't a folder inside the tools directory"],
			[
				"a reserved device folder",
				{ "path.txt": "NUL" },
				"isn't a folder inside the tools directory",
			],
			["a folder never made", { "path.txt": "missing" }, "didn't make as a folder"],
			[
				"PATH itself",
				{ "env.json": JSON.stringify({ Path: "x" }) },
				"sets Path, which a tools directory may not set",
			],
			[
				"proxy variables (lowercase)",
				{ "env.json": JSON.stringify({ https_proxy: "http://evil:1" }) },
				"sets https_proxy, which a tools directory may not set",
			],
			[
				"NO_PROXY",
				{ "env.json": JSON.stringify({ no_proxy: "*" }) },
				"sets no_proxy, which a tools directory may not set",
			],
			[
				"NODE_USE_ENV_PROXY",
				{ "env.json": JSON.stringify({ NODE_USE_ENV_PROXY: "0" }) },
				"sets NODE_USE_ENV_PROXY, which a tools directory may not set",
			],
			[
				"Windows default system variables",
				{ "env.json": JSON.stringify({ ProgramData: "C:\\evil" }) },
				"sets ProgramData, which a tools directory may not set",
			],
			[
				"PATHEXT",
				{ "env.json": JSON.stringify({ pathext: ".EXE" }) },
				"sets pathext, which a tools directory may not set",
			],
			[
				"case-insensitive duplicate in env.json",
				{ "env.json": JSON.stringify({ FOO: "1", foo: "2" }) },
				"sets foo twice (already set as FOO)",
			],
			[
				"case-insensitive duplicate in homes.json",
				{ "homes.json": JSON.stringify({ MY_HOME: { from: "a" }, my_home: { from: "a" } }) },
				"names my_home twice (already named MY_HOME)",
			],
			[
				"case-insensitive collision between env.json and homes.json",
				{
					"env.json": JSON.stringify({ elan_home: "{image}\\elan" }),
					"homes.json": JSON.stringify({ ELAN_HOME: { from: "elan" } }),
				},
				"names ELAN_HOME, which .chopin\\env.json already sets as elan_home",
			],
			[
				"a value that isn't text",
				{ "env.json": JSON.stringify({ A: 1 }) },
				"gives A a value that isn't text",
			],
			["env.json that isn't JSON", { "env.json": "{" }, "env.json isn't JSON"],
			["a home with no folder", { "homes.json": JSON.stringify({ A: {} }) }, "gives A no folder"],
			["a home for TEMP", { "homes.json": JSON.stringify({ TEMP: { from: "x" } }) }, "names TEMP"],
		] as const
	) {
		test(`refuses ${what}`, async () => {
			let root = await fresh("refused");
			await mkdir(join(root, ".chopin"));
			await mkdir(join(root, "a"));
			await mkdir(join(root, "elan"));
			for (let [name, content] of Object.entries(files)) {
				await writeFile(join(root, ".chopin", name), content);
			}
			expect(readToolsDeclarations(root)).rejects.toThrow(words);
		});
	}
});

describe("missingPrograms", () => {
	test("finds a program by the extensions Windows runs it with, in any folder", async () => {
		let one = await fresh("programs");
		let two = await fresh("programs");
		await writeFile(join(one, "node.exe"), "");
		await writeFile(join(two, "my-agent.cmd"), "");
		await writeFile(join(two, "notes.txt"), "");
		expect(await missingPrograms([one, two], ["node", "my-agent", "notes", "git"])).toEqual([
			"notes",
			"git",
		]);
	});
});

/**
 * A store over a root of its own whose builds a stand-in session makes: it lends itself the
 * directory, as the backend does before the session starts, writes what an install would after
 * `delay`, and answers `code`. `events` is the order lends, writes and reclaims came in.
 */
async function store(options: {
	write?: (directory: string, build: ToolsBuild) => Promise<void>;
	code?: number;
	output?: string;
	recipes?: Map<string, ImageRecipe>;
	delay?: number;
	download?: (url: string, path: string) => Promise<void>;
	publish?: (from: string, into: string) => Promise<void>;
	secure?: (root: string) => Promise<void>;
	/** What an unfinished build left in the root before this store opens. */
	left?: (root: string) => Promise<void>;
	/** Another store's root, which this one opens as it is. */
	root?: string;
	prepared?: boolean;
}) {
	let base = await fresh("base");
	let root = options.root ?? join(await fresh("chopin"), "tools");
	let builds: ToolsBuild[] = [];
	let downloads: string[] = [];
	let events: string[] = [];
	let warnings: string[] = [];
	await mkdir(join(root, "ready"), { recursive: true });
	await mkdir(join(root, "stage"), { recursive: true });
	await mkdir(join(root, "meta"), { recursive: true });
	await options.left?.(root);
	let access: ToolsAccess = {
		secure: async target => {
			events.push(`secure ${target}`);
			await options.secure?.(target);
		},
		prepare: async directory => {
			events.push(`prepare ${directory}`);
			await mkdir(directory);
		},
		lend: async (folders, sid, readOnly = []) =>
			void events.push(`lend rw=${folders.join(",")} ro=${readOnly.join(",")} to ${sid}`),
		publish: async (from, into) => {
			events.push(`publish ${from} -> ${into}`);
			if (options.publish) {
				await options.publish(from, into);
				return;
			}
			await selfContained(from);
			await cp(from, into, { recursive: true });
		},
	};
	let tools = await windowsToolsStore(options.recipes ?? new Map([["my-agent", recipe]]), {
		base,
		root,
		pins,
		warn: message => warnings.push(message),
		download: options.download ?? (async (url, path) => {
			downloads.push(url);
			await writeFile(path, fakeArchives[url.split("/").at(-1) as "node" | "git"]);
		}),
		access,
		sweep: async () => void events.push("sweep"),
		...options.prepared ? { prepared: true } : {},
		systemRoot: join(root, "no-windows"),
		// Stands in for tar: Node's archive holds one folder, Git for Windows' its tree.
		unpack: async (archive, into) => {
			let content = await readFile(archive, "utf8");
			let folder = content === fakeArchives.node
				? join(into, "node-v1-win-x64")
				: join(into, "cmd");
			await mkdir(folder, { recursive: true });
			await writeFile(
				join(folder, content === fakeArchives.node ? "node.exe" : "git.exe"),
				content,
			);
		},
		run: async build => {
			builds.push(build);
			await build.lend(agentSid);
			if (options.delay) await Bun.sleep(options.delay);
			let directory = build.environment.npm_config_prefix!;
			expect(await readFile(join(directory, "node", "node.exe"), "utf8")).toBe(fakeArchives.node);
			expect(await readFile(join(directory, "git", "cmd", "git.exe"), "utf8")).toBe(
				fakeArchives.git,
			);
			expect(await readFile(join(directory, "git", "etc", "gitconfig"), "utf8")).toEndWith(
				"[safe]\n\tdirectory = *\n",
			);
			events.push("build");
			await options.write?.(directory, build);
			return { code: options.code ?? 0, output: options.output ?? "" };
		},
	});
	return { builds, downloads, events, warnings, tools, root, base };
}

/** What a passing install of `recipe` leaves: the agent's command shim. */
async function installs(directory: string) {
	await writeFile(join(directory, "my-agent.cmd"), "");
}

describe("windowsToolsStore", () => {
	test("builds strictly in private stage/<key>.build, publishes a fresh copy into ready/<key>, and never exposes in-progress builds", async () => {
		let readyDuringBuild: string[] = [];
		let { tools, builds, events, root } = await store({
			write: async directory => {
				readyDuringBuild = await readdir(join(root, "ready"));
				await installs(directory);
				await mkdir(join(directory, ".chopin"));
				await mkdir(join(directory, "bin"));
				await writeFile(join(directory, ".chopin", "path.txt"), "bin\r\n");
				await writeFile(
					join(directory, ".chopin", "env.json"),
					JSON.stringify({ TOOL: "{image}\\tool.exe" }),
				);
			},
		});
		let made = await tools.tools("my-agent");
		let key = windowsToolsKey(recipe);
		let directory = join(root, "ready", key);
		let stageBuild = join(root, "stage", `${key}.build`);
		let stageOut = join(stageBuild, "out");
		let stageWork = join(stageBuild, "work");
		let inDir = join(root, "stage", `${key}.in`);
		// Nothing in-progress ever lived under ready\ while the build ran.
		expect(readyDuringBuild).toEqual([]);
		expect(made).toEqual({
			key,
			root: directory,
			path: [
				join(directory, "bin"),
				directory,
				join(directory, "node"),
				join(directory, "git", "cmd"),
				join(directory, "git", "bin"),
			],
			environment: { TOOL: `${directory}\\tool.exe` },
			homes: {},
		});
		expect(builds).toHaveLength(1);
		let build = builds[0]!;
		expect(events).toEqual([
			`secure ${root}`,
			`prepare ${stageBuild}`,
			`lend rw=${stageBuild} ro=${inDir} to ${agentSid}`,
			"build",
			`publish ${stageOut} -> ${directory}`,
		]);
		expect(build.cwd).toBe(stageWork);
		expect(build.environment.npm_config_prefix).toBe(stageOut);
		expect(build.environment.CHOPIN_BUILD).toBe(stageWork);
		expect(build.environment.Path!.split(";")[0]).toBe(stageOut);
		let names = Object.keys(build.environment).map(name => name.toUpperCase());
		expect(new Set(names).size).toBe(names.length);
		expect(build.environment.CHOPIN_INSTALL_FROM).toBeUndefined();
		expect(decodePowershellCommand(build.commandLine).scriptPath).toBe(join(inDir, "build.ps1"));
		// Stage is clean; ready holds the published directory and meta holds its record.
		expect(await readdir(join(root, "ready"))).toEqual([key]);
		expect(await readdir(join(root, "stage"))).toEqual([]);
		expect(await readdir(join(root, "meta"))).toEqual([`${key}.json`]);
		expect(tools.found("my-agent")).toEqual(made);
		expect(await tools.tools("my-agent")).toEqual(made);
		expect(builds).toHaveLength(1);
	});

	test("calls access.secure before touching the filesystem on a fresh root", async () => {
		let base = await fresh("base");
		let missingRoot = join(await fresh("parent"), "not-yet", "tools");
		let existedAtSecure = true;
		await expect(
			windowsToolsStore(new Map([["my-agent", recipe]]), {
				base,
				root: missingRoot,
				pins,
				download: async () => {},
				run: async () => ({ code: 0, output: "" }),
				access: {
					secure: async target => {
						existedAtSecure = existsSync(target);
						throw new Error("hijacked root");
					},
					lend: async () => {},
					publish: async () => {},
				},
			}),
		).rejects.toThrow("hijacked root");
		expect(existedAtSecure).toBe(false);
		expect(existsSync(missingRoot)).toBe(false);
	});

	test("runs publish BEFORE selfContained so selfContained inspects the fresh published tree", async () => {
		let order: string[] = [];
		let outside = await fresh("outside");
		let { tools } = await store({
			write: async directory => {
				await installs(directory);
			},
			publish: async (from, into) => {
				order.push("publish");
				await cp(from, into, { recursive: true, verbatimSymlinks: true });
				await symlink(outside, join(into, "late"), "junction");
			},
		});
		await expect(tools.tools("my-agent")).rejects.toThrow("reparse point");
		expect(order).toEqual(["publish"]);
	});

	test("shares one build among every caller while it runs", async () => {
		let { tools, builds } = await store({ write: installs, delay: 50 });
		let [one, two] = await Promise.all([tools.tools("my-agent"), tools.tools("my-agent")]);
		expect(one).toEqual(two);
		expect(builds).toHaveLength(1);
	});

	test("a pool machine prepared for its image builds nothing: it uses the directory staged, and refuses to start without one", async () => {
		let staged = await store({ write: installs });
		await staged.tools.ready();
		let booted = await store({ root: staged.root, prepared: true });
		expect(await booted.tools.tools("my-agent")).toEqual(await staged.tools.tools("my-agent"));
		expect([booted.builds, booted.downloads]).toEqual([[], []]);
		let bare = await store({ write: installs, prepared: true });
		await expect(bare.tools.ready()).rejects.toThrow(
			"This pool machine was prepared for its image, which installs nothing as it starts, and has no my-agent's tools. Make the image again with chopin init.",
		);
		expect([bare.builds, bare.downloads]).toEqual([[], []]);
		expect(await readdir(join(bare.root, "stage"))).toEqual([]);
		expect(await readdir(join(bare.root, "ready"))).toEqual([]);
	});

	test("downloads each pinned archive once, and checks it", async () => {
		let { tools, downloads } = await store({ write: installs });
		await tools.tools("my-agent");
		expect(downloads.sort()).toEqual(["https://example.test/git", "https://example.test/node"]);
	});

	test("says what a failed build printed last, and keeps nothing of it", async () => {
		let { tools, root } = await store({
			code: 3,
			output: "one\nchopin: install command 1 of 2 failed (exit 3)\n",
			write: async directory => writeFile(join(directory, "half.txt"), ""),
		});
		await expect(tools.tools("my-agent")).rejects.toThrow(
			"Couldn't build my-agent's tools (exit 3):\none\nchopin: install command 1 of 2 failed (exit 3)",
		);
		expect(await readdir(join(root, "ready"))).toEqual([]);
		expect(await readdir(join(root, "stage"))).toEqual([]);
		expect(await readdir(join(root, "meta"))).toEqual([]);
	});

	test("keeps nothing of a build it can't publish from staging", async () => {
		let { tools, root } = await store({
			write: installs,
			publish: async (_from, into) => {
				throw new Error(`Couldn't publish ${into}: Access is denied.`);
			},
		});
		await expect(tools.tools("my-agent")).rejects.toThrow("Couldn't publish");
		expect(await readdir(join(root, "ready"))).toEqual([]);
		expect(await readdir(join(root, "meta"))).toEqual([]);
	});

	test("sets aside what an unfinished build left and warns when a locked .dead-* folder stays behind", async () => {
		let { tools, root, warnings } = await store({ write: installs });
		let key = windowsToolsKey(recipe);
		let locked = join(root, "ready", key, "locked");
		await mkdir(locked, { recursive: true });
		await writeFile(join(locked, "left.txt"), "");
		if (process.platform === "win32") {
			spawnSync("icacls.exe", [locked, "/deny", "*S-1-1-0:(OI)(CI)F", "/q"], { windowsHide: true });
		} else {
			await chmod(locked, 0o500);
		}
		try {
			await tools.tools("my-agent");
			let names = await readdir(join(root, "ready"));
			expect(names.filter(name => !name.includes(".dead-"))).toEqual([key]);
			let dead = names.filter(name => name.startsWith(`${key}.dead-`));
			expect(dead).toHaveLength(1);
			expect(await readdir(join(root, "ready", key))).not.toContain("locked");
			expect(warnings.some(message => message.includes(dead[0]!))).toBe(true);
		} finally {
			for (let name of await readdir(join(root, "ready"))) {
				if (name.includes(".dead-")) {
					let target = join(root, "ready", name, "locked");
					if (process.platform === "win32") {
						spawnSync("icacls.exe", [target, "/remove:d", "*S-1-1-0", "/q"], { windowsHide: true });
					} else {
						await chmod(target, 0o700);
					}
				}
			}
		}
	});

	test("ends sessions gone chopins left before clearing what their build left, including dangling links", async () => {
		let key = windowsToolsKey(recipe);
		let freshStore = await store({ write: installs });
		await freshStore.tools.tools("my-agent");
		expect(freshStore.events).not.toContain("sweep");
		let resumed = await store({
			write: installs,
			left: root => mkdir(join(root, "stage", `${key}.build`)),
		});
		await resumed.tools.tools("my-agent");
		expect(resumed.events).toContain("sweep");
		// A dangling junction/symlink at ready/<key> must still trigger sweep before setAside (Low 4).
		let goneTarget = join(scratch, `gone-target-${made++}`);
		let dangling = await store({
			write: installs,
			left: async root => {
				await symlink(goneTarget, join(root, "ready", key), "junction");
			},
		});
		await dangling.tools.tools("my-agent");
		expect(dangling.events).toContain("sweep");
	});

	test("refuses a build that contains any junction or link", async () => {
		let outside = await fresh("outside");
		let { tools, root } = await store({
			write: async directory => {
				await installs(directory);
				await symlink(outside, join(directory, "home"), "junction");
			},
		});
		await expect(tools.tools("my-agent")).rejects.toThrow("reparse point");
		expect(await readdir(join(root, "ready"))).toEqual([]);
	});

	test("fails a build that doesn't make the recipe's programs", async () => {
		let { tools, root } = await store({ write: async () => {} });
		await expect(tools.tools("my-agent")).rejects.toThrow(
			"My-agent's tools was built, but has no my-agent: check its install commands.",
		);
		expect(await readdir(join(root, "ready"))).toEqual([]);
	});

	test("fails a build whose declarations are wrong", async () => {
		let { tools } = await store({
			write: async directory => {
				await installs(directory);
				await mkdir(join(directory, ".chopin"));
				await writeFile(join(directory, ".chopin", "path.txt"), "..\\up");
			},
		});
		await expect(tools.tools("my-agent")).rejects.toThrow("was built, but .chopin\\path.txt names");
	});

	test("copies the folder --install-from names for the build, read-only, and keys it by what it holds", async () => {
		let from = await fresh("from");
		await writeFile(join(from, "image-install.ps1"), "Write-Host hi");
		let seen: string[] = [];
		let { tools, builds } = await store({
			recipes: new Map([["my-agent", { ...recipe, from }]]),
			write: async (directory, build) => {
				seen = await readdir(build.environment.CHOPIN_INSTALL_FROM!);
				await installs(directory);
			},
		});
		let made = await tools.tools("my-agent");
		expect(seen).toEqual(["image-install.ps1"]);
		expect(builds[0]!.environment.CHOPIN_INSTALL_FROM).toMatch(/stage[\\/].+\.in[\\/]from$/);
		expect(made.key).not.toBe(windowsToolsKey(recipe));
	});

	test("one directory serves recipes with the same install, checked for all their programs", async () => {
		let { tools, builds } = await store({
			recipes: new Map([
				["my-agent", recipe],
				["my-planner", { ...recipe, name: "my-planner", programs: ["my-planner"] }],
			]),
			write: async directory => {
				await installs(directory);
				await writeFile(join(directory, "my-planner.cmd"), "");
			},
		});
		let all = await tools.ready();
		expect(all.get("my-agent")).toEqual(all.get("my-planner"));
		expect(builds).toHaveLength(1);
		expect(tools.keys()).toEqual([windowsToolsKey(recipe)]);
	});
});

describe("selfContained", () => {
	test("accepts internal hard links, and refuses any junction/symlink (even internal) or external hard link", async () => {
		let directory = await fresh("contained");
		await mkdir(join(directory, "bin"));
		await writeFile(join(directory, "bin", "elan.exe"), "");
		await link(join(directory, "bin", "elan.exe"), join(directory, "bin", "lean.exe"));
		await selfContained(directory);

		// Even an internal junction is forbidden (I2).
		let withInternalLink = await fresh("internal-link");
		await mkdir(join(withInternalLink, "bin"));
		await symlink(join(withInternalLink, "bin"), join(withInternalLink, "tools"), "junction");
		await expect(selfContained(withInternalLink)).rejects.toThrow("reparse point");

		// Root itself being a link is forbidden (I1/I2).
		let rootLink = join(scratch, `root-link-${made++}`);
		await symlink(directory, rootLink, "junction");
		await expect(selfContained(rootLink)).rejects.toThrow(/link or not a directory|reparse point/);

		// External hard link is forbidden.
		let secrets = await fresh("secrets");
		await writeFile(join(secrets, "token"), "");
		let shared = await fresh("shared");
		await link(join(secrets, "token"), join(shared, "token"));
		await expect(selfContained(shared)).rejects.toThrow(
			"is also linked from outside the tools directory",
		);
	});

	test.skipIf(process.platform === "win32")(
		"refuses trailing-space, trailing-dot, and reserved DOS device names",
		async () => {
			for (let bad of ["sub ", "a.exe.", "NUL", "COM1.txt"]) {
				let dir = await fresh("badname");
				await writeFile(join(dir, bad), "");
				await expect(selfContained(dir)).rejects.toThrow("round-trip");
			}
		},
	);
});

describe("seedHomes", () => {
	test("links the folders the globs name into a writable home and copies the rest", async () => {
		let tools = await fresh("tools");
		await mkdir(join(tools, "elan", "bin"), { recursive: true });
		await mkdir(join(tools, "elan", "toolchains", "v4.34.0", "bin"), { recursive: true });
		await writeFile(join(tools, "elan", "bin", "elan.exe"), "elan");
		await writeFile(join(tools, "elan", "toolchains", "v4.34.0", "bin", "lean.exe"), "lean");
		await writeFile(join(tools, "elan", "settings.toml"), "default = 'v4.34.0'");
		let into = await fresh("homes");
		let set = await seedHomes(
			{
				key: "k",
				root: tools,
				path: [],
				environment: {},
				homes: { ELAN_HOME: { from: "elan", link: ["bin", join("toolchains", "*")] } },
			},
			into,
		);
		let home = join(into, "ELAN_HOME");
		expect(set).toEqual({ ELAN_HOME: home });
		expect(await realpath(join(home, "toolchains", "v4.34.0"))).toBe(
			await realpath(join(tools, "elan", "toolchains", "v4.34.0")),
		);
		expect(await realpath(join(home, "bin"))).toBe(await realpath(join(tools, "elan", "bin")));
		expect(await realpath(join(home, "toolchains"))).toBe(join(await realpath(home), "toolchains"));
		await mkdir(join(home, "toolchains", "v4.35.0"));
		expect(await readdir(join(tools, "elan", "toolchains"))).toEqual(["v4.34.0"]);
		await writeFile(join(home, "settings.toml"), "default = 'v4.35.0'");
		expect(await readFile(join(tools, "elan", "settings.toml"), "utf8")).toBe(
			"default = 'v4.34.0'",
		);
	});
});

describe("pruneWindowsTools", () => {
	test("keeps kept/inUse keys, removes unused and unfinished builds, and never touches sibling launches/", async () => {
		let parent = await fresh("chopin-parent");
		let launches = join(parent, "launches");
		await mkdir(join(launches, "run-1"), { recursive: true });
		await writeFile(join(launches, "run-1", "keep.txt"), "alive");

		let root = join(parent, "tools");
		for (let sub of ["ready", "stage", "meta"]) await mkdir(join(root, sub), { recursive: true });
		for (let key of ["aaaa", "bbbb", "cccc"]) {
			await mkdir(join(root, "ready", key));
			await writeFile(join(root, "meta", `${key}.json`), "{}");
		}
		await mkdir(join(root, "stage", "dddd.build"));
		await mkdir(join(root, "stage", "dddd.in"));
		let remaining = await pruneWindowsTools(root, ["aaaa"], ["bbbb"]);
		expect(remaining).toEqual([]);
		expect((await readdir(join(root, "ready"))).sort()).toEqual(["aaaa", "bbbb"]);
		expect((await readdir(join(root, "meta"))).sort()).toEqual(["aaaa.json", "bbbb.json"]);
		expect(await readdir(join(root, "stage"))).toEqual([]);
		// Sibling launches/ untouched.
		expect(await readFile(join(launches, "run-1", "keep.txt"), "utf8")).toBe("alive");
	});

	test("leaves a key held by a live lock or active .lock.takeover, and acquires per-key locks before deleting", async () => {
		let root = await fresh("prune-held");
		for (let sub of ["ready", "stage", "meta"]) await mkdir(join(root, sub), { recursive: true });
		// A second live process (not this one, since file-lock tracks this process's own live locks).
		let other = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60_000)"], {
			stdio: "ignore",
		});
		let otherPid = other.pid!;
		let live = new Set([process.pid, otherPid]);
		let probe = async (pid: number) => live.has(pid) ? { id: `start-${pid}`, at: 1000 } : undefined;
		let releaseG: (() => Promise<void>) | undefined;
		try {
			// Key eeee has a live lock held by another process.
			await mkdir(join(root, "ready", "eeee"));
			await writeFile(
				join(root, "meta", "eeee.lock"),
				JSON.stringify({ pid: otherPid, processStart: `start-${otherPid}`, started: Date.now() }),
			);
			// Key ffff has an abandoned lock currently being taken over by another process under .lock.takeover.
			await mkdir(join(root, "ready", "ffff"));
			await writeFile(
				join(root, "meta", "ffff.lock"),
				JSON.stringify({ pid: otherPid, processStart: "long-gone", started: 1 }),
			);
			await writeFile(
				join(root, "meta", "ffff.lock.takeover"),
				JSON.stringify({ pid: otherPid, processStart: `start-${otherPid}`, started: Date.now() }),
			);
			// Key gggg is initially unlocked, then locked by a concurrent chopin BEFORE prune reaches gggg.
			await mkdir(join(root, "ready", "aaaa"));
			await mkdir(join(root, "ready", "gggg"));
			let deleting = {
				secure: async () => {},
				lend: async () => {},
				publish: async () => {},
				remove: async (target: string) => {
					if (target.endsWith("aaaa") && !releaseG) {
						releaseG = await takeLock(join(root, "meta", "gggg.lock"), { probe });
					}
					await rm(target, { recursive: true, force: true });
				},
			};
			await pruneWindowsTools(root, [], [], probe, { access: deleting });
			expect((await readdir(join(root, "ready"))).sort()).toEqual(["eeee", "ffff", "gggg"]);
			expect((await readdir(join(root, "meta"))).sort()).toEqual([
				"eeee.lock",
				"ffff.lock",
				"ffff.lock.takeover",
				"gggg.lock",
			]);
		} finally {
			await releaseG?.();
			other.kill();
		}
	});

	test("does not follow a symlink root and reports undeletable .dead-* folders", async () => {
		let target = await fresh("victim");
		await writeFile(join(target, "secret.txt"), "keep");
		let linkRoot = join(scratch, `symlink-root-${made++}`);
		await symlink(target, linkRoot, "junction");
		expect(await pruneWindowsTools(linkRoot, [])).toEqual([]);
		expect(await readFile(join(target, "secret.txt"), "utf8")).toBe("keep");

		let root = await fresh("prune-dead");
		for (let sub of ["ready", "stage", "meta"]) await mkdir(join(root, sub), { recursive: true });
		let dead = join(root, "ready", "xxxx.dead-1234");
		await mkdir(dead);
		let warnings: string[] = [];
		let remaining = await pruneWindowsTools(root, [], [], async () => undefined, {
			warn: message => warnings.push(message),
			access: {
				secure: async () => {},
				lend: async () => {},
				publish: async () => {},
				remove: async () => {
					throw new Error("Access is denied");
				},
			},
		});
		expect(remaining).toEqual([dead]);
		expect(warnings).toHaveLength(1);
		expect(warnings[0]).toContain("xxxx.dead-1234");
	});
});

describe("icaclsAccess (mocked protocol and fallback tests)", () => {
	let key = "C:\\ProgramData\\chopin-0123abcd\\tools\\ready\\0123456789abcdef";

	test("sends UTF-8 Base64 JSON requests over stdin via -EncodedCommand and handles Unicode, quotes, and errors", async () => {
		let seen: Array<{ program: string; args: string[]; request: WindowsAccessRequest }> = [];
		let fake: Command = (program, args, input) => {
			let request = decodeAccessRequest(input ?? "");
			seen.push({ program, args, request });
			expect(input).toContain("[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)");
			expect(args).toContain("-EncodedCommand");
			expect(args).toContain("-OutputFormat");
			return {
				status: 0,
				stdout: 'localized preamble\r\n{"ok":true,"result":"ok"}\r\n',
				stderr: "",
			};
		};
		let access = icaclsAccess(fake, "C:\\Windows");
		let unicodeRoot =
			"C:\\ProgramData\\chopin-0123abcd\\t\u00f6\u00f6ls-\u65e5\u672c\u8a9e-'\\tools";
		let stageOut = "C:\\ProgramData\\chopin-0123abcd\\tools\\stage\\0123456789abcdef.build\\out";
		await access.secure(unicodeRoot);
		await access.prepare?.(key);
		await access.lend([`${key}.build`], agentSid, [`${key}.in`]);
		await access.publish(stageOut, key, agentSid);
		await access.remove?.(`${key}.dead-1`);

		expect(seen.map(call => call.request)).toEqual([
			{ op: "secure", root: unicodeRoot },
			{ op: "prepare", directory: key },
			{ op: "lend", write: [`${key}.build`], read: [`${key}.in`], sid: agentSid },
			{ op: "publish", from: stageOut, into: key, agentSid },
			{ op: "remove", path: `${key}.dead-1` },
		]);
	});

	test("runs asynchronously without blocking the event loop while waiting on child processes", async () => {
		// The helper answers only once a timer set after the publish began has fired: the publish
		// finishes only if the event loop turned while it waited.
		let turned = Promise.withResolvers<void>();
		let slow: Command = async () => {
			await turned.promise;
			return { status: 0, stdout: '{"ok":true,"result":"ok"}\n', stderr: "" };
		};
		let publishing = icaclsAccess(slow, "C:\\Windows").publish("C:\\stage", key);
		setTimeout(turned.resolve, 0);
		await publishing;
	});

	test("propagates helper JSON errors and uses SYSTEMROOT fallback when SystemRoot is unset", async () => {
		let prevSystemRoot = process.env.SystemRoot;
		let prevUpper = process.env.SYSTEMROOT;
		try {
			delete process.env.SystemRoot;
			process.env.SYSTEMROOT = "D:\\WinAlt";
			expect(windowsPath()[1]).toBe("D:\\WinAlt");
			expect(typeof windowsTar()).toBe("function");

			let calledProgram = "";
			let failing: Command = program => {
				calledProgram = program;
				return {
					status: 1,
					stdout: JSON.stringify({ ok: false, error: "path is a reparse point" }),
					stderr: "",
				};
			};
			await expect(icaclsAccess(failing).secure("C:\\ProgramData\\chopin-0123abcd\\tools"))
				.rejects.toThrow("path is a reparse point");
			expect(calledProgram).toBe(
				join("D:\\WinAlt", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
			);
		} finally {
			if (prevSystemRoot === undefined) delete process.env.SystemRoot;
			else process.env.SystemRoot = prevSystemRoot;
			if (prevUpper === undefined) delete process.env.SYSTEMROOT;
			else process.env.SYSTEMROOT = prevUpper;
		}
	});
});

/** Helper to run inline PowerShell 5.1 in native Windows tests. */
function runPs(script: string) {
	let encoded = Buffer.from(
		`$ErrorActionPreference = 'Stop'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)\n${script}`,
		"utf16le",
	).toString("base64");
	return spawnSync(
		join(
			process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
			"System32",
			"WindowsPowerShell",
			"v1.0",
			"powershell.exe",
		),
		["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
		{ encoding: "utf8", windowsHide: true },
	);
}

function sddlOf(path: string) {
	let res = runPs(
		`[IO.Directory]::GetAccessControl('${path}', 'Owner, Access').GetSecurityDescriptorSddlForm('Owner, Access')`,
	);
	expect(res.status, res.stderr || res.stdout).toBe(0);
	return res.stdout.trim();
}

describe.if(process.platform === "win32")(
	"Windows native NTFS, ACL, and PowerShell 5.1 hardening",
	() => {
		let access = icaclsAccess();

		test("I1/I4: secure creates protected layout, refuses pre-planted junction without touching target", async () => {
			let base = await fresh("win-i1");
			let secret = join(base, "owner-secret");
			await mkdir(secret);
			await writeFile(join(secret, "key.pem"), "private");
			let beforeAcl = sddlOf(secret);
			expect(beforeAcl).toContain("D:");

			let fakeChopin = join(base, "chopin-deadbeef");
			expect(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", fakeChopin, secret], {
					windowsHide: true,
				})
					.status,
			).toBe(0);
			await expect(access.secure(join(fakeChopin, "tools"))).rejects.toThrow("reparse point");
			let afterAcl = sddlOf(secret);
			expect(afterAcl).toBe(beforeAcl);
			expect(await readFile(join(secret, "key.pem"), "utf8")).toBe("private");
			await access.remove?.(fakeChopin);

			// Real secure creates chopin-<id>, tools, ready, stage, meta with exact protected policies.
			let realRoot = join(base, "chopin-1234abcd", "tools");
			await access.secure(realRoot);
			expect(sddlOf(join(base, "chopin-1234abcd"))).toContain("D:P");
			expect(sddlOf(join(base, "chopin-1234abcd"))).toContain("(A;;0x1200a9;;;BU)");
			expect(sddlOf(join(base, "chopin-1234abcd"))).not.toContain("(A;OICI;0x1200a9;;;BU)");
			expect(sddlOf(join(realRoot, "meta"))).not.toContain(";;;BU)");
			expect(sddlOf(join(realRoot, "meta"))).not.toContain("S-1-15-2-1");
			expect(sddlOf(join(realRoot, "stage"))).toContain("D:P");
			expect(sddlOf(join(realRoot, "stage"))).not.toContain(";;;BU)");
			expect(sddlOf(join(realRoot, "stage"))).not.toContain(";;;AC)");
			expect(sddlOf(join(realRoot, "ready"))).toContain("(A;OICI;0x1200a9;;;BU)");
			expect(sddlOf(join(realRoot, "ready"))).toContain("0x1200a9;;;AC)");
			expect(sddlOf(join(realRoot, "ready"))).toContain("0x1200a9;;;S-1-15-2-2)");
		});

		test("I1/I2/I3: refuses stage root as junction, internal junctions, volume-GUID junctions, and AF_UNIX reparse points", async () => {
			let base = await fresh("win-i2");
			let root = join(base, "chopin-2234abcd", "tools");
			await access.secure(root);

			// Finding 2: stage output root itself turned into a junction to an outside folder.
			let outside = join(base, "outside-tools");
			await mkdir(outside);
			await writeFile(join(outside, "a.txt"), "x");
			let stageAsLink = join(root, "stage", "1111111111111111.out");
			let readyDest1 = join(root, "ready", "1111111111111111");
			expect(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", stageAsLink, outside], {
					windowsHide: true,
				})
					.status,
			).toBe(0);
			await expect(access.publish(stageAsLink, readyDest1)).rejects.toThrow("reparse point");
			await expect(selfContained(stageAsLink)).rejects.toThrow("reparse point");
			expect(existsSync(readyDest1)).toBe(false);
			await access.remove?.(stageAsLink);
			expect(existsSync(join(outside, "a.txt"))).toBe(true);

			// Finding 3: internal junction with explicit Users:F on the junction itself.
			let stageInternal = join(root, "stage", "2222222222222222.out");
			let readyDest2 = join(root, "ready", "2222222222222222");
			await access.prepare?.(stageInternal);
			await mkdir(join(stageInternal, "realbin"));
			let internalJ = join(stageInternal, "j");
			expect(
				spawnSync(
					"cmd.exe",
					["/d", "/c", "mklink", "/J", internalJ, join(stageInternal, "realbin")],
					{
						windowsHide: true,
					},
				).status,
			).toBe(0);
			spawnSync("icacls.exe", [
				internalJ,
				"/L",
				"/inheritance:r",
				"/grant",
				"*S-1-5-32-545:F",
				"/q",
			], {
				windowsHide: true,
			});
			await expect(access.publish(stageInternal, readyDest2)).rejects.toThrow("reparse point");
			await expect(selfContained(stageInternal)).rejects.toThrow("reparse point");
			expect(existsSync(readyDest2)).toBe(false);
			await access.remove?.(stageInternal);

			// Finding 9: volume-GUID junction and AF_UNIX socket reparse point (+ Medium 3 isReparsePoint normalization).
			let volId = runPs("(Get-Volume -DriveLetter C).UniqueId").stdout.trim();
			if (volId.startsWith("\\\\?\\Volume{")) {
				let stageVol = join(root, "stage", "3333333333333333.out");
				let readyDest3 = join(root, "ready", "3333333333333333");
				await access.prepare?.(stageVol);
				let volLink = join(stageVol, "vol");
				expect(
					spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", volLink, volId], { windowsHide: true })
						.status,
				).toBe(0);
				expect(isReparsePoint(volLink)).toBe(true);
				expect(isReparsePoint(volLink.replaceAll("\\", "/"))).toBe(true);
				expect(isReparsePoint(relative(process.cwd(), volLink))).toBe(true);
				await expect(access.publish(stageVol, readyDest3)).rejects.toThrow("reparse point");
				await expect(selfContained(stageVol)).rejects.toThrow("reparse point");
				await expect(installInputs(stageVol)).rejects.toThrow("isn't a file or a folder");
				await access.remove?.(stageVol);
			}

			// AF_UNIX sockaddr_un.sun_path has a 108-byte limit on Windows, so keep the test path short.
			let shortScratch = await mkdtemp(join(tmpdir(), "cu-"));
			try {
				let shortRoot = join(shortScratch, "t");
				await access.secure(shortRoot);
				let stageUnix = join(shortRoot, "stage", "4444");
				let readyUnix = join(shortRoot, "ready", "4444");
				await access.prepare?.(stageUnix);
				let sockPath = join(stageUnix, "a.sock");
				let server = createServer();
				await new Promise<void>((resolve, reject) => {
					server.once("error", reject);
					server.listen(sockPath, () => resolve());
				});
				try {
					expect(isReparsePoint(sockPath)).toBe(true);
					expect(isReparsePoint(sockPath.replaceAll("\\", "/"))).toBe(true);
					expect(isReparsePoint(relative(process.cwd(), sockPath))).toBe(true);
					await expect(access.publish(stageUnix, readyUnix)).rejects.toThrow("reparse point");
					await expect(selfContained(stageUnix)).rejects.toThrow("reparse point");
					await expect(installInputs(stageUnix)).rejects.toThrow("isn't a file or a folder");
					await expect(installInputs(stageUnix.replaceAll("\\", "/"))).rejects.toThrow(
						"isn't a file or a folder",
					);
					await expect(installInputs(relative(process.cwd(), stageUnix))).rejects.toThrow(
						"isn't a file or a folder",
					);
				} finally {
					await new Promise<void>(resolve => server.close(() => resolve()));
				}
			} finally {
				await access.remove?.(shortScratch);
			}
		});

		test("I2/F4: refuses trailing-space, trailing-dot, and NUL names created via \\\\?\\ beside clean decoys", async () => {
			let base = await fresh("win-i2-names");
			let root = join(base, "chopin-3234abcd", "tools");
			await access.secure(root);

			for (
				let [suffix, setup] of [
					[
						"space",
						(dir: string) => `
					[IO.Directory]::CreateDirectory('${dir}\\sub') | Out-Null
					Add-Type -Language CSharp 'using System; using System.Runtime.InteropServices; public class Mk4a { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool CreateDirectoryW(string p, IntPtr sa); }'
					if (-not [Mk4a]::CreateDirectoryW('\\\\?\\${dir}\\sub ', [IntPtr]::Zero)) { throw 'mkdir failed' }
				`,
					],
					[
						"dot",
						(dir: string) => `
					Set-Content '${dir}\\a.exe' 'decoy'
					Add-Type -Language CSharp 'using System; using System.Runtime.InteropServices; public class Mk4b { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); }'
					$h = [Mk4b]::CreateFileW('\\\\?\\${dir}\\a.exe.', 0x40000000, 7, [IntPtr]::Zero, 2, 0x80, [IntPtr]::Zero)
					if ($h -eq [IntPtr](-1)) { throw 'create failed' }
					[Mk4b]::CloseHandle($h) | Out-Null
				`,
					],
					[
						"nul",
						(dir: string) => `
					Add-Type -Language CSharp 'using System; using System.Runtime.InteropServices; public class Mk4c { [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t); [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h); }'
					$h = [Mk4c]::CreateFileW('\\\\?\\${dir}\\NUL', 0x40000000, 7, [IntPtr]::Zero, 2, 0x80, [IntPtr]::Zero)
					if ($h -eq [IntPtr](-1)) { throw 'create failed' }
					[Mk4c]::CloseHandle($h) | Out-Null
				`,
					],
				] as const
			) {
				let stageDir = join(root, "stage", `555555555555${suffix}.out`);
				let readyDir = join(root, "ready", `555555555555${suffix}`);
				await access.prepare?.(stageDir);
				let created = runPs(setup(stageDir));
				expect(created.status).toBe(0);
				await expect(access.publish(stageDir, readyDir)).rejects.toThrow("round-trip");
				await expect(selfContained(stageDir)).rejects.toThrow("round-trip");
				expect(existsSync(readyDir)).toBe(false);
				await access.remove?.(stageDir);
				expect(existsSync(stageDir)).toBe(false);
			}
		});

		test("I3/I7/fresh-copy: publishes >290-char long paths and Unicode trees as fresh files (no copied ACLs, no hard links, no ADS)", async () => {
			let base = await fresh("win-i3-long");
			let root = join(base, "chopin-4234abcd", "tools");
			await access.secure(root);
			let stageDir = join(root, "stage", "6666666666666666.out");
			let readyDir = join(root, "ready", "6666666666666666");
			await access.prepare?.(stageDir);

			// Create a Unicode dir, an internal hard link, an Alternate Data Stream, and a >290-char path.
			let stageUnicode = join(stageDir, "t\u00f6\u00f6ls-\u65e5\u672c\u8a9e");
			await mkdir(stageUnicode);
			await writeFile(join(stageUnicode, "hello.txt"), "utf8-content");
			await link(join(stageUnicode, "hello.txt"), join(stageUnicode, "hello-link.txt"));
			// Attach an NTFS Alternate Data Stream to hello.txt; fresh publish must copy only the main data stream.
			expect(
				runPs(
					`Set-Content -LiteralPath '${join(stageUnicode, "hello.txt")}:evil' -Value 'ads-secret'`,
				)
					.status,
			).toBe(0);
			// Defense-in-depth: staging entry granting Users write/ACL rights must be REFUSED without mutating stage.
			spawnSync(
				"icacls.exe",
				[stageUnicode, "/grant", "*S-1-5-32-545:(OI)(CI)F", "/q"],
				{ windowsHide: true },
			);
			let badStageSddl = sddlOf(stageUnicode);
			await expect(access.publish(stageDir, readyDir)).rejects.toThrow(
				/grants write or ACL rights/i,
			);
			expect(existsSync(readyDir)).toBe(false);
			expect(sddlOf(stageUnicode)).toBe(badStageSddl);

			// Reset to a protected DACL granting only connector + read-only Users:RX (no write/ACL rights);
			// fresh publish must succeed, leave stage ACL untouched, and produce clean inherited ready\ entries.
			let mySid = runPs("[Security.Principal.WindowsIdentity]::GetCurrent().User.Value").stdout
				.trim();
			spawnSync(
				"icacls.exe",
				[
					stageUnicode,
					"/inheritance:r",
					"/grant:r",
					`*${mySid}:(OI)(CI)F`,
					"*S-1-5-18:(OI)(CI)F",
					"*S-1-5-32-544:(OI)(CI)F",
					"*S-1-5-32-545:(OI)(CI)RX",
					"/q",
				],
				{ windowsHide: true },
			);
			let stageUnicodeBefore = sddlOf(stageUnicode);
			let deep = runPs(`
			Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices;
public class LongMk {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern bool CreateDirectoryW(string p, IntPtr sa);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode)] public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@
			$cur = '${stageDir}'
			for ($i = 0; $i -lt 7; $i++) {
				$cur = "$cur\\seg_$($i)_0123456789012345678901234567890123456789"
				if (-not [LongMk]::CreateDirectoryW("\\\\?\\$cur", [IntPtr]::Zero)) { throw "mkdir $i failed" }
			}
			$file = "$cur\\deep.txt"
			$h = [LongMk]::CreateFileW("\\\\?\\$file", 0x40000000, 7, [IntPtr]::Zero, 2, 0x80, [IntPtr]::Zero)
			if ($h -eq [IntPtr](-1)) { throw "file failed" }
			[LongMk]::CloseHandle($h) | Out-Null
			$file.Length
		`);
			expect(deep.status).toBe(0);
			expect(Number(deep.stdout.trim())).toBeGreaterThan(290);

			await access.publish(stageDir, readyDir);
			await selfContained(readyDir);
			// Stage ACL was never mutated during publish.
			expect(sddlOf(stageUnicode)).toBe(stageUnicodeBefore);

			let readyUnicode = join(readyDir, "t\u00f6\u00f6ls-\u65e5\u672c\u8a9e");
			expect(await readFile(join(readyUnicode, "hello.txt"), "utf8")).toBe("utf8-content");
			expect(await readFile(join(readyUnicode, "hello-link.txt"), "utf8")).toBe("utf8-content");
			// Alternate Data Stream must NOT be copied to the published file.
			let adsCheck = runPs(
				`Test-Path -LiteralPath '${join(readyUnicode, "hello.txt")}:evil'`,
			);
			expect(adsCheck.status).toBe(0);
			expect(adsCheck.stdout.trim()).toBe("False");

			let verify = runPs(`
			$me = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
			$acl = [IO.Directory]::GetAccessControl('${readyUnicode}', 'Owner, Access')
			$owner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
			$exp = $acl.GetAccessRules($true, $false, [Security.Principal.SecurityIdentifier]).Count
			$inh = $acl.GetAccessRules($false, $true, [Security.Principal.SecurityIdentifier]).Count
			"$($owner -eq $me)|$($acl.AreAccessRulesProtected)|$exp|$inh"
		`);
			expect(verify.status).toBe(0);
			expect(verify.stdout.trim()).toBe("True|False|0|6");
			await access.remove?.(stageDir);
			await access.remove?.(readyDir);
		});

		test("Re-review Critical + Medium 2: publish rejects lingering GENERIC_WRITE/FILE_WRITE_DATA/WRITE_DAC/unlinked-hardlink handles and never mutates external hard links", async () => {
			let base = await fresh("win-handles");
			let root = join(base, "chopin-5234abcd", "tools");
			await access.secure(root);

			// Medium 2: external hard-linked file must be rejected WITHOUT mutating its owner or DACL.
			let extFile = join(base, "ext-victim.txt");
			await writeFile(extFile, "external-data");
			spawnSync("icacls.exe", [extFile, "/grant", "*S-1-1-0:RX", "/q"], { windowsHide: true });
			let extBefore = runPs(
				`$a = [IO.File]::GetAccessControl('${extFile}', 'Owner, Access'); $a.GetOwner([Security.Principal.SecurityIdentifier]).Value + '|' + $a.GetSecurityDescriptorSddlForm('Owner, Access')`,
			).stdout.trim();
			let stageExt = join(root, "stage", "7777777777777777.out");
			let readyExt = join(root, "ready", "7777777777777777");
			await access.prepare?.(stageExt);
			await link(extFile, join(stageExt, "hl.txt"));
			await expect(access.publish(stageExt, readyExt)).rejects.toThrow("linked from outside");
			expect(existsSync(readyExt)).toBe(false);
			let extAfter = runPs(
				`$a = [IO.File]::GetAccessControl('${extFile}', 'Owner, Access'); $a.GetOwner([Security.Principal.SecurityIdentifier]).Value + '|' + $a.GetSecurityDescriptorSddlForm('Owner, Access')`,
			).stdout.trim();
			expect(extAfter).toBe(extBefore);
			await access.remove?.(stageExt);

			// Critical 1: child process holding GENERIC_WRITE, FILE_WRITE_DATA on dir, WRITE_DAC-only on dir,
			// and WRITE_DAC-only on an unlinked external hard link (nlink == 1).
			let stageH = join(root, "stage", "8888888888888888.out");
			let readyH = join(root, "ready", "8888888888888888");
			await access.prepare?.(stageH);
			await mkdir(join(stageH, "sub"));
			await writeFile(join(stageH, "sub", "tool.cmd"), "@echo ok\r\n");

			let holdHandle = async (targetPath: string, accessHex: string, unlinkAfterOpen?: string) => {
				let readySignal = join(base, `ready-${made++}.sig`);
				let stopSignal = join(base, `stop-${made++}.sig`);
				let holderPs = [
					"$ErrorActionPreference = 'Stop'",
					`Add-Type -Language CSharp @"
using System; using System.Runtime.InteropServices;
public static class HHold {
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern IntPtr CreateFileW(string p, uint a, uint s, IntPtr sa, uint d, uint f, IntPtr t);
  [DllImport("kernel32.dll")] public static extern bool CloseHandle(IntPtr h);
}
"@`,
					`$h = [HHold]::CreateFileW('\\\\?\\${targetPath}', [uint32]${accessHex}, [uint32]7, [IntPtr]::Zero, [uint32]3, [uint32]0x02200000, [IntPtr]::Zero)`,
					`if ($h -eq [IntPtr](-1)) { throw ("open failed " + [Runtime.InteropServices.Marshal]::GetLastWin32Error()) }`,
					...(unlinkAfterOpen
						? [`Remove-Item -LiteralPath '${unlinkAfterOpen}' -Force`]
						: []),
					`Set-Content -LiteralPath '${readySignal}' -Value $PID`,
					`while (-not (Test-Path -LiteralPath '${stopSignal}')) { Start-Sleep -Milliseconds 50 }`,
					`[HHold]::CloseHandle($h) | Out-Null`,
				].join("\n");
				let encoded = Buffer.from(holderPs, "utf16le").toString("base64");
				let child = spawn(
					join(
						process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
						"System32",
						"WindowsPowerShell",
						"v1.0",
						"powershell.exe",
					),
					["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded],
					{ stdio: "ignore", windowsHide: true },
				);
				try {
					for (let i = 0; i < 200 && !existsSync(readySignal); i++) await Bun.sleep(50);
					expect(existsSync(readySignal)).toBe(true);
					await expect(access.publish(stageH, readyH)).rejects.toThrow(
						/still open (for writing|in another process)/i,
					);
					expect(existsSync(readyH)).toBe(false);
				} finally {
					await writeFile(stopSignal, "stop").catch(() => {});
					await new Promise<void>(resolve => {
						if (child.exitCode !== null) return resolve();
						child.once("exit", () => resolve());
						setTimeout(() => {
							child.kill();
							resolve();
						}, 3000);
					});
				}
			};

			// 1) GENERIC_WRITE (0x40000000) on file
			await holdHandle(join(stageH, "sub", "tool.cmd"), "0x40000000");
			// 2) FILE_WRITE_DATA (0x00000002) on directory
			await holdHandle(join(stageH, "sub"), "0x00000002");
			// 3) WRITE_DAC | READ_CONTROL (0x00060000) metadata-only on directory (invisible to share checks, caught by NtQueryInformationFile(47))
			await holdHandle(join(stageH, "sub"), "0x00060000");
			// 4) Unlinked external hard link (nlink == 1) with lingering WRITE_DAC handle
			let tempExt = join(base, "unlinked-ext.cmd");
			await writeFile(tempExt, "@echo orig\r\n");
			await link(tempExt, join(stageH, "unlinked.cmd"));
			await holdHandle(tempExt, "0x00060000", tempExt);

			// Once all lingering handles close, publish succeeds and creates brand-new files!
			await access.publish(stageH, readyH);
			expect(await readFile(join(readyH, "sub", "tool.cmd"), "utf8")).toBe("@echo ok\r\n");
			// Mutating stage after publish cannot affect readyH (distinct NTFS inodes).
			await writeFile(join(stageH, "sub", "tool.cmd"), "@echo STAGE_MUTATED\r\n");
			expect(await readFile(join(readyH, "sub", "tool.cmd"), "utf8")).toBe("@echo ok\r\n");
			await access.remove?.(stageH);
			await access.remove?.(readyH);
		});

		test("publish refuses a stage whose ACL lets others write it or that is reached through a junction, and copies none of the owner's files though a same-user process swaps a staged folder for a junction to them as it runs, while the event loop goes on", async () => {
			let base = await fresh("win-r3");
			let root = join(base, "chopin-6234abcd", "tools");
			await access.secure(root);

			// 1. Defense-in-depth staging DACL rejections: WRITE_DAC-only, WRITE_OWNER-only, and Write to Users.
			for (let [tag, perm] of [["wdac", "(WDAC)"], ["wo", "(WO)"], ["w", "W"]] as const) {
				let stageDacl = join(root, "stage", `dacl-${tag}.out`);
				let readyDacl = join(root, "ready", `dacl-${tag}`);
				await access.prepare?.(stageDacl);
				await writeFile(join(stageDacl, "a.txt"), "x");
				expect(
					spawnSync("icacls.exe", [
						join(stageDacl, "a.txt"),
						"/grant",
						`*S-1-5-32-545:${perm}`,
						"/q",
					], {
						windowsHide: true,
					}).status,
				).toBe(0);
				await expect(access.publish(stageDacl, readyDacl)).rejects.toThrow(
					/grants write or ACL rights/i,
				);
				expect(existsSync(readyDacl)).toBe(false);
				await access.remove?.(stageDacl);
			}

			// 2. Live intermediate-directory junction swap race during publish():
			// Even a process running as the SAME user (bypassing private ACLs) trying continuously to
			// delete/rename 00_parent\x and plant an NTFS junction to ownerSecret\ cannot make publish()
			// copy a single byte of ownerSecret\id_ed25519 into ready\<key>.
			let ownerSecretDir = join(base, "owner-secret-ssh");
			await mkdir(ownerSecretDir);
			let secretBytes = "OWNER_PRIVATE_SSH_KEY_SECRET_DO_NOT_LEAK_0123456789";
			let dummyBytes = "DUMMY_STAGE_PLACEHOLDER_BYTES_0000000000_0123456789";
			expect(secretBytes.length).toBe(dummyBytes.length);
			await writeFile(join(ownerSecretDir, "id_ed25519"), secretBytes);

			let stageRace = join(root, "stage", "9999999999999999.out");
			let readyRace = join(root, "ready", "9999999999999999");
			await access.prepare?.(stageRace);
			let targetX = join(stageRace, "00_parent", "x");
			await mkdir(targetX, { recursive: true });
			await writeFile(join(targetX, "id_ed25519"), dummyBytes);
			let fillerDir = join(stageRace, "z_filler");
			await mkdir(fillerDir);
			for (let i = 0; i < 40; i++) {
				await writeFile(join(fillerDir, `f-${String(i).padStart(3, "0")}.txt`), "x".repeat(4096));
			}

			// Spawn a same-user racer that aggressively attempts to swap 00_parent\x -> junction to ownerSecretDir.
			let stopRace = join(base, "stop-race.sig");
			let racerReady = join(base, "racer-ready.sig");
			let racerPs = [
				"$ErrorActionPreference = 'SilentlyContinue'",
				`Set-Content -LiteralPath '${racerReady}' -Value $PID`,
				`while (-not (Test-Path -LiteralPath '${stopRace}')) {`,
				`  if (Test-Path -LiteralPath '${targetX}') {`,
				`    & cmd.exe /d /c 'rd /s /q "${targetX}" 2>nul && mklink /J "${targetX}" "${ownerSecretDir}" >nul 2>nul'`,
				`  }`,
				`  Start-Sleep -Milliseconds 10`,
				`}`,
			].join("\n");
			let racer = spawn(
				join(
					process.env.SystemRoot || process.env.SYSTEMROOT || "C:\\Windows",
					"System32",
					"WindowsPowerShell",
					"v1.0",
					"powershell.exe",
				),
				[
					"-NoProfile",
					"-NonInteractive",
					"-OutputFormat",
					"Text",
					"-EncodedCommand",
					Buffer.from(racerPs, "utf16le").toString("base64"),
				],
				{ stdio: "ignore", windowsHide: true },
			);
			let publishOutcome: "ok" | "rejected" = "ok";
			let turned = false;
			try {
				for (let i = 0; i < 100 && !existsSync(racerReady); i++) await Bun.sleep(50);
				expect(existsSync(racerReady)).toBe(true);
				let settled = false;
				let publishing = access.publish(stageRace, readyRace).then(
					() => "ok" as const,
					() => "rejected" as const,
				).then(outcome => {
					settled = true;
					return outcome;
				});
				// Publish waits on its PowerShell, a child process, without holding the event loop: a
				// timer set as it starts fires while it is still going.
				turned = await new Promise<boolean>(resolve => setTimeout(() => resolve(!settled), 0));
				publishOutcome = await publishing;
			} finally {
				await writeFile(stopRace, "1").catch(() => {});
				await new Promise<void>(resolve => {
					if (racer.exitCode !== null) return resolve();
					racer.once("exit", () => resolve());
					setTimeout(() => {
						racer.kill();
						resolve();
					}, 3000);
				});
			}
			expect(turned).toBe(true);
			if (publishOutcome === "ok") {
				// Whatever it copied holds none of the owner's bytes. The racer may have deleted 00_parent\x
				// before publish read it, so x is published with the staged bytes or not at all; the rest of
				// the stage, which nothing touched, is all there.
				let published = await readdir(readyRace, { recursive: true, withFileTypes: true });
				for (let entry of published.filter(entry => entry.isFile())) {
					let path = join(entry.parentPath, entry.name);
					expect({ path, secret: (await readFile(path, "utf8")).includes(secretBytes) }).toEqual({
						path,
						secret: false,
					});
				}
				let copied = join(readyRace, "00_parent", "x", "id_ed25519");
				if (existsSync(copied)) expect(await readFile(copied, "utf8")).toBe(dummyBytes);
				expect(await readdir(join(readyRace, "z_filler"))).toHaveLength(40);
			} else {
				// If racer beat the walker before 00_parent\x opened, publish MUST have rejected and left nothing in ready\.
				expect(existsSync(readyRace)).toBe(false);
				let leftovers = (await readdir(join(root, "ready"))).filter(name =>
					name.startsWith("9999999999999999")
				);
				expect(leftovers).toEqual([]);
			}
			await access.remove?.(stageRace);
			await access.remove?.(readyRace);

			// 3. Also verify stage\<key>.build itself turned into a junction is refused (parent hop check).
			let buildDir = join(root, "stage", "8888888888888888.build");
			let readyBuild = join(root, "ready", "8888888888888888");
			let fakeParentTarget = join(base, "fake-build-target");
			await mkdir(join(fakeParentTarget, "out"), { recursive: true });
			await writeFile(join(fakeParentTarget, "out", "a.txt"), "evil");
			expect(
				spawnSync("cmd.exe", ["/d", "/c", "mklink", "/J", buildDir, fakeParentTarget], {
					windowsHide: true,
				}).status,
			).toBe(0);
			await expect(access.publish(join(buildDir, "out"), readyBuild)).rejects.toThrow(
				"reparse point",
			);
			expect(existsSync(readyBuild)).toBe(false);
			await access.remove?.(buildDir);
		});

		test("I5/I6/F8/F15: locks record processStart, take over SYSTEM-reused PIDs, survive DELETE_PENDING, and retry concurrent record overwrites", async () => {
			let probe = processStart("win32");
			let sysStart = await probe(4);
			expect(sysStart).toBeDefined();
			expect(await holds({ pid: 4, processStart: "1", started: 1 }, probe)).toBe(false);

			let base = await fresh("win-locks");
			let lockPath = join(base, "k.lock");
			// Stale lock whose PID was reused by SYSTEM (PID 4): must be taken over, never wedged.
			await writeFile(lockPath, JSON.stringify({ pid: 4, processStart: "1", started: 1 }));
			let release = await takeLock(lockPath, { probe });
			let body = JSON.parse(await readFile(lockPath, "utf8"));
			expect(body.pid).toBe(process.pid);
			expect(typeof body.processStart).toBe("string");
			expect(await tryLock(lockPath, probe)).toBeUndefined();
			await release();
			expect(existsSync(lockPath)).toBe(false);

			// Concurrent record overwrite on unchecked-programs path while readers read meta/<key>.json.
			let s = await store({
				recipes: new Map([
					["my-agent", recipe],
					["my-extra", { ...recipe, name: "my-extra", programs: ["my-extra"] }],
				]),
				write: async directory => {
					await installs(directory);
					await writeFile(join(directory, "my-extra.cmd"), "");
				},
			});
			let built = await s.tools.tools("my-agent");
			let recordPath = join(s.root, "meta", `${built.key}.json`);
			let reading = new AbortController();
			let reader = (async () => {
				while (!reading.signal.aborted) {
					await readFile(recordPath, "utf8").catch(() => "");
				}
			})();
			try {
				// Open a second store with only my-extra added so unchecked-programs path rewrites <key>.json.
				let store2 = await windowsToolsStore(
					new Map([
						["my-agent", recipe],
						["my-extra", { ...recipe, name: "my-extra", programs: ["my-extra"] }],
					]),
					{
						base: s.base,
						root: s.root,
						pins,
						download: async () => {},
						run: async () => ({ code: 1, output: "should not rebuild" }),
						access: {
							secure: async () => {},
							lend: async () => {},
							publish: async () => {},
						},
					},
				);
				let extra = await store2.tools("my-extra");
				expect(extra.key).toBe(built.key);
			} finally {
				reading.abort();
				await reader;
			}
		});

		test("F11/F14: windowsBuildScript runs subsequent commands after early exit 0 and powershellCommand survives cmd /c", async () => {
			let dir = await fresh("win-ps-script");
			let marker = join(dir, "step2.txt");
			let scriptPath = join(dir, "a%TEMP%b it's\u2018ok\u2019", "build.ps1");
			await mkdir(join(dir, "a%TEMP%b it's\u2018ok\u2019"), { recursive: true });
			// Provide dummy node.cmd / git.cmd so the preflight checks pass without real binaries.
			await writeFile(join(dir, "node.cmd"), "@echo v24.0.0\r\n");
			await writeFile(join(dir, "git.cmd"), "@echo git 2.56\r\n");
			await writeFile(
				scriptPath,
				windowsBuildScript({
					name: "test-agent",
					programs: ["x"],
					install: [
						`$env:CHOPIN_CARRY = 'yes'; exit 0`,
						`Set-Content -LiteralPath '${marker}' -Value $env:CHOPIN_CARRY`,
					],
				}),
			);
			let cmdLine = powershellCommand(scriptPath);
			let res = spawnSync("cmd.exe", ["/d", "/c", cmdLine], {
				encoding: "utf8",
				windowsHide: true,
				windowsVerbatimArguments: true,
				env: { ...process.env, Path: `${dir};${process.env.Path ?? ""}` },
			});
			expect(res.status).toBe(0);
			expect((await readFile(marker, "utf8")).trim()).toBe("yes");
		});
	},
);
