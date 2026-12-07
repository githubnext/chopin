import { describe, expect, test } from "bun:test";

import { keyVaultKeyId } from "../azure/key-vault";
import { machine, owner } from "../storage/machine-contract";
import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { credentialForm } from "../storage/credential-forms";
import { FakeMachineStoreServer as FakeServer } from "./fake-server.test-fixtures";
import { repositoryStoreName } from "./names";
import {
	LAPSE_GRACE_MS,
	REPOSITORY_LOGIN_MS,
	RepositoryStores,
	STALE_LOGIN_MS,
} from "./repositories";
import { runnerKey } from "../experiments/runner-key";
import { storedMachineMay } from "../testing/machine-may";
import { StorageError } from "../storage/errors";
import { WriterLease } from "../storage/writer-lease";
import { UNWRAPPED_FOR_MS } from "../auth/sealing";
import { MachineStoreRefusal } from "./server";

import type { RepositoryLoginSlot, StoredMachine, StoredRepositoryLogin } from "../storage/model";
import type { CredentialVault } from "../auth/sealing";
import type { LeaseStore } from "../storage/port";

const KEY = new Uint8Array(32).fill(7);
const MINUTE = 60_000;

/** One launch on a machine, in a repository; a run's is on that machine now. */
function launch<S extends RepositoryLoginSlot>(machineId: string, repositoryId: string, slot: S) {
	return slot.kind === "run"
		? { machineId, repositoryId, slot, current: async () => true }
		: { machineId, repositoryId, slot };
}

async function setup() {
	let storage = new MemoryStorage();
	await storage.migrate();
	let server = new FakeServer();
	let now = new Date("2026-01-02T03:04:05.000Z");
	server.clock = () => now;
	let ended = new Set<string>();
	let unknown = new Set<string>();
	let lease = await testLease(storage);
	let stores = new RepositoryStores({
		writer: () => true,
		storage,
		lease: () => lease,
		machineMay: storedMachineMay(storage.machines),
		server,
		key: KEY,
		clock: () => now,
		live: async (record: StoredRepositoryLogin) => {
			if (record.slot.kind !== "run") return undefined;
			if (unknown.has(record.slot.runId)) return undefined;
			return !ended.has(record.slot.runId);
		},
	});
	let userId = await owner(storage);
	/** A pool machine leased as `document`'s runner, for the person who asked for its work. */
	let paired = async (document: string) => {
		let input = machine(userId, {
			id: crypto.randomUUID(),
			owner: { kind: "pool" },
			repositories: [],
			autoRun: false,
		});
		delete input.credentials;
		await storage.machines.create(input);
		let runner = { key: runnerKey(document, userId), document, userId };
		expect(await storage.machines.lease(lease, input.id, runner, now)).toBe(true);
		return (await storage.machines.get(input.id)) as StoredMachine;
	};
	return {
		storage,
		server,
		stores,
		lease,
		paired,
		launch,
		ended,
		unknown,
		now: () => now,
		advance: (ms: number) => {
			now = new Date(now.getTime() + ms);
		},
	};
}

