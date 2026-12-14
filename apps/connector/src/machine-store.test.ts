import { afterEach, describe, expect, jest, test } from "bun:test";
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AGENTS } from "@chopin/protocol/agents";
import { MACHINE_STORE_ADAPTER } from "@chopin/protocol/machine-store";
import {
	POOL_STORE_ANSWER,
	REPOSITORY_STORE_ANSWER,
} from "@chopin/protocol/machine-store.test-fixtures";
import {
	machineStoreLogin,
	type RepositoryStoreCredential,
	repositoryStoreLogin,
	UNUSABLE_STORE_LOGIN,
} from "./machine";
import {
	AgentStore,
	forgetAgentStore,
	GuestStoreUnavailable,
	LaunchStore,
	launchStore,
	launchStores,
	machineStores,
	npmCommand,
	npmInstall,
	provideMachineStore,
	storageSettings,
	STORE_ADAPTER_RANGE,
	STORE_ADAPTER_SPEC,
	STORE_ADAPTER_VERSION,
	storeAdapter,
	storeFolder,
	storeReport,
	UNUSABLE_STORE_URL,
} from "./machine-store";
import { ConnectorError } from "./mcp";
import { plannerEnvironment } from "./planner";
import { pass } from "./testing/clock";
import { ended } from "./testing/ended";

import type { AdapterInstaller, MachineStoreOutcome } from "./machine-store";
import type { RepositoryStoreLogin } from "@chopin/protocol/machine-store";

/** A launch's login to its repository's database, as Chopin gives one. */
const LOGIN = {
	url:
		"postgresql://r_0b5e6f0e7a7b4c1d9e1f2a3b4c5d6e7f_0123456789abcdef@db.example.com:5432/r_0b5e6f0e7a7b4c1d9e1f2a3b4c5d6e7f?sslmode=verify-full",
	password: "fake-password-for-tests-only-0123456789",
	login: "r_0b5e6f0e7a7b4c1d9e1f2a3b4c5d6e7f_0123456789abcdef",
	expiresAt: Date.now() + 3_600_000,
};

/** The database server Chopin names for this machine's launches, which keeps no login of its own. */
const SERVER = { url: POOL_STORE_ANSWER.url };

