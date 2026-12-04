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

import { MACHINE_STORE_ADAPTER } from "@chopin/protocol/machine-store";
import {
	machineStoreLogin,
	type RepositoryStoreCredential,
	repositoryStoreLogin,
	UNUSABLE_STORE_LOGIN,
} from "./machine";
import {
	AgentStore,
	forgetAgentStore,
	forgetMachineStore,
	GuestStoreUnavailable,
	LaunchStore,
	launchStore,
	provideMachineStore,
	savedMachineStore,
	saveMachineStore,
	storageSettings,
	STORE_ADAPTER_SPEC,
	storeAdapter,
	storeFolder,
	storeReport,
	UNUSABLE_SAVED_STORE,
} from "./machine-store";
import { ConnectorError } from "./mcp";
import { plannerEnvironment } from "./planner";
import { pass } from "./testing/clock";
import { ended } from "./testing/ended";

import type { AdapterInstaller } from "./machine-store";
import type { RepositoryStoreLogin } from "@chopin/protocol/machine-store";

const LOGIN = {
	url:
		"postgresql://m_0b5e6f0e7a7b4c1d9e1f2a3b4c5d6e7f@db.example.com:5432/m_0b5e6f0e7a7b4c1d9e1f2a3b4c5d6e7f?sslmode=verify-full",
	password: "fake-password-for-tests-only-0123456789",
};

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
	await installing("0.10.30")(root);
	mkdirSync(join(root, "node_modules", "pg"), { recursive: true });
	writeFileSync(join(root, "node_modules", "pg", "package.json"), "{}");
};

function answering(login: typeof LOGIN | undefined) {
	return async () => login;
}

