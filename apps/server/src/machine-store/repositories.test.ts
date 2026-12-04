import { describe, expect, test } from "bun:test";

import { machine, owner } from "../storage/machine-contract";
import { testLease } from "../storage/contract-support";
import { MemoryStorage } from "../storage/memory/adapter";
import { FakeMachineStoreServer as FakeServer } from "./fake-server.test-fixtures";
import { repositoryStoreName } from "./names";
import {
	LAPSE_GRACE_MS,
	REPOSITORY_LOGIN_MS,
	RepositoryStores,
	SPARE_LOGINS,
	STALE_LOGIN_MS,
} from "./repositories";
import { storedMachineMay } from "../testing/machine-may";

import type { RepositoryLoginSlot, StoredMachine, StoredRepositoryLogin } from "../storage/model";

const KEY = new Uint8Array(32).fill(7);
const MINUTE = 60_000;

/** One launch on a machine, in a repository. */
function launch<S extends RepositoryLoginSlot>(machineId: string, repositoryId: string, slot: S) {
	return { machineId, repositoryId, slot };
}

async function setup() {
	let storage = new MemoryStorage();
	await storage.migrate();
	let server = new FakeServer();
	let now = new Date("2026-01-02T03:04:05.000Z");
	server.clock = () => now;
	let ended = new Set<string>();
	let unknown = new Set<string>();
	let stores = new RepositoryStores({
		storage,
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
	let paired = async () => {
		let input = machine(userId, { id: crypto.randomUUID() });
		await storage.machines.create(input);
		return (await storage.machines.get(input.id)) as StoredMachine;
	};
	return {
		storage,
		server,
		stores,
		userId,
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
		let laptop = await paired();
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

	test("keep each launch on one machine in its own repository's database, ended independently", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let a = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "doc-a", runId: "run-a" }),
		);
		let b = await stores.open(
			launch(laptop.id, "repo-b", { kind: "run", documentId: "doc-b", runId: "run-b" }),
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
		expect(await stores.end(laptop.id, b.login)).toBe(true);
		expect(server.admits(a2.login, a2.password, dbA, now())).toBe(true);
	});

	test("let a machine end only its own launches' logins", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		expect(await stores.end(desktop.id, held.login)).toBe(false);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("give a run that moves to another machine a new login, and the machine it left none", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		let slot = { kind: "run" as const, documentId: "doc-1", runId: "run-1" };
		let first = await stores.open(launch(laptop.id, "repo-a", slot));
		let moved = await stores.open(launch(desktop.id, "repo-a", slot));
		let database = repositoryStoreName("repo-a");
		expect(moved.login).not.toBe(first.login);
		expect(server.admits(first.login, first.password, database, now())).toBe(false);
		expect(server.admits(moved.login, moved.password, database, now())).toBe(true);
		expect(await stores.end(laptop.id, moved.login)).toBe(false);
		expect(await stores.end(desktop.id, moved.login)).toBe(true);
	});

	test("drop a login's role once its deadline passed, and give it back unchanged to its launch asking again", async () => {
		let { server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired();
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

	test("drop no login's role for its deadline alone until Chopin has run a while, as its launches ask again once it is back", async () => {
		let { storage, server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired();
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		// Chopin was away past the login's deadline, and has just started again.
		advance(REPOSITORY_LOGIN_MS.planner + MINUTE);
		let restarted = new RepositoryStores({
			storage,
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
		let laptop = await paired();
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "run", documentId: "d", runId: "r" }),
		);
		expect(held.validMs).toBe(REPOSITORY_LOGIN_MS.run);
	});

	test("refuse a machine more spare Planners' logins than it could hold spares", async () => {
		let { stores, paired, launch } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		for (let index = 0; index < SPARE_LOGINS; index++) {
			await stores.open(launch(laptop.id, "repo-a", { kind: "spare", spareId: `s${index}` }));
		}
		await expect(stores.open(launch(laptop.id, "repo-b", { kind: "spare", spareId: "one-more" })))
			.rejects.toThrow("spare Planners' database logins");
		await stores.open(launch(laptop.id, "repo-a", { kind: "spare", spareId: "s0" }));
		await stores.open(launch(desktop.id, "repo-a", { kind: "spare", spareId: "s0" }));
	});

	test("drop a login a drop forgot while a launch was asking for it", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired();
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		let other = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-2" });
		server.beforeLogin = async () => {
			await stores.machineEnded(laptop.id);
		};
		await expect(stores.open(other)).rejects.toThrow("ended");
		expect(server.logins.size).toBe(0);
		expect(server.logins.has(held.login)).toBe(false);
	});

	test("close a document's Planner login on a machine Chopin stops asking to run it, and give it back for a credential issued since", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		// Whether the credential the laptop's Planner asks with is one Chopin takes now.
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let here = await stores.open(planner);
		let there = await stores.open(
			launch(desktop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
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

	test("finish a withdrawal's drop that failed halfway before the Planner's login comes back", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let held = await stores.open(planner);
		// The role is shut and marked ending, then its drop fails.
		taken = false;
		server.stuck.add(held.login);
		await expect(stores.withdrawn(laptop.id, "doc-1")).rejects.toThrow("can't be dropped");
		server.stuck.delete(held.login);
		// Moved back before any sweep.
		taken = true;
		let back = await stores.open(planner);
		expect(back.login).toBe(held.login);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("finish a drop that began on a live login's role, so its launch can ask for it again", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		server.ending.add(held.login);
		await expect(stores.open(planner)).rejects.toThrow("ending");
		await stores.sweep();
		expect(server.logins.has(held.login)).toBe(false);
		let back = await stores.open(planner);
		expect(back.login).toBe(held.login);
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("never drop a role the sweep saw ending that a launch's ask has since made anew", async () => {
		let { server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired();
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		advance(LAPSE_GRACE_MS);
		server.ending.add(held.login);
		// After the sweep read its list, the drop is finished and the role made anew by an ask.
		server.afterList = async () => {
			server.ending.delete(held.login);
		};
		await stores.sweep();
		expect(server.admits(held.login, held.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("check again after giving the server a later deadline, and drop the role if its login ended meanwhile", async () => {
		let { storage, server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired();
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		let other = new RepositoryStores({
			storage,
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
			await storage.repositoryLogins.put({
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
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let taken = true;
		let planner = {
			...launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
			current: async () => taken,
		};
		let held = await stores.open(planner);
		// Another Chopin process withdraws the Planner while this ask, its login renewed, makes the
		// role again on the server.
		let other = new RepositoryStores({
			storage,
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
		let { storage, server, stores, paired, launch, advance, now } = await setup();
		let laptop = await paired();
		let planner = launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" });
		let held = await stores.open(planner);
		// Another Chopin process, as around a restart.
		let other = new RepositoryStores({
			storage,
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
			await server.dropLogin(held.login);
		};
		let late = await stores.open(planner);
		let kept = (await storage.repositoryLogins.get(held.login))!;
		expect(late.expiresAt).toBe(kept.expiresAt.getTime());
		expect(server.logins.get(held.login)!.validUntil).toEqual(kept.expiresAt);
	});

	test("sweep away the logins of ended runs, revoked machines and week-old deadlines, and roles nobody keeps", async () => {
		let { storage, server, stores, paired, launch, ended, unknown, advance, userId } =
			await setup();
		let laptop = await paired();
		let revoked = await paired();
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
			launch(laptop.id, "repo-b", { kind: "planner", documentId: "doc-3" }),
		);
		let spare = await stores.open(launch(laptop.id, "repo-b", { kind: "spare", spareId: "s1" }));
		server.logins.set("r_0000000000000000000000000000000000000000_0000000000000000", {
			database: "r_0000000000000000000000000000000000000000",
			password: "x",
			validUntil: new Date(0),
		});
		ended.add("over");
		unknown.add("unsure");
		await storage.machines.revoke(await testLease(storage), revoked.id, userId, new Date());
		await stores.sweep();
		let left = new Set(server.logins.keys());
		expect(left).toEqual(new Set([unsure.login, going.login, quiet.login, spare.login]));
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login, quiet.login, spare.login].sort());
		expect(left.has(over.login) || left.has(gone.login)).toBe(false);
		advance(REPOSITORY_LOGIN_MS.run);
		await stores.sweep();
		expect(server.logins.size).toBe(0);
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login, quiet.login, spare.login].sort());
		// A week after the Planners' deadline, not yet after the runs'.
		advance(STALE_LOGIN_MS - (REPOSITORY_LOGIN_MS.run - REPOSITORY_LOGIN_MS.planner));
		await stores.sweep();
		expect((await storage.repositoryLogins.list()).map(record => record.role).sort())
			.toEqual([unsure.login, going.login].sort());
	});

	test("hand a spare's login on to the document its Planner serves, unchanged, and nothing else", async () => {
		let { server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		let spare = await stores.open(launch(laptop.id, "repo-a", { kind: "spare", spareId: "s1" }));
		let stale = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		let document = launch(laptop.id, "repo-a", { kind: "planner" as const, documentId: "doc-1" });
		await expect(stores.bind(spare.login, { ...document, repositoryId: "repo-b" })).rejects
			.toThrow("another repository's");
		await expect(stores.bind(spare.login, { ...document, machineId: desktop.id })).rejects
			.toThrow("no such database login");
		let bound = await stores.bind(spare.login, document);
		expect(bound.login).toBe(spare.login);
		expect(bound.password).toBe(spare.password);
		expect(server.logins.has(stale.login)).toBe(false);
		let asked = await stores.open(document);
		expect(asked.login).toBe(spare.login);
		let other = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-2" }),
		);
		await expect(
			stores.bind(
				other.login,
				launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-3" }),
			),
		)
			.rejects.toThrow("only a spare");
		expect(server.admits(bound.login, bound.password, repositoryStoreName("repo-a"), now())).toBe(
			true,
		);
	});

	test("end every login of a machine as it is revoked, its other machines' untouched", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired();
		let desktop = await paired();
		let a = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		let b = await stores.open(
			launch(laptop.id, "repo-b", { kind: "run", documentId: "doc-2", runId: "r" }),
		);
		let c = await stores.open(
			launch(desktop.id, "repo-a", { kind: "planner", documentId: "doc-1" }),
		);
		await stores.machineEnded(laptop.id);
		expect(new Set(server.logins.keys())).toEqual(new Set([c.login]));
		expect(server.logins.has(a.login) || server.logins.has(b.login)).toBe(false);
	});

	test("end every other login of a machine as it is revoked, though one can't be dropped", async () => {
		let { server, stores, paired, launch } = await setup();
		let laptop = await paired();
		let a = await stores.open(launch(laptop.id, "repo-a", { kind: "planner", documentId: "d-1" }));
		let b = await stores.open(
			launch(laptop.id, "repo-b", { kind: "run", documentId: "d-2", runId: "r" }),
		);
		let c = await stores.open(launch(laptop.id, "repo-c", { kind: "planner", documentId: "d-3" }));
		let [first] = [a, b, c].map(held => held.login).sort();
		server.stuck.add(first!);
		await expect(stores.machineEnded(laptop.id)).rejects.toThrow("can't be dropped");
		expect([...server.logins.keys()]).toEqual([first]);
	});

	test("end the logins of a machine that must be authorized again", async () => {
		let { storage, server, stores, paired, launch } = await setup();
		let laptop = await paired();
		let held = await stores.open(
			launch(laptop.id, "repo-a", { kind: "planner", documentId: "d-1" }),
		);
		let stored = (await storage.machines.get(laptop.id))!;
		expect(await storage.machines.reauthorize(laptop.id, stored.credentials!.revision, new Date()))
			.toBe(true);
		await stores.sweep();
		expect(server.logins.has(held.login)).toBe(false);
		expect(await storage.repositoryLogins.get(held.login)).toBeUndefined();
	});

	test("hand a spare's login on even when the document's Planner took a login of its own meanwhile", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
		let spare = await stores.open(launch(laptop.id, "repo-a", { kind: "spare", spareId: "s1" }));
		let document = launch(laptop.id, "repo-a", { kind: "planner" as const, documentId: "doc-1" });
		let other = new RepositoryStores({
			storage,
			machineMay: storedMachineMay(storage.machines),
			server,
			key: KEY,
			clock: now,
			live: async () => undefined,
		});
		// Just before the hand-over is kept, an ask to another Chopin process claims the document's slot.
		let put = storage.repositoryLogins.put.bind(storage.repositoryLogins);
		let raced = false;
		storage.repositoryLogins.put = async (record, revision) => {
			if (!raced && record.role === spare.login) {
				raced = true;
				await other.open(document);
			}
			return await put(record, revision);
		};
		let bound = await stores.bind(spare.login, document);
		expect(bound.login).toBe(spare.login);
		expect([...server.logins.keys()]).toEqual([spare.login]);
	});

	test("finish a drop that didn't finish before giving the slot's next launch a new login", async () => {
		let { storage, server, stores, paired, launch, now } = await setup();
		let laptop = await paired();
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
