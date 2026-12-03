import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmod,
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
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtInRecipe, type ImageRecipe, powershellWord } from "./images";
import {
	icaclsAccess,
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
	windowsBuildScript,
	windowsToolsKey,
	windowsToolsRoot,
	windowsToolsStore,
} from "./windows-tools";

let scratch = await mkdtemp(join(tmpdir(), "chopin-windows-tools-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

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

describe("powershellWord", () => {
	test("leaves plain words and quotes the rest, doubling quotes", () => {
		expect(powershellWord("npm")).toBe("npm");
		expect(powershellWord("C:\\chopin\\agent")).toBe("C:\\chopin\\agent");
		expect(powershellWord("@github/copilot@1.0.114")).toBe("'@github/copilot@1.0.114'");
		expect(powershellWord("it's")).toBe("'it''s'");
		expect(powershellWord("a b")).toBe("'a b'");
	});
});

describe("builtInRecipe on Windows", () => {
	test("installs a built-in agent with its Windows PowerShell commands, or npm with PowerShell's quoting", () => {
		expect(builtInRecipe("atomic-acp", "win32")).toEqual({
			name: "Atomic",
			install: ["npm install -g '@bastani/atomic@0.10.27' '@bastani/atomic-acp@0.0.25'"],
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
	test("runs each install command from its own text, in order, and names the one that fails", () => {
		let script = windowsBuildScript(recipe);
		for (let command of recipe.install) {
			expect(script).toContain(`'${Buffer.from(command, "utf8").toString("base64")}'`);
		}
		expect(script).toContain("for ($chopin_at = 1; $chopin_at -le 2; $chopin_at++)");
		expect(script).toContain("install command $chopin_at of 2 isn't PowerShell");
		expect(script).toContain("install command $chopin_at of 2 failed (exit $global:LASTEXITCODE)");
		expect(script.indexOf("& node --version")).toBeLessThan(script.indexOf("$chopin_commands"));
		expect(script.indexOf("& git --version")).toBeLessThan(script.indexOf("$chopin_commands"));
	});
});

describe("powershellCommand", () => {
	test("quotes a path only when it has to, so a session's cmd /c leaves the line whole", () => {
		expect(powershellCommand("C:\\ProgramData\\chopin-0123abcd\\k.in\\build.ps1")).toBe(
			`${
				join("C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe")
			} -NoProfile -NonInteractive -ExecutionPolicy Bypass -File C:\\ProgramData\\chopin-0123abcd\\k.in\\build.ps1`,
		);
		expect(powershellCommand("C:\\Users\\Jo Smith\\build.ps1")).toEndWith(
			'-File "C:\\Users\\Jo Smith\\build.ps1"',
		);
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

describe("windowsToolsRoot", () => {
	test("is a folder of the connector's own in ProgramData, by its state directory", () => {
		let one = windowsToolsRoot("/state/one", "/ProgramData");
		expect(one).toMatch(/^\/ProgramData\/chopin-[0-9a-f]{8}$/);
		expect(windowsToolsRoot("/state/one", "/ProgramData")).toBe(one);
		expect(windowsToolsRoot("/state/two", "/ProgramData")).not.toBe(one);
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
			JSON.stringify({ CHROME_PATH: "{image}\\chrome.exe" }),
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
			environment: { CHROME_PATH: "{image}\\chrome.exe" },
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
			["a folder never made", { "path.txt": "missing" }, "didn't make as a folder"],
			[
				"PATH itself",
				{ "env.json": JSON.stringify({ Path: "x" }) },
				"sets Path, which a tools directory may not set",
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
	reclaim?: (folder: string) => Promise<void>;
	/** What an unfinished build left in the root before this store opens. */
	left?: (root: string) => Promise<void>;
}) {
	let base = await fresh("base");
	let root = await fresh("root");
	let builds: ToolsBuild[] = [];
	let downloads: string[] = [];
	let events: string[] = [];
	await options.left?.(root);
	let access: ToolsAccess = {
		secure: async () => {},
		lend: async (folders, sid) => void events.push(`lend ${folders.join(" ")} to ${sid}`),
		reclaim: async folder => {
			events.push(`reclaim ${folder}`);
			await options.reclaim?.(folder);
		},
	};
	let tools = await windowsToolsStore(options.recipes ?? new Map([["my-agent", recipe]]), {
		base,
		root,
		pins,
		download: options.download ?? (async (url, path) => {
			downloads.push(url);
			await writeFile(path, fakeArchives[url.split("/").at(-1) as "node" | "git"]);
		}),
		access,
		sweep: async () => void events.push("sweep"),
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
	return { builds, downloads, events, tools, root, base };
}

/** What a passing install of `recipe` leaves: the agent's command shim. */
async function installs(directory: string) {
	await writeFile(join(directory, "my-agent.cmd"), "");
}

describe("windowsToolsStore", () => {
	test("builds a directory in place in a session lent it and its scratch alone, and takes it back before it is used", async () => {
		let { tools, builds, events, root } = await store({
			write: async directory => {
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
		let directory = join(root, key);
		expect(made).toEqual({
			key,
			root: directory,
			path: [
				join(directory, "bin"),
				directory,
				join(directory, "node"),
				join(directory, "git", "cmd"),
				join(directory, "git", "bin"),
				join(directory, "git", "usr", "bin"),
			],
			environment: { TOOL: `${directory}\\tool.exe` },
			homes: {},
		});
		expect(builds).toHaveLength(1);
		let build = builds[0]!;
		expect(events).toEqual([
			`lend ${directory} ${join(root, `${key}.build`)} to ${agentSid}`,
			"build",
			`reclaim ${directory}`,
		]);
		expect(build.environment.npm_config_prefix).toBe(directory);
		expect(build.environment.Path!.split(";")[0]).toBe(directory);
		// Windows reads names regardless of case; two spellings of one break .NET's Start-Process.
		let names = Object.keys(build.environment).map(name => name.toUpperCase());
		expect(new Set(names).size).toBe(names.length);
		expect(build.environment.CHOPIN_INSTALL_FROM).toBeUndefined();
		expect(build.commandLine).toEndWith(` -File ${join(root, `${key}.in`, "build.ps1")}`);
		// The scratch and the inputs are gone; the directory and its record stay.
		expect((await readdir(root)).sort()).toEqual([key, `${key}.json`]);
		// Found again without a build.
		expect(tools.found("my-agent")).toEqual(made);
		expect(await tools.tools("my-agent")).toEqual(made);
		expect(builds).toHaveLength(1);
	});

	test("shares one build among every caller while it runs", async () => {
		let { tools, builds } = await store({ write: installs, delay: 50 });
		let [one, two] = await Promise.all([tools.tools("my-agent"), tools.tools("my-agent")]);
		expect(one).toEqual(two);
		expect(builds).toHaveLength(1);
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
		expect(tools.tools("my-agent")).rejects.toThrow(
			"Couldn't build my-agent's tools (exit 3):\none\nchopin: install command 1 of 2 failed (exit 3)",
		);
		await Bun.sleep(100);
		expect(await readdir(root)).toEqual([]);
	});

	test("keeps nothing of a build it can't take back from its session", async () => {
		let { tools, root } = await store({
			write: installs,
			reclaim: async folder => {
				throw new Error(
					`Couldn't take ${folder} back from the session that built it: Access is denied.`,
				);
			},
		});
		expect(tools.tools("my-agent")).rejects.toThrow("Couldn't take");
		await Bun.sleep(100);
		expect(await readdir(root)).toEqual([]);
	});

	test("sets aside what an unfinished build left, so a folder chopin can't empty doesn't block it", async () => {
		let { tools, root } = await store({ write: installs });
		let key = windowsToolsKey(recipe);
		// A folder the build's agent user shut chopin out of: nothing in it can be removed.
		let locked = join(root, key, "locked");
		await mkdir(locked, { recursive: true });
		await writeFile(join(locked, "left.txt"), "");
		await chmod(locked, 0o500);
		try {
			await tools.tools("my-agent");
			let names = await readdir(root);
			expect(names.filter(name => !name.includes(".dead-")).sort()).toEqual([key, `${key}.json`]);
			expect(names.filter(name => name.startsWith(`${key}.dead-`))).toHaveLength(1);
			expect(await readdir(join(root, key))).not.toContain("locked");
		} finally {
			for (let name of await readdir(root)) {
				if (name.includes(".dead-")) await chmod(join(root, name, "locked"), 0o700);
			}
		}
	});

	test("ends sessions gone chopins left before clearing what their build left, and only then", async () => {
		let key = windowsToolsKey(recipe);
		let fresh = await store({ write: installs });
		await fresh.tools.tools("my-agent");
		expect(fresh.events).not.toContain("sweep");
		let resumed = await store({ write: installs, left: root => mkdir(join(root, `${key}.build`)) });
		await resumed.tools.tools("my-agent");
		expect(resumed.events[0]).toBe("sweep");
	});

	test("refuses a build that leads outside its directory", async () => {
		let outside = await fresh("outside");
		let { tools, root } = await store({
			write: async directory => {
				await installs(directory);
				await symlink(outside, join(directory, "home"), "junction");
			},
		});
		expect(tools.tools("my-agent")).rejects.toThrow("leads outside the tools directory");
		await Bun.sleep(100);
		expect(await readdir(root)).toEqual([]);
	});

	test("fails a build that doesn't make the recipe's programs", async () => {
		let { tools, root } = await store({ write: async () => {} });
		expect(tools.tools("my-agent")).rejects.toThrow(
			"My-agent's tools was built, but has no my-agent: check its install commands.",
		);
		await Bun.sleep(100);
		expect(await readdir(root)).toEqual([]);
	});

	test("fails a build whose declarations are wrong", async () => {
		let { tools } = await store({
			write: async directory => {
				await installs(directory);
				await mkdir(join(directory, ".chopin"));
				await writeFile(join(directory, ".chopin", "path.txt"), "..\\up");
			},
		});
		expect(tools.tools("my-agent")).rejects.toThrow("was built, but .chopin\\path.txt names");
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
		expect(builds[0]!.environment.CHOPIN_INSTALL_FROM).toMatch(/\.in[\\/]from$/);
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
	test("takes links that stay inside the directory", async () => {
		let directory = await fresh("contained");
		await mkdir(join(directory, "bin"));
		await writeFile(join(directory, "bin", "elan.exe"), "");
		await link(join(directory, "bin", "elan.exe"), join(directory, "bin", "lean.exe"));
		await symlink(join(directory, "bin"), join(directory, "tools"), "junction");
		await selfContained(directory);
	});

	test("refuses a link that leads outside it, and a file also linked from outside", async () => {
		let secrets = await fresh("secrets");
		await writeFile(join(secrets, "token"), "");
		let led = await fresh("led-out");
		await symlink(secrets, join(led, "home"), "junction");
		expect(selfContained(led)).rejects.toThrow(
			`${join(led, "home")} leads outside the tools directory`,
		);
		let shared = await fresh("shared");
		await link(join(secrets, "token"), join(shared, "token"));
		expect(selfContained(shared)).rejects.toThrow(
			"is also linked from outside the tools directory",
		);
	});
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
		// The toolchains folder itself is the home's own: a new toolchain lands there.
		expect(await realpath(join(home, "toolchains"))).toBe(join(await realpath(home), "toolchains"));
		await mkdir(join(home, "toolchains", "v4.35.0"));
		expect(await readdir(join(tools, "elan", "toolchains"))).toEqual(["v4.34.0"]);
		// The settings are a copy the home may change.
		await writeFile(join(home, "settings.toml"), "default = 'v4.35.0'");
		expect(await readFile(join(tools, "elan", "settings.toml"), "utf8")).toBe(
			"default = 'v4.34.0'",
		);
	});
});

describe("pruneWindowsTools", () => {
	test("keeps the directories in use or kept, and removes the rest and unfinished builds", async () => {
		let root = await fresh("prune");
		for (let key of ["aaaa", "bbbb", "cccc"]) {
			await mkdir(join(root, key));
			await writeFile(join(root, `${key}.json`), "{}");
		}
		await mkdir(join(root, "dddd.build"));
		await mkdir(join(root, "dddd.in"));
		await pruneWindowsTools(root, ["aaaa"], ["bbbb"]);
		expect((await readdir(root)).sort()).toEqual(["aaaa", "aaaa.json", "bbbb", "bbbb.json"]);
	});

	test("leaves a key whose lock a live process holds", async () => {
		let root = await fresh("prune-held");
		await mkdir(join(root, "eeee"));
		await writeFile(
			join(root, "eeee.lock"),
			JSON.stringify({ pid: process.pid, started: Date.now() }),
		);
		await pruneWindowsTools(
			root,
			[],
			[],
			async pid => pid === process.pid ? { id: "me", at: 0 } : undefined,
		);
		expect((await readdir(root)).sort()).toEqual(["eeee", "eeee.lock"]);
	});
});

/** What `icacls /reset /t /c /q` prints at its end, as measured on Windows 11 26H2. */
function resetDone(failed: number) {
	return `Successfully processed 9 files; Failed processing ${failed} files\r\n`;
}

describe("icaclsAccess", () => {
	let me = "S-1-5-21-1-2-3-1001";
	let calls: Array<[string, string[]]> = [];
	/** A Windows that answers whoami, the owner, icacls (`shown`) and the access checks (`found`, in turn). */
	let fake = (
		owner: string,
		icacls = 0,
		shown: (args: string[]) => string = () => "",
		found: string[] = [],
	) =>
	(program: string, args: string[]) => {
		calls.push([program, args]);
		if (program.endsWith("whoami.exe")) {
			return { status: 0, stdout: `"host\\me","${me}"\r\n`, stderr: "" };
		}
		if (program.endsWith("powershell.exe")) {
			let check = args.at(-1)!.includes("GetAccessControl");
			return { status: 0, stdout: check ? found.shift() ?? "" : `${owner}\r\n`, stderr: "" };
		}
		return { status: icacls, stdout: shown(args), stderr: icacls ? "Access is denied." : "" };
	};
	let key = "C:\\ProgramData\\chopin-0123abcd\\0123456789abcdef";

	test("makes a root the connector owns its own: it and the system write, every user and app container reads", async () => {
		calls = [];
		await icaclsAccess(fake(me), "C:\\Windows").secure("C:\\ProgramData\\chopin-0123abcd");
		let icacls = calls.find(([program]) => program.endsWith("icacls.exe"))!;
		expect(icacls[1]).toEqual([
			"C:\\ProgramData\\chopin-0123abcd",
			"/inheritance:r",
			"/grant:r",
			`*${me}:(OI)(CI)F`,
			"*S-1-5-18:(OI)(CI)F",
			"*S-1-5-32-544:(OI)(CI)F",
			"*S-1-5-32-545:(OI)(CI)RX",
			"*S-1-15-2-1:(OI)(CI)RX",
			"*S-1-15-2-2:(OI)(CI)RX",
			"/q",
		]);
	});

	test("refuses a root another user owns, and changes nothing", async () => {
		calls = [];
		expect(
			icaclsAccess(fake("S-1-5-21-9-9-9-1002"), "C:\\Windows").secure(
				"C:\\ProgramData\\chopin-0123abcd",
			),
		)
			.rejects.toThrow("belongs to another Windows user (S-1-5-21-9-9-9-1002)");
		await Bun.sleep(10);
		expect(calls.some(([program]) => program.endsWith("icacls.exe"))).toBe(false);
	});

	test("takes a root an elevated administrator made, which the Administrators group owns", async () => {
		calls = [];
		await icaclsAccess(fake("S-1-5-32-544"), "C:\\Windows").secure(
			"C:\\ProgramData\\chopin-0123abcd",
		);
		expect(calls.some(([program]) => program.endsWith("icacls.exe"))).toBe(true);
	});

	test("lends a build session's agent user the folders it writes, and what they hold", async () => {
		calls = [];
		await icaclsAccess(fake(me), "C:\\Windows").lend([key, `${key}.build`], agentSid);
		expect(calls.map(([, args]) => args)).toEqual([
			[key, "/grant", `*${agentSid}:(OI)(CI)M`, "/q"],
			[`${key}.build`, "/grant", `*${agentSid}:(OI)(CI)M`, "/q"],
		]);
	});

	test("takes a folder back by resetting its own access, which Windows carries down, then checks every part", async () => {
		calls = [];
		await icaclsAccess(fake(me, 0, () => "", [""]), "C:\\Windows").reclaim(key);
		expect(calls.filter(([program]) => program.endsWith("icacls.exe")).map(([, args]) => args))
			.toEqual([
				[key, "/reset", "/q"],
			]);
		expect(calls.filter(([program]) => program.endsWith("powershell.exe"))).toHaveLength(1);
	});

	test("resets each part the build gave access of its own, then checks again", async () => {
		calls = [];
		let x = `${key}\\x`;
		await icaclsAccess(
			fake(me, 0, args => args[0] === x ? resetDone(0) : "", [`${x}\r\n`, ""]),
			"C:\\Windows",
		)
			.reclaim(key);
		expect(calls.filter(([program]) => program.endsWith("icacls.exe")).map(([, args]) => args))
			.toEqual([
				[key, "/reset", "/q"],
				[x, "/reset", "/c", "/q"],
			]);
	});

	test("refuses to call a folder taken back when a part kept access of its own", async () => {
		let x = `${key}\\x`;
		expect(
			icaclsAccess(fake(me, 0, args => args[0] === x ? resetDone(2) : "", [x]), "C:\\Windows")
				.reclaim(key),
		).rejects.toThrow(`Couldn't take ${x} back`);
		expect(
			icaclsAccess(
				fake(me, 0, args => args[0] === x ? resetDone(0) : "", [x, x]),
				"C:\\Windows",
			).reclaim(key),
		).rejects.toThrow("still has access of its own");
	});

	test("says so when icacls can't set the access", async () => {
		expect(icaclsAccess(fake(me, 5), "C:\\Windows").secure("C:\\ProgramData\\chopin-0123abcd"))
			.rejects.toThrow("Access is denied.");
	});
});
