import { describe, expect, it } from "bun:test";
import { generateKeyPairSync, randomInt } from "node:crypto";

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
import type { Lease, SnapshotBase } from "./model";
import type { StorageAdapter } from "./port";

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
						now: new Date(),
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
					now: new Date(),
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
						now: new Date(),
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
	});
}
