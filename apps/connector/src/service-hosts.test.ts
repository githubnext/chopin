import { parse } from "@babel/parser";
import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { spells } from "../../../scripts/spells";
import { userHome } from "./home";
import { definitionPath, systemHost } from "./service";
import { hasDynamicImport, unhosted } from "./testing/unhosted";
import { children, type Node } from "./testing/unwatched";
import { stateDirectory } from "./workspace";

const ROOT = join(import.meta.dir, "..", "..", "..");

/** The connector's tests and the helpers they share, and the end-to-end suite, as `unhosted` reads them. */
async function testFiles() {
	let files: string[] = [];
	for (
		let [folder, pattern] of [
			["apps/connector", "**/*.test.ts"],
			["apps/connector/src/testing", "**/*.ts"],
			["e2e", "**/*.ts"],
		] as const
	) {
		for await (let file of new Bun.Glob(pattern).scan({ cwd: join(ROOT, folder) })) {
			if (!file.split(/[\\/]/).includes("node_modules")) files.push(join(ROOT, folder, file));
		}
	}
	return [...new Set(files)].sort();
}

/** What the scan finds that is right as it is, each with why. One that no longer matches fails. */
const EXEMPT: Array<{ file: string; finding: string; why: string }> = [
	{
		file: "apps/connector/src/testing/chopin-on-host.ts",
		finding: "runCli without a host:",
		why: "chopin itself as tests start it, in a process of its own, whose arguments are only known "
			+ "as it runs: it sets CHOPIN_TEST_NO_REAL_SERVICE first, so its service manager refuses "
			+ "whatever environment it was started with.",
	},
	{
		file: "apps/connector/src/service-hosts.test.ts",
		finding: "systemHost, the real service manager:",
		why:
			"reads where the real host would write its unit or plist (definitionPath), and runs nothing; "
			+ "under bun test anything it ran would be refused.",
	},
];

test(
	"every test that runs chopin in this process gives it a stand-in for this machine's service manager, and none reaches the real one",
	async () => {
		let files = await testFiles();
		expect(files).toContain(join(import.meta.dir, "main.test.ts"));
		expect(files).toContain(join(import.meta.dir, "testing", "chopin-on-host.ts"));
		let found: string[] = [];
		for (let file of files) {
			found.push(...unhosted(await Bun.file(file).text(), file));
		}
		let exempt = (line: string, { file, finding }: (typeof EXEMPT)[number]) =>
			line.startsWith(`${finding} ${join(ROOT, file)}:`);
		expect(found.filter(line => !EXEMPT.some(each => exempt(line, each)))).toEqual([]);
		expect(EXEMPT.filter(each => !found.some(line => exempt(line, each)))).toEqual([]);
	},
	60_000,
);

test(
	"each test process keeps a user's services and chopin's state in folders of its own, and reaches no user service manager",
	() => {
		let state = process.env.XDG_STATE_HOME!;
		let root = dirname(state);
		expect(basename(root)).toStartWith("chopin-test-");
		expect(relative(tmpdir(), root)).not.toStartWith("..");
		expect(existsSync(state)).toBe(true);
		expect(relative(root, stateDirectory())).toBe(join("state", "chopin", "connector"));
		expect(process.env.CHOPIN_TEST_NO_REAL_SERVICE).toBe("1");
		if (process.platform === "win32") return;
		expect(process.env.DBUS_SESSION_BUS_ADDRESS).toBeUndefined();
		expect(process.env.XDG_RUNTIME_DIR).toBe(join(root, "runtime"));
		// Where installing the service on this machine would write its unit or plist.
		expect(relative(root, definitionPath(systemHost()))).not.toStartWith("..");
	},
	60_000,
);

