import { describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, randomInt } from "node:crypto";

import { signer } from "../experiments/pool-signed";
import { runnerKey } from "../experiments/runner-key";
import {
	acknowledgeSnapshot,
	markSnapshotLoss,
	prepareSnapshotWake,
	storeIssuedSnapshotTurn,
} from "../experiments/snapshot-generations";
import { contractId as id, openedStorage, userAndChannel } from "./contract-support";
import { machine } from "./machine-contract";

import type { StorageFactory } from "./contract-support";
import type { Lease, SnapshotBase, SnapshotMemory } from "./model";
import type { StorageAdapter } from "./port";

/**
 * When the documents a fork starts are created: long before any time another contract asks for recent documents
 * of, as the adapters' contracts share one database.
 */
const CREATED_LONG_AGO = new Date("2026-01-01T00:00:00.000Z");

/** A memory image's place in a document's snapshot storage, unique to `document` and `n`. */
function memoryPlace(document: string, n: number): string {
	return `mem-${createHash("sha256").update(`${document}\u0000${n}`).digest("hex").slice(0, 32)}`;
}

/** What is issued with a memory key version: a place unique to `document` and `n`, and a key ID made up for it. */
function memoryIssue(document: string, n: number): { snapshotId: string; keyId: string } {
	return {
		snapshotId: memoryPlace(document, n),
		keyId: createHash("sha256").update(`${document}\u0000key\u0000${n}`).digest("hex").slice(0, 16),
	};
}

/** A pool machine whose helper key is bound, with the key that signs its checkpoints. */
export async function helper(storage: StorageAdapter, userId: string) {
	let key = signer(
		generateKeyPairSync("ed25519").privateKey.export({ format: "pem", type: "pkcs8" }).toString(),
	);
	let input = machine(userId, {
		owner: { kind: "pool" },
		repositories: [],
		autoRun: false,
		vmId: crypto.randomUUID(),
	});
	delete input.credentials;
	await storage.machines.create(input);
	let now = new Date();
	let challenge = {
		nonce: String(randomInt(5_000_000_000, 10_000_000_000)),
		purpose: "register-key" as const,
		machineId: input.id,
		payload: id("payload"),
		issuedAt: now,
		expiresAt: new Date(now.getTime() + 60_000),
	};
	expect(await storage.machines.reservePoolImageChallenge(challenge, now)).toBe("reserved");
	expect(
		await storage.machines.bindPoolImageKey(input, input.vmId!, key.publicKey, {
			...challenge,
			documentExpiresAt: challenge.expiresAt,
		}, now),
	).toBe(true);
	return { machine: input, key };
}

/** A builder lease of `machineId` for a base of `repositoryId`. */
function builderOf(machineId: string, repositoryId: string) {
	let at = new Date();
	return {
		id: crypto.randomUUID(),
		machineId,
		baseId: crypto.randomUUID(),
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: "score",
		commit: "a".repeat(40),
		os: "linux" as const,
		image: "2026.1205.1345",
		keyId: "0123456789abcdef",
		leasedAt: at,
		expiresAt: new Date(at.getTime() + 60 * 60_000),
	};
}

/** Builds and records a base of `repositoryId` on a new builder, as its helper signed it. */
export async function recordedBase(
	storage: StorageAdapter,
	lease: Lease,
	userId: string,
	repositoryId: string,
): Promise<SnapshotBase> {
	let { machine: built } = await helper(storage, userId);
	let builder = builderOf(built.id, repositoryId);
	expect(await storage.machines.leaseBuilder(lease, builder, new Date(), built.tokenHash)).toBe(
		true,
	);
	let base: SnapshotBase = {
		id: builder.baseId,
		builderLease: builder.id,
		repositoryId,
		os: "linux",
		image: builder.image,
		kind: "blueprint",
		digest: "b".repeat(64),
		contentId: `base-${"a".repeat(32)}`,
		rawSha256: "1".repeat(64),
		compactSha256: "2".repeat(64),
		machineId: built.id,
		keyId: builder.keyId,
		recordedAt: new Date(),
	};
	expect(await storage.machines.recordBase(lease, base, new Date(), built.tokenHash)).toBe(
		"recorded",
	);
	expect(await storage.machines.spend(lease, built.id, new Date())).toBe(true);
	return base;
}

