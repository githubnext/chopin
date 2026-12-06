import { SQL } from "bun";
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { openPostgresDatabase } from "@bastani/atomic-storage-postgres";
import { SessionManager } from "@bastani/atomic";
import { StorageProvider } from "@bastani/atomic/storage";
import { Machines } from "../auth/machines";
import { testLease } from "../storage/contract-support";
import { machine, owner } from "../storage/machine-contract";
import { MemoryStorage } from "../storage/memory/adapter";
import {
	machineStoreName,
	newStorePassword,
	repositoryLoginName,
	repositoryStoreName,
} from "./names";
import { LAPSE_GRACE_MS, REPOSITORY_LOGIN_MS, RepositoryStores } from "./repositories";
import { MachineStores } from "./service";
import {
	CREATING_DATABASE_MARK,
	MachineStoreRefusal,
	MANAGED_ROLE_MARK,
	PostgresMachineStoreServer,
} from "./server";
import { storedMachineMay } from "../testing/machine-may";
import { runnerKey } from "../experiments/runner-key";

import type { AddressInfo } from "node:net";
import type { StorageOpenContext } from "@bastani/atomic/storage";

let database = process.env.TEST_DATABASE_URL;

/** `work`, or a refusal naming it as hung, once `ms` pass. */
function within<T>(work: Promise<T>, ms = 20_000) {
	return Promise.race([
		work,
		Bun.sleep(ms).then(() => {
			throw new Error("hung");
		}),
	]);
}

function inAWhile() {
	return new Date(Date.now() + 30 * 60_000);
}

class RepositoryFixtures extends PostgresMachineStoreServer {
	override async ensureLogin(
		database: string,
		login: string,
		password: string,
		deadline: Date,
		revision?: number,
	) {
		let next = revision
			?? ((await this.repositoryLogins()).find(role => role.login === login)?.revision ?? 0) + 1;
		await super.ensureLogin(database, login, password, deadline, next);
	}

	override async dropLogin(login: string, revision?: number | { lapsed: true }, deadline?: Date) {
		if (typeof revision === "number") return await super.dropLogin(login, revision, deadline!);
		let role = (await this.repositoryLogins()).find(role => role.login === login);
		if (!role?.until) return;
		if (revision?.lapsed) await this.suspendLogin(login, role.revision, role.until, true);
		else await super.dropLogin(login, role.revision + 1, role.until);
	}
}

/** A build run on a machine, in a repository. */
function administrator(target: string) {
	let url = new URL(target);
	let password = decodeURIComponent(url.password);
	url.password = "";
	return { url: url.href, ...(password ? { password } : {}) };
}

