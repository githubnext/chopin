import { describe, expect, test } from "bun:test";

import { contractId, openedStorage, userAndChannel } from "./contract-support";
import { StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { Lease } from "./model";
import type { RefOperation, StorageAdapter } from "./port";

const A1 = "a".repeat(40);
const A2 = "b".repeat(40);
const A3 = "c".repeat(40);
const NOW = new Date("2026-01-03T03:04:05.000Z");
const SOON = new Date("2026-01-03T03:14:05.000Z");
const LATER = new Date("2026-01-03T03:24:05.000Z");

/** Two documents in one repository, and a branch neither has pushed yet. */
async function twoDocuments(storage: StorageAdapter) {
	let { userId, channelId: first, repositoryId, lease } = await userAndChannel(storage);
	let second = contractId("channel");
	await storage.channels.create({
		id: second,
		repositoryId,
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Second plan",
		createdBy: userId,
		now: NOW,
	});
	let ref = `refs/heads/chopin/${crypto.randomUUID()}`;
	return { first, second, repositoryId, ref, lease };
}

/** Holds `ref` for `operation` of `documentId` and returns the holder, failing the test if busy. */
async function held(
	storage: StorageAdapter,
	lease: Lease,
	at: { repositoryId: string; ref: string },
	documentId: string,
	operation: RefOperation,
	epoch?: number,
	now = NOW,
	until = SOON,
) {
	let holder = contractId("push");
	expect(
		await storage.documentRefs.take(lease, {
			...at,
			holder,
			documentId,
			operation,
			...(epoch === undefined ? {} : { epoch }),
			now,
			until,
		}),
	).toBe(true);
	return holder;
}

export function documentRefContract(name: string, factory: StorageFactory) {
	describe(`${name} document refs`, () => {
		test("a creation owns the branch in a new epoch and ends every other document's claim", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				expect(await refs.owner(at)).toBeUndefined();

				let mine = await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				});
				expect(mine).toEqual({ documentId: first, sha: A1, epoch: mine!.epoch });
				expect(await refs.owner(at)).toEqual(mine);
				expect(
					await refs.addPullRequestBranch(lease, {
						...at,
						holder: await held(storage, lease, at, first, "pull-request", mine!.epoch),
						pullRequest: 7,
					}),
				).toBe(true);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 7 }))
					.toEqual({ ref });

				// The second document recreates it at the very same commit: the branch is its alone now.
				let theirs = await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, second, "create"),
					sha: A1,
				});
				expect(theirs!.epoch).toBeGreaterThan(mine!.epoch);
				expect(await refs.owner(at)).toEqual(theirs);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 7 }))
					.toBeUndefined();
				expect(await refs.inPullRequestBranches({ ...at, documentId: first })).toBe(false);
				expect(await refs.inPullRequestBranches({ ...at, documentId: second })).toBe(true);

				// The first document's push decided against its record before that creation records nothing.
				expect(
					await refs.updated(lease, {
						...at,
						holder: await held(storage, lease, at, first, "update", mine!.epoch),
						old: A1,
						sha: A2,
					}),
				).toBe(false);
				expect(await refs.owner(at)).toEqual(theirs);
			} finally {
				await storage.close();
			}
		});

		test("moves a record only by its own update hold, from its last push, in its epoch", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let mine = (await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				}))!;

				// Nobody holds the branch, or it is held for something else: nothing is recorded.
				expect(await refs.updated(lease, { ...at, holder: contractId("push"), old: A1, sha: A3 }))
					.toBe(false);
				let deleting = await held(storage, lease, at, first, "delete", mine.epoch);
				expect(await refs.updated(lease, { ...at, holder: deleting, old: A1, sha: A3 })).toBe(
					false,
				);
				await refs.release(lease, { ...at, holder: deleting });
				for (
					let [documentId, old, epoch] of [
						[second, A1, mine.epoch],
						[first, A2, mine.epoch],
						[first, A1, mine.epoch + 1],
					] as const
				) {
					let holder = await held(storage, lease, at, documentId, "update", epoch);
					expect(await refs.updated(lease, { ...at, holder, old, sha: A3 })).toBe(false);
				}
				expect(await refs.owner(at)).toEqual(mine);

				let holder = await held(storage, lease, at, first, "update", mine.epoch);
				expect(await refs.updated(lease, { ...at, holder, old: A1, sha: A2 })).toBe(true);
				expect(await refs.owner(at)).toEqual({ ...mine, sha: A2 });
				// Recording ended the hold, and it records once.
				expect(await refs.updated(lease, { ...at, holder, old: A2, sha: A3 })).toBe(false);
				await held(storage, lease, at, second, "create");
			} finally {
				await storage.close();
			}
		});

		test("one holder at a time, until it lets go or its time runs out", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let holder = await held(storage, lease, at, first, "create");
				let other = contractId("push");
				let theirs = {
					...at,
					holder: other,
					documentId: second,
					operation: "create" as const,
					until: LATER,
				};
				expect(await refs.take(lease, { ...theirs, now: NOW })).toBe(false);
				// The same holder may hold it longer.
				expect(
					await refs.take(lease, {
						...at,
						holder,
						documentId: first,
						operation: "create",
						now: NOW,
						until: LATER,
					}),
				).toBe(true);
				// A holder can't reuse its hold for another operation, or move its time earlier.
				for (
					let changed of [
						{ documentId: second },
						{ operation: "delete" as const },
						{ epoch: 2 },
					]
				) {
					expect(
						await refs.take(lease, {
							...at,
							holder,
							documentId: first,
							operation: "create",
							...changed,
							now: NOW,
							until: LATER,
						}),
					).toBe(false);
				}
				expect(
					await refs.take(lease, {
						...at,
						holder,
						documentId: first,
						operation: "create",
						now: NOW,
						until: NOW,
					}),
				).toBe(true);
				expect(await refs.take(lease, { ...theirs, now: SOON })).toBe(false);
				await refs.release(lease, { ...at, holder: other });
				expect(await refs.take(lease, { ...theirs, now: SOON })).toBe(false);
				await refs.release(lease, { ...at, holder });
				expect(await refs.take(lease, { ...theirs, now: SOON })).toBe(true);
				// A holder can't keep a hold past its time, or one already settled.
				let expired = await held(storage, lease, { ...at, ref: `${ref}-late` }, first, "update", 1);
				expect(
					await refs.take(lease, {
						...at,
						ref: `${ref}-late`,
						holder: expired,
						documentId: first,
						operation: "update",
						epoch: 1,
						now: LATER,
						until: LATER,
					}),
				).toBe(false);
				let settled = await held(storage, lease, { ...at, ref: `${ref}-lost` }, first, "update", 1);
				await refs.unknown(lease, { ...at, ref: `${ref}-lost`, holder: settled });
				expect(
					await refs.take(lease, {
						...at,
						ref: `${ref}-lost`,
						holder: settled,
						documentId: first,
						operation: "update",
						epoch: 1,
						now: NOW,
						until: LATER,
					}),
				).toBe(false);
				// Past its holder's time, anyone may take it.
				expect(
					await refs.take(lease, {
						...at,
						holder: contractId("push"),
						documentId: first,
						operation: "create",
						now: LATER,
						until: LATER,
					}),
				).toBe(true);
				// Other branches are free.
				await held(storage, lease, { repositoryId, ref: `${ref}-tools` }, second, "create");
			} finally {
				await storage.close();
			}
		});

		test("a renewal holds the branch longer only while its holder's hold is unbroken, and never takes it anew", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				// Times from now on the clock, which the store also judges a renewal by.
				let base = Date.now();
				let T0 = new Date(base);
				let T1 = new Date(base + 10 * 60_000);
				let T2 = new Date(base + 20 * 60_000);
				let at = { repositoryId, ref };
				let holder = await held(storage, lease, at, first, "pull-request", 1, T0, T1);
				let mine = {
					...at,
					holder,
					documentId: first,
					operation: "pull-request" as const,
					epoch: 1,
				};
				let theirs = {
					...at,
					holder: contractId("push"),
					documentId: second,
					operation: "create" as const,
				};
				expect(await refs.renew(lease, { ...mine, now: T0, until: T2 })).toBe(true);
				// Held until T2 now: past its first time, nobody else takes it.
				expect(await refs.take(lease, { ...theirs, now: T1, until: T2 })).toBe(false);
				// Not for another document, operation or epoch.
				for (
					let changed of [
						{ documentId: second },
						{ operation: "delete" as const },
						{ epoch: 2 },
					]
				) {
					expect(await refs.renew(lease, { ...mine, ...changed, now: T0, until: T2 })).toBe(
						false,
					);
				}
				// Not once its time passed.
				expect(await refs.renew(lease, { ...mine, now: T2, until: T2 })).toBe(false);
				// Not once it was let go, though nobody holds the branch: that is taking it anew.
				await refs.release(lease, { ...at, holder });
				expect(await refs.renew(lease, { ...mine, now: T0, until: T2 })).toBe(false);
				expect(await refs.take(lease, { ...theirs, now: T0, until: T1 })).toBe(true);
				// Not once another holder took it over after its time.
				let late = { ...at, ref: `${ref}-late` };
				let lapsed = await held(storage, lease, late, first, "pull-request", 1, T0, T1);
				expect(
					await refs.take(lease, { ...theirs, ...late, now: T2, until: T2 }),
				).toBe(true);
				expect(
					await refs.renew(lease, { ...mine, ...late, holder: lapsed, now: T0, until: T2 }),
				).toBe(false);
				// Not once its time passed by the store's own clock, though the caller's time says not.
				let stale = { ...at, ref: `${ref}-stale` };
				let brief = await held(
					storage,
					lease,
					stale,
					first,
					"pull-request",
					1,
					T0,
					new Date(base + 50),
				);
				await Bun.sleep(100);
				expect(
					await refs.renew(lease, { ...mine, ...stale, holder: brief, now: T0, until: T2 }),
				).toBe(false);
				// Not once its outcome was settled.
				let lost = { ...at, ref: `${ref}-lost` };
				let settled = await held(storage, lease, lost, first, "pull-request", 1, T0, T1);
				await refs.unknown(lease, { ...lost, holder: settled });
				expect(
					await refs.renew(lease, { ...mine, ...lost, holder: settled, now: T0, until: T2 }),
				).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("a delete ends the document's record and its own pull-request branches only", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let mine = (await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				}))!;
				await refs.addPullRequestBranch(lease, {
					...at,
					holder: await held(storage, lease, at, first, "pull-request", mine.epoch),
					pullRequest: 3,
				});

				// Another document's delete of a branch it doesn't own records nothing.
				await refs.deleted(lease, {
					...at,
					holder: await held(storage, lease, at, second, "delete", mine.epoch),
					old: A1,
				});
				expect(await refs.owner(at)).toEqual(mine);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 3 }))
					.toEqual({ ref });

				await refs.deleted(lease, {
					...at,
					holder: await held(storage, lease, at, first, "delete", mine.epoch),
					old: A1,
				});
				expect(await refs.owner(at)).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 3 }))
					.toBeUndefined();
				expect(await refs.inPullRequestBranches({ ...at, documentId: first })).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("a lost answer grants nothing and ends every claim it can't vouch for", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let owned = async (documentId: string, branch: string, pullRequest: number) => {
					let at = { repositoryId, ref: branch };
					let made = (await refs.created(lease, {
						...at,
						holder: await held(storage, lease, at, documentId, "create"),
						sha: A1,
					}))!;
					await refs.addPullRequestBranch(lease, {
						...at,
						holder: await held(storage, lease, at, documentId, "pull-request", made.epoch),
						pullRequest,
					});
					return made;
				};
				let claims = async (documentId: string, branch: string, pullRequest: number) => ({
					owner: (await refs.owner({ repositoryId, ref: branch }))?.documentId,
					pullRequest: await refs.pullRequestBranch({ documentId, repositoryId, pullRequest }),
					fastForward: await refs.inPullRequestBranches({ repositoryId, ref: branch, documentId }),
				});
				let none = { owner: undefined, pullRequest: undefined, fastForward: false };

				// An update, a delete or a fast-forward: the document keeps no claim, neither its
				// record nor its pull-request branch, and the branch stays held until its time runs out.
				for (let [n, operation] of (["update", "delete", "fast-forward"] as const).entries()) {
					let branch = `${ref}-${operation}`;
					let at = { repositoryId, ref: branch };
					let made = await owned(first, branch, 10 + n);
					let holder = await held(storage, lease, at, first, operation, made.epoch);
					await refs.unknown(lease, { ...at, holder });
					expect(await claims(first, branch, 10 + n)).toEqual(none);
					expect(
						await refs.take(lease, {
							...at,
							holder: contractId("push"),
							documentId: second,
							operation: "create",
							now: NOW,
							until: SOON,
						}),
					).toBe(false);
					// Settled once: its own late answer records nothing.
					expect(await refs.updated(lease, { ...at, holder, old: A1, sha: A2 })).toBe(false);
					await held(storage, lease, at, second, "create", undefined, SOON, LATER);
				}

				// A creation: nobody keeps a claim on the branch.
				let theirs = await owned(second, ref, 20);
				let creating = await held(storage, lease, { repositoryId, ref }, first, "create");
				await refs.unknown(lease, { repositoryId, ref, holder: creating });
				expect(await claims(second, ref, 20)).toEqual(none);
				expect(theirs.documentId).toBe(second);

				// A pull-request write: claims stay as they were.
				let branch = `${ref}-pull-request`;
				let at = { repositoryId, ref: branch };
				let made = await owned(first, branch, 30);
				let writing = await held(storage, lease, at, first, "pull-request", made.epoch);
				await refs.unknown(lease, { ...at, holder: writing });
				expect(await claims(first, branch, 30)).toEqual({
					owner: first,
					pullRequest: { ref: branch },
					fastForward: true,
				});
			} finally {
				await storage.close();
			}
		});

		test("a hold whose holder stopped is settled as unknown before anyone else uses the branch", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let mine = (await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				}))!;
				await refs.addPullRequestBranch(lease, {
					...at,
					holder: await held(storage, lease, at, first, "pull-request", mine.epoch),
					pullRequest: 4,
				});
				// A push was sent to GitHub, and its process stopped before recording anything.
				let stopped = await held(storage, lease, at, first, "update", mine.epoch);
				expect(await refs.owner(at)).toEqual(mine);

				// Past its time, the next holder's take settles it first: the document's claims end.
				let next = await held(storage, lease, at, second, "create", undefined, SOON, LATER);
				expect(await refs.owner(at)).toBeUndefined();
				expect(await refs.inPullRequestBranches({ ...at, documentId: first })).toBe(false);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 4 }))
					.toBeUndefined();

				// The stopped holder's late answers change nothing, whatever they say.
				expect(await refs.updated(lease, { ...at, holder: stopped, old: A1, sha: A2 })).toBe(false);
				await refs.unknown(lease, { ...at, holder: stopped });
				await refs.release(lease, { ...at, holder: stopped });
				let theirs = await refs.created(lease, { ...at, holder: next, sha: A3 });
				expect(theirs).toEqual({ documentId: second, sha: A3, epoch: theirs!.epoch });
				expect(await refs.created(lease, { ...at, holder: stopped, sha: A1 })).toBeUndefined();
				await refs.deleted(lease, { ...at, holder: stopped, old: A3 });
				expect(await refs.owner(at)).toEqual(theirs);
			} finally {
				await storage.close();
			}
		});

		test("records a pull request only by its own hold, while the document owns its branch in that epoch", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				expect(
					await refs.addPullRequestBranch(lease, {
						...at,
						holder: await held(storage, lease, at, first, "pull-request", 1),
						pullRequest: 8,
					}),
				).toBe(false);
				let mine = (await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				}))!;
				// Ownership was read, then another document created the branch before the hold.
				await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, second, "create"),
					sha: A1,
				});
				expect(
					await refs.addPullRequestBranch(lease, {
						...at,
						holder: await held(storage, lease, at, first, "pull-request", mine.epoch),
						pullRequest: 8,
					}),
				).toBe(false);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 8 }))
					.toBeUndefined();
				// A push's hold records no pull request.
				let theirs = (await refs.owner(at))!;
				let pushing = await held(storage, lease, at, second, "update", theirs.epoch);
				expect(await refs.addPullRequestBranch(lease, { ...at, holder: pushing, pullRequest: 9 }))
					.toBe(false);
				await refs.release(lease, { ...at, holder: pushing });

				expect(
					await refs.addPullRequestBranch(lease, {
						...at,
						holder: await held(storage, lease, at, second, "pull-request", theirs.epoch),
						pullRequest: 9,
					}),
				).toBe(true);
				expect(await refs.pullRequestBranch({ documentId: second, repositoryId, pullRequest: 9 }))
					.toEqual({ ref });
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 9 }))
					.toBeUndefined();
				await refs.dropPullRequestBranch(lease, {
					documentId: second,
					repositoryId,
					pullRequest: 9,
				});
				await refs.dropPullRequestBranch(lease, {
					documentId: second,
					repositoryId,
					pullRequest: 9,
				});
				expect(await refs.pullRequestBranch({ documentId: second, repositoryId, pullRequest: 9 }))
					.toBeUndefined();
				// It still owns the branch, so the branch is still one it may fast-forward.
				expect(await refs.inPullRequestBranches({ ...at, documentId: second })).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("keeps staging refs from before their upload until they are gone, oldest first", async () => {
			let storage = await openedStorage(factory);
			try {
				let { repositoryId, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let prefix = `refs/chopin/staging/${crypto.randomUUID()}`;
				let staged = (n: number, createdAt: Date) => ({
					repositoryId,
					owner: "octo-org",
					name: "score",
					ref: `${prefix}/${n}`,
					createdAt,
				});
				await refs.staging(lease, staged(2, SOON));
				await refs.staging(lease, staged(1, NOW));
				await refs.staging(lease, staged(1, LATER));
				let mine = async (before: Date) =>
					(await refs.stagedBefore(before, 1000)).filter(row => row.ref.startsWith(prefix));
				expect(await mine(LATER)).toEqual([staged(1, NOW), staged(2, SOON)]);
				expect(await mine(SOON)).toEqual([staged(1, NOW)]);
				await refs.unstaged(lease, { repositoryId, ref: `${prefix}/1` });
				expect(await mine(LATER)).toEqual([staged(2, SOON)]);
			} finally {
				await storage.close();
			}
		});

		test("a deleted document's claims go with it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let mine = (await refs.created(lease, {
					...at,
					holder: await held(storage, lease, at, first, "create"),
					sha: A1,
				}))!;
				await refs.addPullRequestBranch(lease, {
					...at,
					holder: await held(storage, lease, at, first, "pull-request", mine.epoch),
					pullRequest: 2,
				});
				// The second document owns another branch, which the first is about to create anew.
				let other = { repositoryId, ref: `${ref}-2` };
				let theirs = (await refs.created(lease, {
					...other,
					holder: await held(storage, lease, other, second, "create"),
					sha: A2,
				}))!;
				await refs.addPullRequestBranch(lease, {
					...other,
					holder: await held(storage, lease, other, second, "pull-request", theirs.epoch),
					pullRequest: 5,
				});
				let creating = await held(storage, lease, other, first, "create");

				expect(await storage.channels.delete({ id: first, lease })).toHaveLength(1);
				expect(await refs.owner(at)).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 2 }))
					.toBeUndefined();
				// GitHub confirms the creation after its document was deleted: it owns nothing, and the
				// branch's earlier claims end with it.
				expect(await refs.created(lease, { ...other, holder: creating, sha: A1 })).toBeUndefined();
				expect(await refs.owner(other)).toBeUndefined();
				expect(await refs.inPullRequestBranches({ ...other, documentId: second })).toBe(false);
				expect(await refs.pullRequestBranch({ documentId: second, repositoryId, pullRequest: 5 }))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("reports whether a holder still has an active unexpired hold scoped to its repository and claims staging sweep under the writer lease", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				let holder = await held(storage, lease, at, first, "create", undefined, NOW, SOON);
				expect(await refs.hasActiveHold(repositoryId, holder, NOW)).toBe(true);
				expect(await refs.hasActiveHold("R_other", holder, NOW)).toBe(false);
				expect(await refs.hasActiveHold(repositoryId, "other-holder", NOW)).toBe(false);
				// Expired at SOON: no longer active.
				expect(await refs.hasActiveHold(repositoryId, holder, SOON)).toBe(false);

				let stagedRef = `refs/chopin/staging/${holder}/0`;
				await refs.staging(lease, {
					repositoryId,
					owner: "octo-org",
					name: "score",
					ref: stagedRef,
					createdAt: NOW,
				});
				// Active hold skips sweep; too-fresh row (createdAt >= before) is gone; expired hold claims.
				expect(
					await refs.claimStagingSweep(lease, {
						repositoryId,
						ref: stagedRef,
						holder,
						now: NOW,
						before: SOON,
					}),
				).toBe("skip");
				expect(
					await refs.claimStagingSweep(lease, {
						repositoryId,
						ref: stagedRef,
						holder,
						now: SOON,
						before: NOW,
					}),
				).toBe("gone");
				expect(
					await refs.claimStagingSweep(lease, {
						repositoryId,
						ref: stagedRef,
						holder,
						now: SOON,
						before: LATER,
					}),
				).toBe("claim");
				// Missing staging ref reports gone.
				expect(
					await refs.claimStagingSweep(lease, {
						repositoryId,
						ref: "refs/chopin/staging/absent/0",
						holder: "absent",
						now: SOON,
						before: LATER,
					}),
				).toBe("gone");

				// Resolved unknown hold is no longer active even before its expiry.
				await refs.unknown(lease, { ...at, holder });
				expect(await refs.hasActiveHold(repositoryId, holder, NOW)).toBe(false);
				// Released hold is no longer active.
				let next = await held(storage, lease, at, first, "create", undefined, SOON, LATER);
				expect(await refs.hasActiveHold(repositoryId, next, SOON)).toBe(true);
				await refs.release(lease, { ...at, holder: next });
				expect(await refs.hasActiveHold(repositoryId, next, SOON)).toBe(false);
			} finally {
				await storage.close();
			}
		});

		test("refuses a writer that lost the lease", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let at = { repositoryId, ref };
				await storage.leases.release(lease);
				let holder = contractId("push");
				for (
					let write of [
						() =>
							refs.take(lease, {
								...at,
								holder,
								documentId: first,
								operation: "create",
								now: NOW,
								until: SOON,
							}),
						() => refs.release(lease, { ...at, holder }),
						() => refs.created(lease, { ...at, holder, sha: A1 }),
						() => refs.updated(lease, { ...at, holder, old: A1, sha: A2 }),
						() => refs.deleted(lease, { ...at, holder, old: A1 }),
						() => refs.unknown(lease, { ...at, holder }),
						() => refs.addPullRequestBranch(lease, { ...at, holder, pullRequest: 1 }),
						() =>
							refs.dropPullRequestBranch(lease, {
								documentId: first,
								repositoryId,
								pullRequest: 1,
							}),
						() =>
							refs.staging(lease, {
								repositoryId,
								owner: "octo-org",
								name: "score",
								ref: "refs/chopin/staging/x/1",
								createdAt: NOW,
							}),
						() =>
							refs.claimStagingSweep(lease, {
								repositoryId,
								ref: "refs/chopin/staging/x/1",
								holder: "x",
								now: NOW,
								before: SOON,
							}),
						() => refs.unstaged(lease, { repositoryId, ref: "refs/chopin/staging/x/1" }),
					]
				) {
					await expect(write()).rejects.toBeInstanceOf(StorageError);
				}
			} finally {
				await storage.close();
			}
		});
	});
}
