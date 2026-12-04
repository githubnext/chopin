import { describe, expect, test } from "bun:test";

import { MachineCutoffError, Machines } from "../auth/machines";
import { machine, owner } from "../storage/machine-contract";
import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { machineStoreConfig } from "./config";
import { FakeMachineStoreServer as FakeServer } from "./fake-server.test-fixtures";
import { machineStoreName, REPOSITORY_DATABASE, REPOSITORY_LOGIN } from "./names";
import { PostgresMachineStoreServer } from "./server";
import { MachineStores } from "./service";

const DAY = 86_400_000;

/**
 * People's machines with the databases they were given while people paired machines, as they are
 * left on the server: each a login that is on, kept in storage as ready.
 */
async function setup(retentionMs?: number) {
	let storage = new MemoryStorage();
	await storage.migrate();
	let server = new FakeServer();
	let now = new Date("2026-01-02T03:04:05.000Z");
	let clock = () => now;
	let stores = new MachineStores({
		storage,
		server,
		clock,
		...(retentionMs === undefined ? {} : { retentionMs }),
	});
	let lease = await testLease(storage);
	let machines = new Machines(storage, clock, {
		lease: () => lease,
		revoked: id => stores.disable(id),
	});
	let userId = await owner(storage);
	/** A person's machine with its own database login, on. */
	let paired = async () => {
		let input = machine(userId, { id: crypto.randomUUID() });
		await storage.machines.create(input);
		let role = machineStoreName(input.id);
		let password = crypto.randomUUID();
		await storage.machineDatabases.claim({
			machineId: input.id,
			role,
			revision: 1,
			ciphertext: crypto.getRandomValues(new Uint8Array(48)),
			state: "ready",
			updatedAt: now,
		});
		await server.provision(role, password);
		return { id: input.id, role, password };
	};
	return {
		storage,
		server,
		stores,
		machines,
		userId,
		paired,
		advance: (ms: number) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

describe("people's machines' own database logins, as they are cleaned up", () => {
	test("turn a login off before a revocation returns, and drop it after the retention", async () => {
		let { server, stores, machines, userId, paired, advance } = await setup(30 * DAY);
		let laptop = await paired();
		expect(await machines.revoke(laptop.id, userId)).toBe(true);
		expect(server.enabled.has(laptop.role)).toBe(false);
		expect(await server.accepts(laptop.role, laptop.password)).toBe(false);
		await stores.sweep();
		expect(server.dropped.has(laptop.role)).toBe(false);
		advance(31 * DAY);
		await stores.sweep();
		expect(server.dropped.has(laptop.role)).toBe(true);
	});

	test("turn off at a sweep the login of a machine revoked with no word to it, as all people's machines are", async () => {
		let { storage, server, stores, userId, paired } = await setup();
		let laptop = await paired();
		await storage.machines.revoke(await testLease(storage), laptop.id, userId, new Date());
		expect(server.enabled.has(laptop.role)).toBe(true);
		await stores.sweep();
		expect(server.enabled.has(laptop.role)).toBe(false);
		expect((await storage.machineDatabases.get(laptop.id))?.state).toBe("disabled");
	});

	test("refuse to call a revocation done until the login is off, and finish it later", async () => {
		let { server, stores, machines, userId, paired } = await setup();
		let laptop = await paired();
		let desk = await paired();
		server.refuse = "Chopin couldn't reach the database server";
		let refused = await machines.revoke(laptop.id, userId).catch(error => error);
		expect(refused).toBeInstanceOf(MachineCutoffError);
		expect(refused.reason).toBe("Chopin couldn't reach the database server");
		expect(server.enabled.has(laptop.role)).toBe(true);
		await expect(machines.revoke(laptop.id, userId)).rejects.toBeInstanceOf(MachineCutoffError);
		delete server.refuse;
		expect(await machines.revoke(laptop.id, userId)).toBe(true);
		expect(server.enabled.has(laptop.role)).toBe(false);
		expect(await machines.revoke(laptop.id, "someone-else")).toBe(false);

		server.refuse = "Chopin couldn't reach the database server";
		await expect(machines.revoke(desk.id, userId)).rejects.toBeInstanceOf(MachineCutoffError);
		delete server.refuse;
		await stores.sweep();
		expect(server.enabled.has(desk.role)).toBe(false);
		await stores.sweep();
		expect(server.dropped.has(desk.role)).toBe(false);
	});

	test("turn off, at the next sweep, a login another database has since let in, and say which", async () => {
		let { storage, server, stores, paired } = await setup();
		let laptop = await paired();
		let desk = await paired();
		await stores.sweep();
		expect(server.enabled.has(laptop.role)).toBe(true);

		server.reaches.set(laptop.role, ["reports"]);
		server.read.length = 0;
		await stores.sweep();
		expect([...server.read[0] ?? []].sort()).toEqual([laptop.role, desk.role].sort());
		expect(server.enabled.has(laptop.role)).toBe(false);
		expect(await server.accepts(laptop.role, laptop.password)).toBe(false);
		expect(server.enabled.has(desk.role)).toBe(true);
		expect(await storage.machineDatabases.get(laptop.id)).toMatchObject({
			state: "failed",
			failure: expect.stringContaining("database reports"),
		});
		expect((await storage.machineDatabases.get(desk.id))?.state).toBe("ready");
		server.calls.length = 0;
		await stores.sweep();
		expect(server.calls).toEqual([]);
	});

	test("leave a login on when the database that let it in is closed before its turn", async () => {
		let { storage, server, stores, paired } = await setup();
		let laptop = await paired();
		server.reaches.set(laptop.role, ["reports"]);
		server.afterRead = () => {
			server.reaches.delete(laptop.role);
			delete server.afterRead;
		};
		await stores.sweep();
		expect(server.read.length).toBe(2);
		expect(server.enabled.has(laptop.role)).toBe(true);
		expect((await storage.machineDatabases.get(laptop.id))?.state).toBe("ready");
	});

	test("say a login is failing before turning it off, and turn it off at a later sweep if refused", async () => {
		let { storage, server, stores, paired } = await setup();
		let laptop = await paired();
		server.reaches.set(laptop.role, ["reports"]);

		let put = storage.machineDatabases.put.bind(storage.machineDatabases);
		storage.machineDatabases.put = async () => {
			throw new Error("storage is unavailable");
		};
		await stores.sweep();
		// Nothing recorded, so nothing turned off: a ready record must have a working login.
		expect(server.enabled.has(laptop.role)).toBe(true);
		expect((await storage.machineDatabases.get(laptop.id))?.state).toBe("ready");
		storage.machineDatabases.put = put;

		server.refuse = "Chopin couldn't reach the database server";
		await stores.sweep();
		expect(server.enabled.has(laptop.role)).toBe(true);
		expect((await storage.machineDatabases.get(laptop.id))?.state).toBe("failed");
		delete server.refuse;
		await stores.sweep();
		expect(server.enabled.has(laptop.role)).toBe(false);
	});

	test("check no revoked or turned-off machine's login, and no login at all when none is kept", async () => {
		let { server, stores, machines, userId, paired } = await setup();
		await stores.sweep();
		expect(server.read).toEqual([]);
		let laptop = await paired();
		let desk = await paired();
		expect(await machines.revoke(laptop.id, userId)).toBe(true);
		await stores.sweep();
		expect(server.read).toEqual([[desk.role]]);
	});
});

describe("what a pool machine is told of the database server", () => {
	test("names its host, port and TLS, as an administrator set them, and a user and database that are none of the administrator's, a machine's or a repository's", async () => {
		for (
			let [env, administrators] of [
				[
					{ MACHINE_STORE_URL: "postgresql://chopin@db.internal:6432/chopin?sslmode=verify-full" },
					["chopin"],
				],
				[
					{ MACHINE_STORE_URL: "postgres://admin@db.internal/postgres", PGDATABASE: "ops" },
					["admin", "postgres", "ops"],
				],
			] as const
		) {
			let config = machineStoreConfig(env)!;
			let stores = new MachineStores({
				storage: new MemoryStorage(),
				server: new PostgresMachineStoreServer(config),
				clock: () => new Date(),
			});
			try {
				let told = new URL(stores.serverOnly().url);
				let set = new URL(config.url);
				expect([told.hostname, told.port, told.searchParams.get("sslmode")]).toEqual([
					set.hostname,
					set.port,
					set.searchParams.get("sslmode"),
				]);
				for (let name of [told.username, told.pathname.slice(1)]) {
					expect(name).toBeTruthy();
					expect(administrators as readonly string[]).not.toContain(name);
					expect(name).not.toMatch(/^m_/);
					expect(name).not.toMatch(REPOSITORY_DATABASE);
					expect(name).not.toMatch(REPOSITORY_LOGIN);
				}
				expect(told.password).toBe("");
			} finally {
				await stores.close();
			}
		}
	});
});