describe("repository database logins", () => {
	test("give a launch one login of its repository, the same on every ask, with a later deadline", async () => {
		let { server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let first = await stores.open(planner);
		let database = repositoryStoreName("repo-a");
		expect(first.url).toBe(
			`postgresql://${first.login}@db.example.com:5432/${database}?sslmode=verify-full`,
		);
		expect(first.login.startsWith(`${database}_`)).toBe(true);
		expect(first.expiresAt).toBe(now().getTime() + REPOSITORY_LOGIN_MS.planner);
		expect(server.admits(first.login, first.password, database, now())).toBe(true);
		advance(20 * MINUTE);
		let again = await stores.open(planner);
		expect(again.login).toBe(first.login);
		expect(again.password).toBe(first.password);
		expect(again.expiresAt).toBe(now().getTime() + REPOSITORY_LOGIN_MS.planner);
		expect(server.logins.get(first.login)!.validUntil.getTime()).toBe(again.expiresAt);
	});

	test("keep each launch in its own login to its own repository's database, ended independently", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-a");
		let desktop = await paired("doc-b");
		let a = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "doc-a", runId: "run-a" }),
		);
		let b = await stores.open(
			launch(desktop.id, "repo-b", { kind: "run", documentId: "doc-b", runId: "run-b" }),
		);
		let a2 = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-a" }),
		);
		let dbA = repositoryStoreName("repo-a");
		let dbB = repositoryStoreName("repo-b");
		expect(new Set([a.login, b.login, a2.login]).size).toBe(3);
		expect(server.admits(a.login, a.password, dbA, now())).toBe(true);
		expect(server.admits(a.login, a.password, dbB, now())).toBe(false);
		expect(server.admits(b.login, b.password, dbB, now())).toBe(true);
		expect(server.admits(b.login, b.password, dbA, now())).toBe(false);
		expect(await stores.end(laptop.id, a.login)).toBe(true);
		expect(server.admits(a.login, a.password, dbA, now())).toBe(false);
		expect(server.admits(a2.login, a2.password, dbA, now())).toBe(true);
		expect(server.admits(b.login, b.password, dbB, now())).toBe(true);
		expect(await stores.end(desktop.id, b.login)).toBe(true);
		expect(server.admits(a2.login, a2.password, dbA, now())).toBe(true);
	});

	test("let a machine end only its own launches' logins", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let desktop = await paired("doc-2");
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		expect(await stores.end(desktop.id, held.login)).toBe(false);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("give a run that moves to another machine a new login, and the machine it left none", async () => {
		let { storage, server, stores, paired, launch, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let first = await stores.open(launch(laptop.id, "repo-a", slot));
		// Its machine was lost and spent; the document's next runner takes the run.
		expect(await storage.machines.spend(lease, laptop.id, now())).toBe(true);
		let desktop = await paired("doc-1");
		let moved = await stores.open(launch(desktop.id, "repo-a", slot));
		let database = repositoryStoreName("repo-a");
		expect(moved.login).not.toBe(first.login);
		expect(server.admits(first.login, first.password, database, now())).toBe(false);
		expect(server.admits(moved.login, moved.password, database, now())).toBe(true);
		expect(await stores.end(laptop.id, moved.login)).toBe(false);
		expect(await stores.end(desktop.id, moved.login)).toBe(true);
	});

	test("never end the login of the machine a run moved to for an ask from the machine it left", async () => {
		let { storage, server, stores, paired, launch, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let stale = launch(laptop.id, "repo-a", slot);
		await stores.open(stale);
		expect(await storage.machines.spend(lease, laptop.id, now())).toBe(true);
		let desktop = await paired("doc-1");
		let moved = await stores.open(launch(desktop.id, "repo-a", slot));
		// The laptop's ask was let in while the run was still there, and is served only now.
		await expect(stores.open({ ...stale, current: async () => false })).rejects.toThrow(
			"Chopin no longer runs this launch on this machine",
		);
		expect(server.admits(moved.login, moved.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
		expect((await storage.repositoryLogins.get(moved.login))?.machineId).toBe(desktop.id);
	});

	test("end nothing of another machine's login for a run that leaves the asking machine as it asks", async () => {
		let { storage, server, stores, paired, launch, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		await stores.open(launch(laptop.id, "repo-a", slot));
		expect(await storage.machines.spend(lease, laptop.id, now())).toBe(true);
		let desktop = await paired("doc-1");
		let moved = await stores.open(launch(desktop.id, "repo-a", slot));
		// The laptop's ask finds the run there as it starts, and gone by the time it would end the
		// desktop's login.
		let checks = 0;
		let late = { ...launch(laptop.id, "repo-a", slot), current: async () => checks++ === 0 };
		await expect(stores.open(late)).rejects.toThrow(
			"Chopin no longer runs this launch on this machine",
		);
		expect(checks).toBe(2);
		expect(server.admits(moved.login, moved.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("neither renew nor make a run's login for an ask from a machine the run is no longer on", async () => {
		let { storage, server, stores, paired, launch, now, advance } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let first = await stores.open(launch(laptop.id, "repo-a", slot));
		let before = (await storage.repositoryLogins.get(first.login))!.expiresAt;
		advance(10 * MINUTE);
		// The run went to another machine, which hasn't asked yet; the laptop's ask comes late.
		let stale = { ...launch(laptop.id, "repo-a", slot), current: async () => false };
		await expect(stores.open(stale)).rejects.toThrow(
			"Chopin no longer runs this launch on this machine",
		);
		expect((await storage.repositoryLogins.get(first.login))?.expiresAt).toEqual(before);
		// Nor does one make a login where the slot has none.
		let other = { kind: "run" as const, documentId: "doc-1", runId: "run-2" };
		await expect(
			stores.open({ ...launch(laptop.id, "repo-a", other), current: async () => false }),
		).rejects.toThrow("Chopin no longer runs this launch on this machine");
		expect(await storage.repositoryLogins.bySlot(`run:run-2`)).toBeUndefined();
		expect(server.admits(first.login, first.password, repositoryStoreName("repo-a"), now()))
			.toBe(true);
	});

	test("end a run's login made while the run moved away, and only that one", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let other = await stores.open(launch(laptop.id, "repo-a", { ...slot, runId: "run-2" }));
		// The run is there as the ask starts, and gone by the time its login is made.
		let checks = 0;
		let moving = { ...launch(laptop.id, "repo-a", slot), current: async () => checks++ === 0 };
		await expect(stores.open(moving)).rejects.toThrow(
			"Chopin no longer runs this launch on this machine",
		);
		expect(checks).toBe(2);
		expect(await storage.repositoryLogins.bySlot(`run:run-1`)).toBeUndefined();
		expect(server.admits(other.login, other.password, repositoryStoreName("repo-a"), now()))
			.toBe(true);
	});

	test("end a run's renewed login when its last check fails, and hand nothing out", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let first = await stores.open(launch(laptop.id, "repo-a", slot));
		// The ask renews the login, and its last check can't say where the run is.
		let checks = 0;
		let unsure = {
			...launch(laptop.id, "repo-a", slot),
			current: async () => {
				if (checks++ === 0) return true;
				throw new Error("storage didn't answer");
			},
		};
		await expect(stores.open(unsure)).rejects.toThrow("storage didn't answer");
		expect(checks).toBe(2);
		expect(await storage.repositoryLogins.bySlot("run:run-1")).toBeUndefined();
		expect(server.admits(first.login, first.password, repositoryStoreName("repo-a"), now()))
			.toBe(false);
	});

	for (let last of ["refuses", "fails"] as const) {
		test(`leave a run's login alone when an ask whose last check ${last} finds it renewed after its own renewal`, async () => {
			let { storage, server, stores, paired, launch, now, lease } = await setup();
			let laptop = await paired("doc-1");
			let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
			let first = await stores.open(launch(laptop.id, "repo-a", slot));
			// The run is there as the ask starts; by its last check another Chopin process has renewed
			// the login after this ask did.
			let checks = 0;
			let moving = {
				...launch(laptop.id, "repo-a", slot),
				current: async () => {
					if (checks++ === 0) return true;
					let kept = (await storage.repositoryLogins.get(first.login))!;
					expect(
						await storage.repositoryLogins.put(
							lease,
							{ ...kept, revision: kept.revision + 1 },
							kept.revision,
						),
					).toBe(true);
					if (last === "fails") throw new Error("storage didn't answer");
					return false;
				},
			};
			await expect(stores.open(moving)).rejects.toThrow(
				last === "fails"
					? "storage didn't answer"
					: "Chopin no longer runs this launch on this machine",
			);
			expect(checks).toBe(2);
			expect(server.admits(first.login, first.password, repositoryStoreName("repo-a"), now()))
				.toBe(true);
			let again = await stores.open(launch(laptop.id, "repo-a", slot));
			expect(again.login).toBe(first.login);
			expect(again.password).toBe(first.password);
		});
	}

	test("end a run's login as the run ends, whichever machine holds it, and no other run's, once however often it is told", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let desktop = await paired("doc-2");
		let run = (machineId: string, documentId: string, runId: string) =>
			stores.open(launch(machineId, "repo-a", { kind: "run", documentId, runId }));
		let ending = await run(laptop.id, "doc-1", "run-1");
		let other = await run(desktop.id, "doc-2", "run-2");
		await stores.runEnded("run-1");
		await stores.runEnded("run-1");
		await stores.runEnded("run-3");
		let database = repositoryStoreName("repo-a");
		expect(await storage.repositoryLogins.bySlot("run:run-1")).toBeUndefined();
		expect(server.admits(ending.login, ending.password, database, now())).toBe(false);
		expect(server.admits(other.login, other.password, database, now())).toBe(true);
	});

	test("give a run that started again under its ID a login of its own, end the earlier attempt's, and leave the new one to its own end however late the earlier end comes", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let attempt = (n: number) =>
			launch(laptop.id, "repo-a", { kind: "run", documentId: "doc-1", runId: "run-1", attempt: n });
		let database = repositoryStoreName("repo-a");
		let first = await stores.open(attempt(1));
		// The run is retried, and its next attempt asks before the first attempt's end comes.
		let next = await stores.open(attempt(2));
		expect(next.login).not.toBe(first.login);
		expect(server.admits(first.login, first.password, database, now())).toBe(false);
		expect(server.admits(next.login, next.password, database, now())).toBe(true);
		await stores.runEnded("run-1", 1);
		expect(server.admits(next.login, next.password, database, now())).toBe(true);
		// An ask let in for the first attempt, answered after the run started again, gets nothing.
		await expect(stores.open(attempt(1))).rejects.toThrow(
			"Chopin no longer runs this launch on this machine",
		);
		expect(server.admits(next.login, next.password, database, now())).toBe(true);
		await stores.runEnded("run-1", 2);
		expect(server.admits(next.login, next.password, database, now())).toBe(false);
	});

	test("end a run's login only after an ask under way for it, and the login that ask handed out", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		// The ask is held while the database server makes its login.
		let release = Promise.withResolvers<void>();
		let reached = Promise.withResolvers<void>();
		server.beforeLogins.push(async () => {
			reached.resolve();
			await release.promise;
		});
		let asking = stores.open(launch(laptop.id, "repo-a", slot));
		await reached.promise;
		let order: string[] = [];
		let ending = stores.runEnded("run-1").then(() => order.push("ended"));
		let handed = asking.then(login => {
			order.push("handed");
			return login;
		});
		release.resolve();
		let login = await handed;
		await ending;
		expect(order).toEqual(["handed", "ended"]);
		expect(await storage.repositoryLogins.bySlot("run:run-1")).toBeUndefined();
		expect(server.admits(login.login, login.password, repositoryStoreName("repo-a"), now())).toBe(
			false,
		);
	});

	test("drop a login's role once its deadline passed, and give it back unchanged to its launch asking again", async () => {
		let { server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let first = await stores.open(planner);
		let database = repositoryStoreName("repo-a");
		advance(REPOSITORY_LOGIN_MS.planner - MINUTE);
		await stores.sweep();
		expect(server.admits(first.login, first.password, database, now())).toBe(true);
		advance(2 * MINUTE);
		expect(server.admits(first.login, first.password, database, now())).toBe(false);
		await stores.sweep();
		expect(server.logins.has(first.login)).toBe(false);
		advance(6 * 60 * MINUTE);
		let renewed = await stores.open(planner);
		expect(renewed.login).toBe(first.login);
		expect(renewed.password).toBe(first.password);
		expect(server.admits(first.login, first.password, database, now())).toBe(true);
	});

	test("give a launch its login sealed under Key Vault from any process, and never refuse it for good while Key Vault can't open it", async () => {
		let { storage, server, paired, launch, now, lease, advance } = await setup();
		let state = { up: true, kept: new Map<string, Uint8Array>() };
		let key: CredentialVault["key"] = {
			id: keyVaultKeyId(
				"https://chopin.vault.azure.net/keys/credentials",
				"CREDENTIAL_KEY_VAULT_KEY",
			),
			wrap: async (_algorithm, dataKey) => {
				if (!state.up) throw new Error("Key Vault refused");
				let handle = crypto.getRandomValues(new Uint8Array(256));
				state.kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
				return {
					keyId: "https://chopin.vault.azure.net/keys/credentials/0123456789abcdef0123456789abcdef",
					value: handle,
				};
			},
			unwrap: async (_algorithm, wrapped, keyId) => {
				if (!state.up) throw new Error("Key Vault refused");
				return { keyId, value: state.kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
			},
		};
		/** A server process: each keeps the data keys it unwrapped, so each new one asks Key Vault. */
		let process = () =>
			new RepositoryStores({
				writer: () => true,
				storage,
				lease: () => lease,
				machineMay: storedMachineMay(storage.machines),
				server,
				key: KEY,
				vault: { key, seal: "key-vault" },
				clock: now,
				live: async () => true,
			});
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let first = await process().open(planner);
		let stored = await storage.repositoryLogins.list();
		// Past the time a process keeps the data keys it made or unwrapped, and its login's renewal.
		advance(UNWRAPPED_FOR_MS + 1);
		state.up = false;
		let down = await process().open(planner).catch(err => err);
		expect(await storage.repositoryLogins.list()).toEqual(stored);
		expect(down).toBeInstanceOf(StorageError);
		expect(down).not.toBeInstanceOf(MachineStoreRefusal);
		expect((down as StorageError).failure).toBe("unavailable");
		expect(server.admits(first.login, first.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
		state.up = true;
		let again = await process().open(planner);
		expect([again.login, again.password]).toEqual([first.login, first.password]);
	});

	/**
	 * A launch's login sealed with SESSION_ENCRYPTION_KEY, that form being retired, and a process
	 * sealing under Key Vault that moves it (`moveStored`).
	 */
	async function retiringLocal() {
		let world = await setup();
		let { storage, paired, launch, now, lease, server } = world;
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let first = await world.stores.open(planner);
		let kept = new Map<string, Uint8Array>();
		/** Runs while Key Vault unwraps a data key, before it answers. */
		let hooks: { unwrapping?: () => Promise<void> } = {};
		let key: CredentialVault["key"] = {
			id: keyVaultKeyId(
				"https://chopin.vault.azure.net/keys/credentials",
				"CREDENTIAL_KEY_VAULT_KEY",
			),
			wrap: async (_algorithm, dataKey) => {
				let handle = crypto.getRandomValues(new Uint8Array(256));
				kept.set(Buffer.from(handle).toString("hex"), dataKey.slice());
				return {
					keyId: "https://chopin.vault.azure.net/keys/credentials/0123456789abcdef0123456789abcdef",
					value: handle,
				};
			},
			unwrap: async (_algorithm, wrapped, keyId) => {
				await hooks.unwrapping?.();
				return { keyId, value: kept.get(Buffer.from(wrapped).toString("hex"))!.slice() };
			},
		};
		/** A server process sealing under Key Vault, which keeps the data keys it makes or unwraps. */
		let process = () =>
			new RepositoryStores({
				writer: () => true,
				storage,
				lease: () => lease,
				machineMay: storedMachineMay(storage.machines),
				server,
				key: KEY,
				vault: { key, seal: "key-vault" },
				clock: now,
				live: async () => true,
			});
		let sealing = process();
		await storage.credentialForms.retire("local");
		/** Moves the login as the job would, from what it reads now. */
		let move = async () => {
			let [value] = await storage.credentialForms.unmoved(
				"repository_logins.ciphertext",
				["local"],
				undefined,
				10,
			);
			return sealing.moveStored({ ...value!, column: "repository_logins.ciphertext" });
		};
		return { ...world, planner, first, sealing, move, process, hooks };
	}

	test("move a launch's login off a form being retired, opened for its role and sealed afresh, so it still opens with the same password", async () => {
		let { storage, planner, first, sealing } = await retiringLocal();
		let [before] = await storage.repositoryLogins.list();
		expect(credentialForm(before!.ciphertext)).toBe("local");
		let [value] = await storage.credentialForms.unmoved(
			"repository_logins.ciphertext",
			["local"],
			undefined,
			10,
		);
		expect(await sealing.moveStored({ ...value!, column: "repository_logins.ciphertext" })).toBe(
			"moved",
		);
		// Moved once, it is no longer under the form, and moving what was read again finds it changed.
		expect(await sealing.moveStored({ ...value!, column: "repository_logins.ciphertext" })).toBe(
			"lost",
		);
		let [after] = await storage.repositoryLogins.list();
		expect(credentialForm(after!.ciphertext)).toStartWith("kv:");
		expect(after!.revision).toBe(before!.revision);
		let again = await sealing.open(planner);
		expect([again.login, again.password]).toEqual([first.login, first.password]);
	});

	test("keep a launch's login moved, and hand it out, where a move lands between a renewal's read and its new deadline", async () => {
		let { storage, sealing, planner, first, move } = await retiringLocal();
		let put = storage.repositoryLogins.put.bind(storage.repositoryLogins);
		storage.repositoryLogins.put = async (...args) => {
			storage.repositoryLogins.put = put;
			expect(await move()).toBe("moved");
			return put(...args);
		};
		// The renewal read the login before the move, and hands it to the server after: the same password.
		let again = await sealing.open(planner);
		expect([again.login, again.password]).toEqual([first.login, first.password]);
		let [after] = await storage.repositoryLogins.list();
		expect(credentialForm(after!.ciphertext)).toStartWith("kv:");
		expect(
			await storage.credentialForms.unmoved(
				"repository_logins.ciphertext",
				["local"],
				undefined,
				10,
			),
		).toEqual([]);
	});

	test("give the server nothing where a launch's login is withdrawn while this process opens the password a move sealed afresh", async () => {
		let { storage, server, planner, first, lease, move, process, hooks } = await retiringLocal();
		let handing = process();
		let put = storage.repositoryLogins.put.bind(storage.repositoryLogins);
		storage.repositoryLogins.put = async (...args) => {
			storage.repositoryLogins.put = put;
			expect(await move()).toBe("moved");
			return put(...args);
		};
		// While Key Vault opens the moved password for the last check, Chopin withdraws the login.
		hooks.unwrapping = async () => {
			hooks.unwrapping = undefined;
			let now = (await storage.repositoryLogins.get(first.login))!;
			expect(
				await storage.repositoryLogins.put(lease, {
					...now,
					state: "withdrawn",
					revision: now.revision + 1,
				}, now.revision),
			).toBe(true);
		};
		let given = server.calls.filter(call => call === `login ${first.login}`).length;
		await expect(handing.open(planner)).rejects.toThrow("ended");
		expect(server.calls.filter(call => call === `login ${first.login}`).length).toBe(given);
	});

	test("set nothing on the database server once this process's writer lease was stopped while the login was read again, its lease still in hand", async () => {
		let { storage, server, paired, launch, now, lease } = await setup();
		let writer = new WriterLease(
			{ renew: async () => undefined } as unknown as LeaseStore,
			{ ttlMs: 60_000, renewMs: 60_000, safetyMs: 1_000, retryMs: 60_000 },
			() => {},
		);
		writer.hold(lease);
		let stores = new RepositoryStores({
			storage,
			// What production passes: the lease held, still in hand after a stop, and whether it holds.
			lease: () => writer.held!,
			writer: () => writer.holds(),
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => true,
		});
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let logins = storage.repositoryLogins;
		let get = logins.get.bind(logins);
		logins.get = async role => {
			let found = await get(role);
			// The process stops its writer lease during the last read before the server is asked.
			if (server.calls.some(call => call.startsWith("repository"))) await writer.stop();
			return found;
		};
		await expect(stores.open(planner)).rejects.toThrow("changed; try again");
		expect(writer.held).toBeDefined();
		expect(server.calls.filter(call => call.startsWith("login"))).toEqual([]);
	});

	test("drop no login's role for its deadline alone until Chopin has run a while, as its launches ask again once it is back", async () => {
		let { storage, server, stores, paired, launch, advance, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		// Chopin was away past the login's deadline, and has just started again.
		advance(REPOSITORY_LOGIN_MS.planner + MINUTE);
		let restarted = new RepositoryStores({
			writer: () => true,
			storage,
			lease: () => lease,
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => undefined,
		});
		await restarted.sweep();
		expect(server.logins.has(held.login)).toBe(true);
		advance(LAPSE_GRACE_MS);
		await restarted.sweep();
		expect(server.logins.has(held.login)).toBe(false);
	});

	test("say how long a login lasts as Chopin's clock counts it, for a machine whose clock differs", async () => {
		let { stores, paired, launch } = await setup();
		let laptop = await paired("d");
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d", runId: "r" }),
		);
		expect(held.validMs).toBe(REPOSITORY_LOGIN_MS.run);
	});

	test("drop a login a drop forgot while a launch was asking for it", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		let other = launch(laptop.id, "repo-a", { kind: "run", documentId: "doc-1", runId: "run-1" });
		server.beforeLogin = async () => {
			await stores.machineEnded(laptop.id);
		};
		await expect(stores.open(other)).rejects.toThrow("ended");
		expect(server.logins.size).toBe(0);
		expect(server.logins.has(held.login)).toBe(false);
	});

	test("close a document's Planner login on a machine Chopin stops asking to run it, and give it back for a credential issued since", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let desktop = await paired("doc-2");
		// Whether the credential the laptop's Planner asks with is one Chopin takes now.
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let here = await stores.open(planner);
		let there = await stores.open(
			launch(desktop.id, "repo-a", { kind: "planner", documentId: "doc-2" }),
		);
		// Chopin withdraws its credentials, then its login.
		taken = false;
		await stores.withdrawn(laptop.id, "doc-1");
		expect(new Set(server.logins.keys())).toEqual(new Set([there.login]));
		// An ask let in before the withdrawal can't bring it back.
		await expect(stores.open(planner)).rejects.toThrow("no longer runs this launch");
		expect(server.logins.has(here.login)).toBe(false);
		// Moved back before the laptop's Planner heard it was stopped: its credential issued since
		// brings the same login back, under its running Atomic.
		taken = true;
		let back = await stores.open(planner);
		expect(back.login).toBe(here.login);
		expect(back.password).toBe(here.password);
		expect(server.admits(here.login, here.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("return the same login after a withdrawal disables it but cannot close all its sessions", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let held = await stores.open(planner);
		taken = false;
		server.stuck.add(held.login);
		await expect(stores.withdrawn(laptop.id, "doc-1")).rejects.toThrow(
			"could not close all sessions",
		);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			false,
		);
		server.stuck.delete(held.login);
		// Moved back before any sweep.
		taken = true;
		let back = await stores.open(planner);
		expect(back.login).toBe(held.login);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("an expiry sweep does not suspend a login renewed after listing roles", async () => {
		let { server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		advance(REPOSITORY_LOGIN_MS.planner + MINUTE);
		server.afterList = async () => {
			await stores.open(planner);
		};
		await stores.sweep();
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("check again after giving the server a later deadline, and drop the role if its login ended meanwhile", async () => {
		let { storage, server, stores, paired, launch, advance, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		let other = new RepositoryStores({
			writer: () => true,
			storage,
			lease: () => lease,
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => undefined,
		});
		// A later ask, in another process, moves the deadline on before this ask's role is made.
		server.beforeLogin = async () => {
			advance(MINUTE);
			let kept = (await storage.repositoryLogins.get(held.login))!;
			await storage.repositoryLogins.put(lease, {
				...kept,
				revision: kept.revision + 1,
				expiresAt: new Date(kept.expiresAt.getTime() + MINUTE),
			}, kept.revision);
		};
		// The machine is revoked just before this ask gives the server that later deadline.
		server.beforeLogin = async () => {
			await other.machineEnded(laptop.id);
		};
		await expect(stores.open(planner)).rejects.toThrow("ended");
		expect(server.logins.has(held.login)).toBe(false);
	});

	test("drop what an ask let in before a withdrawal made, whenever it lands", async () => {
		let { storage, server, stores, paired, launch, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let held = await stores.open(planner);
		// Another Chopin process withdraws the Planner while this ask, its login renewed, makes the
		// role again on the server.
		let other = new RepositoryStores({
			writer: () => true,
			storage,
			lease: () => lease,
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => undefined,
		});
		server.beforeLogin = async () => {
			taken = false;
			await other.withdrawn(laptop.id, "doc-1");
		};
		await expect(stores.open(planner)).rejects.toThrow("ended");
		expect(server.logins.has(held.login)).toBe(false);
		expect((await storage.repositoryLogins.get(held.login))?.state).toBe("withdrawn");
		// One that stopped after making it, before it could drop it: the next sweep does.
		server.logins.set(held.login, {
			database: repositoryStoreName("repo-a"),
			password: held.password,
			validUntil: new Date(now().getTime() + MINUTE),
		});
		await stores.sweep();
		expect(server.logins.has(held.login)).toBe(false);
	});

	test("give the server the latest deadline when an ask made the role again after another moved it on", async () => {
		let { storage, server, stores, paired, launch, advance, now, lease } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		// Another Chopin process, as around a restart.
		let other = new RepositoryStores({
			writer: () => true,
			storage,
			lease: () => lease,
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => undefined,
		});
		server.beforeLogin = async () => {
			// A later ask is answered first, then the role goes, as one past its deadline would.
			advance(MINUTE);
			await other.open(planner);
			let current = (await storage.repositoryLogins.get(held.login))!;
			await server.suspendLogin(held.login, current.revision - 1, current.expiresAt);
		};
		let late = await stores.open(planner);
		let kept = (await storage.repositoryLogins.get(held.login))!;
		expect(late.expiresAt).toBe(kept.expiresAt.getTime());
		expect(server.logins.get(held.login)!.validUntil).toEqual(kept.expiresAt);
	});

	test("sweep away the logins of ended runs, revoked machines and week-old deadlines, and roles nobody keeps", async () => {
		let { storage, server, stores, paired, launch, ended, unknown, advance, lease, now } =
			await setup();
		let laptop = await paired("d");
		let revoked = await paired("doc-2");
		let over = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d", runId: "over" }),
		);
		let unsure = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d", runId: "unsure" }),
		);
		let going = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d", runId: "going" }),
		);
		let gone = await stores.open(
			launch(revoked.id, "repo-b", { kind: "planner", documentId: "doc-2" }),
		);
		let quiet = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "d" }),
		);
		server.logins.set("r_0000000000000000000000000000000000000000_0000000000000000", {
			database: "r_0000000000000000000000000000000000000000",
			password: "x",
			validUntil: new Date(0),
		});
		ended.add("over");
		unknown.add("unsure");
		await storage.machines.revokePool(lease, revoked.id, now());
		await stores.sweep();
		let left = new Set(server.logins.keys());
		expect(left).toEqual(new Set([unsure.login, going.login, quiet.login]));
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login, quiet.login].sort());
		expect(left.has(over.login) || left.has(gone.login)).toBe(false);
		advance(REPOSITORY_LOGIN_MS.run);
		await stores.sweep();
		expect(server.logins.size).toBe(0);
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login, quiet.login].sort());
		// A week after the Planners' deadline, not yet after the runs'.
		advance(STALE_LOGIN_MS - (REPOSITORY_LOGIN_MS.run - REPOSITORY_LOGIN_MS.planner));
		await stores.sweep();
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login].sort());
	});

	test("end every login of a machine as it is revoked, its other machines' untouched", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired("doc-1");
		let desktop = await paired("doc-2");
		let a = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		let b = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "doc-1", runId: "r" }),
		);
		let c = await stores.open(
			launch(desktop.id, "repo-a", { kind: "planner", documentId: "doc-2" }),
		);
		await stores.machineEnded(laptop.id);
		expect(new Set(server.logins.keys())).toEqual(new Set([c.login]));
		expect(server.logins.has(a.login) || server.logins.has(b.login)).toBe(false);
	});

	test("end every other login of a machine as it is revoked, though one can't be dropped", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired("d-1");
		let a = await stores.open(launch(laptop.id, "repo-a", { kind: "planner", documentId: "d-1" }));
		let b = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d-1", runId: "r" }),
		);
		let c = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d-1", runId: "r-2" }),
		);
		let [first] = [a, b, c].map(held => held.login).sort();
		server.stuck.add(first!);
		await expect(stores.machineEnded(laptop.id)).rejects.toThrow("can't be dropped");
		expect([...server.logins.keys()]).toEqual([]);
		expect(server.ending.has(first!)).toBe(true);
	});

	test("finish a drop that didn't finish before giving the slot's next launch a new login", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired("doc-1");
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		// The launch ended, but the server couldn't drop its role then.
		server.refuse = "the database server is out of reach";
		await expect(stores.end(laptop.id, held.login)).rejects.toThrow("out of reach");
		server.refuse = undefined;
		expect((await storage.repositoryLogins.get(held.login))?.state).toBe("dropping");
		let next = await stores.open(planner);
		expect(next.login).not.toBe(held.login);
		expect(await storage.repositoryLogins.get(held.login)).toBeUndefined();
		let database = repositoryStoreName("repo-a");
		expect(server.admits(held.login, held.password, database, now())).toBe(false);
		expect(server.admits(next.login, next.password, database, now())).toBe(true);
	});
});