let folders: string[] = [];
function folder() {
	let path = mkdtempSync(join(tmpdir(), "chopin-machine-store-"));
	folders.push(path);
	return path;
}
afterEach(() => {
	for (let path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});

function mode(path: string) {
	return statSync(path).mode & 0o777;
}

function installing(version: string): AdapterInstaller {
	return async root => {
		let adapter = join(root, "node_modules", ...MACHINE_STORE_ADAPTER.split("/"));
		mkdirSync(adapter, { recursive: true });
		writeFileSync(
			join(adapter, "package.json"),
			JSON.stringify({ name: MACHINE_STORE_ADAPTER, version }),
		);
		writeFileSync(join(adapter, "postgres.js"), `export default {}; // ${version}\n`);
	};
}

const fakeInstall: AdapterInstaller = async root => {
	await installing("0.12.10")(root);
	mkdirSync(join(root, "node_modules", "pg"), { recursive: true });
	writeFileSync(join(root, "node_modules", "pg", "package.json"), "{}");
};

function answering(server: typeof SERVER | undefined) {
	return async () => server;
}

/** The machine's store, on the database server `url` names. */
async function machineStore(url = SERVER.url) {
	return new AgentStore(url, await storeAdapter(folder(), fakeInstall), {
		url: "https://chopin.example",
		machine: "chopin_m_token",
	});
}

/** A launch's store, its login `login` (its URL `url`), which Chopin gives it. */
async function launchOf(url = LOGIN.url) {
	let login = new URL(url).username;
	let store = await launchStore(await machineStore(url), { run: "a-run" }, folder(), {
		ask: async () => ({ ...LOGIN, url, login }),
		end: async () => {},
	});
	if (!(store instanceof LaunchStore)) throw new Error("No launch store");
	stores.push(store);
	return store;
}
let stores: LaunchStore[] = [];
afterEach(async () => {
	for (let store of stores.splice(0)) await store.stop();
});

/** A PATH lookup that finds `found`'s commands alone. */
const which = (found: Record<string, string>) => (command: string) => found[command] ?? null;

/** A file check that finds `paths` alone. */
const exists = (paths: string[]) => (path: string) => paths.includes(path);

describe("the database for agent sessions on the connector", () => {
	test("refuses settings whose URL holds a password, in words that never repeat it", () => {
		for (
			let url of [
				"postgresql://m_x:leaked-secret@db.example.com/m_x",
				"postgresql://m_x@db.example.com/m_x?password=leaked-secret",
				"https://db.example.com/m_x",
			]
		) {
			let error = (() => {
				try {
					storageSettings(url, "/tmp/password");
				} catch (error) {
					return error as Error;
				}
			})();
			expect(error?.message).toBe(UNUSABLE_STORE_URL);
			expect(error?.message).not.toContain("leaked");
		}
	});

	test("runs npm on Windows as Node on npm's own entry point, never its .cmd shim, so the adapter's range reaches npm as given", () => {
		let nodejs = "C:\\Program Files\\nodejs";
		let cli = `${nodejs}\\node_modules\\npm\\bin\\npm-cli.js`;
		// Node's own install keeps node.exe beside npm.cmd.
		let command = npmCommand(
			"win32",
			which({ npm: `${nodejs}\\npm.cmd` }),
			exists([cli, `${nodejs}\\node.exe`]),
		);
		expect(command).toEqual([`${nodejs}\\node.exe`, cli]);
		expect([...command, "install", STORE_ADAPTER_SPEC].some(part => /\.(cmd|bat)$/i.test(part)))
			.toBe(false);
		// npm installed in a global prefix of its own keeps the same layout, with Node elsewhere on PATH.
		let prefix = "C:\\Users\\someone\\AppData\\Roaming\\npm";
		expect(
			npmCommand(
				"win32",
				which({ npm: `${prefix}\\npm.CMD`, node: "C:\\node\\node.exe" }),
				exists([`${prefix}\\node_modules\\npm\\bin\\npm-cli.js`]),
			),
		)
			.toEqual(["C:\\node\\node.exe", `${prefix}\\node_modules\\npm\\bin\\npm-cli.js`]);
		// What can't run npm without the shim says so.
		expect(() => npmCommand("win32", which({ npm: `${nodejs}\\npm.cmd` }), exists([]))).toThrow(
			`with no ${cli} beside it`,
		);
		expect(() => npmCommand("win32", which({ npm: `${nodejs}\\npm.cmd` }), exists([cli]))).toThrow(
			"node isn't on this machine's PATH",
		);
		expect(() => npmCommand("win32", which({}), exists([]))).toThrow(
			"npm isn't on this machine's PATH",
		);
		// Node on PATH that is itself a shim, as a version manager's can be, would bring cmd.exe back.
		expect(() =>
			npmCommand(
				"win32",
				which({ npm: `${nodejs}\\npm.cmd`, node: "C:\\manager\\node.cmd" }),
				exists([cli]),
			)
		).toThrow("node on this machine's PATH is a shim too (C:\\manager\\node.cmd)");
		// Anywhere npm is a program of its own, it runs as it is.
		expect(npmCommand("linux", which({ npm: "/usr/bin/npm" }), exists([]))).toEqual([
			"/usr/bin/npm",
		]);
		expect(npmCommand("win32", which({ npm: "C:\\tools\\npm.exe" }), exists([]))).toEqual([
			"C:\\tools\\npm.exe",
		]);
	});

	// A real install from the registry, on a Windows machine with Node's npm: the shim refused it.
	test.skipIf(process.platform !== "win32" || process.env.CHOPIN_TEST_WINDOWS_NPM !== "1")(
		"installs the storage adapter with npm on Windows",
		async () => {
			// The machine's npm is the .cmd shim that refused the spec, so this exercises the shim's path.
			expect(Bun.which("npm") ?? "").toMatch(/\.(cmd|bat)$/i);
			let root = folder();
			writeFileSync(join(root, "package.json"), '{"private": true}\n');
			await npmInstall(root);
			let manifest = join(
				root,
				"node_modules",
				...MACHINE_STORE_ADAPTER.split("/"),
				"package.json",
			);
			expect(
				Bun.semver.satisfies(
					JSON.parse(readFileSync(manifest, "utf8")).version,
					STORE_ADAPTER_RANGE,
				),
			).toBe(true);
		},
		240_000,
	);

	test("a store this machine couldn't set up is asked for again as launches start, at most once a minute and never waited on, and taken once set up", async () => {
		let clock = 0;
		let failed: MachineStoreOutcome = {
			state: "failed",
			reason: "its storage adapter couldn't be set up: npm install failed: network",
			told: "its storage adapter couldn't be set up",
		};
		let ready: MachineStoreOutcome = { state: "ready", store: await machineStore() };
		let answers = [failed, ready];
		let asks = 0;
		/** Each ask's answer comes only once the test lets it. */
		let release: (() => void) | undefined;
		let readied: string[] = [];
		let stores = machineStores(failed, async () => {
			let answer = answers[asks++]!;
			await new Promise<void>(done => release = done);
			return answer;
		}, { now: () => clock, retryMs: 60_000, ready: store => readied.push(store.host) });
		// Within the minute: the same answer, and no ask.
		expect(launchStores({ machineStore: stores })).toEqual({ storeProblem: failed.reason });
		expect(stores.told()).toBe("its storage adapter couldn't be set up");
		expect(asks).toBe(0);
		// A minute on, a launch has it asked again but takes the failure at once; a second launch
		// meanwhile shares that one ask.
		clock = 60_000;
		expect(launchStores({ machineStore: stores })).toEqual({ storeProblem: failed.reason });
		expect(launchStores({ machineStore: stores })).toEqual({ storeProblem: failed.reason });
		expect(asks).toBe(1);
		release!();
		await stores.settled();
		// Another minute on, it is asked once more and set up: the launch after takes it.
		clock = 120_000;
		expect(launchStores({ machineStore: stores }).storeProblem).toBe(failed.reason);
		release!();
		await stores.settled();
		let found = launchStores({ machineStore: stores });
		expect(found.storeProblem).toBeUndefined();
		expect(found.agentStore?.host).toBe(readied[0]!);
		expect(stores.told()).toBeUndefined();
		// Set up, it is never asked for again.
		clock = 500_000;
		launchStores({ machineStore: stores });
		expect(asks).toBe(2);
		// A Chopin that keeps no store: launches keep their sessions in their own folders.
		expect(
			launchStores({
				machineStore: machineStores({ state: "off" }, async () => ({ state: "off" })),
			}),
		)
			.toEqual({});
		expect(launchStores({})).toEqual({});
	});

	test("the adapter an install asks npm for is one exact release in range, with no character cmd.exe or a shell reads", () => {
		expect(STORE_ADAPTER_SPEC).toBe(`${MACHINE_STORE_ADAPTER}@${STORE_ADAPTER_VERSION}`);
		expect(STORE_ADAPTER_VERSION).toMatch(/^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/);
		expect(Bun.semver.satisfies(STORE_ADAPTER_VERSION, STORE_ADAPTER_RANGE)).toBe(true);
		expect(Bun.semver.satisfies("0.12.0", STORE_ADAPTER_RANGE)).toBe(true);
		expect(Bun.semver.satisfies("0.12.1", STORE_ADAPTER_RANGE)).toBe(true);
		expect(Bun.semver.satisfies("0.12.3", STORE_ADAPTER_RANGE)).toBe(true);
		expect(Bun.semver.satisfies("0.12.0-alpha.1", STORE_ADAPTER_RANGE)).toBe(false);
		expect(Bun.semver.satisfies("0.11.1", STORE_ADAPTER_RANGE)).toBe(false);
		expect(Bun.semver.satisfies("0.11.0", STORE_ADAPTER_RANGE)).toBe(false);
		expect(Bun.semver.satisfies("0.10.31", STORE_ADAPTER_RANGE)).toBe(false);
		expect(Bun.semver.satisfies("0.13.0", STORE_ADAPTER_RANGE)).toBe(false);
		expect(STORE_ADAPTER_SPEC).not.toMatch(/[\^~<>=|&%!"'()*\s]/);
	});

	test("the adapter is the release of the Atomic a machine's agents run and Chopin's own database was made by, so an upgrade moves them together", () => {
		// The Atomic the built-in Atomic agent's image installs, on Linux and on Windows.
		let atomic = AGENTS.find(agent => agent.id === "atomic")!;
		let named = [...atomic.image, ...atomic.imageInstall ?? [], ...atomic.imageInstallWindows ?? []]
			.flatMap(text =>
				[...text.matchAll(/(?:\batomic@|--ref )([^\s'"]+)/g)].map(match => match[1])
			);
		expect(named.length).toBeGreaterThan(2);
		expect(new Set(named)).toEqual(new Set([STORE_ADAPTER_VERSION]));
		// Chopin's own Atomic and its storage adapter, which made the schema of the database it offers.
		let harness = JSON.parse(readFileSync(join(import.meta.dir, "../../../package.json"), "utf8"))
			.workspaces.catalogs.harness;
		expect(harness["@bastani/atomic"]).toBe(STORE_ADAPTER_VERSION);
		expect(harness[MACHINE_STORE_ADAPTER]).toBe(STORE_ADAPTER_VERSION);
	});

	test("installs the storage adapter once and reuses it", async () => {
		let directory = folder();
		let installs = 0;
		let install: AdapterInstaller = async root => {
			installs++;
			await fakeInstall(root);
		};
		let root = await storeAdapter(directory, install);
		expect(await storeAdapter(directory, install)).toBe(root);
		expect(installs).toBe(1);
		await expect(storeAdapter(folder(), async () => {})).rejects.toThrow("left no");
	});

	test("serves only an adapter release in range, replacing an older one and keeping it through a failed install", async () => {
		let directory = folder();
		let root = join(storeFolder(directory), "npm");
		let manifest = join(root, "node_modules", ...MACHINE_STORE_ADAPTER.split("/"), "package.json");
		let version = () => JSON.parse(readFileSync(manifest, "utf8")).version;
		// What an earlier connector installed for agents on the prior Atomic minor release.
		await installing("0.11.1")(root);
		writeFileSync(join(root, "stale.txt"), "left by the earlier install");
		// An install that leaves no release in range is refused and leaves the cache as it was.
		await expect(storeAdapter(directory, installing("0.11.1"))).rejects.toThrow(
			`left no ${STORE_ADAPTER_SPEC}`,
		);
		await expect(storeAdapter(directory, installing("0.12.0-alpha.1"))).rejects.toThrow(
			`left no ${STORE_ADAPTER_SPEC}`,
		);
		await expect(storeAdapter(directory, installing("0.13.0"))).rejects.toThrow(
			`left no ${STORE_ADAPTER_SPEC}`,
		);
		await expect(storeAdapter(directory, async () => {
			throw new Error("npm install failed: network");
		})).rejects.toThrow("network");
		expect(version()).toBe("0.11.1");
		expect(await storeAdapter(directory, installing("0.12.10"))).toBe(root);
		expect(version()).toBe("0.12.10");
		expect(existsSync(join(root, "stale.txt"))).toBe(false);
		let installs = 0;
		expect(
			await storeAdapter(directory, async staging => {
				installs++;
				await installing("0.12.10")(staging);
			}),
		).toBe(root);
		expect(installs).toBe(0);
		expect(readdirSync(storeFolder(directory))).toEqual(["npm"]);
		// Another release in ^0.12.0 that differs from the exact install pin is reused without reinstalling.
		let retained = folder();
		let retainedRoot = join(storeFolder(retained), "npm");
		await installing("0.12.1")(retainedRoot);
		let retainedInstalls = 0;
		expect(
			await storeAdapter(retained, async staging => {
				retainedInstalls++;
				await installing("0.12.10")(staging);
			}),
		).toBe(retainedRoot);
		expect(retainedInstalls).toBe(0);
		expect(
			JSON.parse(
				readFileSync(
					join(retainedRoot, "node_modules", ...MACHINE_STORE_ADAPTER.split("/"), "package.json"),
					"utf8",
				),
			).version,
		).toBe("0.12.1");
	});

	test("writes each agent's Atomic settings to read the database, keeping what was there", async () => {
		let store = await launchOf();
		expect(store.host).toBe("db.example.com:5432");
		let atomic = join(folder(), "worktree.agent", "atomic");
		mkdirSync(atomic, { recursive: true });
		writeFileSync(
			join(atomic, "settings.json"),
			JSON.stringify({ theme: "dark", packages: ["npm:x"] }),
		);
		store.write(atomic);
		store.write(atomic);
		let settings = JSON.parse(readFileSync(join(atomic, "settings.json"), "utf8"));
		expect(settings).toEqual({
			theme: "dark",
			packages: ["npm:x", `npm:${MACHINE_STORE_ADAPTER}`],
			storage: {
				adapter: MACHINE_STORE_ADAPTER,
				options: { url: LOGIN.url, maxConnections: 4 },
				secrets: { password: { file: join(atomic, "storage-password") } },
			},
		});
		expect(readFileSync(join(atomic, "storage-password"), "utf8")).toBe(LOGIN.password);
		if (process.platform !== "win32") {
			expect(mode(join(atomic, "storage-password"))).toBe(0o600);
			expect(mode(join(atomic, "settings.json"))).toBe(0o600);
		}
		expect(
			existsSync(
				join(atomic, "npm", "node_modules", ...MACHINE_STORE_ADAPTER.split("/"), "postgres.js"),
			),
		).toBe(true);
		expect(readFileSync(join(atomic, "settings.json"), "utf8")).not.toContain(LOGIN.password);
	});

	test("gives a Planner on Chopin's AI accounts the same settings in its own agent state", async () => {
		let store = await launchOf();
		let worktree = join(folder(), "planner");
		let env = plannerEnvironment(worktree, {}, store);
		let atomic = env.ATOMIC_CODING_AGENT_DIR!;
		expect(atomic).toBe(join(`${worktree}.agent`, "atomic"));
		expect(JSON.parse(readFileSync(join(atomic, "settings.json"), "utf8")).storage.options.url)
			.toBe(LOGIN.url);
		expect(Object.values(env).join("\n")).not.toContain(LOGIN.password);
	});

	test("names a database on this machine's loopback as an agent's sandbox reaches it, with the TLS its URL meant here", async () => {
		let written = async (url: string) => {
			let store = await launchOf(url);
			let env = plannerEnvironment(join(folder(), "planner"), {}, store);
			return JSON.parse(readFileSync(join(env.ATOMIC_CODING_AGENT_DIR!, "settings.json"), "utf8"))
				.storage.options.url;
		};
		// No sslmode: the adapter reached a loopback database without TLS, and still does by its new name.
		expect(await written("postgresql://m_1@127.0.0.1:5432/m_1")).toBe(
			"postgresql://m_1@host.chopin.internal:5432/m_1?sslmode=disable",
		);
		expect(await written("postgresql://m_1@localhost/m_1")).toBe(
			"postgresql://m_1@host.chopin.internal/m_1?sslmode=disable",
		);
		expect(await written("postgresql://m_1@[::1]:8872/m_1?sslmode=require")).toBe(
			"postgresql://m_1@host.chopin.internal:8872/m_1?sslmode=require",
		);
		expect(await written("postgresql://m_1@127.0.0.1:5432/m_1?sslmode=verify-full")).toBe(
			"postgresql://m_1@host.chopin.internal:5432/m_1?sslmode=verify-full",
		);
		expect(await written(LOGIN.url)).toBe(LOGIN.url);
	});

	test.skipIf(process.platform === "win32")(
		"writes a Planner's settings through no link its sandbox left in its agent state, and reads none",
		async () => {
			let store = await launchOf();
			let outside = folder();
			let victim = join(outside, "victim.json");
			writeFileSync(victim, JSON.stringify({ token: "the person's own" }));
			let slot = join(folder(), "doc-1");
			let atomic = join(`${slot}.agent`, "atomic");
			mkdirSync(atomic, { recursive: true });
			// Its guest left the temporary file as a link out, and a settings.json of its own.
			symlinkSync(victim, join(atomic, `settings.json.${process.pid}.tmp`));
			writeFileSync(join(atomic, "settings.json"), JSON.stringify({ planted: "$(touch x)" }));
			plannerEnvironment(slot, {}, store);
			expect(JSON.parse(readFileSync(victim, "utf8"))).toEqual({ token: "the person's own" });
			expect(lstatSync(join(atomic, "storage-password")).isFile()).toBe(true);
			expect(readFileSync(join(atomic, "storage-password"), "utf8")).toBe(LOGIN.password);

			// Or the whole Atomic directory as a link to a folder of the person's, or settings.json as a
			// link to a file of theirs, read for what it holds.
			rmSync(atomic, { recursive: true });
			let theirs = folder();
			symlinkSync(theirs, atomic);
			plannerEnvironment(slot, {}, store);
			expect(readdirSync(theirs)).toEqual([]);
			expect(lstatSync(atomic).isDirectory()).toBe(true);
			rmSync(join(atomic, "settings.json"));
			symlinkSync(victim, join(atomic, "settings.json"));
			plannerEnvironment(slot, {}, store);
			expect(readFileSync(join(atomic, "settings.json"), "utf8")).not.toContain("the person's own");
			expect(JSON.parse(readFileSync(victim, "utf8"))).toEqual({ token: "the person's own" });
		},
	);

	test("takes a Planner's generated database settings away once it has no store, keeping the rest", async () => {
		let store = await launchOf();
		let worktree = join(folder(), "planner");
		let atomic = plannerEnvironment(worktree, {}, store).ATOMIC_CODING_AGENT_DIR!;
		let path = join(atomic, "settings.json");
		writeFileSync(
			path,
			JSON.stringify({
				...JSON.parse(readFileSync(path, "utf8")),
				theme: "dark",
				packages: ["npm:x", `npm:${MACHINE_STORE_ADAPTER}`],
			}),
		);
		expect(plannerEnvironment(worktree, {}).ATOMIC_CODING_AGENT_DIR).toBe(atomic);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ theme: "dark", packages: ["npm:x"] });
		expect(existsSync(join(atomic, "storage-password"))).toBe(false);

		let ownStorage = {
			adapter: MACHINE_STORE_ADAPTER,
			options: { url: LOGIN.url },
			secrets: { password: { file: join(folder(), "elsewhere") } },
		};
		writeFileSync(path, JSON.stringify({ storage: ownStorage }));
		forgetAgentStore(atomic);
		expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ storage: ownStorage });
	});

	test("sets the machine up from Chopin's answer when it pairs or connects: the database server alone, where no login of the machine's is ever kept or given to a launch", async () => {
		let directory = folder();
		let ready = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: answering(SERVER),
		});
		if (ready.state !== "ready") throw new Error(`Not ready: ${JSON.stringify(ready)}`);
		expect(ready.store.host).toBe("db.example.com:5432");
		expect(storeReport(ready)).toEqual({
			failed: false,
			line:
				"Agents here keep their sessions in their repository's database at db.example.com:5432.",
		});
		// The adapter alone is kept here.
		expect(readdirSync(storeFolder(directory))).toEqual(["npm"]);
		let atomic = join(folder(), "launch.agent", "atomic");
		// A launch whose repository's login Chopin doesn't give keeps its sessions in its own folder.
		expect(await launchStore(ready.store, { run: "a" }, atomic, { ask: async () => undefined }))
			.toBeUndefined();
		expect(existsSync(join(atomic, "storage-password"))).toBe(false);
		let off = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: answering(undefined),
		});
		expect(off).toEqual({ state: "off" });
		expect(storeReport(off)).toBeUndefined();
	});

	test("says plainly why it couldn't, and never fails the pairing", async () => {
		let directory = folder();
		let refused = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: async () => {
				throw new ConnectorError(
					"machine-store-unavailable",
					"refused",
					503,
					"a machine could still connect to the database template1",
				);
			},
		});
		expect(refused).toEqual({
			state: "failed",
			reason: "a machine could still connect to the database template1",
			told: "a machine could still connect to the database template1",
		});
		expect(storeReport(refused)?.line).toBe(
			"Chopin couldn't set up the database for agent sessions here: a machine could still "
				+ "connect to the database template1. Pairing still worked, but launches here don't "
				+ "start, rather than keep their sessions where no other machine finds them; each "
				+ "launch asks for it again, once a minute at most.",
		);
		let unreachable = () =>
			provideMachineStore({
				url: "https://chopin.example",
				token: "chopin_m_token",
				directory,
				install: fakeInstall,
				ask: async () => {
					throw new TypeError("fetch failed");
				},
			});
		expect(await unreachable()).toEqual({
			state: "failed",
			reason: "Chopin couldn't be asked (fetch failed)",
			told: "Chopin couldn't be asked (fetch failed)",
		});
		let noAdapter = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory: folder(),
			install: async () => {
				throw new Error("npm install failed: E404");
			},
			ask: answering(SERVER),
		});
		// npm's words stay on the machine: Chopin hears fixed ones.
		expect(noAdapter).toEqual({
			state: "failed",
			reason: "its storage adapter couldn't be set up: npm install failed: E404",
			told: "its storage adapter couldn't be set up",
		});
	});

	test("asks Chopin with the machine token, keeps no password it is given, and refuses an answer with a password in its URL", async () => {
		let answers: Array<{ status: number; body: unknown }> = [];
		let seen: Array<{ path: string; authorization: string | null }> = [];
		let server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			fetch(request) {
				seen.push({
					path: new URL(request.url).pathname,
					authorization: request.headers.get("authorization"),
				});
				let answer = answers.shift()!;
				return Response.json(answer.body, { status: answer.status });
			},
		});
		try {
			let url = `http://127.0.0.1:${server.port}`;
			// Chopin's answer, as its own tests check its route gives it.
			answers.push({ status: 200, body: POOL_STORE_ANSWER });
			expect(await machineStoreLogin(url, "chopin_m_token")).toEqual(SERVER);
			// An older Chopin's login of the machine's own: its password is never kept.
			answers.push({ status: 200, body: { ...SERVER, password: "p" } });
			expect(await machineStoreLogin(url, "chopin_m_token")).toEqual(SERVER);
			expect(seen).toEqual(
				Array(2).fill({
					path: "/api/connector/machine-store",
					authorization: "Bearer chopin_m_token",
				}),
			);
			answers.push({ status: 404, body: { error: "not-found" } });
			expect(await machineStoreLogin(url, "chopin_m_token")).toBeUndefined();
			answers.push({
				status: 200,
				body: { url: "postgresql://m_x:leaked-secret@db.example.com/m_x", password: "p" },
			});
			let error = await machineStoreLogin(url, "chopin_m_token").then(
				() => undefined,
				(error: Error) => error,
			);
			expect(error?.message).toBe(UNUSABLE_STORE_LOGIN);
			expect(error?.message).not.toContain("leaked");
		} finally {
			server.stop(true);
		}
	});
});