export function snapshotCollectionContract(name: string, factory: StorageFactory) {
	describe(`${name} snapshot collections`, () => {
		/** A document, its repository's base, and a runner of it that has woken with that base. */
		async function wokenDocument(storage: StorageAdapter) {
			let { userId, channelId, repositoryId, lease } = await userAndChannel(storage);
			let base = await recordedBase(storage, lease, userId, repositoryId);
			let runner = await leasedRunner(storage, lease, userId, channelId);
			expect(await wake(storage, lease, channelId, runner.machine.id, base)).toBe("ready");
			return { userId, channelId, repositoryId, lease, base, runner };
		}
		async function leasedRunner(
			storage: StorageAdapter,
			lease: Lease,
			userId: string,
			channelId: string,
		) {
			let runner = await helper(storage, userId);
			expect(
				await storage.machines.lease(lease, runner.machine.id, {
					key: runnerKey(channelId, userId),
					document: channelId,
					userId,
				}, new Date()),
			).toBe(true);
			return runner;
		}
		async function wake(
			storage: StorageAdapter,
			lease: Lease,
			channelId: string,
			machineId: string,
			base: SnapshotBase,
		) {
			let woken = await storage.machines.editSnapshots(
				lease,
				channelId,
				machineId,
				view => prepareSnapshotWake(view, channelId, base),
				{ baseSignerId: base.machineId, pinBase: { id: base.id, os: base.os, image: base.image } },
			);
			return woken?.kind;
		}
		/** Its runner saves turn `turn` as `generation`, as the helper signed it: whether it was recorded. */
		async function save(
			storage: StorageAdapter,
			lease: Lease,
			channelId: string,
			runner: Awaited<ReturnType<typeof helper>>,
			base: SnapshotBase,
			generation: number,
		) {
			let turn = `turn-${generation}`;
			let at = Date.now();
			let current = (await storage.machines.get(runner.machine.id))!.plannerTurn;
			expect(
				await storage.machines.plannerRecord(lease, runner.machine.id, {
					plannerTurn: (current ?? 0) + 1,
					plannerTurnId: turn,
				}, current),
			).toBe(true);
			await storage.machines.editSnapshots(
				lease,
				channelId,
				runner.machine.id,
				view => storeIssuedSnapshotTurn(view, channelId, { turn }),
			);
			let digest = String(generation).repeat(64);
			let attestation = runner.key.sign("checkpoint", at + 60_000, {
				document: channelId,
				chain: "planner-0",
				generation,
				baseId: base.id,
				digest,
				turn,
			});
			return await storage.machines.editSnapshots(
				lease,
				channelId,
				runner.machine.id,
				view =>
					acknowledgeSnapshot(view, channelId, {
						turn,
						generation,
						attestation,
						snapshot: `snap-${String(generation).repeat(32)}`,
						manifestSha256: digest,
					}, at),
			);
		}

		it("begins a document's collection only once no runner lease of it lives and no loss of it waits, keeping its current chain's generations", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				// The runner's lease lives: its next save may name what a collection would delete.
				expect(await storage.machines.beginDocumentCollection(lease, repositoryId, channelId)).toBe(
					"busy",
				);
				// Lost mid-turn, its last save may still be adopted, so nothing goes until that settles.
				expect(
					await storage.machines.plannerRecord(lease, runner.machine.id, {
						plannerTurn: 2,
						plannerTurnId: "turn-2",
					}, 1),
				).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						view => markSnapshotLoss(view, Date.now()),
					),
				).toBe(true);
				expect(await storage.machines.beginDocumentCollection(lease, repositoryId, channelId)).toBe(
					"busy",
				);
				await storage.machines.editSnapshots(lease, channelId, undefined, view => ({
					result: undefined,
					state: { ...view.state!, loss: { ...view.state!.loss!, settled: true } },
				}));
				let begun = await storage.machines.beginDocumentCollection(lease, repositoryId, channelId);
				expect(begun).toEqual({
					epoch: expect.any(Number),
					chain: "planner-0",
					generations: [{
						chain: "planner-0",
						generation: 1,
						snapshotId: `snap-${"1".repeat(32)}`,
						manifestSha256: "1".repeat(64),
					}],
				});
				// One collection of a document at a time.
				expect(await storage.machines.beginDocumentCollection(lease, repositoryId, channelId)).toBe(
					"busy",
				);
				// A prefix under another repository by this document's id isn't its to judge.
				expect(await storage.machines.beginDocumentCollection(lease, id("other"), channelId)).toBe(
					"busy",
				);
				if (begun !== "busy") await storage.machines.endCollection(lease, begun.epoch);
				// After a reset, only the new chain is kept, and it has recorded nothing yet.
				await storage.channels.markPlannerReset(channelId, new Date(Date.now() + 1_000));
				let reset = await storage.machines.beginDocumentCollection(lease, repositoryId, channelId);
				expect(reset !== "busy" && reset.chain).toMatch(/^planner-[1-9]\d*$/);
				expect(reset !== "busy" && reset.generations).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("starts a document's Planner from another's saved point, which that document's collections keep until the fork saves its own", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let document = async (repository = repositoryId) => {
					let created = id("forked");
					await storage.channels.create({
						id: created,
						repositoryId: repository,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title: `Fork ${created.slice(-6)}`,
						createdBy: userId,
						now: CREATED_LONG_AGO,
					});
					return created;
				};
				let fork = await document();
				let elsewhere = await document(id("other-repository"));
				// Only a saved point the source's current chain recorded, in the fork's own repository.
				expect(await storage.machines.startFork(lease, fork, channelId, 2)).toBe("unknown");
				expect(await storage.machines.startFork(lease, elsewhere, channelId, 1)).toBe("unknown");
				expect(await storage.machines.startFork(lease, channelId, channelId, 1)).toBe("unknown");
				expect(await storage.machines.startFork(lease, id("gone"), channelId, 1)).toBeUndefined();
				// A collection of the source read its roots without the fork, so the fork waits for its end.
				let begun = await storage.machines.beginDocumentCollection(lease, repositoryId, channelId);
				if (begun === "busy") throw new Error("the collection didn't begin");
				expect(await storage.machines.startFork(lease, fork, channelId, 1)).toBe("busy");
				await storage.machines.endCollection(lease, begun.epoch);
				expect(await storage.machines.startFork(lease, fork, channelId, 1)).toBe("forked");
				expect(await storage.machines.startFork(lease, fork, channelId, 1)).toBe("started");
				// A second fork whose Planner is reset before it saves lets go of the saved point.
				let abandoned = await document();
				expect(await storage.machines.startFork(lease, abandoned, channelId, 1)).toBe("forked");
				await storage.channels.markPlannerReset(abandoned, new Date(Date.now() + 1_000));
				// The source is reset: its old chain's saved point stays while the fork waits on it.
				await storage.channels.markPlannerReset(channelId, new Date(Date.now() + 1_000));
				let kept = {
					chain: "planner-0",
					generation: 1,
					snapshotId: `snap-${"1".repeat(32)}`,
					manifestSha256: "1".repeat(64),
				};
				let roots = async () => {
					let collection = await storage.machines.beginDocumentCollection(
						lease,
						repositoryId,
						channelId,
					);
					if (collection === "busy") throw new Error("the collection didn't begin");
					await storage.machines.endCollection(lease, collection.epoch);
					return collection.generations;
				};
				expect(await roots()).toEqual([kept]);
				// The fork's first wake names that saved point's files at its own generation 0.
				let next = await leasedRunner(storage, lease, userId, fork);
				let woken = await storage.machines.editSnapshots(
					lease,
					fork,
					next.machine.id,
					view => prepareSnapshotWake(view, fork, base),
					{
						baseSignerId: base.machineId,
						pinBase: { id: base.id, os: base.os, image: base.image },
					},
				);
				expect(woken).toMatchObject({
					kind: "ready",
					chain: "planner-0",
					generation: 0,
					digest: "1".repeat(64),
					fork: { document: channelId, chain: "planner-0", generation: 1 },
				});
				// Once the fork saves its own first generation, nothing waits on the source's.
				expect(await save(storage, lease, fork, next, base, 1)).toBe(true);
				expect(await roots()).toEqual([]);
				let forked = await storage.machines.editSnapshots(lease, fork, undefined, view => ({
					result: view.state,
				}));
				expect(forked?.fork).toBeUndefined();
				expect(forked?.forkedFrom).toEqual({ document: channelId, generation: 1 });
				expect(forked?.head?.generation).toBe(1);
			} finally {
				await storage.close();
			}
		});

		it("wakes no fork whose saved point's signer an operator revoked since", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let fork = id("forked");
				await storage.channels.create({
					id: fork,
					repositoryId,
					repositoryOwner: "octo-org",
					repositoryName: "score",
					title: "Started from a revoked saved point",
					createdBy: userId,
					now: CREATED_LONG_AGO,
				});
				expect(await storage.machines.startFork(lease, fork, channelId, 1)).toBe("forked");
				await storage.machines.revokeSnapshotSigner(lease, runner.machine.id, new Date());
				let next = await leasedRunner(storage, lease, userId, fork);
				expect(await wake(storage, lease, fork, next.machine.id, base)).toBe("revoked");
			} finally {
				await storage.close();
			}
		});

		it("leases one single-use copier at a time to a sealed fork, spends it however the copy ends, and keeps the copy it records as the fork's first generation", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let document = async () => {
					let created = id("forked");
					await storage.channels.create({
						id: created,
						repositoryId,
						repositoryOwner: "octo-org",
						repositoryName: "score",
						title: `Fork ${created.slice(-6)}`,
						createdBy: userId,
						now: CREATED_LONG_AGO,
					});
					return created;
				};
				let sealed = await document();
				let plain = await document();
				expect(
					await storage.machines.startFork(lease, sealed, channelId, 1, {
						by: userId,
						sealed: true,
					}),
				)
					.toBe("forked");
				expect(await storage.machines.startFork(lease, plain, channelId, 1)).toBe("forked");
				let waiting = async () =>
					(await storage.machines.copiesWaiting()).map(copy => copy.destination).filter(found =>
						found === sealed || found === plain
					);
				// Only a fork whose saved files are sealed waits on a copier.
				expect(await waiting()).toEqual([sealed]);
				let copier = async () => (await helper(storage, userId)).machine.id;
				let [one, two, three] = [await copier(), await copier(), await copier()];
				let copy = (destination: string, machineId: string, forMs = 30 * 60_000) =>
					storage.machines.leaseCopier(lease, {
						id: crypto.randomUUID(),
						destination,
						machineId,
						forMs,
					});
				expect(await copy(plain, one)).toBe("busy");
				expect(await copy(sealed, one)).toBe("leased");
				// One open copy of a fork at a time.
				expect(await copy(sealed, two)).toBe("busy");
				expect(await waiting()).toEqual([]);
				let open = (await storage.machines.openCopy(one))!;
				expect(open).toMatchObject({ destination: sealed, machineId: one });
				expect(open.fork).toMatchObject({ document: channelId, by: userId });
				expect(open.fork.record.generation).toBe(1);
				// Its time left, by storage's clock, and its saved point's signer standing.
				expect(open.leftMs).toBeGreaterThan(29 * 60_000);
				expect(open.leftMs).toBeLessThanOrEqual(30 * 60_000);
				expect(open.signerRevoked).toBe(false);
				// A copy that fails spends its machine, and the fork waits for another.
				expect(await storage.machines.endCopy(lease, open.id, two, "failed")).toBeUndefined();
				expect(await storage.machines.endCopy(lease, open.id, one, "failed")).toBe("failed");
				expect((await storage.machines.get(one))?.spentAt).toBeInstanceOf(Date);
				expect(await storage.machines.openCopy(one)).toBeUndefined();
				expect(await waiting()).toEqual([sealed]);
				expect(await storage.machines.forkCopies(sealed)).toMatchObject([{
					machineId: one,
					outcome: "failed",
					erased: false,
				}]);
				expect(await storage.machines.markMachineDeleted(lease, one, new Date())).toBe("recorded");
				expect((await storage.machines.forkCopies(sealed))[0]?.erased).toBe(true);
				// A machine copies once, whatever came of it.
				expect(await copy(sealed, one)).toBe("busy");
				expect(await copy(sealed, two)).toBe("leased");
				let second = (await storage.machines.openCopy(two))!;
				let head = {
					...open.fork.record,
					generation: 1,
					turn: "copy-turn",
					signerMachineId: two,
					attestationFingerprint: "c".repeat(64),
					snapshotId: `snap-${"c".repeat(32)}`,
					manifestSha256: "c".repeat(64),
					recordedAt: Date.now(),
				};
				// Reported with a token that isn't the copier's: nothing ends.
				expect(
					await storage.machines.endCopy(
						lease,
						second.id,
						two,
						"recorded",
						head,
						new Uint8Array(32).fill(1),
					),
				).toBeUndefined();
				expect((await storage.machines.openCopy(two))?.id).toBe(second.id);
				let token = (await storage.machines.get(two))!.tokenHash;
				expect(await storage.machines.endCopy(lease, second.id, two, "recorded", head, token)).toBe(
					"recorded",
				);
				expect(await storage.machines.endCopy(lease, second.id, two, "recorded", head))
					.toBeUndefined();
				let forked = await storage.machines.editSnapshots(lease, sealed, undefined, view => ({
					result: view.state,
				}));
				expect(forked?.fork).toBeUndefined();
				expect(forked?.forkedFrom).toEqual({ document: channelId, generation: 1 });
				expect(forked?.head?.generation).toBe(1);
				expect(
					(await storage.machines.snapshotGenerations(sealed))?.generations.map(found =>
						found.generation
					),
				).toEqual([1]);
				expect((await storage.machines.get(two))?.spentAt).toBeInstanceOf(Date);
				expect(await storage.machines.forkCopies(sealed)).toMatchObject([
					{ machineId: one, outcome: "failed", erased: true },
					{ machineId: two, outcome: "recorded", erased: false },
				]);
				// A copy past its time is found, to be ended as expired.
				let late = await document();
				expect(await storage.machines.startFork(lease, late, channelId, 1, { sealed: true })).toBe(
					"forked",
				);
				expect(await copy(late, three, 0)).toBe("leased");
				let expired = (await storage.machines.expiredCopies(new Date())).map(found =>
					found.machineId
				);
				expect(expired).toContain(three);
				expect(expired).not.toContain(two);
				// Past its time by storage's clock, a copy records nothing, though no sweep ended it yet.
				let lateCopy = (await storage.machines.openCopy(three))!;
				expect(lateCopy.leftMs).toBe(0);
				expect(
					await storage.machines.endCopy(lease, lateCopy.id, three, "recorded", {
						...head,
						signerMachineId: three,
					}),
				).toBe("expired");
				let stateOf = (document: string) =>
					storage.machines.editSnapshots(lease, document, undefined, view => ({
						result: view.state,
					}));
				expect((await stateOf(late))?.head).toBeUndefined();
				expect((await storage.machines.get(three))?.spentAt).toBeInstanceOf(Date);
				// A machine that held a runner or a builder lease is never a copier, though it is unspent;
				// one that held none is.
				let ran = await leasedRunner(storage, lease, userId, channelId);
				expect(await copy(late, ran.machine.id)).toBe("busy");
				let { machine: built } = await helper(storage, userId);
				expect(
					await storage.machines.leaseBuilder(
						lease,
						builderOf(built.id, (await storage.channels.get(channelId))!.repositoryId),
						new Date(),
						built.tokenHash,
					),
				).toBe(true);
				expect(await copy(late, built.id)).toBe("busy");
				expect(await copy(late, await copier())).toBe("leased");
				// The saved point's signer revoked: a copy leased before records nothing, and no copier
				// takes the fork again.
				let revoked = await document();
				expect(await storage.machines.startFork(lease, revoked, channelId, 1, { sealed: true }))
					.toBe("forked");
				let [four, five] = [await copier(), await copier()];
				expect(await copy(revoked, four)).toBe("leased");
				await storage.machines.revokeSnapshotSigner(lease, runner.machine.id, new Date());
				let held = (await storage.machines.openCopy(four))!;
				expect(held.signerRevoked).toBe(true);
				expect(
					await storage.machines.endCopy(lease, held.id, four, "recorded", {
						...head,
						signerMachineId: four,
					}),
				).toBe("failed");
				expect((await stateOf(revoked))?.head).toBeUndefined();
				expect((await storage.machines.get(four))?.spentAt).toBeInstanceOf(Date);
				expect((await storage.machines.copiesWaiting()).map(found => found.destination)).not
					.toContain(revoked);
				expect(await copy(revoked, five)).toBe("busy");
			} finally {
				await storage.close();
			}
		});

		it("keeps when a retired or spent pool machine's VM is gone, once, and never of one in service", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, lease } = await userAndChannel(storage);
				let { machine } = await helper(storage, userId);
				expect(await storage.machines.markMachineDeleted(lease, machine.id, new Date())).toBe(
					"not-retired",
				);
				expect(await storage.machines.spend(lease, machine.id, new Date())).toBe(true);
				expect(await storage.machines.markMachineDeleted(lease, machine.id, new Date())).toBe(
					"recorded",
				);
				let at = (await storage.machines.get(machine.id))?.deletedAt;
				expect(at).toBeInstanceOf(Date);
				expect(
					await storage.machines.markMachineDeleted(
						lease,
						machine.id,
						new Date(Date.now() + 60_000),
					),
				).toBe("recorded");
				expect((await storage.machines.get(machine.id))?.deletedAt).toEqual(at);
				expect(await storage.machines.markMachineDeleted(lease, id("gone"), new Date())).toBe(
					undefined,
				);
				// Said by a scaler whose token was revoked meanwhile: nothing is kept.
				let other = (await helper(storage, userId)).machine;
				expect(await storage.machines.spend(lease, other.id, new Date())).toBe(true);
				let digest = crypto.getRandomValues(new Uint8Array(32));
				let scaler = id("scaler");
				await storage.pool.createScalerToken({
					id: scaler,
					digest,
					name: "scaler",
					createdBy: userId,
					createdAt: new Date(),
				});
				expect(await storage.pool.revokeScalerToken(scaler, new Date())).toBe(true);
				expect(await storage.machines.markMachineDeleted(lease, other.id, new Date(), digest)).toBe(
					"unauthorized",
				);
				expect((await storage.machines.get(other.id))?.deletedAt).toBeUndefined();
				// A live one's is kept.
				let live = crypto.getRandomValues(new Uint8Array(32));
				await storage.pool.createScalerToken({
					id: id("scaler"),
					digest: live,
					name: "scaler",
					createdBy: userId,
					createdAt: new Date(),
				});
				expect(await storage.machines.markMachineDeleted(lease, other.id, new Date(), live)).toBe(
					"recorded",
				);
			} finally {
				await storage.close();
			}
		});

		it("keeps an archived document's chain, and nothing of a deleted one", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				await storage.channels.archive({ id: channelId, now: new Date(), lease });
				let archived = await storage.machines.beginDocumentCollection(
					lease,
					repositoryId,
					channelId,
				);
				expect(archived !== "busy" && archived.generations.map(kept => kept.generation)).toEqual([
					1,
				]);
				if (archived !== "busy") await storage.machines.endCollection(lease, archived.epoch);
				await storage.channels.delete({ id: channelId, lease });
				expect(await storage.machines.beginDocumentCollection(lease, repositoryId, channelId))
					.toEqual({ epoch: expect.any(Number), generations: [] });
			} finally {
				await storage.close();
			}
		});

		it("holds back a document's wakes and saves while its collection is under way, and lets them through once it ends", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let begun = await storage.machines.beginDocumentCollection(lease, repositoryId, channelId);
				if (begun === "busy") throw new Error("the collection didn't begin");
				// A runner leased while it runs gets no credential to write with until it ends.
				let next = await leasedRunner(storage, lease, userId, channelId);
				expect(await wake(storage, lease, channelId, next.machine.id, base)).toBe("pending");
				// Its plan is written once, before anything is deleted, and is what a restart finishes.
				let plan = [{ name: `${repositoryId}/${channelId}/manifests/snap-x.json`, etag: '"0x1"' }];
				expect(await storage.machines.planCollection(lease, begun.epoch, plan)).toBe(true);
				expect(await storage.machines.planCollection(lease, begun.epoch, [])).toBe(false);
				expect(await storage.machines.unfinishedCollections()).toContainEqual({
					epoch: begun.epoch,
					scope: { kind: "document", repositoryId, document: channelId },
					plan,
				});
				await storage.machines.endCollection(lease, begun.epoch);
				expect(
					(await storage.machines.unfinishedCollections()).some(found =>
						found.epoch === begun.epoch
					),
				).toBe(false);
				expect(await storage.machines.planCollection(lease, begun.epoch, plan)).toBe(false);
				expect(await wake(storage, lease, channelId, next.machine.id, base)).toBe("ready");
				expect(await save(storage, lease, channelId, next, base, 2)).toBe(true);
			} finally {
				await storage.close();
			}
		});

		it("collects a repository's bases only while no builder of it is open, keeping each that is current, pinned or named, and holds back builders and pins meanwhile", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				// A newer base: the first is no longer current, but the chain is pinned to it.
				let newer = await recordedBase(storage, lease, userId, repositoryId);
				// A build under way: its base's folder may be half written.
				let { machine: building } = await helper(storage, userId);
				let open = builderOf(building.id, repositoryId);
				expect(await storage.machines.leaseBuilder(lease, open, new Date(), building.tokenHash))
					.toBe(
						true,
					);
				expect(await storage.machines.beginBasesCollection(lease, repositoryId)).toBe("busy");
				expect(await storage.machines.spend(lease, building.id, new Date())).toBe(true);
				let begun = await storage.machines.beginBasesCollection(lease, repositoryId);
				if (begun === "busy") throw new Error("the collection didn't begin");
				expect(begun.bases.sort()).toEqual([base.id, newer.id].sort());
				expect(await storage.machines.beginBasesCollection(lease, repositoryId)).toBe("busy");
				// No builder is leased, no base recorded and no new chain pinned until it ends.
				let { machine: later } = await helper(storage, userId);
				let held = builderOf(later.id, repositoryId);
				expect(await storage.machines.leaseBuilder(lease, held, new Date(), later.tokenHash)).toBe(
					false,
				);
				await storage.channels.markPlannerReset(channelId, new Date(Date.now() + 1_000));
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let next = await leasedRunner(storage, lease, userId, channelId);
				expect(await wake(storage, lease, channelId, next.machine.id, newer)).toBe("pending");
				await storage.machines.endCollection(lease, begun.epoch);
				// A new chain is pinned only to the current base.
				expect(await wake(storage, lease, channelId, next.machine.id, base)).toBe("pending");
				expect(await wake(storage, lease, channelId, next.machine.id, newer)).toBe("ready");
				expect(await storage.machines.leaseBuilder(lease, held, new Date(), later.tokenHash)).toBe(
					true,
				);
			} finally {
				await storage.close();
			}
		});

		it("lists the generations a document's current chain recorded, oldest first, none after a reset, and nothing of a deleted document", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(await save(storage, lease, channelId, runner, base, 2)).toBe(true);
				let listed = await storage.machines.snapshotGenerations(channelId);
				expect(listed?.chain).toBe("planner-0");
				expect(listed?.generations.map(saved => [saved.generation, saved.turn, saved.digest]))
					.toEqual([
						[1, "turn-1", "1".repeat(64)],
						[2, "turn-2", "2".repeat(64)],
					]);
				expect(listed?.generations[0]).toMatchObject({
					baseId: base.id,
					signerMachineId: runner.machine.id,
					snapshotId: `snap-${"1".repeat(32)}`,
					manifestSha256: "1".repeat(64),
					recordedAt: expect.any(Number),
				});
				await storage.channels.markPlannerReset(channelId, new Date(Date.now() + 1_000));
				let reset = await storage.machines.snapshotGenerations(channelId);
				expect(reset?.chain).not.toBe("planner-0");
				expect(reset?.generations).toEqual([]);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				await storage.channels.delete({ id: channelId, lease });
				expect(await storage.machines.snapshotGenerations(channelId)).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps one wrapped snapshot key per document, purpose and version, the first written, rewraps it only as read, and forgets it with its document", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease } = await userAndChannel(storage);
				let key = {
					document: channelId,
					purpose: "disk" as const,
					version: 1,
					wrapperId: "local:aaaaaaaaaaaaaaaa",
					wrapped: new Uint8Array([1, 2, 3]),
				};
				expect(await storage.machines.snapshotKey(channelId, "disk")).toBeUndefined();
				expect(await storage.machines.addSnapshotKey(lease, key)).toEqual(key);
				// A second writer's key for the same version loses to the first.
				expect(
					await storage.machines.addSnapshotKey(lease, { ...key, wrapped: new Uint8Array([9]) }),
				).toEqual(key);
				expect(await storage.machines.snapshotKey(channelId, "memory")).toBeUndefined();
				expect(await storage.machines.addSnapshotKey(lease, { ...key, document: id("gone") }))
					.toBeUndefined();
				let toRewrap = await storage.machines.snapshotKeysToRewrap("local:bbbbbbbbbbbbbbbb", 10);
				expect(toRewrap).toContainEqual(key);
				expect(await storage.machines.snapshotKeysToRewrap("local:aaaaaaaaaaaaaaaa", 10)).not
					.toContainEqual(key);
				let next = { wrapperId: "local:bbbbbbbbbbbbbbbb", wrapped: new Uint8Array([4, 5]) };
				expect(await storage.machines.rewrapSnapshotKey(lease, key, next)).toBe(true);
				// A rewrap from what it no longer is changes nothing.
				expect(
					await storage.machines.rewrapSnapshotKey(lease, key, {
						wrapperId: "local:cccccccccccccccc",
						wrapped: new Uint8Array([6]),
					}),
				).toBe(false);
				expect(await storage.machines.snapshotKey(channelId, "disk")).toEqual({ ...key, ...next });
				await storage.channels.delete({ id: channelId, lease });
				expect(await storage.machines.snapshotKey(channelId, "disk")).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("keeps what each document's last collection found, the newest collection's word winning", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, lease } = await userAndChannel(storage);
				let usage = { document: channelId, repositoryId, bytes: 10, objects: 2 };
				await storage.machines.recordSnapshotUsage(lease, 5, usage);
				await storage.machines.recordSnapshotUsage(lease, 4, { ...usage, bytes: 99 });
				let found = await storage.machines.snapshotUsage();
				expect(found.find(kept => kept.document === channelId)).toEqual({
					...usage,
					measuredAt: expect.any(Date),
				});
				await storage.machines.recordSnapshotUsage(lease, 6, { ...usage, bytes: 7 });
				expect(
					(await storage.machines.snapshotUsage()).find(kept => kept.document === channelId)?.bytes,
				).toBe(7);
				// A deleted document's saved files are no one's to count.
				await storage.channels.delete({ id: channelId, lease });
				expect(
					(await storage.machines.snapshotUsage()).some(kept => kept.document === channelId),
				).toBe(false);
			} finally {
				await storage.close();
			}
		});

		it("keeps the memory image a generation was saved with and lists it with the generation", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let memory: SnapshotMemory = {
					memory: { digest: "6".repeat(64), bytes: 24 * 2 ** 30 },
					state: { digest: "7".repeat(64), bytes: 2_000_000 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					parent: 1,
					document: channelId,
					terminal: true,
					compatibility: {
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: "e".repeat(64),
						devices: "f".repeat(64),
						memoryBytes: 24 * 2 ** 30,
					},
					reseeds: true,
					authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
					keyVersion: 1,
				};
				// Written under the version issued to the runner that saved it.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						{
							document: channelId,
							purpose: "memory",
							version: 1,
							wrapperId: "local:test",
							wrapped: new Uint8Array(48).fill(1),
						},
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				// The next head saved with memory, then a rollback's new head naming it: each a generation.
				let advance = (
					generation: number,
					change: { memory?: SnapshotMemory; aliasedFrom?: number },
				) =>
					storage.machines.editSnapshots(lease, channelId, runner.machine.id, ({ state }) => {
						let { memory: _, ...files } = state!.head!;
						return {
							result: true,
							state: { ...state!, head: { ...files, generation, ...change } },
						};
					});
				expect(await advance(2, { memory })).toBe(true);
				// Listed for a collection by the place issued with its key version.
				expect(await storage.machines.memoryImages(channelId)).toEqual([{
					snapshotId: memoryPlace(channelId, 1),
					keyVersion: 1,
					image: "6".repeat(64),
					erased: false,
					consumed: false,
				}]);
				let listed = await storage.machines.snapshotGenerations(channelId);
				let [first, second] = listed!.generations;
				expect(first!.memory).toBeUndefined();
				expect(second!.memory).toEqual(memory);
				expect(await advance(3, { aliasedFrom: 2 })).toBe(true);
				let after = await storage.machines.snapshotGenerations(channelId);
				expect(after!.generations.map(saved => [saved.generation, saved.aliasedFrom, saved.memory]))
					.toEqual([[1, undefined, undefined], [2, undefined, memory], [3, 2, undefined]]);
			} finally {
				await storage.close();
			}
		});

		it("lists every memory key version issued for a document with its place, its image, and whether its key is gone or its image consumed", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, repositoryId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let key = (version: number) => ({
					document: channelId,
					purpose: "memory" as const,
					version,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(version),
				});
				let place = (n: number) => memoryPlace(channelId, n);
				// Version 1 to the leased runner, version 2 to a runner no longer there.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1),
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe(
					"issued",
				);
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2),
						"M_gone",
						memoryIssue(channelId, 2),
					),
				).toBe(
					"issued",
				);
				let digest = createHash("sha256").update(`${channelId}-image`).digest("hex");
				let image: SnapshotMemory = {
					memory: { digest, bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					document: channelId,
					terminal: true,
					compatibility: {
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: null,
						devices: "f".repeat(64),
						memoryBytes: 1 << 30,
					},
					reseeds: true,
					authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
					keyVersion: 1,
				};
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						({ state }) => ({
							result: true,
							state: { ...state!, head: { ...state!.head!, generation: 2, memory: image } },
						}),
					),
				).toBe(true);
				let listed = (
					one: { image?: string | null; erased?: boolean; consumed?: boolean } = {},
				) => [
					{
						snapshotId: place(1),
						keyVersion: 1,
						image: digest,
						erased: false,
						consumed: false,
						...one,
					},
				];
				let second = { snapshotId: place(2), keyVersion: 2, image: null, consumed: false };
				expect(await storage.machines.memoryImages(channelId)).toEqual([
					...listed(),
					{ ...second, erased: false },
				]);
				// The gone runner's version, with no image, is erased: listed with no key, so a collection drops its place.
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await storage.machines.memoryImages(channelId)).toEqual([
					...listed(),
					{ ...second, erased: true },
				]);
				// A wake consumes the head's image: its key goes, and it is listed consumed.
				expect(
					await storage.machines.editSnapshots(lease, channelId, runner.machine.id, () => ({
						result: "no write",
						consume: {
							digest,
							machineId: runner.machine.id,
							keyVersion: 1,
							signer: runner.machine.id,
							consumed: made => (made ? "consumed" : "consumed before"),
						},
					})),
				).toBe("consumed");
				expect(await storage.machines.memoryImages(channelId)).toEqual([
					...listed({ erased: true, consumed: true }),
					{ ...second, erased: true },
				]);
				// The wake that consumed the head's image still holds its lease while its runner restores it: no
				// cleanup begins, so none deletes the image under it.
				expect(await storage.machines.beginDocumentCollection(lease, repositoryId, channelId)).toBe(
					"busy",
				);
				// A collection, once no runner holds the document, reads the version the head's image is under.
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let begun = await storage.machines.beginDocumentCollection(lease, repositoryId, channelId);
				if (begun === "busy") throw new Error("the collection didn't begin");
				expect(begun.memoryKeyVersion).toBe(1);
				await storage.machines.endCollection(lease, begun.epoch);
				// Another document's versions aren't its own.
				expect(await storage.machines.memoryImages(`${channelId}-other`)).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("consumes a memory image once, in a wake's own write under the writer's fence, whichever wake or document asks again", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let consume = (on: Lease, document: string, digest: string, machineId: string) =>
					storage.machines.editSnapshots(on, document, machineId, () => ({
						result: "no write" as string,
						consume: {
							digest,
							machineId,
							keyVersion: 1,
							signer: machineId,
							consumed: made => made ? "consumed" : "consumed before",
						},
					}));
				let digest = "6".repeat(64);
				expect(await consume(lease, channelId, digest, runner.machine.id)).toBe("consumed");
				// A retry, another runner, or a rollback's generation naming the same image: consumed before.
				expect(await consume(lease, channelId, digest, runner.machine.id)).toBe("consumed before");
				expect(await consume(lease, channelId, digest, "M_other")).toBe("consumed before");
				expect(await consume(lease, channelId, "9".repeat(64), "M_other")).toBe("consumed");
				// A writer whose lease was taken over consumes nothing.
				let stale = { ...lease, fencing: lease.fencing - 1 };
				await expect(consume(stale, channelId, "a".repeat(64), runner.machine.id)).rejects
					.toThrow();
				expect(await consume(lease, channelId, "a".repeat(64), runner.machine.id)).toBe("consumed");
			} finally {
				await storage.close();
			}
		});

		it("issues each memory key version once, to one runner, and deletes it with the image it wrote when that is consumed", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let key = (version: number, fill: number) => ({
					document: channelId,
					purpose: "memory" as const,
					version,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(fill),
				});
				let place = (n: number) => memoryPlace(channelId, n);
				expect(await storage.machines.nextMemoryKeyVersion(channelId)).toBe(1);
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1, 1),
						"M_a",
						memoryIssue(channelId, 1),
					),
				).toBe(
					"issued",
				);
				// The same version again, to anyone: refused, so one version is one lease's.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1, 2),
						"M_b",
						memoryIssue(channelId, 2),
					),
				).toBe(
					"taken",
				);
				// The same place for another version: refused, so one place holds one version's image.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2, 2),
						"M_b",
						memoryIssue(channelId, 1),
					),
				).toBe(
					"taken",
				);
				expect((await storage.machines.memoryWriteKeyOf(channelId, "M_a"))?.version).toBe(1);
				expect(await storage.machines.nextMemoryKeyVersion(channelId)).toBe(2);
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2, 3),
						runner.machine.id,
						memoryIssue(channelId, 2),
					),
				).toBe(
					"issued",
				);
				expect(await storage.machines.nextMemoryKeyVersion(channelId)).toBe(3);
				// One version per runner: M_a's lease writes under version 1 alone, however often it wakes.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(3, 5),
						"M_a",
						memoryIssue(channelId, 3),
					),
				).toBe(
					"taken",
				);
				expect(await storage.machines.memoryWriteKeyOf(channelId, "M_a")).toEqual({
					version: 1,
					snapshotId: place(1),
					key: key(1, 1),
				});
				expect(await storage.machines.memoryWriteKeyOf(channelId, "M_none")).toBeUndefined();
				// Unique to this run: consumption is kept for good, across documents.
				let digest = createHash("sha256").update(channelId).digest("hex");
				let consume = (digest: string, keyVersion: number, signer = runner.machine.id) =>
					storage.machines.editSnapshots(lease, channelId, runner.machine.id, () => ({
						result: undefined as undefined | {
							made: boolean;
							wrapped?: number[];
							snapshotId?: string;
						},
						consume: {
							digest,
							machineId: runner.machine.id,
							keyVersion,
							signer,
							consumed: (made, kept) => ({
								made,
								...(kept ? { wrapped: [...kept.key.wrapped], snapshotId: kept.snapshotId } : {}),
							}),
						},
					}));
				// An image claiming a version issued to another runner than the one that saved it gets no key.
				let other = createHash("sha256").update(`${channelId}-other`).digest("hex");
				expect(await consume(other, 1, runner.machine.id)).toEqual({ made: true });
				expect((await storage.machines.memoryWriteKeyOf(channelId, "M_a"))?.version).toBe(1);
				// An issued key that has not recorded any image yet is neither handed out nor deleted.
				let unbound = createHash("sha256").update(`${channelId}-unbound`).digest("hex");
				expect(await consume(unbound, 2)).toEqual({ made: true });
				expect(await storage.machines.memoryWriteKeyOf(channelId, runner.machine.id)).toEqual({
					version: 2,
					snapshotId: place(2),
					key: key(2, 3),
				});
				// Record the image under version 2, binding the issue row to `digest`.
				let recorded: SnapshotMemory = {
					memory: { digest, bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					document: channelId,
					terminal: true,
					compatibility: {
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: null,
						devices: "f".repeat(64),
						memoryBytes: 1 << 30,
					},
					reseeds: true,
					authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
					keyVersion: 2,
				};
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						({ state }) => ({
							result: true,
							state: { ...state!, head: { ...state!.head!, generation: 2, memory: recorded } },
						}),
					),
				).toBe(true);
				// Consuming a different image digest against version 2 neither hands out nor deletes its key.
				let mismatched = createHash("sha256").update(`${channelId}-mismatched`).digest("hex");
				expect(await consume(mismatched, 2)).toEqual({ made: true });
				expect(await storage.machines.memoryWriteKeyOf(channelId, runner.machine.id)).toEqual({
					version: 2,
					snapshotId: place(2),
					key: key(2, 3),
				});
				// The consuming write hands over the image's key as kept, with the place issued with it, and keeps it no
				// more.
				expect(await consume(digest, 2)).toEqual({
					made: true,
					wrapped: [...key(2, 3).wrapped],
					snapshotId: place(2),
				});
				expect((await storage.machines.snapshotKey(channelId, "memory"))?.version).toBe(1);
				expect(await consume(digest, 2)).toEqual({ made: false });
				// Its version is never issued again, though its key is gone.
				expect(await storage.machines.nextMemoryKeyVersion(channelId)).toBe(3);
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2, 4),
						"M_c",
						memoryIssue(channelId, 4),
					),
				).toBe(
					"taken",
				);
				// Its runner still reads as issued that version and place, with no key to write under.
				expect(await storage.machines.memoryWriteKeyOf(channelId, runner.machine.id)).toEqual({
					version: 2,
					snapshotId: place(2),
				});
				// A memory key kept with no runner it was issued to still counts: the next version is past it.
				await storage.machines.addSnapshotKey(lease, key(7, 7));
				expect(await storage.machines.nextMemoryKeyVersion(channelId)).toBe(8);
				// A document that doesn't exist is told apart from a version or runner already issued.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						{ ...key(1, 1), document: "gone" },
						"M_a",
						memoryIssue(channelId, 5),
					),
				)
					.toBe("gone");
				// A stale writer issues nothing.
				let stale = { ...lease, fencing: lease.fencing - 1 };
				await expect(
					storage.machines.issueMemoryWriteKey(stale, key(3, 5), "M_c", memoryIssue(channelId, 6)),
				)
					.rejects
					.toThrow();
				expect(await storage.machines.memoryWriteKeyOf(channelId, "M_c")).toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		it("a wake fails closed on a legacy head missing config.bytes without consuming or deleting an issued key", async () => {
			let storage = await openedStorage(factory);
			try {
				let { userId, channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let second = await helper(storage, userId);
				let compat = {
					cpuFeatures: "a".repeat(64),
					vmm: "b".repeat(64),
					snapshotFormat: 1,
					firmware: "c".repeat(64),
					toolsDisk: null,
					devices: "f".repeat(64),
					memoryBytes: 1 << 30,
				};
				let authority = { requester: userId, repositoryId: "R_1", credentialSet: "planner-v1" };
				let key = (version: number, fill: number) => ({
					document: channelId,
					purpose: "memory" as const,
					version,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(fill),
				});
				// Version 1 issued to `runner` (unbound); version 2 issued to `second` and bound to `otherDigest`.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1, 11),
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2, 22),
						second.machine.id,
						memoryIssue(channelId, 2),
					),
				).toBe("issued");
				let otherDigest = createHash("sha256").update(`${channelId}-other-bound`).digest("hex");
				let boundMemory: SnapshotMemory = {
					memory: { digest: otherDigest, bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					document: channelId,
					terminal: true,
					compatibility: compat,
					reseeds: true,
					authority,
					keyVersion: 2,
				};
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						second.machine.id,
						({ state }) => ({
							result: true,
							state: {
								...state!,
								head: {
									...state!.head!,
									generation: 2,
									signerMachineId: second.machine.id,
									memory: boundMemory,
								},
							},
						}),
					),
				).toBe(true);

				let legacyDigest = createHash("sha256").update(`${channelId}-legacy`).digest("hex");
				for (
					let [signerId, version] of [
						[runner.machine.id, 1],
						[second.machine.id, 2],
					] as const
				) {
					let legacyMemory = {
						memory: { digest: legacyDigest, bytes: 1 << 30 },
						state: { digest: "7".repeat(64), bytes: 1 << 20 },
						config: { digest: "8".repeat(64) },
						document: channelId,
						terminal: true,
						compatibility: compat,
						reseeds: true,
						authority,
						keyVersion: version,
					} as unknown as SnapshotMemory;
					// Overwrite snapshot_state.head.memory at the same generation to model a pre-129 JSON state.
					expect(
						await storage.machines.editSnapshots(lease, channelId, signerId, ({ state }) => ({
							result: true,
							state: {
								...state!,
								head: { ...state!.head!, signerMachineId: signerId, memory: legacyMemory },
							},
						})),
					).toBe(true);
					let wake = await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						input => prepareSnapshotWake(input, channelId, base, { runner: compat, authority }),
					);
					expect(wake).toMatchObject({
						kind: "ready",
						memory: { resume: "disk", reason: { code: "no-memory" } },
					});
				}
				// Neither the unbound key (version 1) nor the differently bound key (version 2) was deleted.
				expect(await storage.machines.memoryWriteKeyOf(channelId, runner.machine.id)).toEqual({
					version: 1,
					snapshotId: memoryPlace(channelId, 1),
					key: key(1, 11),
				});
				expect(await storage.machines.memoryWriteKeyOf(channelId, second.machine.id)).toEqual({
					version: 2,
					snapshotId: memoryPlace(channelId, 2),
					key: key(2, 22),
				});
			} finally {
				await storage.close();
			}
		});

		it("erases every memory key no wake can use: one neither its head's image's nor issued to a runner still leased", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let key = (version: number) => ({
					document: channelId,
					purpose: "memory" as const,
					version,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(version),
				});
				let kept = async () =>
					(await storage.machines.snapshotKeysToRewrap("none", 1_000))
						.filter(found => found.document === channelId && found.purpose === "memory")
						.map(found => found.version)
						.sort();
				// Version 1 goes to the leased runner; version 2 to a runner no longer there.
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1),
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(2),
						"M_gone",
						memoryIssue(channelId, 2),
					),
				)
					.toBe("issued");
				expect(await storage.machines.eraseUnresumableMemoryKeys(lease)).toBeGreaterThanOrEqual(1);
				expect(await kept()).toEqual([1]);
				// The runner saves its image under version 1 and is spent: the head's image keeps its key.
				let image: SnapshotMemory = {
					memory: { digest: "6".repeat(64), bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					document: channelId,
					terminal: true,
					compatibility: {
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: null,
						devices: "f".repeat(64),
						memoryBytes: 1 << 30,
					},
					reseeds: true,
					authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
					keyVersion: 1,
				};
				let head = (generation: number, memory?: SnapshotMemory) =>
					storage.machines.editSnapshots(lease, channelId, runner.machine.id, ({ state }) => {
						let { memory: _, ...files } = state!.head!;
						return {
							result: true,
							state: { ...state!, head: { ...files, generation, ...(memory ? { memory } : {}) } },
						};
					});
				expect(await head(2, image)).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([1]);
				// A newer head without memory: the older image can never be resumed, and its key goes.
				expect(await head(3)).toBe(true);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([]);
				// A writer whose lease was taken over erases nothing.
				let stale = { ...lease, fencing: lease.fencing - 1 };
				await expect(storage.machines.eraseUnresumableMemoryKeys(stale)).rejects.toThrow();
			} finally {
				await storage.close();
			}
		});

		it("binds a memory key version to the first image recorded under it, and keeps no key of a head's image that can't resume", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let key = (version: number) => ({
					document: channelId,
					purpose: "memory" as const,
					version,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(version),
				});
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key(1),
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				let image = (digest: string, reseeds = true): SnapshotMemory => ({
					memory: { digest, bytes: 1 << 30 },
					state: { digest: "7".repeat(64), bytes: 1 << 20 },
					config: { digest: "8".repeat(64), bytes: 4_096 },
					document: channelId,
					terminal: true,
					compatibility: {
						cpuFeatures: "a".repeat(64),
						vmm: "b".repeat(64),
						snapshotFormat: 1,
						firmware: "c".repeat(64),
						toolsDisk: null,
						devices: "f".repeat(64),
						memoryBytes: 1 << 30,
					},
					reseeds,
					authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
					keyVersion: 1,
				});
				let issued = () =>
					storage.machines.editSnapshots(lease, channelId, runner.machine.id, view => ({
						result: view.memoryKey,
					}));
				let head = (generation: number, memory?: SnapshotMemory) =>
					storage.machines.editSnapshots(lease, channelId, runner.machine.id, ({ state }) => {
						let { memory: _, ...files } = state!.head!;
						return {
							result: true,
							state: { ...state!, head: { ...files, generation, ...(memory ? { memory } : {}) } },
						};
					});
				let issue = memoryIssue(channelId, 1);
				expect(await issued()).toEqual({ version: 1, ...issue });
				// Its first image binds the version; the same image again, at a later generation, is still its own.
				expect(await head(2, image("6".repeat(64), false))).toBe(true);
				expect(await issued()).toEqual({ version: 1, ...issue, image: "6".repeat(64) });
				expect(await head(3, image("6".repeat(64), false))).toBe(true);
				// Another image under it would share its key: never recorded.
				await expect(head(4, image("5".repeat(64)))).rejects.toThrow();
				expect(await issued()).toEqual({ version: 1, ...issue, image: "6".repeat(64) });
				// While its runner is leased, the key stays; once it is spent, an image that doesn't reseed, which no
				// wake resumes, keeps no key, though it is the head's.
				let kept = async () =>
					(await storage.machines.snapshotKeysToRewrap("none", 1_000))
						.filter(found => found.document === channelId && found.purpose === "memory")
						.map(found => found.version);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([1]);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("keeps no key of a head's image saved without a known CPU, which no runner matches", async () => {
			for (let unknown of [{ cpuFeatures: null }]) {
				let storage = await openedStorage(factory);
				try {
					let { channelId, lease, base, runner } = await wokenDocument(storage);
					expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
					expect(
						await storage.machines.issueMemoryWriteKey(
							lease,
							{
								document: channelId,
								purpose: "memory",
								version: 1,
								wrapperId: "local:test",
								wrapped: new Uint8Array(48).fill(1),
							},
							runner.machine.id,
							memoryIssue(channelId, 1),
						),
					).toBe("issued");
					let image = (
						compatibility: Partial<SnapshotMemory["compatibility"]>,
					): SnapshotMemory => ({
						memory: { digest: "6".repeat(64), bytes: 1 << 30 },
						state: { digest: "7".repeat(64), bytes: 1 << 20 },
						config: { digest: "8".repeat(64), bytes: 4_096 },
						document: channelId,
						terminal: true,
						compatibility: {
							cpuFeatures: "a".repeat(64),
							vmm: "b".repeat(64),
							snapshotFormat: 1,
							firmware: "c".repeat(64),
							toolsDisk: null,
							devices: "f".repeat(64),
							memoryBytes: 1 << 30,
							...compatibility,
						},
						reseeds: true,
						authority: { requester: "U_1", repositoryId: "R_1", credentialSet: "planner-v1" },
						keyVersion: 1,
					});
					expect(
						await storage.machines.editSnapshots(
							lease,
							channelId,
							runner.machine.id,
							({ state }) => ({
								result: true,
								state: {
									...state!,
									head: { ...state!.head!, generation: 2, memory: image(unknown) },
								},
							}),
						),
					).toBe(true);
					expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
					await storage.machines.eraseUnresumableMemoryKeys(lease);
					expect(
						(await storage.machines.snapshotKeysToRewrap("none", 1_000))
							.filter(found => found.document === channelId && found.purpose === "memory"),
						JSON.stringify(unknown),
					).toEqual([]);
				} finally {
					await storage.close();
				}
			}
		});

		it("keeps no key of a head's image whose signer was revoked", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						{
							document: channelId,
							purpose: "memory",
							version: 1,
							wrapperId: "local:test",
							wrapped: new Uint8Array(48).fill(1),
						},
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						({ state }) => ({
							result: true,
							state: {
								...state!,
								head: {
									...state!.head!,
									generation: 2,
									memory: {
										memory: { digest: "6".repeat(64), bytes: 1 << 30 },
										state: { digest: "7".repeat(64), bytes: 1 << 20 },
										config: { digest: "8".repeat(64), bytes: 4_096 },
										document: channelId,
										terminal: true,
										compatibility: {
											cpuFeatures: "a".repeat(64),
											vmm: "b".repeat(64),
											snapshotFormat: 1,
											firmware: "c".repeat(64),
											toolsDisk: null,
											devices: "f".repeat(64),
											memoryBytes: 1 << 30,
										},
										reseeds: true,
										authority: {
											requester: "U_1",
											repositoryId: "R_1",
											credentialSet: "planner-v1",
										},
										keyVersion: 1,
									},
								},
							},
						}),
					),
				).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let kept = async () =>
					(await storage.machines.snapshotKeysToRewrap("none", 1_000))
						.filter(found => found.document === channelId && found.purpose === "memory")
						.map(found => found.version);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([1]);
				await storage.machines.revokeSnapshotSigner(lease, runner.machine.id, new Date());
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([]);
			} finally {
				await storage.close();
			}
		});

		it("erases the key of a head's image once a reset leaves its chain for no wake", async () => {
			let storage = await openedStorage(factory);
			try {
				let { channelId, lease, base, runner } = await wokenDocument(storage);
				expect(await save(storage, lease, channelId, runner, base, 1)).toBe(true);
				let key = {
					document: channelId,
					purpose: "memory" as const,
					version: 1,
					wrapperId: "local:test",
					wrapped: new Uint8Array(48).fill(1),
				};
				expect(
					await storage.machines.issueMemoryWriteKey(
						lease,
						key,
						runner.machine.id,
						memoryIssue(channelId, 1),
					),
				).toBe("issued");
				expect(
					await storage.machines.editSnapshots(
						lease,
						channelId,
						runner.machine.id,
						({ state }) => ({
							result: true,
							state: {
								...state!,
								head: {
									...state!.head!,
									generation: 2,
									memory: {
										memory: { digest: "6".repeat(64), bytes: 1 << 30 },
										state: { digest: "7".repeat(64), bytes: 1 << 20 },
										config: { digest: "8".repeat(64), bytes: 4_096 },
										document: channelId,
										terminal: true,
										compatibility: {
											cpuFeatures: "a".repeat(64),
											vmm: "b".repeat(64),
											snapshotFormat: 1,
											firmware: "c".repeat(64),
											toolsDisk: null,
											devices: "f".repeat(64),
											memoryBytes: 1 << 30,
										},
										reseeds: true,
										authority: {
											requester: "U_1",
											repositoryId: "R_1",
											credentialSet: "planner-v1",
										},
										keyVersion: 1,
									},
								},
							},
						}),
					),
				).toBe(true);
				expect(await storage.machines.spend(lease, runner.machine.id, new Date())).toBe(true);
				let kept = async () =>
					(await storage.machines.snapshotKeysToRewrap("none", 1_000))
						.filter(found => found.document === channelId && found.purpose === "memory")
						.map(found => found.version);
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([1]);
				await storage.channels.markPlannerReset(channelId, new Date(Date.now() + 1_000));
				await storage.machines.eraseUnresumableMemoryKeys(lease);
				expect(await kept()).toEqual([]);
			} finally {
				await storage.close();
			}
		});
	});
}