// The test preload sets HOME on macOS after Bun read it for homedir(); a person may set it too.
test.skipIf(process.platform === "win32")(
	"every per-user place chopin derives is under the HOME this process has now",
	async () => {
		let names = ["HOME", "XDG_STATE_HOME", "XDG_CONFIG_HOME", "CHOPIN_HOME"] as const;
		let saved = Object.fromEntries(names.map(name => [name, process.env[name]]));
		let fresh = await realpath(await mkdtemp(join(tmpdir(), "chopin-home-")));
		process.env.HOME = fresh;
		for (let name of names.slice(1)) delete process.env[name];
		try {
			expect(userHome()).toBe(fresh);
			expect(stateDirectory()).toBe(join(fresh, ".local", "state", "chopin", "connector"));
			if (process.platform === "linux") {
				expect(definitionPath(systemHost())).toBe(
					join(fresh, ".config", "systemd", "user", "chopin.service"),
				);
			}
		} finally {
			for (let name of names) {
				if (saved[name] === undefined) delete process.env[name];
				else process.env[name] = saved[name];
			}
			await rm(fresh, { recursive: true, force: true });
		}
	},
);

/** Every TypeScript module of the apps and packages, with their tests, scripts and the e2e suite. */
async function modules() {
	let files: string[] = [];
	for await (
		let file of new Bun.Glob("{apps,packages,scripts,e2e}/**/*.{ts,tsx,mts,cts}").scan({
			cwd: ROOT,
		})
	) {
		let parts = file.split(/[\\/]/);
		if (!parts.includes("node_modules") && !parts.includes("dist")) files.push(join(ROOT, file));
	}
	return files.sort();
}

/**
 * Where `source`, of `file`, names `homedir`, by any name, key or string; never a comment. A file
 * that never spells it (`spells`) names it nowhere, and isn't parsed.
 */
function homedirs(source: string, file: string) {
	if (!spells(source, "homedir")) return [];
	let program = parse(source, {
		sourceType: "module",
		plugins: file.endsWith("x") ? ["typescript", "jsx"] : ["typescript"],
	}).program as unknown as Node;
	let found: string[] = [];
	let visit = (node: Node) => {
		let named = node.type === "Identifier"
			? node.name
			: node.type === "StringLiteral"
			? node.value
			: "";
		if (named === "homedir") found.push(`${file}:${node.loc?.start.line}`);
		for (let [, child] of children(node)) visit(child);
	};
	visit(program);
	return found;
}

/** `source`'s code without its comments: each statement as written. */
function code(source: string) {
	let program = parse(source, { sourceType: "module", plugins: ["typescript"] }).program;
	return program.body.map(statement => source.slice(statement.start!, statement.end!));
}

test(
	"every per-user place is found from one home: only the two twin home.ts read homedir(), and they are the same but their comments",
	async () => {
		let twins = ["apps/connector/src/home.ts", "apps/server/src/home.ts"].map(file =>
			join(ROOT, file)
		);
		let files = await modules();
		expect(files).toEqual(
			expect.arrayContaining([...twins, join(ROOT, "apps/server/src/main.ts")]),
		);
		let found: string[] = [];
		for (let file of files) {
			// The twins, and this file, which names it only to look for it.
			if (twins.includes(file) || file === import.meta.path) continue;
			found.push(...homedirs(await Bun.file(file).text(), file));
		}
		expect(found).toEqual([]);
		let [connector, server] = await Promise.all(
			twins.map(async file => code(await Bun.file(file).text())),
		);
		expect(connector).toEqual(server);
		expect(connector.join("\n")).toContain("homedir()");
	},
	60_000,
);

test(
	"the homedir scan finds it by any name, key or string, its letters escaped too, but in a comment",
	() => {
		let source = [
			'import { homedir } from "node:os";',
			'let named = os["homedir"]();',
			"// homedir() is read in home.ts alone.",
		].join("\n");
		// The import names it twice: what it takes, and the name it takes it as.
		expect(homedirs(source, "probe.ts")).toEqual(["probe.ts:1", "probe.ts:1", "probe.ts:2"]);
		// Its letters escaped, in a file that never writes it out.
		let escaped = [
			String.raw`let found = os["h\u006fmedir"]();`,
			String.raw`let { h\u{6F}medir: at } = os;`,
		];
		expect(homedirs(escaped.join("\n"), "escaped.ts")).toEqual(["escaped.ts:1", "escaped.ts:2"]);
	},
	60_000,
);