/** A repository's database name, as Chopin names one. */
const REPOSITORY_A = `r_${"a".repeat(40)}`;
const REPOSITORY_B = `r_${"b".repeat(40)}`;

/** Chopin keeping repository databases, as a fake: one login per launch credential, asked again. */
function repositoryChopin(options: { lifetimeMs?: number } = {}) {
	let asked: RepositoryStoreCredential[] = [];
	let ended: string[] = [];
	let logins = new Map<string, RepositoryStoreLogin>();
	let failing: Error[] = [];
	let ask = async (_url: string, token: string, credential: RepositoryStoreCredential) => {
		expect(token).toBe("chopin_m_token");
		asked.push(credential);
		let failure = failing.shift();
		if (failure) throw failure;
		let key = "run" in credential ? credential.run : credential.planner.split(":")[0]!;
		let database = key.startsWith("b") ? REPOSITORY_B : REPOSITORY_A;
		let kept = logins.get(key) ?? {
			login: `${database}_${String(logins.size).padStart(16, "0")}`,
			password: `password-of-${key}-0123456789`,
			url: "",
			expiresAt: 0,
		};
		let lifetime = options.lifetimeMs ?? 3_600_000;
		kept = {
			...kept,
			url: `postgresql://${kept.login}@db.example.com:5432/${
				kept.login.slice(0, 42)
			}?sslmode=verify-full`,
			// A machine clock an hour behind Chopin's, which it must not schedule by.
			expiresAt: Date.now() + 3_600_000 + lifetime,
			validMs: lifetime,
		};
		logins.set(key, kept);
		return kept;
	};
	let end = async (_url: string, _token: string, login: string) => {
		ended.push(login);
	};
	return { ask, end, asked, ended, failing };
}

