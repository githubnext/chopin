import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { definitionPath, type ServiceHost } from "./service";
import { unhosted } from "./testing/unhosted";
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
];

test("every test that runs chopin in this process gives it a stand-in for this machine's service manager, and none reaches the real one", async () => {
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
});

test("each test process keeps a user's services and chopin's state in folders of its own, and reaches no user service manager", () => {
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
	let here: ServiceHost = {
		platform: process.platform,
		home: homedir(),
		user: userInfo().username,
		uid: 501,
		env: process.env,
		run: async () => ({ code: -1, stdout: "", stderr: "never run" }),
	};
	expect(relative(root, definitionPath(here))).not.toStartWith("..");
});

/** Where `source` would be: beside main.ts and service.ts. */
const FILE = join(import.meta.dir, "fixture.test.ts");

test("runCli, connect and a command's run are followed by any name, and each call needs a host", () => {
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
		['import { COMMANDS } from "./main"; let run = COMMANDS.service.run; await run(["install"]);', [
			"a command's run handed on as a value:",
		]],
		['import { COMMANDS } from "./main"; await COMMANDS.service[how](["install"], {});', [
			"a call by a key only known as it runs, without a host:",
		]],
		['import("./main").then(main => main.runCli(["service", "install"], { host }));', [
			"main module loaded other than into a name:",
		]],
		['let main = await import(path); await main.runCli(["status"], { host });', [
			"main.ts or service.ts loaded by a name only known as it runs:",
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
});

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
});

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
});
