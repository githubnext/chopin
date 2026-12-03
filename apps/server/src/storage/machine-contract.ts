import { describe, expect, it } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";
import { StorageError } from "./errors";
import { machineUser } from "./model";
import { POOL_CHOICE } from "@chopin/protocol/connector";

import type { StorageFactory } from "./contract-support";
import type { CreateMachine } from "./model";
import type { StorageAdapter } from "./port";

function bytes(length: number, fill = Math.floor(Math.random() * 256)): Uint8Array {
	let value = new Uint8Array(length);
	crypto.getRandomValues(value);
	value[0] = fill;
	return value;
}

export async function owner(storage: StorageAdapter) {
	let userId = id("machine-owner");
	await storage.users.put({
		id: userId,
		login: "mona",
		avatarUrl: "https://example.test/mona",
		now: new Date("2026-01-02T03:04:05.000Z"),
	});
	return userId;
}

export function machine(userId: string, overrides: Partial<CreateMachine> = {}): CreateMachine {
	let now = new Date("2026-01-02T03:04:05.000Z");
	return {
		id: id("machine"),
		owner: { kind: "user", userId },
		label: "laptop",
		repositories: [{
			repositoryId: id("repository"),
			repository: "octo-org/score",
			commit: "a".repeat(40),
			branch: "main",
		}],
		autoRun: true,
		tokenHash: bytes(32),
		credentials: { ciphertext: bytes(48, 1), revision: 1 },
		createdAt: now,
		lastSeenAt: now,
		...overrides,
	};
}