describe("a launch's own login to its repository's database on the connector", () => {
	test("gives each launch on one machine its own repository's login, in its own Atomic directory", async () => {
		let chopin = repositoryChopin();
		let store = await machineStore();
		let first = join(folder(), "run-a.agent", "atomic");
		let second = join(folder(), "run-b.agent", "atomic");
		let a = await launchStore(store, { run: "a-run" }, first, chopin);
		let b = await launchStore(store, { run: "b-run" }, second, chopin);
		expect(a).toBeInstanceOf(LaunchStore);
		expect(b).toBeInstanceOf(LaunchStore);
		a!.write(first);
		b!.write(second);
		let url = (atomic: string) =>
			new URL(JSON.parse(readFileSync(join(atomic, "settings.json"), "utf8")).storage.options.url);
		expect(url(first).pathname).toBe(`/${REPOSITORY_A}`);
		expect(url(second).pathname).toBe(`/${REPOSITORY_B}`);
		expect(url(first).username).not.toBe(url(second).username);
		expect(readFileSync(join(first, "storage-password"), "utf8")).toBe(
			"password-of-a-run-0123456789",
		);
		expect(readFileSync(join(first, "settings.json"), "utf8")).not.toContain("password-of");
		await (a as LaunchStore).stop();
		expect(chopin.ended).toEqual([url(first).username]);
		await (b as LaunchStore).stop();
		await (b as LaunchStore).stop();
		expect(chopin.ended).toEqual([url(first).username, url(second).username]);
	});

	test("asks for a run's login again before each deadline, through a failure, and stops once the run is over", async () => {
		// The clock moves only as the test moves it: a login lasting 300 ms is otherwise outrun by a
		// busy machine's clock between two lines of the test.
		jest.useFakeTimers();
		try {
			let chopin = repositoryChopin({ lifetimeMs: 300 });
			let atomic = join(folder(), "run.agent", "atomic");
			let store = (await launchStore(await machineStore(), { run: "a-run" }, atomic, {
				...chopin,
				retryMs: 20,
			})) as LaunchStore;
			store.write(atomic);
			let password = join(atomic, "storage-password");
			rmSync(password);
			// Out of reach once: asked again soon after, and the login kept meanwhile.
			chopin.failing.push(new TypeError("fetch failed"));
			await pass(900);
			expect(chopin.asked.length).toBeGreaterThanOrEqual(3);
			expect(chopin.asked.every(credential => "run" in credential && credential.run === "a-run"))
				.toBe(true);
			expect(readFileSync(password, "utf8")).toBe("password-of-a-run-0123456789");
			// Chopin says the run is over: no more asks.
			chopin.failing.push(new ConnectorError("run-unknown", "over", 409));
			let before = chopin.asked.length;
			await pass(400);
			let after = chopin.asked.length;
			expect(after).toBe(before + 1);
			await pass(400);
			expect(chopin.asked.length).toBe(after);
			await store.stop();
			expect(chopin.ended).toEqual([store.login]);
		} finally {
			jest.useRealTimers();
		}
	});

	test("asks for a launch's first login again while Chopin or its database server is out of reach, before its Atomic starts", async () => {
		let chopin = repositoryChopin();
		let atomic = join(folder(), "doc.agent", "atomic");
		chopin.failing.push(
			new TypeError("fetch failed"),
			new ConnectorError(
				"machine-store-unavailable",
				"x",
				503,
				"Chopin couldn't reach the database server",
			),
		);
		let store = await launchStore(await machineStore(), { planner: "a-planner" }, atomic, {
			...chopin,
			startRetryMs: 10,
		});
		expect(store).toBeInstanceOf(LaunchStore);
		expect(chopin.asked).toHaveLength(3);
		await (store as LaunchStore).stop();
		// Refused for good: no more asks, and it doesn't start.
		chopin.failing.push(new ConnectorError("credential-invalid", "x", 409));
		await expect(
			launchStore(await machineStore(), { planner: "a-planner" }, atomic, {
				...chopin,
				startRetryMs: 10,
			}),
		).rejects.toBeInstanceOf(GuestStoreUnavailable);
		expect(chopin.asked).toHaveLength(4);
	});

	test("ends a login Chopin made in place of the one a running launch holds", async () => {
		let chopin = repositoryChopin();
		let atomic = join(folder(), "run.agent", "atomic");
		let store =
			(await launchStore(await machineStore(), { run: "a-run" }, atomic, chopin)) as LaunchStore;
		await store.renew({ run: "a-other" });
		expect(chopin.ended).toHaveLength(1);
		expect(chopin.ended[0]).not.toBe(store.login);
		await store.stop();
	});

	test(
		"ends the login an ask on its way brings back once the launch has stopped, without waiting for it",
		async () => {
			let chopin = repositoryChopin();
			let atomic = join(folder(), "run.agent", "atomic");
			let asked = Promise.withResolvers<string>();
			let answer = Promise.withResolvers<void>();
			let ends = ended("database logins weren't ended");
			let store = (await launchStore(await machineStore(), { run: "a-run" }, atomic, {
				...chopin,
				ask: async (url, token, credential, signal) => {
					let made = await chopin.ask(url, token, credential);
					if (!("run" in credential) || credential.run === "a-run") return made;
					// Chopin makes the login at once, and is slow to send it; an abort drops the answer, as
					// fetch does.
					asked.resolve(made.login);
					await Promise.race([
						answer.promise,
						new Promise((_, reject) =>
							signal?.addEventListener("abort", () => reject(signal.reason))
						),
					]);
					return made;
				},
				end: async (_url, _token, login) => ends.add(login),
			})) as LaunchStore;
			try {
				void store.renew({ run: "a-other" });
				let other = await asked.promise;
				let stopping = await Promise.race([
					store.stop().then(() => "stopped"),
					Bun.sleep(2000).then(() => "waiting"),
				]);
				expect(stopping).toBe("stopped");
				expect(ends.values).toEqual([store.login]);
				answer.resolve();
				await ends.of([other]);
			} finally {
				answer.resolve();
			}
		},
		30_000,
	);

	test("a launch gets its own login, else keeps its sessions in its own folder from a Chopin with no repository databases, and doesn't start where Chopin couldn't give it one or named another server", async () => {
		let store = await machineStore();
		let atomic = join(folder(), "launch.agent", "atomic");
		let own = await launchStore(store, { run: "a-run" }, atomic, repositoryChopin());
		expect(own).toBeInstanceOf(LaunchStore);
		await (own as LaunchStore).stop();
		// A Chopin with no repository databases, or a machine with no store: none.
		expect(await launchStore(store, { run: "a" }, atomic, { ask: async () => undefined }))
			.toBeUndefined();
		expect(await launchStore(undefined, { run: "a" }, atomic)).toBeUndefined();
		// Chopin keeps them but couldn't give this one its login: it doesn't start.
		let refused = launchStore(store, { planner: "a" }, atomic, {
			ask: async () => {
				throw new ConnectorError("machine-store-unavailable", "x", 503, "the database is busy");
			},
			startRetryMs: 1,
		});
		await expect(refused).rejects.toBeInstanceOf(GuestStoreUnavailable);
		let elsewhere = launchStore(store, { planner: "a" }, atomic, {
			ask: async () => ({
				url: `postgresql://${REPOSITORY_A}_0000000000000000@other.example.com:5432/${REPOSITORY_A}`,
				password: "p",
				login: `${REPOSITORY_A}_0000000000000000`,
				expiresAt: Date.now() + 60_000,
			}),
			end: async () => {},
		});
		await expect(elsewhere).rejects.toBeInstanceOf(GuestStoreUnavailable);
		expect(existsSync(join(atomic, "storage-password"))).toBe(false);
	});

	test("asks Chopin with the machine token and refuses a login whose URL names another role", async () => {
		let answers: Array<{ status: number; body: unknown }> = [];
		let seen: Array<{ path: string; body: unknown }> = [];
		let server = Bun.serve({
			port: 0,
			hostname: "127.0.0.1",
			async fetch(request) {
				seen.push({ path: new URL(request.url).pathname, body: await request.json() });
				let answer = answers.shift()!;
				return Response.json(answer.body, { status: answer.status });
			},
		});
		try {
			let url = `http://127.0.0.1:${server.port}`;
			// Chopin's answer, as its own tests check its route gives one.
			answers.push({ status: 200, body: REPOSITORY_STORE_ANSWER });
			expect(await repositoryStoreLogin(url, "chopin_m_token", { run: "r" })).toEqual(
				REPOSITORY_STORE_ANSWER,
			);
			answers.push({ status: 404, body: { error: "not-found" } });
			expect(await repositoryStoreLogin(url, "chopin_m_token", { run: "r" })).toBeUndefined();
			answers.push({
				status: 200,
				body: { ...REPOSITORY_STORE_ANSWER, login: `${REPOSITORY_A}_ffffffffffffffff` },
			});
			await expect(repositoryStoreLogin(url, "chopin_m_token", { run: "r" })).rejects.toThrow(
				UNUSABLE_STORE_LOGIN,
			);
			expect(seen.map(request => request.path)).toEqual(
				Array(3).fill("/api/connector/repository-store"),
			);
			expect(seen[0]!.body).toEqual({ run: "r" });
		} finally {
			server.stop(true);
		}
	});
});