/** Where `source` would be: beside main.ts and service.ts. */
const FILE = join(import.meta.dir, "fixture.test.ts");

test(
	"runCli, connect and a command's run are followed by any name, and each call needs a host",
	() => {
		let cases: Array<[string, string[]]> = [
			[
				'import { runCli } from "./main"; await runCli(["service", "install"], { executable: "x" });',
				["runCli without a host:"],
			],
			['import { runCli as cli } from "./main"; await cli(["service", "install"]);', [
				"cli without a host:",
			]],
			['import { runCli } from "./main"; await runCli(["status"], { host: undefined });', [
				"runCli without a host:",
			]],
			['import { runCli } from "./main"; await runCli(["status"], injected);', [
				"runCli without a host:",
			]],
			['import * as main from "./main"; await main.runCli(["service", "install"], {});', [
				"runCli without a host:",
			]],
			['import * as main from "./main.ts"; await main["connect"]([root], {});', [
				"connect without a host:",
			]],
			['import * as main from "./main"; let { runCli: run } = main; await run(["update"], {});', [
				"run without a host:",
			]],
			['let { runCli: run } = await import("./main"); await run(["status"], {});', [
				"run without a host:",
			]],
			['let main = require("./main"); main.connect([root, "--install-service"], {});', [
				"connect without a host:",
			]],
			['let { ...main } = await import("./main"); await main.runCli(["status"]);', [
				"runCli without a host:",
			]],
			[
				'import { runCli } from "./main"; let a = runCli; let b = a; await b(["service", "uninstall"], { support });',
				["b without a host:"],
			],
			['import { runCli, COMMANDS } from "./main"; let a = runCli; a = COMMANDS;', [
				"a given both cli and commands:",
			]],
			['let { [name]: run } = await import("./main"); await run(["status"], { host });', [
				"main.ts read by a key only known as it runs:",
			]],
			['import { runCli } from "./main"; let b; b = runCli; await (b as any)(["service"], {});', [
				"b without a host:",
			]],
			[
				'import { runCli } from "./main"; [runCli].map(run => run(["service", "uninstall"]));',
				["runCli handed on as a value:"],
			],
			[
				'import { runCli } from "./main"; await runCli.call(null, ["service", "uninstall"], { host });',
				["runCli handed on as a value:"],
			],
			['import { connect } from "./main"; export { connect };', ["connect handed on as a value:"]],
			['import { COMMANDS } from "./main"; await COMMANDS.service.run(["install"], {});', [
				"a command's run without a host:",
			]],
			[
				'import { COMMANDS as all } from "./main"; for (let [, command] of Object.entries(all)) await command.run(["install"]);',
				["a command's run without a host:"],
			],
			[
				'import { COMMANDS } from "./main"; let run = COMMANDS.service.run; await run(["install"]);',
				[
					"a command's run handed on as a value:",
				],
			],
			['import { COMMANDS } from "./main"; await COMMANDS.service[how](["install"], {});', [
				"a call by a key only known as it runs, without a host:",
			]],
			['import("./main").then(main => main.runCli(["service", "install"], { host }));', [
				"main module loaded other than into a name:",
			]],
			['let main = await import(path); await main.runCli(["status"], { host });', [
				"main.ts or service.ts loaded by a name only known as it runs:",
			]],
			['let cli = await import /* later */ (path); await cli.runCli(["status"], { host });', [
				"main.ts or service.ts loaded by a name only known as it runs:",
			]],
			// A module's name with a letter escaped is still its name.
			[String.raw`import { runCli } from "./m\u0061in"; await runCli(["status"]);`, [
				"runCli without a host:",
			]],
			[String.raw`let { systemHost: real } = require("./s\x65rvice"); real();`, [
				"real, the real service manager:",
			]],
			['export { runCli } from "./main";', ["main.ts or service.ts re-exported:"]],
			['import main = require("./main"); await main.runCli(["status"], {});', [
				"runCli without a host:",
			]],
			// Kept in a property, which names never follow.
			['import { runCli } from "./main"; obj.r = runCli; await obj.r(["service", "install"]);', [
				"runCli handed on as a value:",
			]],
			['obj.m = await import("./main"); await obj.m.runCli(["service", "install"], {});', [
				"main module loaded other than into a name:",
			]],
			// A host that is nothing, or one a later key or spread may take back.
			['import { runCli } from "./main"; await runCli(["status"], { host: null as any });', [
				"runCli without a host:",
			]],
			['import { runCli } from "./main"; await runCli(["status"], { host, host: undefined });', [
				"runCli without a host:",
			]],
			[
				'import { runCli } from "./main"; await runCli(["status"], { host, ...{ host: undefined } });',
				[
					"runCli without a host:",
				],
			],
			['import { runCli } from "./main"; await runCli(["status"], { host, [key]: undefined });', [
				"runCli without a host:",
			]],
			[
				'import { runCli } from "./main"; await runCli(["status"], { host, get host() { return h; } });',
				[
					"runCli without a host:",
				],
			],
		];
		for (let [source, expected] of cases) {
			expect([source, unhosted(source, FILE)]).toEqual([
				source,
				expected.map(what => `${what} ${FILE}:1`),
			]);
		}
	},
	60_000,
);

