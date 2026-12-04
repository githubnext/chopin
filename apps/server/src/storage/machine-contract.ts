import { describe, expect, it } from "bun:test";

import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";
import { StorageError } from "./errors";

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

const EPOCH = new Date(0);
const AT = new Date("2026-01-07T03:04:05.000Z");

/** Replaces a stored machine's token, as the first use of a new one does; answers its hash. */
export async function replacedToken(storage: StorageAdapter, id: string) {
	let found = (await storage.machines.get(id))!;
	let hash = bytes(32);
	await storage.machines.issueToken(id, { tokenHash: found.tokenHash }, {
		hash,
		issuedAt: new Date(),
	});
	let revision = found.credentials?.revision;
	await storage.machines.replaceToken(
		id,
		{
			tokenHash: found.tokenHash,
			pendingHash: hash,
			issuedAfter: EPOCH,
			...revision === undefined ? {} : { revision },
		},
		revision === undefined ? undefined : { ciphertext: bytes(48, 9), revision: revision + 1 },
	);
	return hash;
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

		it("issues a token to replace a live machine's, found by either, in place of any issued before", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let first = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:04:05.000Z") };
				let second = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:05:05.000Z") };
				let tokens = { tokenHash: input.tokenHash };
				expect(await storage.machines.issueToken(input.id, tokens, first)).toBe(true);
				// Of two issues that read the same tokens, only the first is written.
				expect(await storage.machines.issueToken(input.id, tokens, second)).toBe(false);
				let issued = { ...structuredClone(input), pendingToken: first };
				expect(await storage.machines.get(input.id)).toEqual(issued);
				expect(await storage.machines.byToken(input.tokenHash)).toEqual(issued);
				expect(await storage.machines.byToken(first.hash)).toEqual(issued);
				// A machine that never stored the first asks again with its token, which still works.
				expect(
					await storage.machines.issueToken(
						input.id,
						{ ...tokens, pendingHash: first.hash },
						second,
					),
				).toBe(true);
				expect(await storage.machines.byToken(first.hash)).toBeUndefined();
				expect((await storage.machines.byToken(second.hash))?.id).toBe(input.id);
				expect((await storage.machines.byToken(input.tokenHash))?.pendingToken).toEqual(second);
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(
					await storage.machines.issueToken(
						input.id,
						{ ...tokens, pendingHash: second.hash },
						{ hash: bytes(32), issuedAt: new Date() },
					),
				).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("replaces a machine's token with its pending one and its credentials in one write, once", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let pending = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:04:05.000Z") };
				await storage.machines.issueToken(input.id, { tokenHash: input.tokenHash }, pending);
				let expected = {
					tokenHash: input.tokenHash,
					pendingHash: pending.hash,
					issuedAfter: new Date("2026-01-05T02:54:05.000Z"),
					revision: 1,
				};
				let credentials = { ciphertext: bytes(48, 2), revision: 2 };
				let refused = await storage.machines.replaceToken(input.id, expected, {
					...credentials,
					revision: 3,
				})
					.catch(err => err);
				expect((refused as StorageError).failure).toBe("conflict");
				expect(
					await storage.machines.replaceToken(
						input.id,
						{ ...expected, pendingHash: bytes(32) },
						credentials,
					),
				).toBe(false);
				expect(
					await storage.machines.replaceToken(input.id, { ...expected, revision: 2 }, {
						...credentials,
						revision: 3,
					}),
				).toBe(false);
				// A pending token that waited too long by the time it is written is no token.
				expect(
					await storage.machines.replaceToken(
						input.id,
						{ ...expected, issuedAfter: pending.issuedAt },
						credentials,
					),
				).toBe(false);
				expect(await storage.machines.replaceToken(input.id, expected, credentials)).toBe(true);
				// Of two that read the same tokens, only the first replaces them.
				expect(await storage.machines.replaceToken(input.id, expected, credentials)).toBe(false);
				let replaced = {
					...structuredClone(input),
					tokenHash: pending.hash,
					tokenIssuedAt: pending.issuedAt,
					credentials,
				};
				expect(await storage.machines.get(input.id)).toEqual(replaced);
				expect(await storage.machines.byToken(pending.hash)).toEqual(replaced);
				expect(await storage.machines.byToken(input.tokenHash)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps a machine's token while the one issued to replace it goes unused, a refresh meanwhile included", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let lost = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:04:05.000Z") };
				let stored = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:20:05.000Z") };
				await storage.machines.issueToken(input.id, { tokenHash: input.tokenHash }, lost);
				// The machine stopped before it stored `lost`: its token still names it, and asks again.
				expect((await storage.machines.byToken(input.tokenHash))?.tokenHash).toEqual(
					input.tokenHash,
				);
				await storage.machines.issueToken(
					input.id,
					{ tokenHash: input.tokenHash, pendingHash: lost.hash },
					stored,
				);
				expect(
					await storage.machines.replaceToken(
						input.id,
						{ tokenHash: input.tokenHash, pendingHash: lost.hash, issuedAfter: EPOCH, revision: 1 },
						{ ciphertext: bytes(48, 2), revision: 2 },
					),
				).toBe(false);
				// GitHub's refresh stored revision 2 first, so a replacement that read revision 1 waits for it.
				let refreshed = { ciphertext: bytes(48, 3), revision: 2 };
				expect(await storage.machines.rotate(input.id, 1, refreshed)).toBe(true);
				let tokens = { tokenHash: input.tokenHash, pendingHash: stored.hash, issuedAfter: EPOCH };
				let credentials = { ciphertext: bytes(48, 4), revision: 3 };
				expect(
					await storage.machines.replaceToken(input.id, { ...tokens, revision: 1 }, {
						...credentials,
						revision: 2,
					}),
				).toBe(false);
				expect((await storage.machines.get(input.id))?.credentials).toEqual(refreshed);
				expect(
					await storage.machines.replaceToken(input.id, { ...tokens, revision: 2 }, credentials),
				)
					.toBe(true);
				expect(await storage.machines.get(input.id)).toMatchObject({
					tokenHash: stored.hash,
					tokenIssuedAt: stored.issuedAt,
					credentials,
				});
			} finally {
				await storage.close();
			}
		});

		it("revokes a machine for its own token only while it is its token, or its pending one in time", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let lease = await testLease(storage);
				let issuedAt = new Date("2026-01-05T03:04:05.000Z");
				let pending = bytes(32);
				await storage.machines.issueToken(input.id, { tokenHash: input.tokenHash }, {
					hash: pending,
					issuedAt,
				});
				let before = new Date(issuedAt.getTime() - 1_000);
				let after = new Date(issuedAt.getTime() + 1_000);
				let revoke = (hash: Uint8Array, pendingAfter: Date) =>
					storage.machines.revoke(lease, input.id, userId, AT, { hash, pendingAfter });
				expect(await revoke(bytes(32), before)).toBe(false);
				expect(await revoke(pending, after)).toBe(false);
				expect((await storage.machines.get(input.id))?.revokedAt).toBeUndefined();
				expect(await revoke(pending, before)).toBe(true);
				expect((await storage.machines.get(input.id))?.revokedAt).toEqual(AT);
				let other = machine(userId);
				await storage.machines.create(other);
				let replaced = await replacedToken(storage, other.id);
				expect(
					await storage.machines.revoke(lease, other.id, userId, AT, {
						hash: other.tokenHash,
						pendingAfter: EPOCH,
					}),
				)
					.toBe(false);
				expect(
					await storage.machines.revoke(lease, other.id, userId, AT, {
						hash: replaced,
						pendingAfter: EPOCH,
					}),
				)
					.toBe(true);
			} finally {
				await storage.close();
			}
		});

		it("records what a machine's token asks for only while it is still the live machine's token", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				let stale = input.tokenHash;
				let token = await replacedToken(storage, input.id);
				let seen = new Date("2026-01-06T03:04:05.000Z");
				let problem = { reason: "No KVM." };
				let report = { host: { processors: 8, memoryMib: 16_384 } } as never;
				let repository = {
					repositoryId: id("repository"),
					repository: "octo-org/other",
					commit: "b".repeat(40),
				};
				await storage.machines.seen(input.id, seen, stale);
				await storage.machines.vmProblem(input.id, problem, stale);
				await storage.machines.reportResources(input.id, report, stale);
				await storage.machines.serve(input.id, repository, stale);
				let unchanged = await storage.machines.get(input.id);
				expect(unchanged?.lastSeenAt).toEqual(input.lastSeenAt);
				expect(unchanged?.vmProblem).toBeUndefined();
				expect(unchanged?.resourceReport).toBeUndefined();
				expect(unchanged?.repositories).toEqual(input.repositories);
				await storage.machines.seen(input.id, seen, token);
				await storage.machines.vmProblem(input.id, problem, token);
				await storage.machines.reportResources(input.id, report, token);
				await storage.machines.serve(input.id, repository, token);
				let changed = await storage.machines.get(input.id);
				expect(changed?.lastSeenAt).toEqual(seen);
				expect(changed?.vmProblem).toEqual(problem);
				expect(changed?.resourceReport).toEqual(report);
				expect(changed?.repositories).toEqual([...input.repositories, repository]);
			} finally {
				await storage.close();
			}
		});

		it("replaces the token of a machine without credentials, giving it none", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId, { credentials: undefined });
				await storage.machines.create(input);
				let pending = { hash: bytes(32), issuedAt: new Date("2026-01-05T03:04:05.000Z") };
				await storage.machines.issueToken(input.id, { tokenHash: input.tokenHash }, pending);
				let expected = {
					tokenHash: input.tokenHash,
					pendingHash: pending.hash,
					issuedAfter: EPOCH,
				};
				let given = await storage.machines.replaceToken(input.id, expected, {
					ciphertext: bytes(48, 2),
					revision: 2,
				})
					.catch(err => err);
				expect((given as StorageError).failure).toBe("conflict");
				expect(await storage.machines.replaceToken(input.id, expected)).toBe(true);
				let found = await storage.machines.get(input.id);
				expect(found?.tokenHash).toEqual(pending.hash);
				expect(found?.credentials).toBeUndefined();
				await storage.machines.issueToken(input.id, { tokenHash: pending.hash }, {
					hash: bytes(32),
					issuedAt: new Date("2026-01-05T03:05:05.000Z"),
				});
				let next = (await storage.machines.get(input.id))!.pendingToken!;
				await storage.machines.revoke(await testLease(storage), input.id, userId, new Date());
				expect(
					await storage.machines.replaceToken(input.id, {
						tokenHash: pending.hash,
						pendingHash: next.hash,
						issuedAfter: EPOCH,
					}),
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
				expect(await storage.pool.scaled()).toBe(false);
				await storage.pool.createScalerToken(token);
				expect(await storage.pool.scalerToken(token.digest)).toMatchObject({ id: token.id });
				expect(await storage.pool.scaled()).toBe(true);
				// Another with the same digest is refused.
				let twin = await storage.pool.createScalerToken({ ...token, id: id("scaler") })
					.catch(caught => caught);
				expect((twin as StorageError).failure).toBe("conflict");
				// A scaler token reads no status, nor a status token any scaling.
				expect(await storage.pool.statusToken(token.digest)).toBeUndefined();
				expect(await storage.pool.revokeScalerToken(token.id, at)).toBe(true);
				expect(await storage.pool.revokeScalerToken(token.id, at)).toBe(false);
				expect(await storage.pool.scalerToken(token.digest)).toBeUndefined();
				expect(await storage.pool.scaled()).toBe(false);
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

		it("leases a pool machine once, as its runner key's one live runner, until it is spent; spent is final", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let poolMachine = () => {
					let input = machine(userId, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
					});
					delete input.credentials;
					return input;
				};
				let first = poolMachine();
				let second = poolMachine();
				let third = poolMachine();
				let own = machine(userId);
				for (let input of [first, second, third, own]) await storage.machines.create(input);
				let key = `document:${id("runner")}`;
				let runner = { key, document: id("runner-document"), userId };
				let at = new Date("2026-01-05T03:00:00.000Z");
				let lease = await testLease(storage);
				// A person's own machine is no runner.
				expect(await storage.machines.lease(lease, own.id, runner, at)).toBe(false);
				expect(await storage.machines.lease(lease, first.id, runner, at)).toBe(true);
				expect((await storage.machines.get(first.id))?.lease).toEqual({ ...runner, at });
				expect((await storage.machines.pool()).find(value => value.id === first.id)?.lease)
					.toEqual({ ...runner, at });
				// Set once: not again, for any key.
				expect(
					await storage.machines.lease(lease, first.id, { ...runner, key: `${key}:other` }, at),
				).toBe(false);
				// One live runner per key.
				expect(await storage.machines.lease(lease, second.id, runner, at)).toBe(false);
				expect((await storage.machines.get(second.id))?.lease).toBeUndefined();
				// What it keeps of its Planner, written whole while its turn's number is the one it was
				// decided from: saved, not saved, or not known, and the jobs whose files aren't saved.
				expect((await storage.machines.get(first.id))?.plannerSaved).toBeUndefined();
				expect(
					await storage.machines.plannerRecord(first.id, { plannerTurn: 1, plannerSaved: true }, 2),
				).toBe(false);
				expect(await storage.machines.get(first.id)).not.toHaveProperty("plannerTurn");
				expect(
					await storage.machines.plannerRecord(
						first.id,
						{ plannerTurn: 1, plannerSaved: true },
						undefined,
					),
				).toBe(true);
				expect(await storage.machines.get(first.id)).toMatchObject({
					plannerTurn: 1,
					plannerSaved: true,
				});
				expect(
					await storage.machines.plannerRecord(first.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
						plannerJobs: { "job-1": "job-turn-1" },
					}, 1),
				).toBe(true);
				let second2 = await storage.machines.get(first.id);
				expect(second2).toMatchObject({
					plannerTurn: 2,
					plannerTurnId: "turn-2",
					plannerJobs: { "job-1": "job-turn-1" },
				});
				expect(second2?.plannerSaved).toBeUndefined();
				// A write decided from turn 1's record, landing after turn 2 began, changes nothing.
				expect(
					await storage.machines.plannerRecord(first.id, { plannerTurn: 1, plannerSaved: true }, 1),
				).toBe(false);
				expect((await storage.machines.get(first.id))?.plannerSaved).toBeUndefined();
				expect(
					await storage.machines.plannerRecord(first.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
						plannerSaved: false,
					}, 2),
				).toBe(true);
				let written = (await storage.machines.pool()).find(value => value.id === first.id);
				expect(written).toMatchObject({
					plannerTurn: 2,
					plannerTurnId: "turn-2",
					plannerSaved: false,
				});
				expect(written?.plannerJobs).toBeUndefined();
				// Spent once, final; then the key may have a new runner.
				let spent = new Date("2026-01-05T04:00:00.000Z");
				expect(await storage.machines.spend(first.id, spent)).toBe(true);
				expect(await storage.machines.spend(first.id, spent)).toBe(false);
				expect((await storage.machines.get(first.id))?.spentAt).toEqual(spent);
				expect(await storage.machines.lease(lease, second.id, runner, spent)).toBe(true);
				// A spent machine is leased to nothing again, even unleased.
				expect(await storage.machines.spend(third.id, spent)).toBe(true);
				expect(await storage.machines.lease(lease, third.id, { ...runner, key: `${key}:3` }, spent))
					.toBe(false);
				// An operator's revocation leaves spending to Chopin, once what ran there is ended; but a
				// revoked runner is no live one, so its key may lease again.
				expect(await storage.machines.revokePool(await testLease(storage), second.id, spent))
					.toBe(true);
				expect((await storage.machines.get(second.id))?.spentAt).toBeUndefined();
				let fourth = poolMachine();
				let fifth = poolMachine();
				await storage.machines.create(fourth);
				await storage.machines.create(fifth);
				// A draining machine is leased to nothing.
				expect(await storage.machines.drain(fifth.id, spent)).toBe(true);
				expect(await storage.machines.lease(lease, fifth.id, { ...runner, key: `${key}:5` }, spent))
					.toBe(false);
				expect(await storage.machines.lease(lease, fourth.id, runner, spent)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		it("keeps the pool's size for each OS, 8 cores until an operator sets another", async () => {
			let storage = await openedStorage(factory);
			try {
				let operator = await owner(storage);
				expect(await storage.pool.sizes()).toEqual({ linux: { cores: 8 }, windows: { cores: 8 } });
				let at = new Date("2026-01-05T03:00:00.000Z");
				await storage.pool.setSize("windows", 16, operator, at);
				expect(await storage.pool.sizes()).toEqual({
					linux: { cores: 8 },
					windows: { cores: 16, updatedAt: at, updatedBy: operator },
				});
				await storage.pool.setSize("linux", 2, operator, at);
				expect((await storage.pool.sizes()).linux.cores).toBe(2);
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