describe("a machine's database login on the connector", () => {
	test("saves the login readable only by its owner, the password apart from the URL", () => {
		let directory = folder();
		saveMachineStore(directory, LOGIN);
		let store = storeFolder(directory);
		if (process.platform !== "win32") {
			expect(mode(store)).toBe(0o700);
			expect(mode(join(store, "password"))).toBe(0o600);
			expect(mode(join(store, "settings.json"))).toBe(0o600);
		}
		expect(readFileSync(join(store, "password"), "utf8")).toBe(LOGIN.password);
		let settings = readFileSync(join(store, "settings.json"), "utf8");
		expect(settings).not.toContain(LOGIN.password);
		expect(JSON.parse(settings)).toEqual({
			storage: {
				adapter: MACHINE_STORE_ADAPTER,
				options: { url: LOGIN.url, maxConnections: 4 },
				secrets: { password: { file: join(store, "password") } },
			},
		});
		expect(savedMachineStore(directory)).toEqual(LOGIN);
		forgetMachineStore(directory);
		expect(savedMachineStore(directory)).toBeUndefined();
	});

	test("refuses settings whose URL holds a password, in words that never repeat it", () => {
		let secret = "postgresql://m_x:leaked-secret@db.example.com/m_x";
		expect(() => storageSettings(secret, "/tmp/password")).toThrow(UNUSABLE_SAVED_STORE);
		let directory = folder();
		mkdirSync(storeFolder(directory), { recursive: true });
		for (
			let url of [
				secret,
				"postgresql://m_x@db.example.com/m_x?password=leaked-secret",
				"https://db.example.com/m_x",
			]
		) {
			writeFileSync(
				join(storeFolder(directory), "settings.json"),
				JSON.stringify({ storage: { options: { url } } }),
			);
			writeFileSync(join(storeFolder(directory), "password"), "x");
			let error = (() => {
				try {
					savedMachineStore(directory);
				} catch (error) {
					return error as Error;
				}
			})();
			expect(error?.message).toBe(UNUSABLE_SAVED_STORE);
			expect(error?.message).not.toContain("leaked");
		}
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
		// What an earlier connector installed for agents on an earlier Atomic.
		await installing("0.10.21")(root);
		writeFileSync(join(root, "stale.txt"), "left by the earlier install");
		// An install that leaves no release in range is refused and leaves the cache as it was.
		await expect(storeAdapter(directory, installing("0.11.0"))).rejects.toThrow(
			`left no ${STORE_ADAPTER_SPEC}`,
		);
		await expect(storeAdapter(directory, async () => {
			throw new Error("npm install failed: network");
		})).rejects.toThrow("network");
		expect(version()).toBe("0.10.21");
		expect(await storeAdapter(directory, installing("0.10.30"))).toBe(root);
		expect(version()).toBe("0.10.30");
		expect(existsSync(join(root, "stale.txt"))).toBe(false);
		let installs = 0;
		expect(
			await storeAdapter(directory, async staging => {
				installs++;
				await installing("0.10.30")(staging);
			}),
		).toBe(root);
		expect(installs).toBe(0);
		expect(readdirSync(storeFolder(directory))).toEqual(["npm"]);
	});

	test("writes each agent's Atomic settings to read the database, keeping what was there", async () => {
		let directory = folder();
		let adapter = await storeAdapter(directory, fakeInstall);
		let store = new AgentStore(LOGIN, adapter);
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
		let directory = folder();
		let store = new AgentStore(LOGIN, await storeAdapter(directory, fakeInstall));
		let worktree = join(folder(), "planner");
		let env = plannerEnvironment(true, worktree, {}, store);
		let atomic = env.ATOMIC_CODING_AGENT_DIR!;
		expect(atomic).toBe(join(`${worktree}.agent`, "atomic"));
		expect(JSON.parse(readFileSync(join(atomic, "settings.json"), "utf8")).storage.options.url)
			.toBe(LOGIN.url);
		expect(Object.values(env).join("\n")).not.toContain(LOGIN.password);
		let unmanaged = join(folder(), "own");
		plannerEnvironment(false, unmanaged, {}, store);
		expect(existsSync(`${unmanaged}.agent`)).toBe(false);
	});

	test("names a database on this machine's loopback as an agent's microVM reaches it, with the TLS its URL meant here", async () => {
		let adapter = await storeAdapter(folder(), fakeInstall);
		let written = (url: string) => {
			let store = new AgentStore({ ...LOGIN, url }, adapter);
			let env = plannerEnvironment(true, join(folder(), "planner"), {}, store);
			return JSON.parse(readFileSync(join(env.ATOMIC_CODING_AGENT_DIR!, "settings.json"), "utf8"))
				.storage.options.url;
		};
		// No sslmode: the adapter reached a loopback database without TLS, and still does by its new name.
		expect(written("postgresql://m_1@127.0.0.1:5432/m_1")).toBe(
			"postgresql://m_1@host.chopin.internal:5432/m_1?sslmode=disable",
		);
		expect(written("postgresql://m_1@localhost/m_1")).toBe(
			"postgresql://m_1@host.chopin.internal/m_1?sslmode=disable",
		);
		expect(written("postgresql://m_1@[::1]:8872/m_1?sslmode=require")).toBe(
			"postgresql://m_1@host.chopin.internal:8872/m_1?sslmode=require",
		);
		expect(written("postgresql://m_1@127.0.0.1:5432/m_1?sslmode=verify-full")).toBe(
			"postgresql://m_1@host.chopin.internal:5432/m_1?sslmode=verify-full",
		);
		expect(written(LOGIN.url)).toBe(LOGIN.url);
		// The machine's own copy of its login keeps the URL it was given.
		let directory = folder();
		saveMachineStore(directory, { ...LOGIN, url: "postgresql://m_1@127.0.0.1:5432/m_1" });
		expect(savedMachineStore(directory)?.url).toBe("postgresql://m_1@127.0.0.1:5432/m_1");
	});

	test.skipIf(process.platform === "win32")(
		"writes a Planner's settings through no link its microVM left in its agent state, and reads none",
		async () => {
			let store = new AgentStore(LOGIN, await storeAdapter(folder(), fakeInstall));
			let outside = folder();
			let victim = join(outside, "victim.json");
			writeFileSync(victim, JSON.stringify({ token: "the person's own" }));
			let slot = join(folder(), "doc-1");
			let atomic = join(`${slot}.agent`, "atomic");
			mkdirSync(atomic, { recursive: true });
			// Its guest left the temporary file as a link out, and a settings.json of its own.
			symlinkSync(victim, join(atomic, `settings.json.${process.pid}.tmp`));
			writeFileSync(join(atomic, "settings.json"), JSON.stringify({ planted: "$(touch x)" }));
			plannerEnvironment(true, slot, {}, store);
			expect(JSON.parse(readFileSync(victim, "utf8"))).toEqual({ token: "the person's own" });
			expect(lstatSync(join(atomic, "storage-password")).isFile()).toBe(true);
			expect(readFileSync(join(atomic, "storage-password"), "utf8")).toBe(LOGIN.password);

			// Or the whole Atomic directory as a link to a folder of the person's, or settings.json as a
			// link to a file of theirs, read for what it holds.
			rmSync(atomic, { recursive: true });
			let theirs = folder();
			symlinkSync(theirs, atomic);
			plannerEnvironment(true, slot, {}, store);
			expect(readdirSync(theirs)).toEqual([]);
			expect(lstatSync(atomic).isDirectory()).toBe(true);
			rmSync(join(atomic, "settings.json"));
			symlinkSync(victim, join(atomic, "settings.json"));
			plannerEnvironment(true, slot, {}, store);
			expect(readFileSync(join(atomic, "settings.json"), "utf8")).not.toContain("the person's own");
			expect(JSON.parse(readFileSync(victim, "utf8"))).toEqual({ token: "the person's own" });
		},
	);

	test("takes a Planner's generated database settings away once it has no store, keeping the rest", async () => {
		let store = new AgentStore(LOGIN, await storeAdapter(folder(), fakeInstall));
		let worktree = join(folder(), "planner");
		let atomic = plannerEnvironment(true, worktree, {}, store).ATOMIC_CODING_AGENT_DIR!;
		let path = join(atomic, "settings.json");
		writeFileSync(
			path,
			JSON.stringify({
				...JSON.parse(readFileSync(path, "utf8")),
				theme: "dark",
				packages: ["npm:x", `npm:${MACHINE_STORE_ADAPTER}`],
			}),
		);
		expect(plannerEnvironment(true, worktree, {}).ATOMIC_CODING_AGENT_DIR).toBe(atomic);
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

	test("sets the machine up from Chopin's answer when it pairs or connects", async () => {
		let directory = folder();
		let ready = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: answering(LOGIN),
		});
		expect(ready.state).toBe("ready");
		expect(storeReport(ready)).toEqual({
			failed: false,
			line:
				"Agents here keep their sessions in this machine's own database at db.example.com:5432.",
		});
		expect(savedMachineStore(directory)).toEqual(LOGIN);
		let off = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: answering(undefined),
		});
		expect(off).toEqual({ state: "off" });
		expect(storeReport(off)).toBeUndefined();
		expect(savedMachineStore(directory)).toBeUndefined();
	});

	test("a pool machine's answer is the database server alone: no login of its own is saved or ever given to a launch", async () => {
		let directory = folder();
		// A login an earlier pairing left goes.
		saveMachineStore(directory, LOGIN);
		let ready = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory,
			install: fakeInstall,
			ask: async () => ({ url: LOGIN.url, repositoriesOnly: true as const }),
		});
		if (ready.state !== "ready") throw new Error(`Not ready: ${JSON.stringify(ready)}`);
		expect(ready.store.repositoriesOnly).toBe(true);
		expect(ready.store.host).toBe("db.example.com:5432");
		expect(ready.store.secrets()).toEqual([]);
		expect(savedMachineStore(directory)).toBeUndefined();
		expect(storeReport(ready)).toEqual({
			failed: false,
			line:
				"Agents here keep their sessions in their repository's database at db.example.com:5432.",
		});
		let atomic = join(folder(), "launch.agent", "atomic");
		// A launch whose repository's login Chopin doesn't give gets no machine login in its place.
		expect(await launchStore(ready.store, { run: "a" }, atomic, { ask: async () => undefined }))
			.toBeUndefined();
		expect(() => ready.store.write(atomic)).toThrow("no database login of its own");
		expect(existsSync(join(atomic, "storage-password"))).toBe(false);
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
		});
		expect(storeReport(refused)?.line).toBe(
			"Chopin couldn't set up this machine's database for agent sessions: a machine could still "
				+ "connect to the database template1. Pairing still worked. Agents here keep their "
				+ "sessions on this machine until a later connect sets it up.",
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
		expect((await unreachable()).state).toBe("failed");
		saveMachineStore(directory, LOGIN);
		let saved = await unreachable();
		expect(saved.state).toBe("ready");
		expect(saved.state === "ready" && saved.saved).toBe(true);
		let noAdapter = await provideMachineStore({
			url: "https://chopin.example",
			token: "chopin_m_token",
			directory: folder(),
			install: async () => {
				throw new Error("npm install failed: E404");
			},
			ask: answering(LOGIN),
		});
		expect(noAdapter).toEqual({
			state: "failed",
			reason: "its storage adapter couldn't be set up: npm install failed: E404",
		});
	});

	test("asks Chopin with the machine token and refuses an answer with a password in its URL", async () => {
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
			answers.push({ status: 200, body: LOGIN });
			expect(await machineStoreLogin(url, "chopin_m_token")).toEqual(LOGIN);
			expect(seen).toEqual([{
				path: "/api/connector/machine-store",
				authorization: "Bearer chopin_m_token",
			}]);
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
		let key = "run" in credential
			? credential.run
			: "spare" in credential
			? credential.spare
			: credential.login ?? credential.planner.split(":")[0]!;
		let database = "spare" in credential || key.startsWith("b") ? REPOSITORY_B : REPOSITORY_A;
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
	let machineStore = async () =>
		new AgentStore(LOGIN, await storeAdapter(folder(), fakeInstall), {
			url: "https://chopin.example",
			machine: "chopin_m_token",
		});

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
		// Refused for good: no more asks, and its sessions stay on the machine.
		chopin.failing.push(new ConnectorError("credential-invalid", "x", 409));
		expect(
			await launchStore(await machineStore(), { planner: "a-planner" }, atomic, {
				...chopin,
				startRetryMs: 10,
			}),
		).toBeUndefined();
		expect(chopin.asked).toHaveLength(4);
	});

	test("keeps handing a spare's login to its document until Chopin has taken it, whatever credential comes meanwhile", async () => {
		let spareLogin = `${REPOSITORY_A}_00000000000000aa`;
		let asked: RepositoryStoreCredential[] = [];
		let failing: Error[] = [];
		let held = (expiresIn: number) => ({
			url: `postgresql://${spareLogin}@db.example.com:5432/${REPOSITORY_A}`,
			password: "spare-password-0123456789",
			login: spareLogin,
			expiresAt: Date.now() + expiresIn,
			validMs: expiresIn,
		});
		let ask = async (_url: string, _token: string, credential: RepositoryStoreCredential) => {
			asked.push(credential);
			let failure = failing.shift();
			if (failure) throw failure;
			// Only the hand-over, or a planner credential once handed over, gets the spare's login.
			return held(1_800_000);
		};
		let atomic = join(folder(), "spare.agent", "atomic");
		let store = (await launchStore(
			await machineStore(),
			{ spare: "spare-0123456789ab", repository: "octo/a" },
			atomic,
			{ ask, end: async () => {}, retryMs: 20 },
		)) as LaunchStore;
		// The hand-over fails for now; the Planner's credential is renewed before it is tried again.
		failing.push(new TypeError("fetch failed"));
		await store.renew({ planner: "p-1", login: spareLogin });
		await store.renew({ planner: "p-2" });
		await store.renew({ planner: "p-3" });
		expect(asked).toEqual([
			{ spare: "spare-0123456789ab", repository: "octo/a" },
			{ planner: "p-1", login: spareLogin },
			{ planner: "p-2", login: spareLogin },
			{ planner: "p-3" },
		]);
		await store.stop();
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

	test("keeps the machine's own store from a Chopin with no repository databases, and none when refused", async () => {
		let store = await machineStore();
		let atomic = join(folder(), "doc.agent", "atomic");
		expect(await launchStore(store, { planner: "a" }, atomic, { ask: async () => undefined })).toBe(
			store,
		);
		expect(await launchStore(undefined, { planner: "a" }, atomic)).toBeUndefined();
		store.write(atomic);
		let said: string[] = [];
		let output = { say: (line: string) => said.push(line), style: { dim: (text: string) => text } };
		let refused = await launchStore(store, { planner: "a" }, atomic, {
			ask: async () => {
				throw new ConnectorError(
					"machine-store-unavailable",
					"x",
					503,
					"the existing database r_x wasn't made by Chopin",
				);
			},
			output: output as never,
			startRetryMs: 10,
		});
		expect(refused).toBeUndefined();
		expect(existsSync(join(atomic, "storage-password"))).toBe(false);
		expect(said.join("\n")).toContain("wasn't made by Chopin");
		let elsewhere = await launchStore(store, { planner: "a" }, atomic, {
			ask: async () => ({
				url: `postgresql://${REPOSITORY_A}_0000000000000000@other.example.com:5432/${REPOSITORY_A}`,
				password: "p",
				login: `${REPOSITORY_A}_0000000000000000`,
				expiresAt: Date.now() + 60_000,
			}),
			end: async () => {},
		});
		expect(elsewhere).toBeUndefined();
	});

	test("never gives a guest launch the machine's own store: its own login, else none, and a login Chopin couldn't give refuses it", async () => {
		let store = await machineStore();
		let atomic = join(folder(), "guest.agent", "atomic");
		// Chopin keeps its repositories' databases: the guest gets a login of its own.
		let own = await launchStore(store, { run: "a-run" }, atomic, {
			...repositoryChopin(),
			guest: true,
		});
		expect(own).toBeInstanceOf(LaunchStore);
		await (own as LaunchStore).stop();
		// A Chopin with no repository databases: the owner's launch gets the machine's, a guest none.
		let none = { ask: async () => undefined };
		expect(await launchStore(store, { run: "a" }, atomic, none)).toBe(store);
		expect(await launchStore(store, { run: "a" }, atomic, { ...none, guest: true }))
			.toBeUndefined();
		expect(await launchStore(undefined, { run: "a" }, atomic, { guest: true })).toBeUndefined();
		// Chopin keeps them but couldn't give this one its login: never the machine's in its place.
		let refused = launchStore(store, { planner: "a" }, atomic, {
			ask: async () => {
				throw new ConnectorError("machine-store-unavailable", "x", 503, "the database is busy");
			},
			startRetryMs: 1,
			guest: true,
		});
		await expect(refused).rejects.toBeInstanceOf(GuestStoreUnavailable);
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
			let login = `${REPOSITORY_A}_0123456789abcdef`;
			let answer = {
				url: `postgresql://${login}@db.example.com:5432/${REPOSITORY_A}`,
				password: "p",
				login,
				expiresAt: 1,
			};
			answers.push({ status: 200, body: answer });
			expect(await repositoryStoreLogin(url, "chopin_m_token", { run: "r" })).toEqual(answer);
			answers.push({ status: 404, body: { error: "not-found" } });
			expect(await repositoryStoreLogin(url, "chopin_m_token", { run: "r" })).toBeUndefined();
			answers.push({ status: 200, body: { ...answer, login: `${REPOSITORY_A}_ffffffffffffffff` } });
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