test("this machine's own service manager is refused by any name", () => {
	let cases: Array<[string, string[]]> = [
		['import { systemHost } from "./service"; await installService(systemHost(), program);', [
			"systemHost, the real service manager:",
		]],
		['import * as service from "./service"; await installService(service.systemHost(), program);', [
			"systemHost, the real service manager:",
		]],
		['import { runProcess as run } from "./service"; let host = { ...fake, run };', [
			"run, the real service manager:",
		]],
		['let { systemHost: real } = await import("./service.ts"); let host = real();', [
			"real, the real service manager:",
		]],
		['let service = await import("./service"); service[name]();', [
			"service.ts read by a key only known as it runs:",
		]],
		['import * as service from "./service"; use(service);', [
			"service, service.ts's namespace, handed on:",
		]],
	];
	for (let [source, expected] of cases) {
		expect([source, unhosted(source, FILE)]).toEqual([
			source,
			expected.map(what => `${what} ${FILE}:1`),
		]);
	}
}, 60_000);

test("a call with a host, a stand-in host, and what only shares a name pass", () => {
	let fine = [
		'import { runCli } from "./main"; await runCli(["service", "install"], { host, executable: "x" });',
		'import { runCli } from "./main"; await runCli(["status"], { ...base, "host": recordingHost(home).host });',
		'import { runCli } from "./main"; await runCli(["status"], { host: undefined, host, support });',
		'import { connect, type Injected } from "./main"; let run = (...flags: string[]) => connect([root, "--install-service", ...flags], { host });',
		'import { COMMANDS } from "./main"; for (let [name, command] of Object.entries(COMMANDS)) expect(command.state, name).toBeString();',
		'import { installService, type ServiceHost } from "./service"; let host: ServiceHost = fake; await installService(host, program);',
		'import type { ServiceHost } from "./service"; let host: ServiceHost = fake;',
		// Another module's runCli, and a test's own connect, aren't chopin's.
		'import { runCli } from "./other"; await runCli(["service", "install"]);',
		'async function connect(args: string[]) {} await connect(["--install-service"]);',
	];
	for (let source of fine) expect([source, unhosted(source, FILE)]).toEqual([source, []]);
}, 60_000);

