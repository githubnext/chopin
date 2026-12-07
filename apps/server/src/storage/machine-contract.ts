import { describe, expect, it } from "bun:test";

import { runnerKey } from "../experiments/runner-key";
import { contractId as id, openedStorage, testLease, userAndChannel } from "./contract-support";
import { PoolVmMappingMissing, StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { BaseAsk, BuilderLeaseRecord, CreateMachine } from "./model";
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
	await storage.machines.replaceToken(id, {
		tokenHash: found.tokenHash,
		pendingHash: hash,
		issuedAfter: EPOCH,
	});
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

		it("reads a machine with GitHub's refusal of a person in one step", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId);
				await storage.machines.create(input);
				expect(await storage.machines.getWithRefusal(input.id, userId)).toEqual({
					machine: structuredClone(input),
				});
				let refused = new Date("2026-01-03T03:04:05.000Z");
				expect(await storage.githubRefusals.refuse(userId, refused, refused)).toBe(true);
				expect(await storage.machines.getWithRefusal(input.id, userId)).toEqual({
					machine: structuredClone(input),
					refusedAt: refused,
					lastRefusedAt: refused,
				});
				// A sign-in lifts the refusal; when GitHub last refused them stays.
				await storage.githubRefusals.signedIn(userId, new Date(refused.getTime() + 60_000));
				expect(await storage.machines.getWithRefusal(input.id, userId)).toEqual({
					machine: structuredClone(input),
					lastRefusedAt: refused,
				});
				// A refusal Chopin can't confirm is read with them, pending.
				let asked = new Date(refused.getTime() + 120_000);
				await storage.githubRefusals.pend(userId, asked, "GitHub didn't answer");
				expect(await storage.machines.getWithRefusal(input.id, userId)).toEqual({
					machine: structuredClone(input),
					lastRefusedAt: refused,
					pending: { since: asked, cause: "GitHub didn't answer" },
				});
				let replaced = await replacedToken(storage, input.id);
				expect((await storage.machines.getWithRefusal(input.id, userId)).machine?.tokenHash)
					.toEqual(replaced);
				expect(await storage.machines.getWithRefusal(id("gone"), userId)).toEqual({});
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

		it("replaces a machine's token with its pending one in one write, once", async () => {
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
				};
				expect(
					await storage.machines.replaceToken(input.id, { ...expected, pendingHash: bytes(32) }),
				).toBe(false);
				// A pending token that waited too long by the time it is written is no token.
				expect(
					await storage.machines.replaceToken(input.id, {
						...expected,
						issuedAfter: pending.issuedAt,
					}),
				).toBe(false);
				expect(await storage.machines.replaceToken(input.id, expected)).toBe(true);
				// Of two that read the same tokens, only the first replaces them.
				expect(await storage.machines.replaceToken(input.id, expected)).toBe(false);
				let replaced = {
					...structuredClone(input),
					tokenHash: pending.hash,
					tokenIssuedAt: pending.issuedAt,
				};
				expect(await storage.machines.get(input.id)).toEqual(replaced);
				expect(await storage.machines.byToken(pending.hash)).toEqual(replaced);
				expect(await storage.machines.byToken(input.tokenHash)).toBeUndefined();
				// Nor once the machine is revoked.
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

		it("keeps a machine's token while the one issued to replace it goes unused", async () => {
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
					await storage.machines.replaceToken(input.id, {
						tokenHash: input.tokenHash,
						pendingHash: lost.hash,
						issuedAfter: EPOCH,
					}),
				).toBe(false);
				expect(
					await storage.machines.replaceToken(input.id, {
						tokenHash: input.tokenHash,
						pendingHash: stored.hash,
						issuedAfter: EPOCH,
					}),
				).toBe(true);
				expect(await storage.machines.get(input.id)).toEqual(expect.objectContaining({
					tokenHash: stored.hash,
					tokenIssuedAt: stored.issuedAt,
				}));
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
				await storage.machines.seen(input.id, seen, stale);
				await storage.machines.vmProblem(input.id, problem, stale);
				await storage.machines.reportResources(input.id, report, stale);
				let unchanged = await storage.machines.get(input.id);
				expect(unchanged?.lastSeenAt).toEqual(input.lastSeenAt);
				expect(unchanged?.vmProblem).toBeUndefined();
				expect(unchanged?.resourceReport).toBeUndefined();
				await storage.machines.seen(input.id, seen, token);
				await storage.machines.vmProblem(input.id, problem, token);
				await storage.machines.reportResources(input.id, report, token);
				let changed = await storage.machines.get(input.id);
				expect(changed?.lastSeenAt).toEqual(seen);
				expect(changed?.vmProblem).toEqual(problem);
				expect(changed?.resourceReport).toEqual(report);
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

		it("keeps the scale set the scaler first said a VM belongs to for the machine that paired as that VM, never changed, and none for a later VM of its name", async () => {
			let storage = await openedStorage(factory);
			// The scaler's token is revoked at the end, so no later test finds the pool scaled.
			let scalerId = id("scaler");
			try {
				let operator = await owner(storage);
				let scaler = bytes(32, 12);
				await storage.pool.createScalerToken({
					id: scalerId,
					digest: scaler,
					name: "scaler",
					createdBy: operator,
					createdAt: new Date(),
				});
				let group = "/subscriptions/s/resourcegroups/rg/providers/microsoft.compute";
				let copiers = `${group}/virtualmachinescalesets/copiers`;
				let mapped = async (scaleSet?: string) => {
					let resourceId = id(`${group}/virtualmachines/vm`).toLowerCase();
					let vmId = crypto.randomUUID();
					expect(
						await storage.machines.registerPoolVm(scaler, resourceId, vmId, undefined, scaleSet),
					)
						.toBe(true);
					return { resourceId, vmId };
				};
				let paired = async ({ resourceId, vmId }: { resourceId: string; vmId: string }) => {
					let input = machine(operator, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
						resourceId,
						vmId,
					});
					delete input.credentials;
					let expiresAt = new Date(Date.now() + 60_000);
					await storage.machines.create(input, {
						nonce: String(1_000_000_000 + Math.floor(Math.random() * 4_000_000_000)),
						purpose: "pair",
						payload: "test",
						expiresAt,
						documentExpiresAt: expiresAt,
					});
					return input.id;
				};
				let runners = `${group}/virtualmachinescalesets/runners`;
				let register = (vm: { resourceId: string; vmId: string }, scaleSet?: string) =>
					storage.machines.registerPoolVm(scaler, vm.resourceId, vm.vmId, undefined, scaleSet);
				// Said again, the same is kept; another, or one where the first said none, is refused.
				let member = await mapped(copiers);
				expect(await register(member, copiers)).toBe(true);
				expect(await register(member, runners)).toBe("scale-set-fixed");
				expect(await register(member)).toBe("scale-set-fixed");
				let plain = await mapped();
				expect(await register(plain, copiers)).toBe("scale-set-fixed");
				let copier = await paired(member);
				expect(await storage.machines.poolVmScaleSet(copier)).toBe(copiers);
				// Once its VM paired, no scaler changes it.
				expect(await register(member, runners)).toBe("vm-used");
				expect(await storage.machines.poolVmScaleSet(copier)).toBe(copiers);
				// Nor makes a machine that ran a copier: it paired with none and was leased as a runner.
				let ran = await paired(plain);
				let lease = await testLease(storage);
				expect(
					await storage.machines.lease(lease, ran, {
						key: `document:${id("runner")}`,
						document: id("runner-document"),
						userId: operator,
					}, new Date()),
				).toBe(true);
				expect(await register(plain, copiers)).toBe("vm-used");
				expect(await storage.machines.poolVmScaleSet(ran)).toBeUndefined();
				// The copier's VM is deleted, and a standalone VM takes its name: neither machine is a copier.
				expect(await storage.machines.revokePool(lease, copier, new Date())).toBe(true);
				expect(
					await storage.machines.removePoolVm(scaler, member.resourceId, member.vmId),
				).toBe(true);
				let standalone = { resourceId: member.resourceId, vmId: crypto.randomUUID() };
				expect(await register(standalone)).toBe(true);
				expect(await storage.machines.poolVmScaleSet(await paired(standalone))).toBeUndefined();
				expect(await storage.machines.poolVmScaleSet(copier)).toBeUndefined();
				// A copier's VM deleted with its mapping left behind: a standalone VM of its name can't be
				// mapped at that resource, so it can't pair as one there, and it is no copier.
				let left = await mapped(copiers);
				let leftCopier = await paired(left);
				expect(await storage.machines.revokePool(lease, leftCopier, new Date())).toBe(true);
				let reused = { resourceId: left.resourceId, vmId: crypto.randomUUID() };
				expect(await register(reused, copiers)).toBe(false);
				expect(await register(reused)).toBe(false);
				let pairing = await paired(reused).catch((caught: unknown) => caught);
				expect(pairing).toBeInstanceOf(PoolVmMappingMissing);
				expect((await storage.machines.pool()).some(machine => machine.vmId === reused.vmId)).toBe(
					false,
				);
				// A machine of no mapped VM has none.
				expect(await storage.machines.poolVmScaleSet(id("machine"))).toBeUndefined();
			} finally {
				await storage.pool.revokeScalerToken(scalerId, new Date());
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

		it("a former writer cannot spend a runner or change its Planner record", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let input = machine(userId, { owner: { kind: "pool" }, repositories: [], autoRun: false });
				delete input.credentials;
				await storage.machines.create(input);
				let lease = await testLease(storage);
				expect(await storage.leases.release(lease)).toBe(true);
				let successor = (await storage.leases.acquire(lease.name, id("successor"), 60_000))!;
				let placed = { plannerTurn: 1, plannerSaved: true };
				expect(await storage.machines.plannerRecord(successor, input.id, placed, undefined)).toBe(
					true,
				);
				let at = new Date("2026-01-05T03:00:00.000Z");
				await expect(storage.machines.spend(lease, input.id, at))
					.rejects.toMatchObject({ failure: "conflict" });
				await expect(storage.machines.plannerRecord(lease, input.id, { plannerTurn: 2 }, 1))
					.rejects.toMatchObject({ failure: "conflict" });
				let stored = await storage.machines.get(input.id);
				expect(stored?.spentAt).toBeUndefined();
				expect(stored).toMatchObject(placed);
				expect(await storage.machines.spend(successor, input.id, at)).toBe(true);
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
					await storage.machines.plannerRecord(lease, first.id, {
						plannerTurn: 1,
						plannerSaved: true,
					}, 2),
				).toBe(false);
				expect(await storage.machines.get(first.id)).not.toHaveProperty("plannerTurn");
				expect(
					await storage.machines.plannerRecord(
						lease,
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
					await storage.machines.plannerRecord(lease, first.id, {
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
					await storage.machines.plannerRecord(lease, first.id, {
						plannerTurn: 1,
						plannerSaved: true,
					}, 1),
				).toBe(false);
				expect((await storage.machines.get(first.id))?.plannerSaved).toBeUndefined();
				let unsaved = [
					{ reason: "snapshots-off" },
					{ reason: "untracked", path: "notes.md" },
					{ reason: "unpushed", commits: 2 },
				];
				expect(
					await storage.machines.plannerRecord(lease, first.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
						plannerSaved: false,
						plannerUnsaved: unsaved,
					}, 2),
				).toBe(true);
				let written = (await storage.machines.pool()).find(value => value.id === first.id);
				expect(written).toMatchObject({
					plannerTurn: 2,
					plannerTurnId: "turn-2",
					plannerSaved: false,
					plannerUnsaved: unsaved,
				});
				expect(written?.plannerJobs).toBeUndefined();
				// What it named as not saved goes with a record that names none.
				expect(
					await storage.machines.plannerRecord(lease, first.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
						plannerSaved: true,
					}, 2),
				).toBe(true);
				expect((await storage.machines.get(first.id))?.plannerUnsaved).toBeUndefined();
				expect(
					await storage.machines.plannerRecord(lease, first.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
						plannerSaved: false,
					}, 2),
				).toBe(true);
				// Spent once, final; then the key may have a new runner.
				let spent = new Date("2026-01-05T04:00:00.000Z");
				expect(await storage.machines.spend(lease, first.id, spent)).toBe(true);
				expect(await storage.machines.spend(lease, first.id, spent)).toBe(false);
				expect((await storage.machines.get(first.id))?.spentAt).toEqual(spent);
				expect(await storage.machines.lease(lease, second.id, runner, spent)).toBe(true);
				// A spent machine is leased to nothing again, even unleased.
				expect(await storage.machines.spend(lease, third.id, spent)).toBe(true);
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

		it("reads a runner key's earlier runners for a waking runner, and records a spent one's tokens ended only under the writer lease that leased it", async () => {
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
				let elsewhere = poolMachine();
				for (let input of [first, second, elsewhere]) await storage.machines.create(input);
				let key = `document:${id("fence")}`;
				let runner = { key, document: id("fence-document"), userId };
				let lease = await testLease(storage);
				expect(await storage.machines.lease(lease, first.id, runner, new Date())).toBe(true);
				expect(
					await storage.machines.lease(
						lease,
						elsewhere.id,
						{ ...runner, key: `${key}:other` },
						new Date(),
					),
				).toBe(true);
				expect(await storage.machines.earlierRunners(key, second.id)).toEqual([
					{ id: first.id, spent: false, leaseFencing: lease.fencing, tokensEnded: false },
				]);
				// Not before it is spent.
				expect(await storage.machines.markTokensEnded(lease, first.id)).toBe(false);
				expect(await storage.machines.spend(lease, first.id, new Date())).toBe(true);
				expect(await storage.machines.lease(lease, second.id, runner, new Date())).toBe(true);
				expect(await storage.machines.earlierRunners(key, second.id)).toEqual([
					{ id: first.id, spent: true, leaseFencing: lease.fencing, tokensEnded: false },
				]);
				expect(await storage.machines.markTokensEnded(lease, first.id)).toBe(true);
				expect(await storage.machines.markTokensEnded(lease, first.id)).toBe(false);
				expect(await storage.machines.earlierRunners(key, second.id)).toEqual([
					{ id: first.id, spent: true, leaseFencing: lease.fencing, tokensEnded: true },
				]);
				// The runner itself is never its own earlier runner.
				expect((await storage.machines.earlierRunners(key, first.id)).map(found => found.id))
					.toEqual([second.id]);
			} finally {
				await storage.close();
			}
		});

		it("leases a pool machine with a helper key as a builder once, and records one base per builder lease while it holds", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				// PostgreSQL's own clock also decides whether a builder lease has ended.
				let at = new Date();
				let lease = await testLease(storage);
				/** Each machine's token, which a base is recorded with. */
				let tokens = new Map<string, Uint8Array>();
				/** A pool machine paired with its VM's id, and its helper's key bound unless `keyless`. */
				let helped = async (keyless = false) => {
					let input = machine(userId, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
						vmId: crypto.randomUUID(),
					});
					delete input.credentials;
					await storage.machines.create(input);
					tokens.set(input.id, input.tokenHash);
					if (keyless) return input;
					let now = new Date();
					// A key challenge's nonce, in the upper half of its range.
					let nonce = String(5_000_000_000 + Math.floor(Math.random() * 5e9));
					let challenge = {
						nonce,
						purpose: "register-key" as const,
						machineId: input.id,
						payload: id("payload"),
						issuedAt: now,
						expiresAt: new Date(now.getTime() + 60_000),
					};
					expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
					expect(
						await storage.machines.bindPoolImageKey(input, input.vmId!, "k".repeat(43), {
							nonce,
							purpose: "register-key",
							payload: challenge.payload,
							expiresAt: challenge.expiresAt,
							documentExpiresAt: challenge.expiresAt,
						}, now),
					).toBe(true);
					return input;
				};
				let builderOf = (machineId: string) => ({
					id: crypto.randomUUID(),
					machineId,
					baseId: crypto.randomUUID(),
					repositoryId: id("repository"),
					repositoryOwner: "octo-org",
					repositoryName: "score",
					commit: "a".repeat(40),
					os: "linux" as const,
					image: "2026.1205.1345",
					keyId: "0123456789abcdef",
					leasedAt: at,
					expiresAt: new Date(at.getTime() + 60 * 60_000),
				});
				let first = await helped();
				let keyless = await helped(true);
				let runner = await helped();
				// With the revision of the wanted base its build is for, which a later writer reads back.
				let built: BuilderLeaseRecord = { ...builderOf(first.id), wantedRevision: 12 };
				// Only a pool machine whose helper key is bound, and only once, as a builder or a runner.
				expect(
					await storage.machines.leaseBuilder(
						lease,
						builderOf(keyless.id),
						at,
						tokens.get(keyless.id)!,
					),
				).toBe(false);
				// Only with the token its machine has now.
				expect(await storage.machines.leaseBuilder(lease, built, at, tokens.get(runner.id)!)).toBe(
					false,
				);
				expect(await storage.machines.leaseBuilder(lease, built, at, tokens.get(first.id)!)).toBe(
					true,
				);
				// Its lease runs from storage's clock as it was written (the caller's, where storage has
				// none), for as long as it was asked for: the machine's lease time is the lease's.
				let written = (await storage.machines.builderLease(built.id))!;
				expect(written).toEqual({
					...built,
					leasedAt: expect.any(Date),
					expiresAt: expect.any(Date),
				});
				expect(written.expiresAt.getTime() - written.leasedAt.getTime()).toBe(60 * 60_000);
				// A lease of no length leases nothing, however its times read.
				let hollow = builderOf((await helped()).id);
				expect(
					await storage.machines.leaseBuilder(
						lease,
						{ ...hollow, expiresAt: hollow.leasedAt },
						at,
						tokens.get(hollow.machineId)!,
					),
				).toBe(false);
				expect((await storage.machines.get(hollow.machineId))?.builder).toBeUndefined();
				// A record whose times are already past leases its machine all the same: its own times
				// never decide the lease, which runs from storage's clock for the length it asks.
				let late = builderOf((await helped()).id);
				let past = new Date(at.getTime() - 3 * 60 * 60_000);
				expect(
					await storage.machines.leaseBuilder(
						lease,
						{ ...late, leasedAt: past, expiresAt: new Date(past.getTime() + 60 * 60_000) },
						at,
						tokens.get(late.machineId)!,
					),
				).toBe(true);
				let lateWritten = (await storage.machines.builderLease(late.id))!;
				expect(lateWritten.expiresAt.getTime() - lateWritten.leasedAt.getTime()).toBe(60 * 60_000);
				expect(Math.abs(lateWritten.leasedAt.getTime() - Date.now())).toBeLessThan(60_000);
				expect((await storage.machines.get(late.machineId))?.builder).toEqual({
					id: late.id,
					at: lateWritten.leasedAt,
				});
				expect(Math.abs(written.leasedAt.getTime() - Date.now())).toBeLessThan(60_000);
				expect((await storage.machines.get(first.id))?.builder).toEqual({
					id: built.id,
					at: written.leasedAt,
				});
				expect((await storage.machines.pool()).find(value => value.id === first.id)?.builder)
					.toEqual({ id: built.id, at: written.leasedAt });
				expect((await storage.machines.get(first.id))?.lease).toBeUndefined();
				// A build a push asked for, of the same base, waits out the spacing since that one started.
				let spaced = await helped();
				let next = {
					...builderOf(spaced.id),
					repositoryId: built.repositoryId,
					os: built.os,
					image: built.image,
				};
				expect(
					await storage.machines.leaseBuilder(lease, next, at, tokens.get(spaced.id)!, 15 * 60_000),
				).toBe(false);
				expect(await storage.machines.leaseBuilder(lease, next, at, tokens.get(spaced.id)!, 0))
					.toBe(
						true,
					);
				expect(
					await storage.machines.leaseBuilder(
						lease,
						builderOf(first.id),
						at,
						tokens.get(first.id)!,
					),
				).toBe(false);
				let key = `document:${id("runner")}`;
				let document = { key, document: id("runner-document"), userId };
				expect(await storage.machines.lease(lease, first.id, document, at)).toBe(false);
				expect(await storage.machines.lease(lease, runner.id, document, at)).toBe(true);
				expect(
					await storage.machines.leaseBuilder(
						lease,
						builderOf(runner.id),
						at,
						tokens.get(runner.id)!,
					),
				).toBe(false);
				// A builder's helper key is never replaced.
				expect(await storage.machines.get(first.id)).toMatchObject({
					helperPublicKey: "k".repeat(43),
				});

				let base = {
					id: built.baseId,
					builderLease: built.id,
					repositoryId: built.repositoryId,
					os: built.os,
					image: built.image,
					kind: "blueprint" as const,
					digest: "d".repeat(64),
					contentId: `base-${"c".repeat(32)}`,
					rawSha256: "1".repeat(64),
					compactSha256: "2".repeat(64),
					machineId: first.id,
					keyId: built.keyId,
					recordedAt: at,
				};
				let later = new Date(at.getTime() + 60_000);
				// Only what its lease names.
				for (
					let wrong of [
						{ repositoryId: id("repository") },
						{ os: "windows" as const },
						{ image: "2026.1206.0000" },
						{ keyId: "fedcba9876543210" },
						{ machineId: runner.id },
						{ id: crypto.randomUUID() },
					]
				) {
					expect(
						await storage.machines.recordBase(
							lease,
							{ ...base, ...wrong },
							later,
							tokens.get(first.id)!,
						),
						JSON.stringify(wrong),
					)
						.toBe("refused");
				}
				// Not with a token that isn't its machine's own now.
				expect(await storage.machines.recordBase(lease, base, later, tokens.get(runner.id)!)).toBe(
					"refused",
				);
				expect(await storage.machines.recordBase(lease, base, later, tokens.get(first.id)!)).toBe(
					"recorded",
				);
				expect(
					await storage.machines.recordBase(
						lease,
						{ ...base, kind: "clone-only" },
						later,
						tokens.get(first.id)!,
					),
				)
					.toBe("already");
				// Stamped with storage's own clock, where it has one.
				let stamped = { ...base, recordedAt: expect.any(Date) };
				expect(await storage.machines.base(base.id)).toEqual(stamped);
				expect(await storage.machines.currentBase(base.repositoryId, "linux", base.image))
					.toEqual(stamped);
				// Its age is storage's to judge: just recorded, it isn't a day old, and it is 0 ms old.
				expect(
					await storage.machines.currentBaseDue(
						base.repositoryId,
						"linux",
						base.image,
						24 * 60 * 60_000,
						later,
					),
				).toEqual({ base: stamped, due: false });
				expect(
					(await storage.machines.currentBaseDue(base.repositoryId, "linux", base.image, 0, later))
						?.due,
				).toBe(true);
				expect(
					await storage.machines.currentBaseDue(base.repositoryId, "windows", base.image, 0, later),
				).toBeUndefined();
				expect(await storage.machines.currentBase(base.repositoryId, "windows", base.image))
					.toBeUndefined();
				expect(await storage.machines.currentBase(base.repositoryId, "linux", "2026.1206.0000"))
					.toBeUndefined();

				// A plain clone recorded after a base with setup doesn't replace it; a later setup does.
				let cloneOnly = builderOf((await helped()).id);
				cloneOnly.repositoryId = base.repositoryId;
				let newer = builderOf((await helped()).id);
				newer.repositoryId = base.repositoryId;
				for (let value of [cloneOnly, newer]) {
					expect(
						await storage.machines.leaseBuilder(lease, value, at, tokens.get(value.machineId)!),
					).toBe(true);
				}
				let recordOf = (value: typeof built, kind: "blueprint" | "clone-only") => ({
					...base,
					id: value.baseId,
					builderLease: value.id,
					machineId: value.machineId,
					kind,
				});
				expect(
					await storage.machines.recordBase(
						lease,
						recordOf(cloneOnly, "clone-only"),
						later,
						tokens.get(cloneOnly.machineId)!,
					),
				)
					.toBe("recorded");
				expect((await storage.machines.currentBase(base.repositoryId, "linux", base.image))?.id)
					.toBe(base.id);
				expect(
					await storage.machines.recordBase(
						lease,
						{ ...recordOf(newer, "blueprint"), guestBase: "ab".repeat(32) },
						later,
						tokens.get(newer.machineId)!,
					),
				)
					.toBe("recorded");
				expect((await storage.machines.currentBase(base.repositoryId, "linux", base.image))?.id)
					.toBe(newer.baseId);
				// The guest base its builder's disk came from is kept with it as signed; one with none has none.
				expect(
					(await storage.machines.currentBase(base.repositoryId, "linux", base.image))?.guestBase,
				)
					.toBe("ab".repeat(32));
				expect(await storage.machines.base(base.id)).not.toHaveProperty("guestBase");

				// A spent or revoked builder records nothing.
				let spentBuilder = builderOf((await helped()).id);
				let revokedBuilder = builderOf((await helped()).id);
				for (let value of [spentBuilder, revokedBuilder]) {
					expect(
						await storage.machines.leaseBuilder(lease, value, at, tokens.get(value.machineId)!),
					).toBe(true);
				}
				expect(await storage.machines.spend(lease, spentBuilder.machineId, later)).toBe(true);
				expect(await storage.machines.revokePool(lease, revokedBuilder.machineId, later)).toBe(
					true,
				);
				for (let value of [spentBuilder, revokedBuilder]) {
					expect(
						await storage.machines.recordBase(
							lease,
							recordOf(value, "blueprint"),
							later,
							tokens.get(value.machineId)!,
						),
					)
						.toBe("refused");
				}
				// A builder lease is open while its machine builds it with the token it has now, unspent,
				// unrevoked, unexpired, and no base is recorded for it.
				let failing = builderOf((await helped()).id);
				let failingToken = tokens.get(failing.machineId)!;
				expect(await storage.machines.leaseBuilder(lease, failing, at, failingToken)).toBe(true);
				// What it has left: its hour, less the minute since it was leased, by storage's clock.
				let left = await storage.machines.builderHolds(failing.id, failingToken, later);
				expect(left).toBeGreaterThan(55 * 60_000);
				expect(left).toBeLessThanOrEqual(60 * 60_000);
				expect(await storage.machines.builderHolds(failing.id, tokens.get(runner.id)!, later))
					.toBeUndefined();
				expect(await storage.machines.builderHolds(built.id, tokens.get(first.id)!, later))
					.toBeUndefined();
				for (let value of [spentBuilder, revokedBuilder]) {
					expect(
						await storage.machines.builderHolds(value.id, tokens.get(value.machineId)!, later),
					).toBeUndefined();
				}
				expect(await storage.machines.builderHolds(crypto.randomUUID(), failingToken, later))
					.toBeUndefined();
				// It ends, spending its machine, only while open as that says, and once.
				expect(
					await storage.machines.endBuilder(lease, failing.id, later, tokens.get(runner.id)!),
				).toBe(false);
				expect(await storage.machines.endBuilder(lease, built.id, later, tokens.get(first.id)!))
					.toBe(false);
				expect((await storage.machines.get(first.id))?.spentAt).toBeUndefined();
				expect(await storage.machines.endBuilder(lease, failing.id, later, failingToken)).toBe(
					true,
				);
				expect((await storage.machines.get(failing.machineId))?.spentAt).toEqual(later);
				expect(await storage.machines.endBuilder(lease, failing.id, later, failingToken)).toBe(
					false,
				);
				expect(await storage.machines.builderHolds(failing.id, failingToken, later))
					.toBeUndefined();
				// Its base isn't asked for again for the hour after it ended, by the store's clock, whichever
				// process asks; nor is that kept for a lease ended any other way, or with nothing left.
				let keyOf = (value: { repositoryId: string; os: "linux" | "windows"; image: string }) => ({
					repositoryId: value.repositoryId,
					os: value.os,
					image: value.image,
				});
				let hour = 60 * 60_000;
				let retryLeft = (await storage.machines.baseRetryLeft(keyOf(failing), hour, later))?.leftMs;
				expect(retryLeft).toBeGreaterThan(hour - 60_000);
				expect(retryLeft).toBeLessThanOrEqual(hour);
				expect(await storage.machines.baseRetryLeft(keyOf(failing), 0, later)).toBeUndefined();
				for (let value of [spentBuilder, revokedBuilder]) {
					expect(await storage.machines.baseRetryLeft(keyOf(value), hour, later)).toBeUndefined();
				}

				// A base pushes want built says how long ago its last build started, by the store's clock.
				await storage.machines.baseAsked(lease, {
					repositoryId: built.repositoryId,
					os: built.os,
					image: built.image,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					askedAt: at,
				});
				expect(
					await storage.machines.basePushed({
						repositoryId: built.repositoryId,
						push: `${"a".repeat(40)}..${"b".repeat(40)}@1`,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						receivedAt: at,
					}, 7 * 24 * 60 * 60_000),
				).toBe("recorded");
				await storage.machines.takeBasePushes(
					lease,
					later,
					7 * 24 * 60 * 60_000,
					7 * 24 * 60 * 60_000,
				);
				let [pushWanted] = (await storage.machines.wantedBases(later)).filter(value =>
					value.repositoryId === built.repositoryId
				);
				expect(pushWanted?.sinceStartMs).toBeGreaterThanOrEqual(0);

				// Every builder lease, with how its build came out.
				let builds = await storage.machines.baseBuilds(later);
				let of = (id: string) => builds.find(value => value.lease.id === id);
				let stored = (value: typeof built) => ({
					...value,
					leasedAt: expect.any(Date),
					expiresAt: expect.any(Date),
				});
				expect(of(built.id)).toEqual({
					lease: stored(built),
					base: { ...base, recordedAt: expect.any(Date) },
					open: true,
				});
				expect(of(spentBuilder.id)).toEqual({ lease: stored(spentBuilder), open: false });
				expect(of(revokedBuilder.id)).toEqual({ lease: stored(revokedBuilder), open: false });
				expect(
					(await storage.machines.baseBuilds(new Date(Date.now() + 2 * 60 * 60_000))).find(value =>
						value.lease.id === newer.id
					),
				).toMatchObject({ open: false, base: { id: newer.baseId } });
			} finally {
				await storage.close();
			}
		});

		it("says a commit's base was too large to check once builders on two distinct pool VMs end leases at it so, until a later lease at it records a base", async () => {
			let storage = await openedStorage(factory);
			try {
				let userId = await owner(storage);
				let lease = await testLease(storage);
				let tokens = new Map<string, Uint8Array>();
				let key = { repositoryId: id("repository"), os: "linux" as const, image: "2026.1205.1345" };
				let a = "a".repeat(40);
				/**
				 * A builder lease at `commit`, `ms` after the first, on pool VM `vmId` (a new one unless
				 * given), its machine's helper key bound.
				 */
				let leased = async (
					commit: string,
					ms: number,
					image = key.image,
					vmId: string = crypto.randomUUID(),
				) => {
					let input = machine(userId, {
						owner: { kind: "pool" },
						repositories: [],
						autoRun: false,
						vmId,
					});
					delete input.credentials;
					await storage.machines.create(input);
					tokens.set(input.id, input.tokenHash);
					let now = new Date();
					let nonce = String(5_000_000_000 + Math.floor(Math.random() * 5e9));
					let challenge = {
						nonce,
						purpose: "register-key" as const,
						machineId: input.id,
						payload: id("payload"),
						issuedAt: now,
						expiresAt: new Date(now.getTime() + 60_000),
					};
					expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
					expect(
						await storage.machines.bindPoolImageKey(input, input.vmId!, "k".repeat(43), {
							nonce,
							purpose: "register-key",
							payload: challenge.payload,
							expiresAt: challenge.expiresAt,
							documentExpiresAt: challenge.expiresAt,
						}, now),
					).toBe(true);
					let at = new Date(now.getTime() + ms);
					let builder: BuilderLeaseRecord = {
						id: crypto.randomUUID(),
						machineId: input.id,
						baseId: crypto.randomUUID(),
						...key,
						image,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						commit,
						keyId: "0123456789abcdef",
						leasedAt: at,
						expiresAt: new Date(at.getTime() + 60 * 60_000),
					};
					expect(await storage.machines.leaseBuilder(lease, builder, at, input.tokenHash)).toBe(
						true,
					);
					return builder;
				};
				let end = (builder: BuilderLeaseRecord, reason?: "too-large", token?: Uint8Array) =>
					storage.machines.endBuilder(
						lease,
						builder.id,
						new Date(),
						token ?? tokens.get(builder.machineId)!,
						...reason ? [reason] as const : [],
					);
				expect(await storage.machines.baseTooLarge(key, a)).toBe(false);
				// A builder that ended with no reason says nothing of it.
				let plain = await leased(a, 0);
				expect(await end(plain)).toBe(true);
				expect(await storage.machines.baseTooLarge(key, a)).toBe(false);
				// Only the builder that holds its lease, with its machine's token now, says so.
				let large = await leased(a, 1);
				let vm = (await storage.machines.get(large.machineId))!.vmId!;
				expect(await end(large, "too-large", tokens.get(plain.machineId))).toBe(false);
				expect(await end(large, "too-large")).toBe(true);
				expect(await end(large, "too-large")).toBe(false);
				// One VM's word is retried, however often that VM is paired again.
				expect(await storage.machines.baseTooLarge(key, a)).toBe(false);
				let again = await leased(a, 2, key.image, vm);
				expect(await end(again, "too-large")).toBe(true);
				expect(await storage.machines.baseTooLarge(key, a)).toBe(false);
				// A second VM's says so too.
				let second = await leased(a, 3);
				expect(await end(second, "too-large")).toBe(true);
				expect(await storage.machines.baseTooLarge(key, a)).toBe(true);
				// Only of that repository, OS, image and commit.
				expect(await storage.machines.baseTooLarge(key, "b".repeat(40))).toBe(false);
				expect(await storage.machines.baseTooLarge({ ...key, image: "2026.1206.0900" }, a))
					.toBe(false);
				expect(await storage.machines.baseTooLarge({ ...key, os: "windows" }, a)).toBe(false);
				expect(await storage.machines.baseTooLarge({ ...key, repositoryId: id("repository") }, a))
					.toBe(false);
				// A later lease at it that records a base, as one an earlier release made may: it fits now.
				let fits = await leased(a, 4);
				expect(await storage.machines.baseTooLarge(key, a)).toBe(true);
				expect(
					await storage.machines.recordBase(
						lease,
						{
							id: fits.baseId,
							builderLease: fits.id,
							...key,
							kind: "blueprint",
							digest: "d".repeat(64),
							contentId: `base-${"c".repeat(32)}`,
							rawSha256: "1".repeat(64),
							compactSha256: "2".repeat(64),
							machineId: fits.machineId,
							keyId: fits.keyId,
							recordedAt: new Date(),
						},
						new Date(),
						tokens.get(fits.machineId)!,
					),
				).toBe("recorded");
				expect(await storage.machines.baseTooLarge(key, a)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("keeps each base's last ask, the one it takes later, and lists those asked within a time", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				// Its own repositories, as a shared database holds other tests' asks.
				let repository = id("repository");
				let at = (minutes: number) => new Date(Date.UTC(2026, 11, 6, 12, minutes));
				let linux = {
					repositoryId: repository,
					os: "linux" as const,
					image: "chopin-pool-1",
					repositoryOwner: "octo-org",
					repositoryName: "score",
					askedAt: at(10),
				};
				let windows = { ...linux, os: "windows" as const, askedAt: at(5) };
				let other = {
					...linux,
					repositoryId: id("repository"),
					repositoryName: "other",
					askedAt: at(20),
				};
				await storage.machines.baseAsked(lease, linux);
				await storage.machines.baseAsked(lease, windows);
				await storage.machines.baseAsked(lease, other);
				// The ask it takes later takes the new name, though its process's clock read earlier.
				let renamed = { ...linux, repositoryName: "score-renamed", askedAt: at(1) };
				await storage.machines.baseAsked(lease, renamed);
				/** Each ask's key and name, by key; its time is the store's, where it has a clock. */
				let named = (asks: BaseAsk[]) =>
					asks.map(({ askedAt: _at, ...ask }) => ask).toSorted((a, b) =>
						`${a.repositoryId}${a.os}`.localeCompare(`${b.repositoryId}${b.os}`)
					);
				let week = 7 * 24 * 60 * 60_000;
				let ours = async () =>
					named(
						(await storage.machines.baseAsks(at(30), week)).filter(ask =>
							ask.repositoryId === repository || ask.repositoryId === other.repositoryId
						),
					);
				expect(await ours()).toEqual(named([other, renamed, windows]));
				expect(named(await storage.machines.baseAsks(at(30), week, repository))).toEqual(
					named([renamed, windows]),
				);
				await storage.leases.release(lease);
				await expect(storage.machines.baseAsked(lease, { ...other, askedAt: at(40) })).rejects
					.toThrow();
			} finally {
				await storage.close();
			}
		});

		it("keeps a push once, for a repository whose bases a Planner asked for, and wants its bases built until a build at their revision ends", async () => {
			let storage = await openedStorage(factory);
			try {
				let lease = await testLease(storage);
				let repository = id("repository");
				let at = (minutes: number) => new Date(Date.UTC(2026, 11, 6, 12, minutes));
				let key = { repositoryId: repository, os: "linux" as const, image: "chopin-pool-1" };
				await storage.machines.baseAsked(lease, {
					...key,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					askedAt: at(10),
				});
				let push = (before: string, after: string, pushedAt: number, minutes: number) => ({
					repositoryId: repository,
					push: `${before.repeat(40)}..${after.repeat(40)}@${pushedAt}`,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					receivedAt: at(minutes),
				});
				let week = 7 * 24 * 60 * 60_000;
				let first = push("a", "b", 1, 20);
				expect(await storage.machines.basePushed(first, week)).toBe("recorded");
				expect(await storage.machines.basePushed({ ...first, receivedAt: at(21) }, week)).toBe(
					"duplicate",
				);
				// No Planner ever asked for this repository's bases: nothing is kept.
				expect(
					await storage.machines.basePushed(
						{ ...push("b", "c", 2, 22), repositoryId: id("repository") },
						week,
					),
				).toBe("unasked");
				// Back to an earlier commit, or the same change pushed again later, is another push.
				expect(await storage.machines.basePushed(push("b", "a", 3, 23), week)).toBe("recorded");
				expect(await storage.machines.basePushed(push("a", "b", 4, 24), week)).toBe("recorded");
				let ours = async () =>
					(await storage.machines.wantedBases(at(40))).filter(value =>
						value.repositoryId === repository
					);
				expect(await ours()).toEqual([]);
				// Taken once, in the write that wants the repository's bases built.
				expect(await storage.machines.takeBasePushes(lease, at(30), week, week))
					.toBeGreaterThanOrEqual(3);
				expect(await storage.machines.takeBasePushes(lease, at(31), week, week)).toBe(0);
				let [wanted] = await ours();
				expect(wanted).toMatchObject({
					...key,
					repositoryOwner: "octo-org",
					repositoryName: "score",
				});
				expect(wanted!.sinceStartMs).toBeUndefined();
				// A later take moves the revision on: a build at the earlier revision that ends leaves the base
				// wanted; one at this revision doesn't.
				expect(await storage.machines.basePushed(push("b", "c", 5, 25), week)).toBe("recorded");
				await storage.machines.takeBasePushes(lease, at(32), week, week);
				let [moved] = await ours();
				expect(moved!.revision).toBeGreaterThan(wanted!.revision);
				await storage.machines.fulfilBase(lease, key, wanted!.revision);
				expect(await ours()).toHaveLength(1);
				await storage.machines.fulfilBase(lease, key, moved!.revision);
				expect(await ours()).toEqual([]);
				// A taken push is forgotten once kept longer than asked, and then kept again.
				await storage.machines.takeBasePushes(lease, at(50), week, 0);
				expect(await storage.machines.basePushed(first, week)).toBe("recorded");
				await storage.leases.release(lease);
				await expect(storage.machines.takeBasePushes(lease, at(60), week, week)).rejects
					.toThrow();
				await expect(storage.machines.fulfilBase(lease, key, moved!.revision)).rejects.toThrow();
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

		it("stores a machine with the capabilities it is created with, so its first read already has them", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId } = await userAndChannel(storage);
				let input = { ...machine(userId), capabilities: ["os:linux", "size:8"] };
				await storage.machines.create(input);
				expect((await storage.machines.get(input.id))?.capabilities).toEqual([
					"os:linux",
					"size:8",
				]);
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
				await storage.machines.reportCapabilities(input.id, ["os:linux", "tool:cuda"]);
				expect((await storage.machines.get(input.id))?.capabilities)
					.toEqual(["os:linux", "tool:cuda"]);
				await storage.machines.reportCapabilities(input.id);
				expect((await storage.machines.get(input.id))?.capabilities).toBeUndefined();
				expect((await storage.channels.get(channelId))?.needs).toBeUndefined();
				let set = await storage.channels.setNeeds({
					id: channelId,
					needs: ["os:windows", "tool:cuda"],
				});
				expect(set.changed).toBe(true);
				expect(set.channel.needs).toEqual(["os:windows", "tool:cuda"]);
				expect((await storage.channels.get(channelId))?.needs).toEqual([
					"os:windows",
					"tool:cuda",
				]);
				expect(
					(await storage.channels.setNeeds({ id: channelId, needs: ["os:windows", "tool:cuda"] }))
						.changed,
				).toBe(false);
				await storage.channels.setNeeds({ id: channelId, needs: [] });
				expect((await storage.channels.get(channelId))?.needs).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("fixes a document's OS once, naming the fallback where it names none, and refuses needs that would change it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId } = await userAndChannel(storage);
				expect((await storage.channels.get(channelId))?.osFixed).toBeUndefined();
				// Not fixed: any OS may be set.
				await storage.channels.setNeeds({ id: channelId, needs: ["tool:cuda", "os:windows"] });
				await storage.channels.setNeeds({ id: channelId, needs: ["tool:cuda"] });
				let fixed = await storage.channels.fixOs({ id: channelId, fallback: ["os:linux"] });
				expect(fixed.changed).toBe(true);
				expect(fixed.channel).toMatchObject({ needs: ["tool:cuda", "os:linux"], osFixed: true });
				expect(await storage.channels.get(channelId)).toMatchObject({
					needs: ["tool:cuda", "os:linux"],
					osFixed: true,
				});
				// Fixed already: a second fix, even with another fallback, changes nothing.
				let again = await storage.channels.fixOs({ id: channelId, fallback: ["os:windows"] });
				expect(again.changed).toBe(false);
				expect(again.channel.needs).toEqual(["tool:cuda", "os:linux"]);
				for (let needs of [["os:windows"], [], ["tool:cuda"], ["os:linux", "os:windows"]]) {
					let refused = await storage.channels.setNeeds({ id: channelId, needs });
					expect(refused, needs.join(",")).toMatchObject({ changed: false, refused: "os-fixed" });
					expect(refused.channel.needs).toEqual(["tool:cuda", "os:linux"]);
				}
				// Its other needs still change, its OS labels kept in any order.
				let set = await storage.channels.setNeeds({ id: channelId, needs: ["os:linux"] });
				expect(set).toMatchObject({ changed: true, channel: { needs: ["os:linux"] } });
				expect(set.refused).toBeUndefined();
				// A document already naming its OS keeps it as named; one created fixed is fixed.
				let named = await storage.channels.create({
					id: id("channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Windows plan",
					createdBy: userId,
					now: new Date("2026-01-02T03:04:05.000Z"),
					needs: ["os:windows"],
					osFixed: true,
				});
				expect(named).toMatchObject({ needs: ["os:windows"], osFixed: true });
				expect(await storage.channels.get(named.id)).toMatchObject({
					needs: ["os:windows"],
					osFixed: true,
				});
				expect(
					(await storage.channels.fixOs({ id: named.id, fallback: ["os:linux"] })).changed,
				).toBe(false);
				expect(
					(await storage.channels.setNeeds({ id: named.id, needs: ["os:linux"] })).refused,
				).toBe("os-fixed");
			} finally {
				await storage.close();
			}
		});

		it("reads snapshotAttachState matching editSnapshots across leased, unleased, other-document, reset, and archived documents", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
				let otherChannel = await storage.channels.create({
					id: id("other-channel"),
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Other doc",
					createdBy: userId,
					now: new Date("2026-01-03T00:00:00.000Z"),
				});
				let pooled = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					credentials: undefined,
				});
				let otherMachine = machine(userId, {
					owner: { kind: "pool" },
					repositories: [],
					autoRun: false,
					credentials: undefined,
				});
				await storage.machines.create(pooled);
				await storage.machines.create(otherMachine);
				let now = new Date("2026-01-03T00:00:00.000Z");

				// Direct view comparison helper: snapshotAttachState must equal the fields editSnapshots
				// hands its callback for every stored state (including undefined for missing/archived).
				let compareWithFenced = async (docId: string, machineId: string) => {
					let fast = await storage.machines.snapshotAttachState(docId, machineId);
					let fenced = await storage.machines.editSnapshots(lease, docId, machineId, view => ({
						result: {
							chain: view.chain,
							state: view.state,
							machine: view.machine && {
								id: view.machine.id,
								owner: view.machine.owner,
								...(view.machine.revokedAt ? { revokedAt: view.machine.revokedAt } : {}),
								...(view.machine.spentAt ? { spentAt: view.machine.spentAt } : {}),
								...(view.machine.lease ? { lease: view.machine.lease } : {}),
								...(view.machine.snapshotMode ? { snapshotMode: view.machine.snapshotMode } : {}),
							},
						},
					}));
					expect(fast).toEqual(fenced);
					return fast;
				};

				// Missing document -> undefined on both; unleased pool machine -> machine undefined on both.
				expect(await compareWithFenced("missing-doc", pooled.id)).toBeUndefined();
				expect(await compareWithFenced(channelId, pooled.id)).toEqual({
					chain: "planner-0",
					state: undefined,
					machine: undefined,
				});

				// Lease `pooled` to `channelId` and `otherMachine` to `otherChannel`.
				expect(
					await storage.machines.lease(
						lease,
						pooled.id,
						{ key: runnerKey(channelId, userId), document: channelId, userId },
						now,
					),
				).toBe(true);
				expect(
					await storage.machines.lease(
						lease,
						otherMachine.id,
						{ key: runnerKey(otherChannel.id, userId), document: otherChannel.id, userId },
						now,
					),
				).toBe(true);
				let saved = {
					chain: "planner-0",
					machineId: pooled.id,
					baseId: id("base"),
				};
				await storage.machines.editSnapshots(lease, channelId, pooled.id, () => ({
					result: undefined,
					state: saved,
					mode: "legacy",
				}));
				expect(await compareWithFenced(channelId, pooled.id)).toMatchObject({
					chain: "planner-0",
					state: saved,
					machine: {
						id: pooled.id,
						owner: { kind: "pool" },
						snapshotMode: { chain: "planner-0", kind: "legacy" },
						lease: { document: channelId, userId },
					},
				});

				// Machine leased to another document -> machine undefined on both paths.
				expect(await compareWithFenced(channelId, otherMachine.id)).toEqual({
					chain: "planner-0",
					state: saved,
					machine: undefined,
				});

				// Reset advances chain, leaving previous chain's snapshotMode mismatched on both paths.
				let resetAt = new Date("2026-01-04T00:00:00.000Z");
				await storage.channels.markPlannerReset(channelId, resetAt);
				let afterReset = await compareWithFenced(channelId, pooled.id);
				expect(afterReset?.chain).toBe(`planner-${resetAt.getTime()}`);
				expect(afterReset?.machine?.snapshotMode).toEqual({ chain: "planner-0", kind: "legacy" });

				// Archived document -> undefined on both paths.
				await storage.channels.archive({
					id: channelId,
					now: new Date("2026-01-05T00:00:00.000Z"),
					lease,
				});
				expect(await compareWithFenced(channelId, pooled.id)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});
	});
}
