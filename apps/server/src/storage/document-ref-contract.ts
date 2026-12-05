import { describe, expect, test } from "bun:test";

import { contractId, openedStorage, userAndChannel } from "./contract-support";
import { StorageError } from "./errors";

import type { StorageFactory } from "./contract-support";
import type { Lease } from "./model";
import type { StorageAdapter } from "./port";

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

/** Takes `ref` as `holder` for a push and returns the holder, failing the test if it is busy. */
async function taken(storage: StorageAdapter, lease: Lease, repositoryId: string, ref: string) {
	let holder = contractId("push");
	expect(
		await storage.documentRefs.take(lease, { repositoryId, ref, holder, now: NOW, until: SOON }),
	)
		.toBe(true);
	return holder;
}

export function documentRefContract(name: string, factory: StorageFactory) {
	describe(`${name} document refs`, () => {
		test("a creation owns the branch in a new epoch and ends every other document's claim", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				expect(await refs.owner({ repositoryId, ref })).toBeUndefined();

				let holder = await taken(storage, lease, repositoryId, ref);
				let mine = await refs.created(lease, {
					repositoryId,
					ref,
					holder,
					documentId: first,
					sha: A1,
				});
				expect(mine).toEqual({ documentId: first, sha: A1, epoch: mine!.epoch });
				expect(await refs.owner({ repositoryId, ref })).toEqual(mine);
				expect(
					await refs.addPullRequestBranch(lease, {
						repositoryId,
						ref,
						documentId: first,
						pullRequest: 7,
					}),
				).toBe(true);
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: first })).toBe(
					true,
				);

				// The second document recreates it at the very same commit: the branch is its alone now.
				let other = await taken(storage, lease, repositoryId, ref);
				let theirs = await refs.created(lease, {
					repositoryId,
					ref,
					holder: other,
					documentId: second,
					sha: A1,
				});
				expect(theirs!.epoch).toBeGreaterThan(mine!.epoch);
				expect(await refs.owner({ repositoryId, ref })).toEqual(theirs);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 7 }))
					.toBeUndefined();
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: first })).toBe(
					false,
				);
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: second })).toBe(
					true,
				);

				// The first document's push decided before that creation records nothing.
				let late = await taken(storage, lease, repositoryId, ref);
				expect(
					await refs.updated(lease, {
						repositoryId,
						ref,
						holder: late,
						documentId: first,
						old: A1,
						sha: A2,
						epoch: mine!.epoch,
					}),
				).toBe(false);
				expect(await refs.owner({ repositoryId, ref })).toEqual(theirs);
			} finally {
				await storage.close();
			}
		});

		test("moves a record only from the document's own last push, in its epoch, by the holder", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let holder = await taken(storage, lease, repositoryId, ref);
				let mine =
					(await refs.created(lease, { repositoryId, ref, holder, documentId: first, sha: A1 }))!;
				let move = (holder: string, documentId: string, old: string, epoch: number) =>
					refs.updated(lease, { repositoryId, ref, holder, documentId, old, sha: A3, epoch });

				// Nobody holds the branch: nothing is recorded.
				expect(await move(contractId("push"), first, A1, mine.epoch)).toBe(false);
				expect(await move(await taken(storage, lease, repositoryId, ref), second, A1, mine.epoch))
					.toBe(false);
				expect(await move(await taken(storage, lease, repositoryId, ref), first, A2, mine.epoch))
					.toBe(false);
				expect(
					await move(await taken(storage, lease, repositoryId, ref), first, A1, mine.epoch + 1),
				)
					.toBe(false);
				expect(await refs.owner({ repositoryId, ref })).toEqual(mine);

				let push = await taken(storage, lease, repositoryId, ref);
				expect(
					await refs.updated(lease, {
						repositoryId,
						ref,
						holder: push,
						documentId: first,
						old: A1,
						sha: A2,
						epoch: mine.epoch,
					}),
				).toBe(true);
				expect(await refs.owner({ repositoryId, ref })).toEqual({ ...mine, sha: A2 });
				// Recording let the branch go.
				expect(
					await refs.take(lease, {
						repositoryId,
						ref,
						holder: contractId("push"),
						now: NOW,
						until: SOON,
					}),
				).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("one holder at a time, until it lets go or its time runs out", async () => {
			let storage = await openedStorage(factory);
			try {
				let { repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let holder = await taken(storage, lease, repositoryId, ref);
				let other = contractId("push");
				expect(await refs.take(lease, { repositoryId, ref, holder: other, now: NOW, until: LATER }))
					.toBe(false);
				// The same holder may take it again, to wait longer.
				expect(await refs.take(lease, { repositoryId, ref, holder, now: NOW, until: LATER })).toBe(
					true,
				);
				expect(
					await refs.take(lease, { repositoryId, ref, holder: other, now: SOON, until: LATER }),
				)
					.toBe(false);
				await refs.release(lease, { repositoryId, ref, holder: other });
				expect(
					await refs.take(lease, { repositoryId, ref, holder: other, now: SOON, until: LATER }),
				)
					.toBe(false);
				await refs.release(lease, { repositoryId, ref, holder });
				expect(
					await refs.take(lease, { repositoryId, ref, holder: other, now: SOON, until: LATER }),
				)
					.toBe(true);
				// Past its holder's time, anyone may take it.
				let third = contractId("push");
				expect(
					await refs.take(lease, { repositoryId, ref, holder: third, now: LATER, until: LATER }),
				)
					.toBe(true);
				// Other branches are free.
				expect(
					await refs.take(lease, {
						repositoryId,
						ref: `${ref}-tools`,
						holder: other,
						now: NOW,
						until: SOON,
					}),
				).toBe(true);
			} finally {
				await storage.close();
			}
		});

		test("a delete ends the document's record and its own pull-request branches only", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let holder = await taken(storage, lease, repositoryId, ref);
				let mine =
					(await refs.created(lease, { repositoryId, ref, holder, documentId: first, sha: A1 }))!;
				await refs.addPullRequestBranch(lease, {
					repositoryId,
					ref,
					documentId: first,
					pullRequest: 3,
				});

				// Another document's delete of a branch it doesn't own records nothing.
				await refs.deleted(lease, {
					repositoryId,
					ref,
					holder: await taken(storage, lease, repositoryId, ref),
					documentId: second,
					old: A1,
					epoch: mine.epoch,
				});
				expect(await refs.owner({ repositoryId, ref })).toEqual(mine);

				await refs.deleted(lease, {
					repositoryId,
					ref,
					holder: await taken(storage, lease, repositoryId, ref),
					documentId: first,
					old: A1,
					epoch: mine.epoch,
				});
				expect(await refs.owner({ repositoryId, ref })).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 3 }))
					.toBeUndefined();
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: first })).toBe(
					false,
				);
			} finally {
				await storage.close();
			}
		});

		test("a lost answer grants nothing and leaves no claim it can't vouch for", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				let holder = await taken(storage, lease, repositoryId, ref);
				let mine =
					(await refs.created(lease, { repositoryId, ref, holder, documentId: first, sha: A1 }))!;
				await refs.addPullRequestBranch(lease, {
					repositoryId,
					ref,
					documentId: first,
					pullRequest: 4,
				});

				// An update whose answer was lost: the document no longer owns the branch, and the push
				// keeps it taken until its time runs out.
				let lost = await taken(storage, lease, repositoryId, ref);
				await refs.unknown(lease, {
					repositoryId,
					ref,
					documentId: first,
					command: "update",
					epoch: mine.epoch,
				});
				expect(await refs.owner({ repositoryId, ref })).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 4 }))
					.toEqual({ ref });
				expect(
					await refs.take(lease, {
						repositoryId,
						ref,
						holder: contractId("push"),
						now: NOW,
						until: SOON,
					}),
				).toBe(false);
				await refs.release(lease, { repositoryId, ref, holder: lost });

				// A creation whose answer was lost: nobody keeps a record or a pull-request branch of it.
				let again = await taken(storage, lease, repositoryId, ref);
				let theirs = (await refs.created(lease, {
					repositoryId,
					ref,
					holder: again,
					documentId: second,
					sha: A2,
				}))!;
				await refs.addPullRequestBranch(lease, {
					repositoryId,
					ref,
					documentId: second,
					pullRequest: 5,
				});
				await refs.unknown(lease, { repositoryId, ref, documentId: first, command: "create" });
				expect(await refs.owner({ repositoryId, ref })).toBeUndefined();
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: second })).toBe(
					false,
				);
				expect(theirs.documentId).toBe(second);

				// A delete whose answer was lost also ends the document's own pull-request branches.
				let third = await taken(storage, lease, repositoryId, `${ref}-2`);
				let next = (await refs.created(lease, {
					repositoryId,
					ref: `${ref}-2`,
					holder: third,
					documentId: first,
					sha: A1,
				}))!;
				await refs.addPullRequestBranch(lease, {
					repositoryId,
					ref: `${ref}-2`,
					documentId: first,
					pullRequest: 6,
				});
				await refs.unknown(lease, {
					repositoryId,
					ref: `${ref}-2`,
					documentId: first,
					command: "delete",
					epoch: next.epoch,
				});
				expect(await refs.owner({ repositoryId, ref: `${ref}-2` })).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 6 }))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("records a pull request only while the document owns its branch, in the epoch it read", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, second, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				expect(
					await refs.addPullRequestBranch(lease, {
						repositoryId,
						ref,
						documentId: first,
						pullRequest: 8,
					}),
				).toBe(false);
				let mine = (await refs.created(lease, {
					repositoryId,
					ref,
					holder: await taken(storage, lease, repositoryId, ref),
					documentId: first,
					sha: A1,
				}))!;
				// Read ownership, then another document creates the branch before the add.
				await refs.created(lease, {
					repositoryId,
					ref,
					holder: await taken(storage, lease, repositoryId, ref),
					documentId: second,
					sha: A1,
				});
				expect(
					await refs.addPullRequestBranch(lease, {
						repositoryId,
						ref,
						documentId: first,
						pullRequest: 8,
						epoch: mine.epoch,
					}),
				).toBe(false);
				expect(
					await refs.addPullRequestBranch(lease, {
						repositoryId,
						ref,
						documentId: first,
						pullRequest: 8,
					}),
				).toBe(false);
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 8 }))
					.toBeUndefined();

				let theirs = await refs.owner({ repositoryId, ref });
				expect(
					await refs.addPullRequestBranch(lease, {
						repositoryId,
						ref,
						documentId: second,
						pullRequest: 9,
						epoch: theirs!.epoch,
					}),
				).toBe(true);
				expect(await refs.pullRequestBranch({ documentId: second, repositoryId, pullRequest: 9 }))
					.toEqual({ ref });
				// Only that document's pull request: another document asking for it gets nothing.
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
				// It still owns the branch, so the branch is still one of its pull-request branches.
				expect(await refs.inPullRequestBranches({ repositoryId, ref, documentId: second })).toBe(
					true,
				);
			} finally {
				await storage.close();
			}
		});

		test("keeps staging refs from before their push until they are gone, oldest first", async () => {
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
				let left = (await refs.stagedBefore(LATER, 1000)).filter(row => row.ref.startsWith(prefix));
				expect(left).toEqual([staged(1, NOW), staged(2, SOON)]);
				expect((await refs.stagedBefore(SOON, 1000)).filter(row => row.ref.startsWith(prefix)))
					.toEqual([staged(1, NOW)]);
				await refs.unstaged(lease, { repositoryId, ref: `${prefix}/1` });
				expect((await refs.stagedBefore(LATER, 1000)).filter(row => row.ref.startsWith(prefix)))
					.toEqual([staged(2, SOON)]);
			} finally {
				await storage.close();
			}
		});

		test("a deleted document's records go with it", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				await refs.created(lease, {
					repositoryId,
					ref,
					holder: await taken(storage, lease, repositoryId, ref),
					documentId: first,
					sha: A1,
				});
				await refs.addPullRequestBranch(lease, {
					repositoryId,
					ref,
					documentId: first,
					pullRequest: 2,
				});
				expect(await storage.channels.delete({ id: first, lease })).toHaveLength(1);
				expect(await refs.owner({ repositoryId, ref })).toBeUndefined();
				expect(await refs.pullRequestBranch({ documentId: first, repositoryId, pullRequest: 2 }))
					.toBeUndefined();
			} finally {
				await storage.close();
			}
		});

		test("refuses a writer that lost the lease", async () => {
			let storage = await openedStorage(factory);
			try {
				let { first, repositoryId, ref, lease } = await twoDocuments(storage);
				let refs = storage.documentRefs;
				await storage.leases.release(lease);
				let holder = contractId("push");
				for (
					let write of [
						() => refs.take(lease, { repositoryId, ref, holder, now: NOW, until: SOON }),
						() => refs.release(lease, { repositoryId, ref, holder }),
						() => refs.created(lease, { repositoryId, ref, holder, documentId: first, sha: A1 }),
						() =>
							refs.updated(lease, {
								repositoryId,
								ref,
								holder,
								documentId: first,
								old: A1,
								sha: A2,
								epoch: 1,
							}),
						() =>
							refs.deleted(lease, {
								repositoryId,
								ref,
								holder,
								documentId: first,
								old: A1,
								epoch: 1,
							}),
						() => refs.unknown(lease, { repositoryId, ref, documentId: first, command: "create" }),
						() =>
							refs.addPullRequestBranch(lease, {
								repositoryId,
								ref,
								documentId: first,
								pullRequest: 1,
							}),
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