test("dynamic import prefilter matches valid forms and rejects non-dynamic forms", () => {
	let unknownByName = "main.ts or service.ts loaded by a name only known as it runs:";
	let loadedUnbound = "unknown module loaded other than into a name:";
	let matches: Array<[string, string, number]> = [
		["let cli = await import(path);", unknownByName, 1],
		["let cli = await import /* later */ (path);", unknownByName, 1],
		["let cli = await import/**/(path);", unknownByName, 1],
		["let cli = await import/*/*/(path);", unknownByName, 1],
		["let cli = await import // later\n(path);", unknownByName, 1],
		["let cli = await import // later\r\n(path);", unknownByName, 1],
		["let cli = await import // later\u2028(path);", unknownByName, 1],
		["let cli = await import // later\u2029(path);", unknownByName, 1],
		["let cli = await import /* a */ // b\n /* c */ (path);", unknownByName, 1],
		["let cli = await import\u00a0\ufeff\u3000(path);", unknownByName, 1],
		['const s = "import /*"; let cli = await import(path);', unknownByName, 1],
		['const s = "import /*"; let cli = await import(path); const t = "*/";', unknownByName, 1],
		["if (ok)import(path);", loadedUnbound, 1],
		["function f() { return/**/import(path); }", loadedUnbound, 1],
	];
	for (let [source, what, line] of matches) {
		expect([source, hasDynamicImport(source)]).toEqual([source, true]);
		expect([source, unhosted(source, FILE)]).toEqual([source, [`${what} ${FILE}:${line}`]]);
	}

	let nonMatches = [
		"imported(path);",
		"myimport(path);",
		"_import(path);",
		"$import(path);",
		'import x from "./other";',
		"import.meta.url;",
		"import/*/(path);",
		"import // (path)",
		"import /* a */ x /* b */ (path);",
		"import /* unclosed (",
	];
	for (let source of nonMatches) {
		expect([source, hasDynamicImport(source)]).toEqual([source, false]);
	}

	let validNonDynamic = [
		"imported(path);",
		"myimport(path);",
		"_import(path);",
		"$import(path);",
		'import x from "./other";',
		"import.meta.url;",
	];
	for (let source of validNonDynamic) {
		expect([source, unhosted(source, FILE)]).toEqual([source, []]);
	}
}, 60_000);

test(
	"dynamic import prefilter stays linear on adversarial comment inputs and never drops a later import(",
	() => {
		// Warm up before timing.
		hasDynamicImport("import(x)");

		// On the old backtracking regex, these exhaust the engine's backtrack limit (>500 ms) and even
		// return false when a real dynamic import follows on line 2.
		let bypassCases = [
			`const s = "import/*${"*//*".repeat(30)}*/!";\nconst m = await import(path);`,
			`const s = "import//${"//".repeat(25)}";\nconst m = await import(path);`,
		];
		for (let source of bypassCases) {
			let start = performance.now();
			let detected = hasDynamicImport(source);
			let elapsedMs = performance.now() - start;
			expect(detected).toBe(true);
			expect(elapsedMs).toBeLessThan(250);
			expect(unhosted(source, FILE)).toEqual([
				`main.ts or service.ts loaded by a name only known as it runs: ${FILE}:2`,
			]);
		}

		// Trailing `fn();` keeps a `(` after the payload so the scanner processes the entire string.
		let nonMatchingPayloads = [
			`const s = "import/*${"*//*".repeat(26)}*/!"; fn();`,
			`const s = "import//${"//".repeat(23)}";\nfn();`,
			`const s = "import/*${"*//*".repeat(50_000)}*/!"; fn();`,
			`const s = "import//${"//".repeat(50_000)}";\nfn();`,
			`const s = "${"import /*".repeat(50_000)}"; fn();`,
			`const s = "${"import //".repeat(50_000)}";\nfn();`,
			`const s = "${"import /* ".repeat(10_000)}*/${" ".repeat(50_000)}x"; fn();`,
			`const s = "import${"/**/".repeat(50_000)}!"; fn();`,
		];
		for (let source of nonMatchingPayloads) {
			let start = performance.now();
			let findings = unhosted(source, FILE);
			let elapsedMs = performance.now() - start;
			expect(findings).toEqual([]);
			expect(hasDynamicImport(source)).toBe(false);
			expect(elapsedMs).toBeLessThan(250);
		}

		let matchingLarge = `let cli = await import${"/**/".repeat(50_000)}(path);`;
		let start = performance.now();
		expect(hasDynamicImport(matchingLarge)).toBe(true);
		expect(performance.now() - start).toBeLessThan(250);
	},
	60_000,
);
