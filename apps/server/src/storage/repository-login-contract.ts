import { describe, expect, test } from "bun:test";

import { openedStorage, testLease } from "./contract-support";
import { machine, owner } from "./machine-contract";
import { repositoryLoginName, repositoryStoreName } from "../machine-store/names";

import type { StorageFactory } from "./contract-support";
import type { StoredRepositoryLogin } from "./model";
import type { StorageAdapter } from "./port";

const AT = new Date("2026-01-02T03:04:05.000Z");

async function paired(storage: StorageAdapter) {
	let userId = await owner(storage);
	let input = machine(userId);
	await storage.machines.create(input);
	return input.id;
}

function login(
	machineId: string,
	overrides: Partial<StoredRepositoryLogin> = {},
): StoredRepositoryLogin {
	let database = repositoryStoreName(overrides.repositoryId ?? "repository-1");
	return {
		role: repositoryLoginName(database),
		database,
		repositoryId: "repository-1",
		machineId,
		slot: { kind: "planner", documentId: "document-1" },
		key: `planner:${machineId}:document-1`,
		ciphertext: crypto.getRandomValues(new Uint8Array(64)),
		revision: 1,
		state: "live",
		expiresAt: new Date(AT.getTime() + 1_800_000),
		createdAt: AT,
		...overrides,
	};
}

export function repositoryLoginContract(name: string, factory: StorageFactory) {
	describe(`${name} repository logins`, () => {
		test("keeps one login per slot, the first claimed, and hands back copies", async () => {
			let storage = await openedStorage(factory);
			try {
				let machineId = await paired(storage);
				let lease = await testLease(storage);
				let first = login(machineId);
				expect(await storage.repositoryLogins.claim(lease, first)).toEqual(first);
				let again = login(machineId);
				expect(await storage.repositoryLogins.claim(lease, again)).toEqual(first);
				expect(await storage.repositoryLogins.get(again.role)).toBeUndefined();
				let found = (await storage.repositoryLogins.get(first.role))!;
				found.ciphertext[0] = found.ciphertext[0]! ^ 0xff;
				expect(await storage.repositoryLogins.bySlot(first.key)).toEqual(first);
				await expect(storage.repositoryLogins.claim(lease, login("missing"))).rejects.toThrow();
			} finally {
				await storage.close();
			}
		});

		test("a former writer cannot claim, change or forget a repository login", async () => {
			let storage = await openedStorage(factory);
			try {
				let machineId = await paired(storage);
				let lease = await testLease(storage);
				let first = await storage.repositoryLogins.claim(lease, login(machineId));
				expect(await storage.leases.release(lease)).toBe(true);
				let successor = (await storage.leases.acquire(lease.name, crypto.randomUUID(), 60_000))!;
				let renewed = { ...first, revision: 2, expiresAt: new Date(AT.getTime() + 3_600_000) };
				expect(await storage.repositoryLogins.put(successor, renewed, 1)).toBe(true);
				let runId = crypto.randomUUID();
				let next = login(machineId, {
					slot: { kind: "run", documentId: "document-2", runId },
					key: `run:${runId}`,
				});
				await expect(storage.repositoryLogins.claim(lease, next))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.repositoryLogins.bySlot(next.key)).toBeUndefined();
				await expect(
					storage.repositoryLogins.put(lease, { ...renewed, revision: 3, state: "withdrawn" }, 2),
				)
					.rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.repositoryLogins.delete(lease, renewed.role, 2))
					.rejects.toMatchObject({ failure: "conflict" });
				expect(await storage.repositoryLogins.get(renewed.role)).toEqual(renewed);
			} finally {
				await storage.close();
			}
		});

		test("changes a login only over the revision it read", async () => {
			let storage = await openedStorage(factory);
			try {
				let machineId = await paired(storage);
				let lease = await testLease(storage);
				let first = await storage.repositoryLogins.claim(lease, login(machineId));
				let renewed = { ...first, revision: 2, expiresAt: new Date(AT.getTime() + 3_600_000) };
				expect(await storage.repositoryLogins.put(lease, renewed, 1)).toBe(true);
				expect(await storage.repositoryLogins.put(lease, { ...renewed, revision: 3 }, 1)).toBe(
					false,
				);
				let runId = crypto.randomUUID();
				// A run's slot keeps the attempt of the run it was asked for in.
				let bound = {
					...renewed,
					revision: 3,
					slot: { kind: "run" as const, documentId: "document-1", runId, attempt: 2 },
					key: `run:${runId}`,
				};
				expect(await storage.repositoryLogins.put(lease, bound, 2)).toBe(true);
				expect(await storage.repositoryLogins.bySlot(first.key)).toBeUndefined();
				expect(await storage.repositoryLogins.bySlot(bound.key)).toEqual(bound);
				let withdrawn = { ...bound, revision: 4, state: "withdrawn" as const };
				expect(await storage.repositoryLogins.put(lease, withdrawn, 3)).toBe(true);
				expect(await storage.repositoryLogins.get(first.role)).toEqual(withdrawn);
				expect(await storage.repositoryLogins.delete(lease, first.role, 2)).toBe(false);
				expect(await storage.repositoryLogins.delete(lease, first.role, 4)).toBe(true);
				expect(await storage.repositoryLogins.get(first.role)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("finds a slot's login, or keeps a new one, while another process forgets the old one", async () => {
			let storage = await openedStorage(factory);
			try {
				let machineId = await paired(storage);
				let lease = await testLease(storage);
				let key = `run:${crypto.randomUUID()}`;
				let slot = { kind: "run" as const, documentId: "document-1", runId: key.slice(4) };
				for (let round = 0; round < 40; round++) {
					let kept = await storage.repositoryLogins.claim(lease, login(machineId, { slot, key }));
					let [, claimed] = await Promise.all([
						storage.repositoryLogins.delete(lease, kept.role, kept.revision),
						storage.repositoryLogins.claim(lease, login(machineId, { slot, key })),
					]);
					expect(claimed.key).toBe(key);
					await storage.repositoryLogins.delete(lease, claimed.role, claimed.revision);
				}
			} finally {
				await storage.close();
			}
		});

		test("lists the logins of several repositories on one machine, by role", async () => {
			let storage = await openedStorage(factory);
			try {
				let machineId = await paired(storage);
				let lease = await testLease(storage);
				let a = await storage.repositoryLogins.claim(lease, login(machineId));
				let runId = crypto.randomUUID();
				let b = await storage.repositoryLogins.claim(
					lease,
					login(machineId, {
						repositoryId: "repository-2",
						slot: { kind: "run", documentId: "document-2", runId },
						key: `run:${runId}`,
					}),
				);
				let listed = await storage.repositoryLogins.list();
				expect(listed.map(record => record.role)).toEqual(
					listed.map(record => record.role).sort(),
				);
				expect(listed.filter(record => record.machineId === machineId)).toEqual(
					[a, b].sort((x, y) => x.role < y.role ? -1 : 1),
				);
				expect(new Set([a.database, b.database]).size).toBe(2);
			} finally {
				await storage.close();
			}
		});
	});
}