async function recordingProxy(target: string) {
	let destination = new URL(target);
	let sent: Buffer[] = [];
	let server = createServer(client => {
		let upstream = connect(Number(destination.port || 5432), destination.hostname);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("data", chunk => {
			sent.push(Buffer.from(chunk));
			upstream.write(chunk);
		});
		upstream.on("data", chunk => client.write(chunk));
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	let url = new URL(target);
	url.hostname = "127.0.0.1";
	url.port = String((server.address() as AddressInfo).port);
	return {
		url: url.href,
		sent: () => Buffer.concat(sent).toString("latin1"),
		close: () => new Promise<void>(done => server.close(() => done())),
	};
}

/**
 * A proxy to `target` that cuts both ends of a connection, sending nothing on, as its client sends
 * a message holding `cut`: as a connection lost, or a server gone, at that moment.
 */
async function cuttingProxy(target: string, cut: string) {
	let destination = new URL(target);
	let server = createServer(client => {
		let upstream = connect(Number(destination.port || 5432), destination.hostname);
		client.on("error", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		client.on("data", chunk => {
			if (Buffer.from(chunk).toString("latin1").includes(cut)) {
				client.destroy();
				upstream.destroy();
				return;
			}
			upstream.write(chunk);
		});
		upstream.on("data", chunk => client.write(chunk));
		client.on("close", () => upstream.destroy());
		upstream.on("close", () => client.destroy());
	});
	await new Promise<void>(done => server.listen(0, "127.0.0.1", done));
	let url = new URL(target);
	url.hostname = "127.0.0.1";
	url.port = String((server.address() as AddressInfo).port);
	return { url: url.href, close: () => new Promise<void>(done => server.close(() => done())) };
}

async function holdQuery(target: string, query: string) {
	let destination = new URL(target);
	let held = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let proxy = createServer(client => {
		let upstream = connect(Number(destination.port || 5432), destination.hostname);
		client.on("error", () => upstream.destroy());
		client.on("close", () => upstream.destroy());
		upstream.on("error", () => client.destroy());
		upstream.on("close", () => client.destroy());
		upstream.on("data", chunk => client.write(chunk));
		client.on("data", chunk => {
			if (chunk.includes(query)) {
				held.resolve();
				void release.promise.then(() => {
					if (!upstream.destroyed) upstream.write(chunk);
				});
			} else upstream.write(chunk);
		});
	});
	await new Promise<void>(done => proxy.listen(0, "127.0.0.1", done));
	let url = new URL(target);
	url.hostname = "127.0.0.1";
	url.port = String((proxy.address() as AddressInfo).port);
	return {
		url,
		held: held.promise,
		release: release.resolve,
		close: () => new Promise<void>(done => proxy.close(() => done())),
	};
}

function refusedCode(promise: Promise<unknown>) {
	return promise.then(
		() => "connected",
		(error: { errno?: string }) => error.errno ?? "error",
	);
}

if (!database) {
	test.skip("machine store logins need TEST_DATABASE_URL", () => {});
} else {
	let admin = administrator(database);
	let sql = new SQL({ url: database, max: 2 });
	let server = new RepositoryFixtures(admin);
	let roles: string[] = [];
	let newRole = () => {
		let role = machineStoreName(crypto.randomUUID());
		roles.push(role);
		return role;
	};
	let connectAs = async (role: string, password: string, name: string) => {
		let url = new URL(database!);
		url.pathname = `/${name}`;
		let client = new SQL({ url: url.href, username: role, password, max: 1, connectionTimeout: 5 });
		try {
			let [row] = await client<{ name: string }[]>`SELECT current_user AS name`;
			return row!.name;
		} finally {
			await client.close().catch(() => {});
		}
	};
	let asRole = (role: string, password: string, name = role) => {
		let url = new URL(database!);
		url.pathname = `/${name}`;
		return new SQL({ url: url.href, username: role, password, max: 1, connectionTimeout: 5 });
	};

	let repositories: string[] = [];
	let newRepository = () => {
		let name = repositoryStoreName(crypto.randomUUID());
		repositories.push(name);
		return name;
	};
	/** Atomic's session store in a database, opened with a login as a launch's Atomic would. */
	let atomicSessions = async (url: string, password: string) => {
		let db = await openPostgresDatabase({ url, password, maxConnections: 2 });
		let agentDir = mkdtempSync(join(tmpdir(), "repository-store-atomic-"));
		let store = await new StorageProvider().openSessionStore(
			{ kind: "database", database: db },
			{ agentDir, domain: "sessions" } as StorageOpenContext,
		);
		return {
			store,
			close: async () => {
				await (store as { close?: () => Promise<void> }).close?.();
				await db.close();
				rmSync(agentDir, { recursive: true, force: true });
			},
		};
	};
	/** Writes an Atomic session `id` with one note, as a launch's agent would. */
	let keepSession = async (url: string, password: string, id: string) => {
		let opened = await atomicSessions(url, password);
		try {
			let history = await SessionManager.create(opened.store, "/work", { id });
			await history.appendCustomEntry("note", { said: "kept by an earlier launch" });
			await (history as { close?: () => Promise<void> }).close?.();
		} finally {
			await opened.close();
		}
	};

	// A DROP DATABASE waits for a checkpoint. The file's ninety-odd databases, dropped one after
	// another as it ended, waited for one each, past the hook's five seconds on a slow CI disk. Each
	// test's databases are dropped as it ends instead, all at once, so they share a checkpoint or two.
	afterEach(async () => {
		let made = repositories.splice(0);
		let logins = (await server.repositoryLogins().catch(() => [])).map(role => role.login)
			.filter(login => made.some(name => login.startsWith(`${name}_`)));
		for (let login of logins) await server.dropLogin(login).catch(() => {});
		let names = [...made, ...roles.splice(0)];
		if (!names.length) return;
		let cleanup = new SQL({ url: database!, max: names.length });
		try {
			await Promise.all(
				names.map(name =>
					cleanup.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {})
				),
			);
			for (let name of [...logins, ...names]) {
				await cleanup.unsafe(`DROP ROLE IF EXISTS "${name}"`).catch(() => {});
			}
		} finally {
			await cleanup.close();
		}
	});

	afterAll(async () => {
		let [own] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
		for (let name of ["postgres", "template1", own!.name]) {
			await sql.unsafe(`GRANT CONNECT ON DATABASE "${name}" TO PUBLIC`).catch(() => {});
		}
		await server.close();
		await sql.close();
	});

	describe("a launch's login to its repository's database on PostgreSQL", () => {
		test("reaches its repository's database alone, acting as the repository's role", async () => {
			let repository = newRepository();
			let other = newRepository();
			await server.provisionRepository(repository);
			await server.provisionRepository(other);
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			await server.ensureLogin(repository, login, password, inAWhile());
			expect(await connectAs(login, password, repository)).toBe(repository);
			let [own] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
			for (let name of ["postgres", "template1", own!.name, other]) {
				expect(await refusedCode(connectAs(login, password, name))).toBe("42501");
			}
			expect(await refusedCode(connectAs(repository, password, repository))).toBe("28P01");
			let client = asRole(login, password, repository);
			try {
				expect(await refusedCode(client.unsafe(`CREATE ROLE "${login}_x"`))).toBe("42501");
				expect(await refusedCode(client.unsafe("CREATE TABLE public.kept (id int)"))).toBe("42501");
				await client.unsafe("CREATE TABLE atomic.kept (id int)");
				let [table] = await client<{ owner: string }[]>`
					SELECT tableowner AS owner FROM pg_tables WHERE schemaname = 'atomic' AND tablename = 'kept'
				`;
				expect(table!.owner).toBe(repository);
				await client.unsafe("SET ROLE NONE");
				expect(await refusedCode(client.unsafe("CREATE TABLE atomic.mine (id int)"))).toBe("42501");
				expect(await refusedCode(client.unsafe("SELECT * FROM atomic.kept"))).toBe("42501");
			} finally {
				await client.close();
			}
			expect(new URL(server.repositoryLoginUrl(repository, login)).pathname).toBe(`/${repository}`);
			expect(new URL(server.repositoryLoginUrl(repository, login)).username).toBe(login);
		});

		for (let mark of ["chopin:repository-login", "chopin:repository-login:checking:1"]) {
			test(`checks repository isolation before reusing an unverified role (${mark})`, async () => {
				let repository = newRepository();
				let other = newRepository();
				await server.provisionRepository(repository);
				await server.provisionRepository(other);
				let login = repositoryLoginName(repository);
				let password = newStorePassword();
				await server.ensureLogin(repository, login, password, inAWhile(), 1);
				await sql.unsafe(`COMMENT ON ROLE "${login}" IS '${mark}'`);
				await sql.unsafe(`GRANT CONNECT ON DATABASE "${other}" TO PUBLIC`);
				await server.ensureLogin(repository, login, password, inAWhile(), 2);
				expect(await connectAs(login, password, repository)).toBe(repository);
				expect(await refusedCode(connectAs(login, password, other))).toBe("42501");
			});
		}

		test("an older login revision cannot change a revived role or close its sessions", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			let deadline = inAWhile();
			let successor = new PostgresMachineStoreServer(admin);
			let client = asRole(login, password, repository);
			try {
				await server.ensureLogin(repository, login, password, deadline, 1);
				await server.suspendLogin(login, 2, deadline);
				expect(await refusedCode(connectAs(login, password, repository))).not.toBe("connected");
				await successor.ensureLogin(repository, login, password, deadline, 4);
				await client`SELECT 1`;
				await server.suspendLogin(login, 2, deadline);
				await server.dropLogin(login, 3, deadline);
				await server.ensureLogin(repository, login, newStorePassword(), deadline, 1);
				expect(await connectAs(login, password, repository)).toBe(repository);
				expect(await client`SELECT current_user AS name`).toEqual([{ name: repository }]);
			} finally {
				await client.close();
				await successor.close();
			}
		});

		test("losing the role lock cannot close a session a later login opens", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			let deadline = inAWhile();
			await server.ensureLogin(repository, login, password, deadline, 1);
			let proxy = await holdQuery(database!, "pg_terminate_backend");
			let outgoing = new PostgresMachineStoreServer(administrator(proxy.url.href));
			let fresh = asRole(login, password, repository);
			try {
				let stopping = outgoing.suspendLogin(login, 2, deadline).then(
					() => undefined,
					error => error,
				);
				await within(
					Promise.race([
						proxy.held,
						stopping.then(error => {
							throw error ?? new Error("suspension finished before the termination arrived");
						}),
					]),
					8_000,
				);
				let [guard] = await sql<{ pid: number }[]>`
					SELECT pid FROM pg_locks WHERE locktype = 'advisory' AND granted AND objsubid = 1
						AND ((classid::bigint << 32) | objid::bigint) =
							hashtextextended(${`chopin:repository-login:change:${login}`}, 0)
				`;
				expect(guard).toBeDefined();
				await sql`SELECT pg_terminate_backend(${guard!.pid}, 5000)`;
				await server.ensureLogin(repository, login, password, deadline, 3);
				let connected = await fresh`SELECT pg_backend_pid() AS pid`;
				proxy.release();
				await within(stopping);
				expect(await fresh`SELECT pg_backend_pid() AS pid`).toEqual(connected);
			} finally {
				proxy.release();
				await fresh.close().catch(() => {});
				await outgoing.close();
				await proxy.close();
			}
		}, 20_000);

		test("lets a later launch of the repository resume an Atomic session an earlier one kept", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let first = repositoryLoginName(repository);
			let second = repositoryLoginName(repository);
			let firstPassword = newStorePassword();
			let secondPassword = newStorePassword();
			await server.ensureLogin(repository, first, firstPassword, inAWhile());
			await server.ensureLogin(repository, second, secondPassword, inAWhile());
			let id = crypto.randomUUID();
			await keepSession(server.repositoryLoginUrl(repository, first), firstPassword, id);
			await server.dropLogin(first);
			expect(await refusedCode(connectAs(first, firstPassword, repository))).not.toBe("connected");
			let b = await atomicSessions(server.repositoryLoginUrl(repository, second), secondPassword);
			try {
				expect(await b.store.readHeader(id)).toBeTruthy();
			} finally {
				await b.close();
			}
		});

		test("moves a login's deadline only later, gives it back its password, and drops it with its sessions", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			await server.ensureLogin(repository, login, password, inAWhile());
			// A launch acting as itself changes its own password: the next ask sets Chopin's again.
			let itself = asRole(login, password, repository);
			try {
				await itself.unsafe("SET ROLE NONE");
				await itself.unsafe(`ALTER ROLE "${login}" PASSWORD 'its-own'`);
			} finally {
				await itself.close();
			}
			expect(await refusedCode(connectAs(login, password, repository))).toBe("28P01");
			await server.ensureLogin(repository, login, password, new Date(Date.now() + 60_000));
			expect(await connectAs(login, password, repository)).toBe(repository);
			await server.dropLogin(login, { lapsed: true });
			expect(await connectAs(login, password, repository)).toBe(repository);
			expect((await server.repositoryLogins()).map(kept => kept.login)).toContain(login);
			let held = asRole(login, password, repository);
			try {
				await held`SELECT 1`;
				await server.dropLogin(login);
				expect(await refusedCode(held`SELECT 1`)).not.toBe("connected");
			} finally {
				await held.close().catch(() => {});
			}
			expect((await server.repositoryLogins()).find(role => role.login === login)?.state).toBe(
				"retired",
			);
			expect(await refusedCode(connectAs(login, password, repository))).not.toBe("connected");
			await server.dropLogin(login);
		});

		test("lets no one in past a login's deadline, drops it then with its sessions, and makes it again when asked", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			let deadline = new Date(Date.now() + 2_000);
			await server.ensureLogin(repository, login, password, deadline);
			let held = asRole(login, password, repository);
			try {
				await held`SELECT 1`;
				await Bun.sleep(Math.max(deadline.getTime() - Date.now(), 0) + 500);
				expect(await refusedCode(connectAs(login, password, repository))).toBe("28P01");
				await held`SELECT 1`;
				await server.dropLogin(login, { lapsed: true });
				expect(await refusedCode(held`SELECT 1`)).not.toBe("connected");
			} finally {
				await held.close().catch(() => {});
			}
			expect((await server.repositoryLogins()).find(role => role.login === login)?.state).toBe(
				"suspended",
			);
			await server.ensureLogin(repository, login, password, inAWhile());
			expect(await connectAs(login, password, repository)).toBe(repository);
			await server.dropLogin(login);
		});

		test(
			"makes a repository's database and its launches' logins while other processes do the same at once",
			async () => {
				let others = [new RepositoryFixtures(admin), new RepositoryFixtures(admin)];
				try {
					for (let trial = 0; trial < 3; trial++) {
						let repository = newRepository();
						await Promise.all(
							[server, ...others].map(each => each.provisionRepository(repository)),
						);
						let logins = Array.from({ length: 4 }, () => ({
							login: repositoryLoginName(repository),
							password: newStorePassword(),
						}));
						await Promise.all(
							logins.map((each, index) =>
								[server, ...others][index % 3]!.ensureLogin(
									repository,
									each.login,
									each.password,
									inAWhile(),
								)
							),
						);
						for (let each of logins) {
							expect(await connectAs(each.login, each.password, repository)).toBe(repository);
						}
						await Promise.all(
							logins.map((each, index) => [server, ...others][index % 3]!.dropLogin(each.login)),
						);
						let names = (await server.repositoryLogins()).filter(role => role.state !== "retired")
							.map(kept => kept.login);
						for (let each of logins) expect(names).not.toContain(each.login);
					}
				} finally {
					await Promise.all(others.map(each => each.close()));
				}
			},
			60_000,
		);

		test("drops a login whatever a launch granted it or it made acting as itself", async () => {
			let a = newRepository();
			let b = newRepository();
			await server.provisionRepository(a);
			await server.provisionRepository(b);
			let onA = { login: repositoryLoginName(a), password: newStorePassword() };
			let onB = { login: repositoryLoginName(b), password: newStorePassword() };
			await server.ensureLogin(a, onA.login, onA.password, inAWhile());
			await server.ensureLogin(b, onB.login, onB.password, inAWhile());
			// A launch of one repository grants another repository's login something in its database.
			let granting = asRole(onA.login, onA.password, a);
			try {
				await granting.unsafe(`GRANT USAGE ON SCHEMA atomic TO "${onB.login}"`);
				await granting.unsafe(
					`ALTER DEFAULT PRIVILEGES IN SCHEMA atomic GRANT SELECT ON TABLES TO "${onB.login}"`,
				);
			} finally {
				await granting.close();
			}
			// And a launch makes something of its own, acting as itself.
			let itself = asRole(onB.login, onB.password, b);
			try {
				await itself.unsafe("SET ROLE NONE");
				await itself`SELECT lo_create(0)`;
			} finally {
				await itself.close();
			}
			await server.dropLogin(onB.login);
			await server.dropLogin(onA.login);
			let [left] = await sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM pg_roles WHERE rolname IN (${onA.login}, ${onB.login}) AND rolcanlogin
			`;
			expect(left!.count).toBe(0);
		});

		test("never lets a login a drop has begun in again", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			await server.ensureLogin(repository, login, password, inAWhile());
			// As a drop leaves it once it has shut it, before it drops it.
			await sql.unsafe(`ALTER ROLE "${login}" NOLOGIN`);
			await sql.unsafe(`COMMENT ON ROLE "${login}" IS 'chopin:repository-login:ending:2'`);
			await expect(server.ensureLogin(repository, login, password, inAWhile())).rejects.toThrow(
				"ending",
			);
			expect(await refusedCode(connectAs(login, password, repository))).not.toBe("connected");
			await server.dropLogin(login);
			expect((await server.repositoryLogins()).find(role => role.login === login)?.state).toBe(
				"retired",
			);
		});

		test(
			"makes a repository's database again while another process gives its launches logins, never hanging",
			async () => {
				let other = new RepositoryFixtures(admin);
				try {
					for (let trial = 0; trial < 4; trial++) {
						let repository = newRepository();
						await server.provisionRepository(repository);
						// As after a restart: one process makes it again, another gives a launch its login.
						let logins = [repositoryLoginName(repository), repositoryLoginName(repository)];
						await within(Promise.all([
							server.provisionRepository(repository),
							...logins.map(login =>
								other.ensureLogin(repository, login, newStorePassword(), inAWhile())
							),
						]));
						await within(Promise.all(logins.map(login => other.dropLogin(login))));
					}
				} finally {
					await other.close();
				}
			},
			120_000,
		);

		test(
			"makes a repository's database while the same process gives its launches logins, never hanging",
			async () => {
				let one = new RepositoryFixtures(admin);
				try {
					for (let trial = 0; trial < 4; trial++) {
						let repository = newRepository();
						await one.provisionRepository(repository);
						let logins = [repositoryLoginName(repository), repositoryLoginName(repository)];
						await within(Promise.all([
							one.provisionRepository(repository),
							...logins.map(login =>
								one.ensureLogin(repository, login, newStorePassword(), inAWhile())
							),
						]));
						await within(Promise.all(logins.map(login => one.dropLogin(login))));
					}
				} finally {
					await one.close();
				}
			},
			120_000,
		);

		test("drops a login whatever a machine's own database granted it", async () => {
			let machineRole = newRole();
			let machinePassword = newStorePassword();
			await server.provision(machineRole, machinePassword);
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			await server.ensureLogin(repository, login, newStorePassword(), inAWhile());
			let machine = asRole(machineRole, machinePassword);
			try {
				await machine.unsafe(`GRANT USAGE ON SCHEMA atomic TO "${login}"`);
			} finally {
				await machine.close();
			}
			await server.dropLogin(login);
			expect((await server.repositoryLogins()).find(role => role.login === login)?.state).toBe(
				"retired",
			);
		});

		test(
			"drops logins at once, from two processes, that hold something in the same database",
			async () => {
				let other = new RepositoryFixtures(admin);
				try {
					for (let trial = 0; trial < 5; trial++) {
						let a = newRepository();
						let b = newRepository();
						await server.provisionRepository(a);
						await server.provisionRepository(b);
						let granting = { login: repositoryLoginName(a), password: newStorePassword() };
						await server.ensureLogin(a, granting.login, granting.password, inAWhile());
						let logins = [repositoryLoginName(b), repositoryLoginName(b)];
						for (let login of logins) {
							await server.ensureLogin(b, login, newStorePassword(), inAWhile());
						}
						let client = asRole(granting.login, granting.password, a);
						try {
							for (let login of logins) {
								await client.unsafe(`GRANT USAGE ON SCHEMA atomic TO "${login}"`);
							}
						} finally {
							await client.close();
						}
						await within(Promise.all([server.dropLogin(logins[0]!), other.dropLogin(logins[1]!)]));
						await server.dropLogin(granting.login);
					}
				} finally {
					await other.close();
				}
			},
			120_000,
		);

		test("drops a login whatever a revoked machine's database, closed since, granted it", async () => {
			let machineRole = newRole();
			let machinePassword = newStorePassword();
			await server.provision(machineRole, machinePassword);
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			await server.ensureLogin(repository, login, newStorePassword(), inAWhile());
			let machine = asRole(machineRole, machinePassword);
			try {
				await machine.unsafe(`GRANT USAGE ON SCHEMA atomic TO "${login}"`);
			} finally {
				await machine.close();
			}
			await server.disable(machineRole);
			await server.dropLogin(login);
			let [left] = await sql<{ count: number; open: boolean }[]>`
				SELECT (SELECT count(*)::int FROM pg_roles WHERE rolname = ${login} AND rolcanlogin) AS count,
					(SELECT datallowconn FROM pg_database WHERE datname = ${machineRole}) AS open
			`;
			expect(left).toEqual({ count: 0, open: false });
		});

		test("an unapplied first issue cannot reopen a suspended login", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			let deadline = inAWhile();
			await server.suspendLogin(login, 3, deadline);
			await expect(server.ensureLogin(repository, login, password, deadline, 1)).rejects.toThrow(
				"newer",
			);
			await server.ensureLogin(repository, login, password, deadline, 4);
			expect(await connectAs(login, password, repository)).toBe(repository);
		});

		test("blocks a delayed first issue after retirement or expiry", async () => {
			let repository = newRepository();
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			let deadline = inAWhile();
			await server.dropLogin(login, 3, deadline);
			await expect(server.ensureLogin(repository, login, password, deadline, 1)).rejects.toThrow(
				"ending",
			);
			await server.collectRetiredLogin(login);
			expect((await server.repositoryLogins()).find(role => role.login === login)).toEqual(
				expect.objectContaining({ state: "retired", until: deadline }),
			);
			let expired = new Date(Date.now() - 60_000);
			await sql.unsafe(`ALTER ROLE "${login}" VALID UNTIL '${expired.toISOString()}'`);
			await server.collectRetiredLogin(login);
			await expect(server.ensureLogin(repository, login, password, expired, 1)).rejects.toThrow(
				"deadline passed",
			);
			expect((await server.repositoryLogins()).some(role => role.login === login)).toBe(false);
		});

		test("leaves no repository's role unmarked when its making is cut short", async () => {
			let repository = newRepository();
			let proxy = await cuttingProxy(database!, "COMMENT ON ROLE");
			let cut = new PostgresMachineStoreServer(administrator(proxy.url));
			try {
				await expect(cut.provisionRepository(repository)).rejects.toThrow();
			} finally {
				await cut.close().catch(() => {});
				await proxy.close();
			}
			await server.provisionRepository(repository);
			let login = repositoryLoginName(repository);
			let password = newStorePassword();
			await server.ensureLogin(repository, login, password, inAWhile());
			expect(await connectAs(login, password, repository)).toBe(repository);
		});

		test(
			"drops a login twice at once, from two processes, though it holds something elsewhere",
			async () => {
				let other = new RepositoryFixtures(admin);
				try {
					for (let trial = 0; trial < 10; trial++) {
						let a = newRepository();
						let b = newRepository();
						await server.provisionRepository(a);
						await server.provisionRepository(b);
						let granting = { login: repositoryLoginName(a), password: newStorePassword() };
						await server.ensureLogin(a, granting.login, granting.password, inAWhile());
						let login = repositoryLoginName(b);
						await server.ensureLogin(b, login, newStorePassword(), inAWhile());
						let client = asRole(granting.login, granting.password, a);
						try {
							await client.unsafe(`GRANT USAGE ON SCHEMA atomic TO "${login}"`);
						} finally {
							await client.close();
						}
						await within(Promise.all([server.dropLogin(login), other.dropLogin(login)]));
						await server.dropLogin(granting.login);
					}
				} finally {
					await other.close();
				}
			},
			120_000,
		);

		test("won't use a repository's name another role or database already has", async () => {
			let repository = newRepository();
			await sql.unsafe(`CREATE ROLE "${repository}" NOLOGIN`);
			let error = await server.provisionRepository(repository).then(
				() => undefined,
				e => e as Error,
			);
			expect(error).toBeInstanceOf(MachineStoreRefusal);
			expect(error?.message).toContain("wasn't made by Chopin");
			await expect(
				server.ensureLogin(repository, repositoryLoginName(newRepository()), "p", inAWhile()),
			)
				.rejects.toThrow("is no login of the database");
		});
	});

	describe("launches' logins to their repositories' databases, end to end on PostgreSQL", () => {
		let setup = async (options: { aheadMs?: number } = {}) => {
			let shift = options.aheadMs ?? 0;
			let storage = new MemoryStorage();
			await storage.migrate();
			let userId = await owner(storage);
			let lease = await testLease(storage);
			let ended = new Set<string>();
			let stores = new RepositoryStores({
				writer: () => true,
				storage,
				lease: () => lease,
				machineMay: storedMachineMay(storage.machines),
				server,
				key: new Uint8Array(32).fill(9),
				clock: () => new Date(Date.now() + shift),
				live: async record =>
					record.slot.kind === "run" ? !ended.has(record.slot.runId) : undefined,
			});
			/** The document each pool machine is leased as the runner of, which its launches are of. */
			let documents = new Map<string, string>();
			/** A pool machine leased as a document's runner, as the line leases one. */
			let paired = async () => {
				let input = machine(userId, {
					id: crypto.randomUUID(),
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
				});
				delete input.credentials;
				await storage.machines.create(input);
				let document = crypto.randomUUID();
				let runner = { key: runnerKey(document, userId), document, userId };
				expect(await storage.machines.lease(lease, input.id, runner, new Date())).toBe(true);
				documents.set(input.id, document);
				return input.id;
			};
			/** A run of a machine's document, on that machine now, as the route checks. */
			let run = (machineId: string, repositoryId: string, runId = crypto.randomUUID()) => ({
				machineId,
				repositoryId,
				slot: { kind: "run" as const, documentId: documents.get(machineId)!, runId },
				current: async () => true,
			});
			let repository = () => {
				let id = crypto.randomUUID();
				repositories.push(repositoryStoreName(id));
				return { id, database: repositoryStoreName(id) };
			};
			/** Moves Chopin's clock on, as time passes for it. */
			let later = (ms: number) => {
				shift += ms;
			};
			return { storage, stores, paired, repository, run, documents, ended, later };
		};

		test("let launches of two repositories reach those two alone, and lose each on its own", async () => {
			let { stores, paired, repository, run, ended } = await setup();
			let laptop = await paired();
			let tablet = await paired();
			let desktop = await paired();
			let a = repository();
			let b = repository();
			let c = repository();
			let onA = await stores.open(run(laptop, a.id));
			let onB = run(tablet, b.id);
			let loginB = await stores.open(onB);
			await stores.open(run(desktop, c.id));
			expect(await connectAs(onA.login, onA.password, a.database)).toBe(a.database);
			expect(await connectAs(loginB.login, loginB.password, b.database)).toBe(b.database);
			for (let other of [b.database, c.database]) {
				expect(await refusedCode(connectAs(onA.login, onA.password, other))).toBe("42501");
			}
			for (let other of [a.database, c.database]) {
				expect(await refusedCode(connectAs(loginB.login, loginB.password, other))).toBe("42501");
			}
			expect(await stores.end(laptop, onA.login)).toBe(true);
			expect(await refusedCode(connectAs(onA.login, onA.password, a.database))).not.toBe(
				"connected",
			);
			expect(await connectAs(loginB.login, loginB.password, b.database)).toBe(b.database);
			ended.add(onB.slot.runId);
			await stores.sweep();
			expect(await refusedCode(connectAs(loginB.login, loginB.password, b.database))).not.toBe(
				"connected",
			);
			expect((await server.repositoryLogins()).find(role => role.login === loginB.login)?.state)
				.toBe("retired");
		});

		test("let a run's login connect until its run ends, and no longer", async () => {
			let { stores, paired, repository, run } = await setup();
			let laptop = await paired();
			let a = repository();
			let launch = run(laptop, a.id);
			let login = await stores.open(launch);
			expect(await connectAs(login.login, login.password, a.database)).toBe(a.database);
			await stores.runEnded(launch.slot.runId);
			expect(await refusedCode(connectAs(login.login, login.password, a.database))).not.toBe(
				"connected",
			);
			// Told again, as a run's end can be, it changes nothing more.
			await stores.runEnded(launch.slot.runId);
		});

		test("let a launch on a second machine resume an Atomic session a first machine's launch wrote", async () => {
			let { stores, paired, repository, run, documents } = await setup();
			let laptop = await paired();
			let desktop = await paired();
			let a = repository();
			let first = await stores.open(run(laptop, a.id));
			let id = crypto.randomUUID();
			await keepSession(first.url, first.password, id);
			await stores.end(laptop, first.login);
			let later = await stores.open({
				machineId: desktop,
				repositoryId: a.id,
				slot: { kind: "planner", documentId: documents.get(desktop)! },
			});
			expect(later.login).not.toBe(first.login);
			let opened = await atomicSessions(later.url, later.password);
			try {
				expect(await opened.store.readHeader(id)).toBeTruthy();
			} finally {
				await opened.close();
			}
		});

		test(
			"keep a run's login across its deadlines while the run keeps writing, and drop it once it stops asking",
			async () => {
				// Each deadline 3 seconds off, not an hour.
				let { stores, paired, repository, run, later } = await setup({
					aheadMs: 3_000 - REPOSITORY_LOGIN_MS.run,
				});
				let laptop = await paired();
				let a = repository();
				let launch = run(laptop, a.id);
				let login = await stores.open(launch);
				let first = asRole(login.login, login.password, a.database);
				try {
					await first.unsafe("CREATE TABLE atomic.writes (at timestamptz NOT NULL)");
				} finally {
					await first.close();
				}
				let until = Date.now() + 8_000;
				let failures: string[] = [];
				let writes = 0;
				let renewing = (async () => {
					while (Date.now() < until) {
						await Bun.sleep(1_000);
						let renewed = await stores.open(launch);
						expect(renewed.login).toBe(login.login);
						expect(renewed.password).toBe(login.password);
					}
				})();
				while (Date.now() < until) {
					// A new connection each time, as an Atomic whose pool closed its idle ones opens.
					let client = asRole(login.login, login.password, a.database);
					try {
						await client`INSERT INTO atomic.writes VALUES (now())`;
						writes++;
					} catch (error) {
						failures.push(String((error as { errno?: string }).errno ?? error));
					} finally {
						await client.close().catch(() => {});
					}
					await Bun.sleep(250);
				}
				await renewing;
				expect(failures).toEqual([]);
				expect(writes).toBeGreaterThan(10);
				let held = asRole(login.login, login.password, a.database);
				try {
					await held`SELECT 1`;
					await Bun.sleep(3_500);
					expect(await refusedCode(connectAs(login.login, login.password, a.database))).toBe(
						"28P01",
					);
					// Just after Chopin starts, a launch whose deadline passed while it was away keeps its
					// sessions.
					await stores.sweep();
					expect(await held`SELECT 1`).toBeTruthy();
					later(LAPSE_GRACE_MS);
					await stores.sweep();
					expect(await refusedCode(held`SELECT 1`)).not.toBe("connected");
				} finally {
					await held.close().catch(() => {});
				}
				expect((await server.repositoryLogins()).find(role => role.login === login.login)?.state)
					.toBe("suspended");
				let back = await stores.open(launch);
				expect(back.login).toBe(login.login);
				expect(await connectAs(back.login, back.password, a.database)).toBe(a.database);
				await stores.end(laptop, back.login);
			},
			30_000,
		);
	});

	describe("a machine's database login on PostgreSQL", () => {
		test("connects to the machine's own database and to no other", async () => {
			let role = newRole();
			let other = newRole();
			let password = newStorePassword();
			let otherPassword = newStorePassword();
			await server.provision(role, password);
			await server.provision(other, otherPassword);
			expect(await connectAs(role, password, role)).toBe(role);
			let [own] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
			for (let name of ["postgres", "template1", own!.name, other]) {
				expect(await refusedCode(connectAs(role, password, name))).toBe("42501");
			}
			expect(await refusedCode(connectAs(other, otherPassword, role))).toBe("42501");
			expect(await refusedCode(connectAs(other, password, other))).toBe("28P01");
			expect(server.loginUrl(role)).toContain(`${role}@`);
			expect(new URL(server.loginUrl(role)).password).toBe("");
		});

		test("can't create roles or databases, own its database, or let anyone else in", async () => {
			let role = newRole();
			let other = newRole();
			let password = newStorePassword();
			let otherPassword = newStorePassword();
			await server.provision(role, password);
			await server.provision(other, otherPassword);
			let [attributes] = await sql<Record<string, boolean>[]>`
				SELECT rolsuper, rolcreaterole, rolcreatedb, rolreplication, rolbypassrls, rolcanlogin
				FROM pg_roles WHERE rolname = ${role}
			`;
			expect(attributes).toEqual({
				rolsuper: false,
				rolcreaterole: false,
				rolcreatedb: false,
				rolreplication: false,
				rolbypassrls: false,
				rolcanlogin: true,
			});
			let [owner] = await sql<{ owner: string; me: string }[]>`
				SELECT pg_get_userbyid(datdba) AS owner, current_user AS me FROM pg_database
				WHERE datname = ${role}
			`;
			expect(owner!.owner).toBe(owner!.me);
			let [owned] = await sql<{ count: number }[]>`
				SELECT count(*)::int AS count FROM pg_database WHERE pg_get_userbyid(datdba) = ${role}
			`;
			expect(owned!.count).toBe(0);
			let client = asRole(role, password);
			try {
				expect(await refusedCode(client.unsafe(`CREATE ROLE "${role}_x"`))).toBe("42501");
				expect(await refusedCode(client.unsafe(`CREATE DATABASE "${role}_x"`))).toBe("42501");
				let [before] = await sql<{ acl: string }[]>`
					SELECT datacl::text AS acl FROM pg_database WHERE datname = ${role}
				`;
				await client.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO "${other}"`).catch(() => {});
				await client.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO PUBLIC`).catch(() => {});
				let [after] = await sql<{ acl: string }[]>`
					SELECT datacl::text AS acl FROM pg_database WHERE datname = ${role}
				`;
				expect(after).toEqual(before!);
				expect(await refusedCode(connectAs(other, otherPassword, role))).toBe("42501");
				expect(await refusedCode(client.unsafe("CREATE TABLE public.kept (id int)"))).toBe("42501");
			} finally {
				await client.close();
			}
		});

		test("opens Atomic's sessions as the machine's role, its tables in its own schema", async () => {
			let role = newRole();
			let password = newStorePassword();
			await server.provision(role, password);
			let db = await openPostgresDatabase({
				url: server.loginUrl(role),
				password,
				maxConnections: 2,
			});
			let agentDir = mkdtempSync(join(tmpdir(), "machine-store-atomic-"));
			try {
				let context = { agentDir, domain: "sessions" } as StorageOpenContext;
				let store = await new StorageProvider().openSessionStore(
					{ kind: "database", database: db },
					context,
				);
				await (store as { close?: () => Promise<void> }).close?.();
				let client0 = asRole(role, password);
				let tables = await client0<{ owner: string }[]>`
					SELECT DISTINCT tableowner AS owner FROM pg_tables WHERE schemaname = 'atomic'
				`;
				let trigrams = await client0<{ name: string }[]>`
					SELECT indexname AS name FROM pg_indexes
					WHERE schemaname = 'atomic' AND indexdef LIKE '%extensions.gin_trgm_ops%'
				`;
				expect(trigrams.length).toBeGreaterThan(0);
				expect(
					await refusedCode(
						client0.unsafe("CREATE FUNCTION extensions.f() RETURNS int AS 'SELECT 1' LANGUAGE sql"),
					),
				)
					.toBe("42501");
				await client0.close();
				let client = asRole(role, password);
				try {
					let [count] = await client<{ count: number }[]>`
						SELECT count(*)::int AS count FROM information_schema.tables WHERE table_schema = 'atomic'
					`;
					expect(count!.count).toBeGreaterThan(0);
				} finally {
					await client.close();
				}
				expect([...tables]).toEqual([{ owner: role }]);
			} finally {
				await db.close();
				rmSync(agentDir, { recursive: true, force: true });
			}
		});

		test("returns the same login on every provision and only a rotation changes it", async () => {
			let role = newRole();
			let first = newStorePassword();
			await server.provision(role, first);
			await server.provision(role, first);
			expect(await server.accepts(role, first)).toBe(true);
			let open = asRole(role, first);
			await open`SELECT 1`;
			let second = newStorePassword();
			await server.setPassword(role, second);
			expect(await server.accepts(role, first)).toBe(false);
			expect(await server.accepts(role, second)).toBe(true);
			expect(await refusedCode(open`SELECT 1`)).not.toBe("connected");
			await open.close().catch(() => {});
		});

		test("finishes a partly made database before anyone can connect to it", async () => {
			let role = newRole();
			let other = newRole();
			let otherPassword = newStorePassword();
			await server.provision(other, otherPassword);
			await sql.unsafe(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
			await sql.unsafe(`COMMENT ON ROLE "${role}" IS '${CREATING_DATABASE_MARK}'`);
			await sql.unsafe(`CREATE DATABASE "${role}" ALLOW_CONNECTIONS false`);
			await sql.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO PUBLIC`);
			await sql.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO "${other}"`);
			expect(await refusedCode(connectAs(other, otherPassword, role))).not.toBe("connected");
			let password = newStorePassword();
			await server.provision(role, password);
			expect(await connectAs(role, password, role)).toBe(role);
			expect(await refusedCode(connectAs(other, otherPassword, role))).toBe("42501");
			let [acl] = await sql<{ acl: string }[]>`
				SELECT datacl::text AS acl FROM pg_database WHERE datname = ${role}
			`;
			expect(acl!.acl).not.toContain(other);
			expect(acl!.acl).not.toMatch(/[{,]=/);
			let [marks] = await sql<{ role: string; database: string }[]>`
				SELECT shobj_description(r.oid, 'pg_authid') AS role,
					shobj_description(d.oid, 'pg_database') AS database
				FROM pg_roles r JOIN pg_database d ON d.datname = r.rolname WHERE r.rolname = ${role}
			`;
			expect(marks).toEqual({ role: MANAGED_ROLE_MARK, database: MANAGED_ROLE_MARK });
		});

		test("leaves an administrator's database it didn't make alone, even under a machine's name", async () => {
			let role = newRole();
			let password = newStorePassword();
			await sql.unsafe(`CREATE ROLE "${role}" NOLOGIN NOINHERIT`);
			await sql.unsafe(`COMMENT ON ROLE "${role}" IS '${MANAGED_ROLE_MARK}'`);
			await sql.unsafe(`CREATE DATABASE "${role}"`);
			let read = async () => {
				let [found] = await sql<{ open: boolean; acl: string | null; comment: string | null }[]>`
					SELECT datallowconn AS open, datacl::text AS acl,
						shobj_description(oid, 'pg_database') AS comment
					FROM pg_database WHERE datname = ${role}
				`;
				return found;
			};
			let before = await read();
			await expect(server.provision(role, password)).rejects.toThrow("wasn't made by Chopin");
			await expect(server.setPassword(role, password)).rejects.toThrow("wasn't made by Chopin");
			await server.disable(role);
			await server.drop(role);
			expect(await read()).toEqual(before!);
			let [login] = await sql<{ login: boolean }[]>`
				SELECT rolcanlogin AS login FROM pg_roles WHERE rolname = ${role}
			`;
			expect(login?.login ?? false).toBe(false);
		});

		test("rotates no login whose database lets its role grant CONNECT onward", async () => {
			let role = newRole();
			let other = newRole();
			let password = newStorePassword();
			let otherPassword = newStorePassword();
			await server.provision(role, password);
			await server.provision(other, otherPassword);
			await sql.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO "${role}" WITH GRANT OPTION`);
			let next = newStorePassword();
			await expect(server.setPassword(role, next)).rejects.toThrow("may grant it to others");
			expect(await server.accepts(role, next)).toBe(false);
			await sql.unsafe(`REVOKE GRANT OPTION FOR CONNECT ON DATABASE "${role}" FROM "${role}"`);
			await sql.unsafe(`GRANT TEMPORARY ON DATABASE "${role}" TO "${role}"`);
			await expect(server.setPassword(role, next)).rejects.toThrow("more than CONNECT");
			await server.provision(role, password);
			await server.setPassword(role, next);
			let client = asRole(role, next);
			try {
				await client.unsafe(`GRANT CONNECT ON DATABASE "${role}" TO "${other}"`).catch(() => {});
			} finally {
				await client.close();
			}
			expect(await refusedCode(connectAs(other, otherPassword, role))).toBe("42501");
		});

		test("refuses a role or database that isn't the managed one, and never enables its login", async () => {
			let privileged = newRole();
			await sql.unsafe(`CREATE ROLE "${privileged}" NOLOGIN CREATEDB`);
			await expect(server.provision(privileged, newStorePassword())).rejects.toThrow(
				"can create databases",
			);
			let member = newRole();
			let group = `${member}_group`;
			await sql.unsafe(`CREATE ROLE "${group}" NOLOGIN`);
			await sql.unsafe(`CREATE ROLE "${member}" NOLOGIN IN ROLE "${group}"`);
			await expect(server.provision(member, newStorePassword())).rejects.toThrow(
				"is a member of another role",
			);
			let elsewhere = newRole();
			let [own] = await sql<{ name: string }[]>`SELECT current_database() AS name`;
			await sql.unsafe(`CREATE ROLE "${elsewhere}" NOLOGIN`);
			await sql.unsafe(`GRANT CONNECT ON DATABASE "${own!.name}" TO "${elsewhere}"`);
			await expect(server.provision(elsewhere, newStorePassword())).rejects.toThrow(
				"has privileges on another database",
			);
			await sql.unsafe(`REVOKE CONNECT ON DATABASE "${own!.name}" FROM "${elsewhere}"`);
			let foreign = newRole();
			await sql.unsafe(`CREATE ROLE "${foreign}" NOLOGIN`);
			await sql.unsafe(`CREATE DATABASE "${foreign}" OWNER "${foreign}"`);
			let refusal = await server.provision(foreign, newStorePassword()).catch(error => error);
			expect(refusal).toBeInstanceOf(MachineStoreRefusal);
			let logins = await sql<{ name: string }[]>`
				SELECT rolname AS name FROM pg_roles
				WHERE rolname IN ${sql([privileged, member, elsewhere, foreign])} AND rolcanlogin
			`;
			expect([...logins]).toEqual([]);
			await sql.unsafe(`DROP ROLE "${group}"`).catch(() => {});
		});

		test("refuses a login other roles are members of, as they would share its access", async () => {
			let role = newRole();
			let reader = newRole();
			let password = newStorePassword();
			let readerPassword = newStorePassword();
			await server.provision(role, password);
			await sql.unsafe(
				`CREATE ROLE "${reader}" LOGIN PASSWORD '${readerPassword}' IN ROLE "${role}"`,
			);
			await expect(server.provision(role, password)).rejects.toThrow("has other roles as members");
			await expect(server.setPassword(role, newStorePassword())).rejects.toThrow(
				"has other roles as members",
			);
			expect(await server.accepts(role, password)).toBe(true);
		});

		test("refuses an unmarked role, and leaves a foreign role and database alone when cleaning up", async () => {
			let foreign = newRole();
			let foreignPassword = newStorePassword();
			await sql.unsafe(`CREATE ROLE "${foreign}" LOGIN PASSWORD '${foreignPassword}'`);
			await sql.unsafe(`CREATE DATABASE "${foreign}" OWNER "${foreign}"`);
			await expect(server.provision(foreign, newStorePassword())).rejects.toThrow(
				"wasn't made by Chopin",
			);
			await server.disable(foreign);
			await server.drop(foreign);
			let [kept] = await sql<{ login: boolean; open: boolean; owner: string }[]>`
				SELECT r.rolcanlogin AS login, d.datallowconn AS open, pg_get_userbyid(d.datdba) AS owner
				FROM pg_roles r JOIN pg_database d ON d.datname = r.rolname WHERE r.rolname = ${foreign}
			`;
			expect(kept).toEqual({ login: true, open: true, owner: foreign });
			expect(await connectAs(foreign, foreignPassword, foreign)).toBe(foreign);

			let unmarked = newRole();
			await sql.unsafe(`CREATE ROLE "${unmarked}" NOLOGIN`);
			await expect(server.provision(unmarked, newStorePassword())).rejects.toThrow(
				"wasn't made by Chopin",
			);
		});

		// Creating and dropping its databases waits on a checkpoint, seconds long on a busy runner.
		test(
			"turns no login on while a database its administrator can't close lets roles connect",
			async () => {
				let suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
				let administrator = `store_admin_${suffix}`;
				let control = `store_control_${suffix}`;
				let unrelated = `unrelated_database_${suffix}`;
				let administratorPassword = newStorePassword();
				await sql.unsafe(
					`CREATE ROLE "${administrator}" LOGIN CREATEROLE CREATEDB PASSWORD '${administratorPassword}'`,
				);
				await sql.unsafe(`CREATE DATABASE "${control}" OWNER "${administrator}"`);
				await sql.unsafe(`CREATE DATABASE "${unrelated}"`);
				// It may connect to every database, as a managed service's administrator does, but owns only
				// its own, and every database but the unrelated one is closed to PUBLIC.
				let open = await sql<{ name: string }[]>`
				SELECT datname AS name FROM pg_database
				WHERE datallowconn AND datname NOT IN ${sql([control, unrelated])}
			`;
				for (let { name } of open) {
					await sql.unsafe(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
					await sql.unsafe(`GRANT CONNECT ON DATABASE "${name}" TO "${administrator}"`);
				}
				await sql.unsafe(`GRANT CONNECT ON DATABASE "${unrelated}" TO "${administrator}"`);
				let url = new URL(database!);
				url.username = administrator;
				url.password = "";
				url.pathname = `/${control}`;
				let limited = new PostgresMachineStoreServer({
					url: url.href,
					password: administratorPassword,
				});
				let role = newRole();
				let password = newStorePassword();
				try {
					let refusal = await limited.provision(role, password).then(
						() => undefined,
						(error: unknown) => error,
					);
					expect(refusal).toBeInstanceOf(MachineStoreRefusal);
					expect((refusal as Error).message).toContain(unrelated);
					expect(await refusedCode(connectAs(role, password, unrelated))).not.toBe("connected");
					expect(await refusedCode(connectAs(role, password, role))).not.toBe("connected");
					// Once its owner closes it, the same administrator turns the login on.
					await sql.unsafe(`REVOKE CONNECT ON DATABASE "${unrelated}" FROM PUBLIC`);
					await limited.provision(role, password);
					expect(await connectAs(role, password, role)).toBe(role);
					expect(await refusedCode(connectAs(role, password, unrelated))).toBe("42501");
				} finally {
					await limited.close();
					for (let name of [role]) {
						await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
						await sql.unsafe(`DROP ROLE IF EXISTS "${name}"`).catch(() => {});
					}
					for (let name of [control, unrelated]) {
						await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
					}
					for (let { name } of open) {
						await sql.unsafe(`REVOKE CONNECT ON DATABASE "${name}" FROM "${administrator}"`).catch(
							() => {},
						);
					}
					await sql.unsafe(`DROP ROLE IF EXISTS "${administrator}"`).catch(() => {});
				}
			},
			30_000,
		);

		// Creating and dropping its databases waits on a checkpoint, seconds long on a busy runner.
		test(
			"leaves alone the databases a service keeps open to every role, once its operator names them",
			async () => {
				let suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
				let administrator = `store_admin_${suffix}`;
				let control = `store_control_${suffix}`;
				let provider = `provider_${suffix}`;
				let health = `provider_health_${suffix}`;
				let maintenance = `provider_maintenance_${suffix}`;
				let administratorPassword = newStorePassword();
				await sql.unsafe(
					`CREATE ROLE "${administrator}" LOGIN CREATEROLE CREATEDB PASSWORD '${administratorPassword}'`,
				);
				await sql.unsafe(`CREATE ROLE "${provider}" NOLOGIN`);
				await sql.unsafe(`CREATE DATABASE "${control}" OWNER "${administrator}"`);
				// The service's own databases, which every role may connect to and its operator can't close.
				await sql.unsafe(`CREATE DATABASE "${health}" OWNER "${provider}"`);
				await sql.unsafe(`CREATE DATABASE "${maintenance}" OWNER "${provider}"`);
				let open = await sql<{ name: string }[]>`
				SELECT datname AS name FROM pg_database
				WHERE datallowconn AND datname NOT IN ${sql([control, health, maintenance])}
			`;
				for (let { name } of open) {
					await sql.unsafe(`REVOKE CONNECT ON DATABASE "${name}" FROM PUBLIC`);
					await sql.unsafe(`GRANT CONNECT ON DATABASE "${name}" TO "${administrator}"`);
				}
				let url = new URL(database!);
				url.username = administrator;
				url.password = "";
				url.pathname = `/${control}`;
				let limited = (openDatabases?: string[]) =>
					new PostgresMachineStoreServer({
						url: url.href,
						password: administratorPassword,
						...(openDatabases ? { openDatabases } : {}),
					});
				let unnamed = limited();
				let named = limited([health, maintenance]);
				let role = newRole();
				let other = newRole();
				let password = newStorePassword();
				let otherPassword = newStorePassword();
				try {
					let refusal = await unnamed.provision(role, password).catch((error: Error) => error);
					expect(refusal).toBeInstanceOf(MachineStoreRefusal);
					expect((refusal as Error).message).toContain(`${health} and ${maintenance}`);
					expect((refusal as Error).message).toContain("MACHINE_STORE_OPEN_DATABASES");
					expect(await refusedCode(connectAs(role, password, role))).not.toBe("connected");

					await named.provision(role, password);
					await named.provision(other, otherPassword);
					expect(await connectAs(role, password, role)).toBe(role);
					for (let name of [health, maintenance]) {
						expect(await connectAs(role, password, name)).toBe(role);
					}
					for (let name of ["postgres", "template1", control, other]) {
						expect(await refusedCode(connectAs(role, password, name))).toBe("42501");
					}
					let inside = asRole(role, password);
					try {
						let [trigrams] = await inside<{ schema: string }[]>`
						SELECT n.nspname AS schema FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace
						WHERE e.extname = 'pg_trgm'
					`;
						expect(trigrams).toEqual({ schema: "extensions" });
					} finally {
						await inside.close();
					}

					let mistaken = limited([health, other]);
					try {
						await expect(mistaken.provision(newRole(), newStorePassword())).rejects.toThrow(
							`MACHINE_STORE_OPEN_DATABASES names ${other}`,
						);
					} finally {
						await mistaken.close();
					}
				} finally {
					await unnamed.close();
					await named.close();
					for (let name of [role, other]) {
						await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
						await sql.unsafe(`DROP ROLE IF EXISTS "${name}"`).catch(() => {});
					}
					for (let name of [control, health, maintenance]) {
						await sql.unsafe(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`).catch(() => {});
					}
					for (let { name } of open) {
						await sql.unsafe(`REVOKE CONNECT ON DATABASE "${name}" FROM "${administrator}"`).catch(
							() => {},
						);
					}
					for (let name of [administrator, provider]) {
						await sql.unsafe(`DROP ROLE IF EXISTS "${name}"`).catch(() => {});
					}
				}
			},
			30_000,
		);

		test("turns off, at the next sweep, a login a database opened to every role since lets in", async () => {
			let suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
			let reports = `reports_${suffix}`;
			let storage = new MemoryStorage();
			await storage.migrate();
			let stores = new MachineStores({ storage, server, clock: () => new Date() });
			let named = new PostgresMachineStoreServer({ ...admin, openDatabases: [reports] });
			let leaving = new MachineStores({ storage, server: named, clock: () => new Date() });
			let userId = await owner(storage);
			/** A person's machine with the login it was given while people paired machines, on. */
			let pair = async () => {
				let id = crypto.randomUUID();
				await storage.machines.create(machine(userId, { id }));
				let role = machineStoreName(id);
				roles.push(role);
				let password = newStorePassword();
				await storage.machineDatabases.claim({
					machineId: id,
					role,
					revision: 1,
					ciphertext: crypto.getRandomValues(new Uint8Array(48)),
					state: "ready",
					updatedAt: new Date(),
				});
				await server.provision(role, password);
				return { id, role, password };
			};
			let laptop = await pair();
			let desk = await pair();
			try {
				let login = { password: laptop.password };
				let role = laptop.role;
				let deskRole = desk.role;
				await stores.sweep();
				expect(await connectAs(role, login.password, role)).toBe(role);

				// A database made since, open to every role as PostgreSQL makes one.
				await sql.unsafe(`CREATE DATABASE "${reports}"`);
				await sql.unsafe(`GRANT CONNECT ON DATABASE "${reports}" TO PUBLIC`);
				expect(await connectAs(role, login.password, reports)).toBe(role);
				expect(await server.reaching([role, deskRole, "m_nobody"])).toEqual(
					new Map([[role, [reports]], [deskRole, [reports]]]),
				);
				expect(await named.reaching([role, deskRole])).toEqual(new Map());

				// Named in MACHINE_STORE_OPEN_DATABASES, it is left to the service.
				await leaving.sweep();
				expect(await connectAs(role, login.password, role)).toBe(role);
				expect(await connectAs(role, login.password, reports)).toBe(role);
				expect((await storage.machineDatabases.get(laptop.id))?.state).toBe("ready");

				// Not named, the next sweep turns both logins off and says which database let them in.
				await stores.sweep();
				expect(await refusedCode(connectAs(role, login.password, reports))).toBe("28000");
				expect(await refusedCode(connectAs(role, login.password, role))).toBe("28000");
				let logins = await sql<{ name: string }[]>`
					SELECT rolname AS name FROM pg_roles WHERE rolname IN ${
					sql([role, deskRole])
				} AND rolcanlogin
				`;
				expect([...logins]).toEqual([]);
				for (let id of [laptop.id, desk.id]) {
					expect(await storage.machineDatabases.get(id)).toMatchObject({
						state: "failed",
						failure: expect.stringContaining(`database ${reports} let this machine connect`),
					});
				}
				expect(await server.reaching([role, deskRole])).toEqual(new Map());
			} finally {
				await named.close();
				await sql.unsafe(`DROP DATABASE IF EXISTS "${reports}" WITH (FORCE)`).catch(() => {});
			}
		});

		test("turns off a login it made even after someone widened it", async () => {
			let role = newRole();
			let password = newStorePassword();
			await server.provision(role, password);
			await sql.unsafe(`ALTER ROLE "${role}" CREATEDB`);
			await expect(server.setPassword(role, newStorePassword())).rejects.toThrow(
				"can create databases",
			);
			await server.disable(role);
			expect(await refusedCode(connectAs(role, password, role))).not.toBe("connected");
		});

		test("stops new connections once turned off, and drops the database and role", async () => {
			let role = newRole();
			let password = newStorePassword();
			await server.provision(role, password);
			let open = asRole(role, password);
			await open`SELECT 1`;
			await server.disable(role);
			expect(await refusedCode(connectAs(role, password, role))).toBe("28000");
			expect(await server.accepts(role, password)).toBe(false);
			expect(await refusedCode(open`SELECT 1`)).not.toBe("connected");
			await open.close().catch(() => {});
			await server.drop(role);
			let left = await sql`
				SELECT 1 FROM pg_roles WHERE rolname = ${role}
				UNION ALL SELECT 1 FROM pg_database WHERE datname = ${role}
			`;
			expect(left.length).toBe(0);
		});

		test("sends PostgreSQL only a verifier, never the password", async () => {
			let proxy = await recordingProxy(database!);
			let recorded = new PostgresMachineStoreServer(administrator(proxy.url));
			try {
				let role = newRole();
				let password = newStorePassword();
				await recorded.provision(role, password);
				let next = newStorePassword();
				await recorded.setPassword(role, next);
				expect(await recorded.accepts(role, next)).toBe(true);
				let sent = proxy.sent();
				expect(sent).toContain("SCRAM-SHA-256$4096:");
				expect(sent).not.toContain(password);
				expect(sent).not.toContain(next);
				let [stored] = await sql<{ verifier: string }[]>`
					SELECT rolpassword AS verifier FROM pg_authid WHERE rolname = ${role}
				`;
				expect(stored!.verifier).toStartWith("SCRAM-SHA-256$4096:");
			} finally {
				await recorded.close();
				await proxy.close();
			}
		});

		test("turns off a person's machine's login, whatever its id, as the machine is revoked", async () => {
			let storage = new MemoryStorage();
			await storage.migrate();
			let stores = new MachineStores({ storage, server, clock: () => new Date() });
			let lease = await testLease(storage);
			let machines = new Machines(storage, () => new Date(), {
				lease: () => lease,
				revoked: id => stores.disable(id),
			});
			let userId = await owner(storage);
			/** A person's machine with the login it was given while people paired machines, on. */
			let pair = async (id: string) => {
				await storage.machines.create(machine(userId, { id }));
				let role = machineStoreName(id);
				roles.push(role);
				let password = newStorePassword();
				await storage.machineDatabases.claim({
					machineId: id,
					role,
					revision: 1,
					ciphertext: crypto.getRandomValues(new Uint8Array(48)),
					state: "ready",
					updatedAt: new Date(),
				});
				await server.provision(role, password);
				return { id, role, password };
			};
			let laptop = await pair(crypto.randomUUID());
			let odd = await pair(`odd "machine"; DROP ROLE postgres; -- ${crypto.randomUUID()}`);
			expect(odd.role).toMatch(/^m_x[0-9a-f]{48}$/);
			expect(await connectAs(laptop.role, laptop.password, laptop.role)).toBe(laptop.role);
			expect(await refusedCode(connectAs(odd.role, odd.password, laptop.role))).toBe("42501");
			expect(await machines.revoke(laptop.id, userId)).toBe(true);
			expect(await refusedCode(connectAs(laptop.role, laptop.password, laptop.role))).not.toBe(
				"connected",
			);
			expect(await connectAs(odd.role, odd.password, odd.role)).toBe(odd.role);
		});

		test("says plainly when it can't reach the server, without its password", async () => {
			let unreachable = new PostgresMachineStoreServer({
				url: "postgresql://admin@127.0.0.1:9/postgres?sslmode=disable",
				password: "administrator-secret",
			});
			try {
				let error = await unreachable.provision(newRole(), "machine-secret-password").then(
					() => undefined,
					(error: Error) => error,
				);
				expect(error).toBeInstanceOf(MachineStoreRefusal);
				expect(error?.message).toContain("couldn't reach the database server at 127.0.0.1:9");
				expect(error?.message).not.toContain("secret");
			} finally {
				await unreachable.close();
			}
		});
	});
}