export function machineContract(name: string, factory: StorageFactory) {
	describe(`${name} machines`, () => {
		it("keeps a paired machine, found by its token hash", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let expected = structuredClone(input);
				expect(await storage.machines.byToken(input.tokenHash)).toEqual(expected);
				expect(await storage.machines.get(input.id)).toEqual(expected);
				expect(await storage.machines.byToken(bytes(32))).toBeUndefined();
				let found = await storage.machines.get(input.id);
				found!.tokenHash[0] = found!.tokenHash[0]! ^ 0xff;
				found!.repositories[0]!.repository = "changed/elsewhere";
				expect(await storage.machines.get(input.id)).toEqual(expected);
			} finally {
				await storage.close();
			}
		});

		it("refuses a duplicate token or a missing owner", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let duplicate = await storage.machines.create(
					machine(userId, { tokenHash: input.tokenHash }),
				)
					.catch(err => err);
				expect(duplicate).toBeInstanceOf(StorageError);
				expect((duplicate as StorageError).failure).toBe("conflict");
				let orphan = await storage.machines.create(machine(id("nobody"))).catch(err => err);
				expect(orphan).toBeInstanceOf(StorageError);
				expect((orphan as StorageError).failure).toBe("missing");
			} finally {
				await storage.close();
			}
		});

		it("lists an owner's unrevoked machines, newest first", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let other = await owner(storage);
				let first = machine(userId);
				let second = machine(userId, { createdAt: new Date("2026-01-03T03:04:05.000Z") });
				let revoked = machine(userId);
				await storage.machines.create(first);
				await storage.machines.create(second);
				await storage.machines.create(revoked);
				await storage.machines.create(machine(other));
				expect(
					await storage.machines.revoke(await testLease(storage), revoked.id, userId, new Date()),
				).toBe(true);
				expect((await storage.machines.list(userId)).map(value => value.id)).toEqual([
					second.id,
					first.id,
				]);
			} finally {
				await storage.close();
			}
		});

		it("renames an owner's live machine only", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let other = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect(await storage.machines.rename(input.id, other, "taken")).toBe(false);
				expect(await storage.machines.rename(input.id, userId, "build box")).toBe(true);
				expect((await storage.machines.get(input.id))?.label).toBe("build box");
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(await storage.machines.rename(input.id, userId, "after")).toBe(false);
				expect((await storage.machines.get(input.id))?.label).toBe("build box");
			} finally {
				await storage.close();
			}
		});

		it("keeps the resource limits only a live machine's owner saved, until they reset them", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let other = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect((await storage.machines.get(input.id))?.resourceLimits).toBeUndefined();
				expect(await storage.machines.limitResources(input.id, other, { cpus: 2 })).toBe(false);
				expect((await storage.machines.get(input.id))?.resourceLimits).toBeUndefined();
				expect(
					await storage.machines.limitResources(input.id, userId, { cpus: 4, memoryMib: 8192 }),
				).toBe(true);
				expect((await storage.machines.get(input.id))?.resourceLimits).toEqual({
					cpus: 4,
					memoryMib: 8192,
				});
				// Saving replaces what was saved: a limit left out goes back to its default.
				expect(await storage.machines.limitResources(input.id, userId, { memoryMib: 4096 }))
					.toBe(true);
				expect((await storage.machines.list(userId))[0]?.resourceLimits).toEqual({
					memoryMib: 4096,
				});
				// The size of each Planner or build is kept with them, alone too.
				let sized = { build: { processors: 2, memoryMib: 4096 } };
				expect(await storage.machines.limitResources(input.id, userId, sized)).toBe(true);
				expect((await storage.machines.get(input.id))?.resourceLimits).toEqual(sized);
				expect(await storage.machines.limitResources(input.id, userId, {})).toBe(true);
				expect((await storage.machines.get(input.id))?.resourceLimits).toBeUndefined();
				await storage.machines.limitResources(input.id, userId, { cpus: 1 });
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(await storage.machines.limitResources(input.id, userId, {})).toBe(false);
				expect((await storage.machines.get(input.id))?.resourceLimits).toEqual({ cpus: 1 });
			} finally {
				await storage.close();
			}
		});

		it("keeps what a live machine's connector last reported of its resources", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect((await storage.machines.get(input.id))?.resourceReport).toBeUndefined();
				let report = {
					host: { processors: 16, memoryMib: 64_000, multiVcpu: false },
					applied: {
						cpus: 16,
						memoryMib: 31_744,
						capped: true,
						agentProcessors: 1,
						agentMemoryMib: 16_384,
					},
				};
				await storage.machines.reportResources(input.id, report);
				expect((await storage.machines.get(input.id))?.resourceReport).toEqual(report);
				expect((await storage.machines.byToken(input.tokenHash))?.resourceReport).toEqual(report);
				let sized = {
					...report,
					applied: {
						...report.applied,
						sizes: {
							planner: { processors: 1 as const, memoryMib: 2048 },
							build: { processors: 1 as const, memoryMib: 16_384 },
						},
					},
				};
				await storage.machines.reportResources(input.id, sized);
				expect((await storage.machines.get(input.id))?.resourceReport).toEqual(sized);
				let unapplied = { host: { processors: 8, memoryMib: 16_000, multiVcpu: true } };
				await storage.machines.reportResources(input.id, unapplied);
				expect((await storage.machines.list(userId))[0]?.resourceReport).toEqual(unapplied);
				// A connector from before reports nothing, and the machine's page asks to update it.
				await storage.machines.reportResources(input.id);
				expect((await storage.machines.get(input.id))?.resourceReport).toBeUndefined();
				await storage.machines.reportResources(input.id, report);
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				await storage.machines.reportResources(input.id, unapplied);
				expect((await storage.machines.get(input.id))?.resourceReport).toEqual(report);
			} finally {
				await storage.close();
			}
		});

		it("keeps why a live machine can't run agents in microVMs until it is cleared, and a revoked one keeps what it had", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect((await storage.machines.get(input.id))?.vmProblem).toBeUndefined();
				let problem = {
					reason: "Your user can't read and write /dev/kvm.",
					fix: "sudo usermod -aG kvm $USER",
				};
				await storage.machines.vmProblem(input.id, problem);
				expect((await storage.machines.get(input.id))?.vmProblem).toEqual(problem);
				expect((await storage.machines.list(userId))[0]?.vmProblem).toEqual(problem);
				await storage.machines.vmProblem(input.id, {
					reason: "macOS has no hypervisor NVX can use.",
				});
				expect((await storage.machines.get(input.id))?.vmProblem).toEqual({
					reason: "macOS has no hypervisor NVX can use.",
				});
				await storage.machines.vmProblem(input.id);
				expect((await storage.machines.get(input.id))?.vmProblem).toBeUndefined();
				await storage.machines.vmProblem(input.id, problem);
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				await storage.machines.vmProblem(input.id);
				expect((await storage.machines.get(input.id))?.vmProblem).toEqual(problem);
			} finally {
				await storage.close();
			}
		});

		it("records when a machine was last seen, and stops once it is revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let seen = new Date("2026-01-05T03:04:05.000Z");
				await storage.machines.seen(input.id, seen);
				expect((await storage.machines.get(input.id))?.lastSeenAt).toEqual(seen);
				await storage.machines.revoke(await testLease(storage), input.id, userId, seen);
				await storage.machines.seen(input.id, new Date("2026-01-06T03:04:05.000Z"));
				expect((await storage.machines.get(input.id))?.lastSeenAt).toEqual(seen);
			} finally {
				await storage.close();
			}
		});

		it("rotates credentials only from the expected revision of a live machine", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let next = { ciphertext: bytes(48, 2), revision: 2 };
				expect(await storage.machines.rotate(input.id, 2, { ...next, revision: 3 })).toBe(false);
				expect(await storage.machines.rotate(input.id, 1, next)).toBe(true);
				expect(await storage.machines.rotate(input.id, 1, next)).toBe(false);
				expect((await storage.machines.get(input.id))?.credentials).toEqual(next);
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(
					await storage.machines.rotate(input.id, 2, { ciphertext: bytes(48, 3), revision: 3 }),
				).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("marks a machine for re-authorization and drops its dead credentials", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let now = new Date("2026-01-05T03:04:05.000Z");
				expect(await storage.machines.reauthorize(input.id, 1, now)).toBe(true);
				// A refresh that raced ahead already replaced revision 1.
				expect(await storage.machines.reauthorize(input.id, 1, now)).toBe(false);
				let found = await storage.machines.get(input.id);
				expect(found?.reauthorizeAt).toEqual(now);
				expect(found?.credentials).toBeUndefined();
				expect(found?.revokedAt).toBeUndefined();
				expect((await storage.machines.list(userId)).map(value => value.id)).toEqual([input.id]);
			} finally {
				await storage.close();
			}
		});

		it("revokes only the owner's machine, once, and forgets its credentials", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let now = new Date("2026-01-05T03:04:05.000Z");
				expect(
					await storage.machines.revoke(
						await testLease(storage),
						input.id,
						id("someone-else"),
						now,
					),
				).toBe(false);
				expect(await storage.machines.revoke(await testLease(storage), input.id, userId, now)).toBe(
					true,
				);
				expect(
					await storage.machines.revoke(await testLease(storage), input.id, userId, new Date()),
				).toBe(false);
				let found = await storage.machines.byToken(input.tokenHash);
				expect(found?.revokedAt).toEqual(now);
				expect(found?.credentials).toBeUndefined();
				expect(await storage.machines.revoke(await testLease(storage), id("missing"), userId, now))
					.toBe(false);
			} finally {
				await storage.close();
			}
		});
		it("keeps one machine choice per document and person until it is cleared", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId } = await userAndChannel(storage);
				let first = machine(userId);
				let second = machine(userId);
				await storage.machines.create(first);
				await storage.machines.create(second);
				let now = new Date("2026-01-05T03:04:05.000Z");
				await storage.machines.choose({ channelId, userId, machineId: first.id }, now);
				await storage.machines.choose({ channelId, userId, machineId: second.id }, now);
				let mine = (await storage.machines.choices()).filter(value =>
					value.channelId === channelId
				);
				expect(mine).toEqual([{ channelId, userId, machineId: second.id }]);
				await storage.machines.choose({ channelId, userId }, now);
				expect(
					(await storage.machines.choices()).filter(value => value.channelId === channelId),
				).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("lets a person choose a teammate's machine only while its owner shares it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId: owner, channelId } = await userAndChannel(storage);
				let now = new Date("2026-01-05T03:04:05.000Z");
				let teammate = id("machine-teammate");
				await storage.users.put({ id: teammate, login: "teammate", avatarUrl: "", now });
				let theirs = machine(owner);
				await storage.machines.create(theirs);
				let chosen = () =>
					storage.machines.choices().then(list =>
						list.filter(value => value.channelId === channelId)
					);
				await expect(
					storage.machines.choose({ channelId, userId: teammate, machineId: theirs.id }, now),
				)
					.rejects.toBeInstanceOf(StorageError);
				await storage.machines.share(theirs.id, owner, true);
				await storage.machines.choose({ channelId, userId: teammate, machineId: theirs.id }, now);
				expect(await chosen()).toEqual([{ channelId, userId: teammate, machineId: theirs.id }]);
				await storage.machines.revoke(await testLease(storage), theirs.id, owner, now);
				expect(await chosen()).toEqual([]);
				await expect(
					storage.machines.choose({ channelId, userId: teammate, machineId: theirs.id }, now),
				)
					.rejects.toBeInstanceOf(StorageError);
			} finally {
				await storage.close();
			}
		});

		it("forgets the choices of a revoked machine", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId } = await userAndChannel(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				await storage.machines.choose({ channelId, userId, machineId: input.id }, new Date());
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(
					(await storage.machines.choices()).filter(value => value.channelId === channelId),
				).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("keeps one favorite machine per person, theirs or a teammate's shared one, until cleared or revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let first = machine(userId);
				let second = machine(userId);
				await storage.machines.create(first);
				await storage.machines.create(second);
				let mine = async () =>
					(await storage.machines.favorites()).filter(value => value.userId === userId);
				let now = new Date("2026-01-05T03:04:05.000Z");
				await storage.machines.favor({ userId, machineId: first.id }, now);
				await storage.machines.favor({ userId, machineId: second.id }, now);
				expect(await mine()).toEqual([{ userId, machineId: second.id }]);
				await storage.machines.favor({ userId }, now);
				expect(await mine()).toEqual([]);
				// Someone else's machine is nobody's favorite until its owner shares it.
				let other = id("machine-stranger");
				await storage.users.put({ id: other, login: "other", avatarUrl: "", now });
				await expect(storage.machines.favor({ userId: other, machineId: first.id }, now))
					.rejects.toBeInstanceOf(StorageError);
				await storage.machines.favor({ userId, machineId: first.id }, now);
				await storage.machines.revoke(await testLease(storage), first.id, userId, now);
				expect(await mine()).toEqual([]);
				await expect(storage.machines.favor({ userId, machineId: first.id }, now))
					.rejects.toBeInstanceOf(StorageError);
			} finally {
				await storage.close();
			}
		});

		it("lets a person favor a teammate's machine only while its owner shares it, in place of any favorite of their own", async () => {
			let storage = await openedStorage(factory);
			try {
				let person = await owner(storage);
				let teammate = await owner(storage);
				let mine = machine(person);
				let theirs = machine(teammate);
				await storage.machines.create(mine);
				await storage.machines.create(theirs);
				let now = new Date("2026-01-05T03:04:05.000Z");
				let favorites = async () =>
					(await storage.machines.favorites()).filter(value =>
						value.userId === person || value.userId === teammate
					);
				await expect(storage.machines.favor({ userId: person, machineId: theirs.id }, now))
					.rejects.toBeInstanceOf(StorageError);
				await storage.machines.share(theirs.id, teammate, true);
				await storage.machines.favor({ userId: person, machineId: mine.id }, now);
				await storage.machines.favor({ userId: person, machineId: theirs.id }, now);
				expect(await favorites()).toEqual([{ userId: person, machineId: theirs.id }]);
				// The owner's own favorite is theirs alone; the two don't disturb each other.
				await storage.machines.favor({ userId: teammate, machineId: theirs.id }, now);
				expect(await favorites()).toHaveLength(2);
				// Owner-only actions stay with the owner.
				expect(await storage.machines.rename(theirs.id, person, "taken")).toBe(false);
				expect(await storage.machines.share(theirs.id, person, false)).toBe(false);
				expect(await storage.machines.revoke(await testLease(storage), theirs.id, person, now))
					.toBe(false);
				expect((await storage.machines.get(theirs.id))?.revokedAt).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("clears teammates' favorites of a machine when its owner stops sharing it, and everyone's when it is revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let owned = await owner(storage);
				let teammate = await owner(storage);
				let theirs = machine(owned, { shared: true });
				await storage.machines.create(theirs);
				let now = new Date("2026-01-05T03:04:05.000Z");
				let favorites = async () =>
					(await storage.machines.favorites()).filter(value =>
						value.userId === owned || value.userId === teammate
					).map(value => value.userId).sort();
				await storage.machines.favor({ userId: owned, machineId: theirs.id }, now);
				await storage.machines.favor({ userId: teammate, machineId: theirs.id }, now);
				expect(await favorites()).toEqual([owned, teammate].sort());
				// Stopping sharing takes the machine off the teammate's menu, and out of their favorite.
				expect(await storage.machines.share(theirs.id, owned, false)).toBe(true);
				expect(await favorites()).toEqual([owned]);
				await storage.machines.share(theirs.id, owned, true);
				await storage.machines.favor({ userId: teammate, machineId: theirs.id }, now);
				expect(await favorites()).toEqual([owned, teammate].sort());
				expect(await storage.machines.revoke(await testLease(storage), theirs.id, owned, now)).toBe(
					true,
				);
				expect(await favorites()).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("shares a machine with teammates only at its owner's word, and never once revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				let paired = machine(userId, { shared: true });
				await storage.machines.create(input);
				await storage.machines.create(paired);
				expect((await storage.machines.get(input.id))?.shared).toBeUndefined();
				expect((await storage.machines.get(paired.id))?.shared).toBe(true);
				expect(await storage.machines.share(input.id, userId, true)).toBe(true);
				expect((await storage.machines.get(input.id))?.shared).toBe(true);
				expect(await storage.machines.share(input.id, userId, false)).toBe(true);
				expect((await storage.machines.get(input.id))?.shared).toBeUndefined();
				let now = new Date("2026-01-05T03:04:05.000Z");
				let other = id("machine-teammate");
				await storage.users.put({ id: other, login: "teammate", avatarUrl: "", now });
				expect(await storage.machines.share(input.id, other, true)).toBe(false);
				expect((await storage.machines.get(input.id))?.shared).toBeUndefined();
				await storage.machines.revoke(await testLease(storage), paired.id, userId, now);
				expect(await storage.machines.share(paired.id, userId, true)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("lists the machines their owners share with teammates, never a revoked or unshared one", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let shared = machine(userId, { shared: true });
				let plain = machine(userId);
				let revoked = machine(userId, { shared: true });
				for (let input of [shared, plain, revoked]) await storage.machines.create(input);
				let now = new Date("2026-01-05T03:04:05.000Z");
				await storage.machines.revoke(await testLease(storage), revoked.id, userId, now);
				// The database may hold other tests' machines; this owner's are the ones to read.
				let ids = async () =>
					(await storage.machines.shared()).filter(value => machineUser(value) === userId)
						.map(value => value.id);
				expect(await ids()).toEqual([shared.id]);
				expect((await storage.machines.shared()).find(value => value.id === shared.id))
					.toMatchObject({ owner: { kind: "user", userId }, shared: true });
				await storage.machines.share(plain.id, userId, true);
				expect((await ids()).sort()).toEqual([shared.id, plain.id].sort());
				await storage.machines.share(shared.id, userId, false);
				expect(await ids()).toEqual([plain.id]);
			} finally {
				await storage.close();
			}
		});

		it("keeps a pool machine nobody owns: only an operator's revocation ends it", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let pool = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					credentials: undefined,
				});
				delete pool.credentials;
				let own = machine(userId);
				for (let input of [pool, own]) await storage.machines.create(input);
				expect(await storage.machines.get(pool.id)).toMatchObject({ owner: { kind: "pool" } });
				expect((await storage.machines.get(pool.id))?.credentials).toBeUndefined();
				// The database may hold other tests' pool machines.
				expect((await storage.machines.pool()).map(value => value.id)).toContain(pool.id);
				expect((await storage.machines.pool()).map(value => value.id)).not.toContain(own.id);
				expect((await storage.machines.list(userId)).map(value => value.id)).toEqual([own.id]);
				// Nobody's own changes reach it, and their revocation doesn't either.
				let now = new Date("2026-01-05T03:04:05.000Z");
				expect(await storage.machines.rename(pool.id, userId, "renamed")).toBe(false);
				expect(await storage.machines.share(pool.id, userId, true)).toBe(false);
				expect(await storage.machines.revoke(await testLease(storage), pool.id, userId, now))
					.toBe(false);
				// Nor does the pool's revocation reach a person's machine.
				expect(await storage.machines.revokePool(await testLease(storage), own.id, now)).toBe(
					false,
				);
				// The server's draining mark is a pool machine's alone, and kept until lifted.
				expect(await storage.machines.drain(own.id, now)).toBe(false);
				expect(await storage.machines.drain(pool.id, now)).toBe(true);
				expect((await storage.machines.get(pool.id))?.drainingAt).toEqual(now);
				expect(await storage.machines.drain(pool.id)).toBe(true);
				expect((await storage.machines.get(pool.id))?.drainingAt).toBeUndefined();
				expect(await storage.machines.revokePool(await testLease(storage), pool.id, now)).toBe(
					true,
				);
				expect(await storage.machines.revokePool(await testLease(storage), pool.id, now)).toBe(
					false,
				);
				expect((await storage.machines.get(pool.id))?.revokedAt).toEqual(now);
				expect((await storage.machines.pool()).map(value => value.id)).not.toContain(pool.id);
			} finally {
				await storage.close();
			}
		});

		it("pairs a machine of an attested Azure VM once, ever: none after it, revoked or not", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let resourceId = id(
					"/subscriptions/s/resourcegroups/rg/providers/microsoft.compute/virtualmachines/vm",
				)
					.toLowerCase();
				let attested = () => {
					let input = machine(userId, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
						resourceId,
					});
					delete input.credentials;
					return input;
				};
				let first = attested();
				// Of two at once, one.
				let raced = await Promise.allSettled([
					storage.machines.create(first),
					storage.machines.create(attested()),
				]);
				expect(raced.map(value => value.status).sort()).toEqual(["fulfilled", "rejected"]);
				let created = raced[0]!.status === "fulfilled" ? first.id : undefined;
				let live = created
					?? (await storage.machines.pool()).find(value => value.resourceId === resourceId)!.id;
				expect(await storage.machines.get(live)).toMatchObject({ resourceId });
				// Fencing a VM whose machine is live says which machine it is, and changes nothing.
				expect(await storage.machines.fenceResource(resourceId, new Date())).toEqual({
					machineId: live,
				});
				expect(
					await storage.machines.revokePool(await testLease(storage), live, new Date()),
				).toBe(true);
				// Once that machine is revoked or retired, nothing live has the VM: it is fenced.
				expect(await storage.machines.fenceResource(resourceId, new Date())).toEqual({});
				let again = await storage.machines.create(attested()).catch(caught => caught);
				expect(again).toBeInstanceOf(StorageError);
				expect((again as StorageError).failure).toBe("conflict");
			} finally {
				await storage.close();
			}
		});

		it("never pairs an Azure VM fenced before it paired, and of a fence and a pairing at once one wins", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let vm = () =>
					id("/subscriptions/s/resourcegroups/rg/providers/microsoft.compute/virtualmachines/vm")
						.toLowerCase();
				let attested = (resourceId: string) => {
					let input = machine(userId, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
						resourceId,
					});
					delete input.credentials;
					return input;
				};
				let fenced = vm();
				expect(await storage.machines.fenceResource(fenced, new Date())).toEqual({});
				expect(await storage.machines.fenceResource(fenced, new Date())).toEqual({});
				let refused = await storage.machines.create(attested(fenced)).catch(caught => caught);
				expect((refused as StorageError).failure).toBe("conflict");
				let raced = vm();
				let pairing = attested(raced);
				let [paired, fence] = await Promise.allSettled([
					storage.machines.create(pairing),
					storage.machines.fenceResource(raced, new Date()),
				]);
				expect(fence.status).toBe("fulfilled");
				let fenceWon = fence.status === "fulfilled" && fence.value.machineId === undefined;
				expect(paired.status).toBe(fenceWon ? "rejected" : "fulfilled");
				if (!fenceWon) {
					expect(fence.status === "fulfilled" && fence.value.machineId).toBe(pairing.id);
				}
			} finally {
				await storage.close();
			}
		});

		it("spends a pool pairing key once, for its label, before it expires; a newer one replaces it", async () => {
			let storage = await openedStorage(factory);
			try {
				let operator = await owner(storage);
				let lease = await testLease(storage);
				let label = id("pool-vm");
				let at = new Date("2026-01-05T03:00:00.000Z");
				let later = new Date("2026-01-05T03:20:00.000Z");
				let key = (seed: number) => ({
					id: id("key"),
					digest: bytes(32, seed),
					label,
					createdBy: operator,
					createdAt: at,
					expiresAt: new Date("2026-01-05T03:15:00.000Z"),
				});
				let first = key(7);
				await storage.pool.mintPairingKey(lease, first);
				expect(await storage.pool.spendPairingKey(lease, first.digest, "another-label", at))
					.toBeUndefined();
				expect(await storage.pool.spendPairingKey(lease, first.digest, label, later))
					.toBeUndefined();
				// A newer key for the label replaces the one not spent yet.
				let second = key(8);
				await storage.pool.mintPairingKey(lease, second);
				expect(await storage.pool.spendPairingKey(lease, first.digest, label, at)).toBeUndefined();
				expect(await storage.pool.spendPairingKey(lease, second.digest, label, at)).toBe(second.id);
				expect(await storage.pool.spendPairingKey(lease, second.digest, label, at)).toBeUndefined();
				let paired = machine(operator, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
				});
				delete paired.credentials;
				await storage.machines.create(paired);
				await storage.pool.pairedWith(second.id, paired.id);
			} finally {
				await storage.close();
			}
		});

		it("keeps pool scaler tokens until revoked, apart from status tokens", async () => {
			let storage = await openedStorage(factory);
			try {
				let operator = await owner(storage);
				let at = new Date("2026-01-05T03:00:00.000Z");
				let token = {
					id: id("scaler"),
					digest: bytes(32, 11),
					name: "scaler",
					createdBy: operator,
					createdAt: at,
				};
				await storage.pool.createScalerToken(token);
				expect(await storage.pool.scalerToken(token.digest)).toMatchObject({ id: token.id });
				// Another with the same digest is refused.
				let twin = await storage.pool.createScalerToken({ ...token, id: id("scaler") })
					.catch(caught => caught);
				expect((twin as StorageError).failure).toBe("conflict");
				// A scaler token reads no status, nor a status token any scaling.
				expect(await storage.pool.statusToken(token.digest)).toBeUndefined();
				expect(await storage.pool.revokeScalerToken(token.id, at)).toBe(true);
				expect(await storage.pool.revokeScalerToken(token.id, at)).toBe(false);
				expect(await storage.pool.scalerToken(token.digest)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps pool status tokens until revoked, and each person's pool caps", async () => {
			let storage = await openedStorage(factory);
			try {
				let operator = await owner(storage);
				let at = new Date("2026-01-05T03:00:00.000Z");
				let token = {
					id: id("status"),
					digest: bytes(32, 9),
					name: "deploy",
					createdBy: operator,
					createdAt: at,
				};
				await storage.pool.createStatusToken(token);
				expect(await storage.pool.statusToken(token.digest)).toMatchObject({ id: token.id });
				// A digest is one token's: another with the same one is refused.
				await expect(storage.pool.createStatusToken({ ...token, id: id("status-again") }))
					.rejects.toThrow();
				expect(await storage.pool.revokeStatusToken(token.id, at)).toBe(true);
				expect(await storage.pool.revokeStatusToken(token.id, at)).toBe(false);
				expect(await storage.pool.statusToken(token.digest)).toBeUndefined();
				await storage.pool.setCaps({ userId: operator, planners: 2, runs: 3 });
				await storage.pool.setCaps({ userId: operator, planners: 1, runs: 4 });
				expect((await storage.pool.caps()).filter(value => value.userId === operator))
					.toEqual([{ userId: operator, planners: 1, runs: 4 }]);
			} finally {
				await storage.close();
			}
		});

		it("keeps the pool as a person's choice for a document and as their favorite", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId } = await userAndChannel(storage);
				let now = new Date("2026-01-05T03:04:05.000Z");
				await storage.machines.choose({ channelId, userId, machineId: POOL_CHOICE }, now);
				await storage.machines.favor({ userId, machineId: POOL_CHOICE }, now);
				expect((await storage.machines.choices()).filter(value => value.userId === userId))
					.toEqual([{ channelId, userId, machineId: POOL_CHOICE }]);
				expect((await storage.machines.favorites()).filter(value => value.userId === userId))
					.toEqual([{ userId, machineId: POOL_CHOICE }]);
				// A machine of their own replaces it, and back.
				let input = machine(userId);
				await storage.machines.create(input);
				await storage.machines.choose({ channelId, userId, machineId: input.id }, now);
				expect((await storage.machines.choices()).filter(value => value.userId === userId))
					.toEqual([{ channelId, userId, machineId: input.id }]);
				await storage.machines.choose({ channelId, userId }, now);
				expect((await storage.machines.choices()).filter(value => value.userId === userId))
					.toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("keeps the capabilities a machine reports, and what a document needs", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId } = await userAndChannel(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect((await storage.machines.get(input.id))?.capabilities).toBeUndefined();
				await storage.machines.reportCapabilities(input.id, ["os:linux", "tool:verus"]);
				expect((await storage.machines.get(input.id))?.capabilities)
					.toEqual(["os:linux", "tool:verus"]);
				await storage.machines.reportCapabilities(input.id);
				expect((await storage.machines.get(input.id))?.capabilities).toBeUndefined();
				expect((await storage.channels.get(channelId))?.needs).toBeUndefined();
				let set = await storage.channels.setNeeds({
					id: channelId,
					needs: ["os:windows", "tool:verus"],
				});
				expect(set.changed).toBe(true);
				expect(set.channel.needs).toEqual(["os:windows", "tool:verus"]);
				expect((await storage.channels.get(channelId))?.needs).toEqual([
					"os:windows",
					"tool:verus",
				]);
				expect(
					(await storage.channels.setNeeds({ id: channelId, needs: ["os:windows", "tool:verus"] }))
						.changed,
				).toBe(false);
				await storage.channels.setNeeds({ id: channelId, needs: [] });
				expect((await storage.channels.get(channelId))?.needs).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("remembers each repository a machine connects, once", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let checkout = {
					repositoryId: id("repository"),
					repository: "octo-org/other",
					commit: "b".repeat(40),
				};
				await storage.machines.serve(input.id, checkout);
				await storage.machines.serve(input.id, { ...checkout, commit: "c".repeat(40) });
				expect((await storage.machines.get(input.id))?.repositories).toEqual([
					...input.repositories,
					checkout,
				]);
			} finally {
				await storage.close();
			}
		});
	});
}
