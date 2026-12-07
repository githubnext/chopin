import { describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync } from "node:crypto";

import {
	attestedBase,
	BASE_PUSH_EVERY_MS,
	BASE_REFRESH_MS,
	BASE_RETRY_MS,
	BaseBuilds,
	BaseRefused,
	BUILDER_LEASE_MS,
	builderLeaseFor,
	publishedBase,
	signBuilderLease,
} from "./pool-bases";
import { SignedObjectRefused, signer, trustedKeys, verifySigned } from "./pool-signed";

import type { SnapshotBase } from "../storage/model";
import type { BaseKey } from "./pool-bases";

let freshKey = () =>
	signer(
		generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
	);

const KEY: BaseKey = { repositoryId: "R_kgDOabc", os: "linux", image: "2026.1205.1345" };
const REPOSITORY = { owner: "octo-org", name: "score" };
const DIGEST = "0f".repeat(32);
const COMMIT = "a".repeat(40);
const NOW = Date.parse("2026-12-05T12:00:00Z");

describe("a builder lease", () => {
	test("names its machine's helper key, fresh lease and base ids, and what it builds, for an hour", () => {
		let helper = freshKey();
		let lease = builderLeaseFor(
			"machine-1",
			helper.publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		expect(lease).toEqual(expect.objectContaining({
			machineId: "machine-1",
			repositoryId: "R_kgDOabc",
			repositoryOwner: "octo-org",
			repositoryName: "score",
			os: "linux",
			image: "2026.1205.1345",
			keyId: helper.keyId,
			leasedAt: new Date(NOW),
			expiresAt: new Date(NOW + BUILDER_LEASE_MS),
		}));
		expect(lease.id).toMatch(/^[0-9a-f-]{36}$/);
		expect(lease.baseId).toMatch(/^[0-9a-f-]{36}$/);
		let again = builderLeaseFor(
			"machine-2",
			helper.publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		expect(again.id).not.toBe(lease.id);
		expect(again.baseId).not.toBe(lease.baseId);
	});

	test("is signed by Chopin for its helper as a builder lease, and for nothing else", () => {
		let chopin = freshKey();
		let helper = freshKey();
		let lease = builderLeaseFor(
			"machine-1",
			helper.publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		let envelope = signBuilderLease(chopin, lease);
		let trusted = trustedKeys([chopin.publicKey]);
		expect(verifySigned(envelope, trusted, "builder-lease", NOW)).toEqual({
			purpose: "builder-lease",
			expiresAt: NOW + BUILDER_LEASE_MS,
			fields: {
				helperKeyId: helper.keyId,
				leaseId: lease.id,
				baseId: lease.baseId,
				repository: "R_kgDOabc",
				os: "linux",
				environment: "2026.1205.1345",
			},
		});
		expect(() => verifySigned(envelope, trusted, "record", NOW)).toThrow(SignedObjectRefused);
		expect(() => verifySigned(envelope, trusted, "builder-lease", NOW + BUILDER_LEASE_MS)).toThrow(
			"expired",
		);
	});
});

describe("a builder's base attestation", () => {
	let helper = freshKey();
	let lease = builderLeaseFor(
		"machine-1",
		helper.publicKey,
		{ key: KEY, repository: REPOSITORY },
		COMMIT,
		NOW,
	);
	let fields = {
		repository: KEY.repositoryId,
		os: KEY.os,
		environment: KEY.image,
		baseId: lease.baseId,
		digest: DIGEST,
		position: 2,
	};
	let attest = (
		values: Record<string, string | number>,
		by = helper,
		purpose: "base" | "checkpoint" = "base",
	) => by.sign(purpose, NOW + 400 * 24 * 60 * 60_000, values);
	/** Why `attestedBase` refuses, or the digest and kind it accepts. */
	let read = (attestation: unknown, at = NOW) => {
		try {
			return attestedBase(attestation, helper.publicKey, lease, at);
		} catch (error) {
			if (error instanceof SignedObjectRefused) return error.reason;
			if (error instanceof BaseRefused) return "base-refused";
			throw error;
		}
	};

	test("gives the digest its builder's own helper key signed for exactly what its lease builds, and its kind by which checkpoint it is", () => {
		expect(read(attest(fields))).toEqual({ digest: DIGEST, kind: "blueprint" });
		expect(read(attest({ ...fields, position: 1 }))).toEqual({
			digest: DIGEST,
			kind: "clone-only",
		});
	});

	test("is refused when another key signed it, for another purpose, or once it has expired", () => {
		expect(read(attest(fields, freshKey()))).toBe("unknown-key");
		expect(read(attest(fields, helper, "checkpoint"))).toBe("wrong-purpose");
		expect(read(attest(fields), NOW + 400 * 24 * 60 * 60_000)).toBe("expired");
		expect(
			read({ ...attest(fields), payload: attest({ ...fields, digest: "1".repeat(64) }).payload }),
		)
			.toBe("bad-signature");
	});

	test("is refused when it names anything but what its lease builds, or anything more or less", () => {
		for (
			let wrong of [
				{ repository: "R_kgDOother" },
				{ os: "windows" },
				{ environment: "2026.1206.0900" },
				{ baseId: crypto.randomUUID() },
				{ digest: DIGEST.toUpperCase() },
				{ digest: DIGEST.slice(2) },
				// Exactly 64 hex characters: no more before or after them.
				{ digest: `${DIGEST}0` },
				{ digest: `0${DIGEST}` },
				{ digest: 7 },
				{ position: 3 },
				{ position: 0 },
				{ position: "2" },
				{ leaseId: lease.id },
			] as Array<Record<string, string | number>>
		) {
			expect(read(attest({ ...fields, ...wrong })), JSON.stringify(wrong)).toBe("base-refused");
		}
		let { digest: _, ...noDigest } = fields;
		expect(read(attest(noDigest))).toBe("base-refused");
	});

	test("says why it refused, in words an operator reads in the server's log", () => {
		let why = (values: Record<string, string | number>) => {
			try {
				attestedBase(attest(values), helper.publicKey, lease, NOW);
				return "accepted";
			} catch (error) {
				return error instanceof BaseRefused ? error.message : "other";
			}
		};
		let { position: _, ...unpositioned } = fields;
		expect(why(unpositioned)).toBe("The base attestation doesn't name exactly what a base's does");
		expect(why({ ...fields, os: "windows" })).toBe(
			"The base attestation isn't for what its builder lease builds",
		);
		expect(why({ ...fields, digest: 7 })).toBe(
			"The base attestation's digest isn't a SHA-256 in lowercase hex",
		);
		expect(why({ ...fields, position: 3 })).toBe(
			"The base attestation's position isn't its lease's first or second",
		);
	});

	test("gives the guest base its builder's disk came from, on either checkpoint, and refuses a Windows base without one", () => {
		let guestBase = "ab".repeat(32);
		expect(read(attest({ ...fields, guestBase }))).toEqual({
			digest: DIGEST,
			kind: "blueprint",
			guestBase,
		});
		expect(read(attest({ ...fields, position: 1, guestBase }))).toEqual({
			digest: DIGEST,
			kind: "clone-only",
			guestBase,
		});
		// A Linux base made in place names none.
		expect(read(attest(fields))).not.toHaveProperty("guestBase");
		for (let wrong of [guestBase.toUpperCase(), guestBase.slice(2), `${guestBase}0`, "", 7]) {
			expect(read(attest({ ...fields, guestBase: wrong })), JSON.stringify(wrong)).toBe(
				"base-refused",
			);
		}
		// A Windows base's disk always comes from a guest base, so its attestation must name it.
		let windowsLease = builderLeaseFor(
			"machine-2",
			helper.publicKey,
			{ key: { ...KEY, os: "windows" }, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		let windows = { ...fields, os: "windows", baseId: windowsLease.baseId };
		let readWindows = (values: Record<string, string | number>) => {
			try {
				return attestedBase(attest(values), helper.publicKey, windowsLease, NOW);
			} catch (error) {
				if (error instanceof BaseRefused) return error.message;
				throw error;
			}
		};
		expect(readWindows({ ...windows, guestBase })).toEqual({
			digest: DIGEST,
			kind: "blueprint",
			guestBase,
		});
		expect(readWindows(windows)).toBe(
			"The base attestation of a Windows base doesn't name the guest base its disk came from",
		);
		expect(readWindows({ ...windows, guestBase: guestBase.toUpperCase() })).toBe(
			"The base attestation's guest base isn't a pool image digest in lowercase hex",
		);
	});
});

describe("the base builds Chopin wants", () => {
	/**
	 * Base builds over a store that holds `bases`, as the clock reads `now`, and says what is left of
	 * the hour after a build of a key left no base (`storage.retryLeft`).
	 */
	function builds(bases: SnapshotBase[] = []) {
		let clock = { now: NOW };
		let storage: { retryLeft?: number } = {};
		let wanted = new BaseBuilds(
			async key => {
				let base = bases.findLast(value =>
					value.repositoryId === key.repositoryId && value.os === key.os
					&& value.image === key.image
				);
				return base && { base, due: clock.now - base.recordedAt.getTime() >= BASE_REFRESH_MS };
			},
			() => clock.now,
			async () => storage.retryLeft === undefined ? undefined : { leftMs: storage.retryLeft },
		);
		return { wanted, clock, storage };
	}
	let recorded = (recordedAt: number): SnapshotBase => ({
		id: crypto.randomUUID(),
		builderLease: crypto.randomUUID(),
		...KEY,
		kind: "blueprint",
		digest: DIGEST,
		contentId: `base-${"c".repeat(32)}`,
		rawSha256: "1".repeat(64),
		compactSha256: "2".repeat(64),
		machineId: "machine-0",
		keyId: "0123456789abcdef",
		recordedAt: new Date(recordedAt),
	});

	test("waits out the rest of the hour after a build another process saw leave no base, by storage's clock", async () => {
		let { wanted, clock, storage } = builds();
		// Storage says a build of it left no base 20 minutes ago.
		storage.retryLeft = 40 * 60_000;
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: false });
		expect(wanted.waiting()).toEqual([]);
		// Kept here for the rest of the hour, whatever storage answers meanwhile.
		storage.retryLeft = undefined;
		clock.now += 40 * 60_000 - 1;
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: false });
		clock.now += 1;
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
	});

	test("a push still builds again within the hour after a build another process saw leave no base", async () => {
		let { wanted, storage } = builds();
		storage.retryLeft = 40 * 60_000;
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: false });
		wanted.rebuild(KEY, REPOSITORY, BASE_PUSH_EVERY_MS, 1);
		expect(wanted.waiting().map(value => value.wanted)).toEqual([1]);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
	});

	test("asks for one build of a repository, OS and image with none, and tells each document that waited once it is built", async () => {
		let { wanted } = builds();
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
		expect(await wanted.request(KEY, { owner: "octo-org", name: "renamed" }, "doc-2")).toEqual({
			building: true,
		});
		expect(await wanted.request({ ...KEY, os: "windows" }, REPOSITORY, "doc-3")).toEqual({
			building: true,
		});
		let waiting = wanted.waiting();
		expect(waiting.map(wait => [wait.key.os, wait.repository.name, [...wait.documents]])).toEqual([
			["linux", "renamed", ["doc-1", "doc-2"]],
			["windows", "score", ["doc-3"]],
		]);
		wanted.take(waiting[0]!, "lease-1");
		expect(wanted.building("lease-1")).toEqual(KEY);
		// Built while it builds, another document asking waits on the same build.
		expect(await wanted.request(KEY, REPOSITORY, "doc-4")).toEqual({ building: true });
		expect(wanted.waiting()).toHaveLength(1);
		expect(wanted.ended("lease-1", "recorded")).toEqual(["doc-1", "doc-2", "doc-4"]);
		expect(wanted.building("lease-1")).toBeUndefined();
		expect(wanted.ended("lease-1", "none")).toEqual([]);
	});

	test("serves the current base, and builds it again in the background once it is a day old", async () => {
		let fresh = recorded(NOW - BASE_REFRESH_MS + 1);
		let { wanted } = builds([fresh]);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({
			base: fresh,
			building: false,
		});
		expect(wanted.waiting()).toEqual([]);
		let old = recorded(NOW - BASE_REFRESH_MS);
		let stale = builds([old]);
		expect(await stale.wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({
			base: old,
			building: true,
		});
		// A document with a base to start from waits on nothing, so it is told nothing.
		expect([...stale.wanted.waiting()[0]!.documents]).toEqual([]);
	});

	test("asks again for a build whose builder was lost, and waits an hour after one that left no base", async () => {
		let { wanted, clock } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		wanted.take(wanted.waiting()[0]!, "lease-1");
		expect(wanted.ended("lease-1", "lost")).toEqual([]);
		expect(wanted.waiting().map(wait => [...wait.documents])).toEqual([["doc-1"]]);
		wanted.take(wanted.waiting()[0]!, "lease-2");
		expect(wanted.ended("lease-2", "none")).toEqual(["doc-1"]);
		clock.now += BASE_RETRY_MS - 1;
		expect(await wanted.request(KEY, REPOSITORY, "doc-2")).toEqual({ building: false });
		expect(wanted.waiting()).toEqual([]);
		clock.now += 1;
		expect(await wanted.request(KEY, REPOSITORY, "doc-2")).toEqual({ building: true });
	});

	test("builds a fresh base again after a push, while the current one serves, and once more after a build that began before it", async () => {
		let fresh = recorded(NOW - 1);
		let { wanted, clock } = builds([fresh]);
		// A day hasn't passed, so a Planner's ask builds nothing.
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({
			base: fresh,
			building: false,
		});
		wanted.rebuild(KEY, REPOSITORY);
		expect(wanted.waiting().map(wait => wait.key)).toEqual([KEY]);
		// More pushes before a builder takes it build the same, latest commit once.
		wanted.rebuild(KEY, { owner: "octo-org", name: "renamed" });
		expect(wanted.waiting().map(wait => wait.repository.name)).toEqual(["renamed"]);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ base: fresh, building: true });
		let wait = wanted.waiting()[0]!;
		wanted.take(wait, "lease-1");
		// A push while it builds may come after the commit it builds: one more build follows it, no
		// sooner than 15 minutes after this one started.
		wanted.rebuild(KEY, REPOSITORY);
		wanted.rebuild(KEY, REPOSITORY);
		expect(wanted.waiting()).toEqual([]);
		wanted.ended("lease-1", "recorded");
		expect(wanted.waiting()).toEqual([]);
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting().map(wait => [wait.key, [...wait.documents]])).toEqual([[KEY, []]]);
		let next = wanted.waiting()[0]!;
		wanted.take(next, "lease-2");
		wanted.ended("lease-2", "recorded");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting()).toEqual([]);
	});

	test("starts a push's build 15 minutes after the last build started, here or, as storage says, on another process", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY);
		// No builder is free for 40 minutes.
		clock.now += 40 * 60_000;
		let late = wanted.waiting()[0]!;
		wanted.take(late, "lease-1");
		wanted.rebuild(KEY, REPOSITORY);
		clock.now += 60_000;
		wanted.ended("lease-1", "recorded");
		expect(wanted.waiting()).toEqual([]);
		clock.now += BASE_PUSH_EVERY_MS - 60_000 - 1;
		expect(wanted.waiting()).toEqual([]);
		clock.now += 1;
		expect(wanted.waiting()).toHaveLength(1);

		// Another process started this key's last build 5 minutes ago, by storage's clock, whatever
		// this process's clock says.
		let other = builds();
		other.wanted.rebuild(KEY, REPOSITORY, 5 * 60_000);
		expect(other.wanted.waiting()).toEqual([]);
		other.clock.now += 10 * 60_000;
		expect(other.wanted.waiting()).toHaveLength(1);
	});

	test("keeps a build waiting when a push came while a failed read of its repository was under way", async () => {
		let { wanted } = builds();
		wanted.rebuild(KEY, REPOSITORY);
		let wait = wanted.waiting()[0]!;
		let pushes = wait.pushes;
		wanted.rebuild(KEY, REPOSITORY);
		wanted.unbuildable(wait, pushes);
		expect(wanted.waiting()).toEqual([wait]);
		// Without a push meanwhile, it waits no more.
		wanted.unbuildable(wait, wait.pushes);
		expect(wanted.waiting()).toEqual([]);
	});

	test("asks again for a revision no wait carries after a failed read, after the hour's wait", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 7);
		let wait = wanted.waiting()[0]!;
		expect(wanted.carries(KEY, 7)).toBe(true);
		wanted.unbuildable(wait, wait.pushes);
		expect(wanted.carries(KEY, 7)).toBe(false);
		// Asked again for the same revision: not before the hour passes.
		wanted.rebuild(KEY, REPOSITORY, undefined, 7, true);
		expect(wanted.waiting()).toEqual([]);
		clock.now += BASE_RETRY_MS;
		wanted.rebuild(KEY, REPOSITORY, undefined, 7, true);
		expect(wanted.waiting().map(value => value.wanted)).toEqual([7]);
		// Taken, its build carries the revision.
		let next = wanted.waiting()[0]!;
		wanted.take(next, "lease-1");
		expect(wanted.carries(KEY, 7)).toBe(true);
	});

	test("carries the revision it read from the wait to its build's end, and waits again as of the latest when its machine is lost", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 3);
		let wait = wanted.waiting()[0]!;
		// A later revision during the head read: the build is for the one it read.
		let read = wait.wanted;
		wanted.rebuild(KEY, REPOSITORY, undefined, 4);
		wanted.take(wait, "lease-1", { pushes: 1, wanted: read });
		expect(wanted.carried("lease-1")).toBe(3);
		wanted.ended("lease-1", "lost");
		// It reads the head afresh: as of the latest revision, 15 minutes after the lost one started.
		expect(wanted.carries(KEY, 4)).toBe(true);
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting().map(value => value.wanted)).toEqual([4]);
	});

	test("builds once more after a build no push asked for when the first push came during its head read", async () => {
		let { wanted, clock } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		let wait = wanted.waiting()[0]!;
		let read = { pushes: wait.pushes ?? 0, wanted: wait.wanted };
		expect(read.wanted).toBeUndefined();
		wanted.rebuild(KEY, REPOSITORY, undefined, 5);
		wanted.take(wait, "lease-1", read);
		// The build read the head before the push: it isn't for revision 5.
		expect(wanted.carried("lease-1")).toBeUndefined();
		wanted.ended("lease-1", "recorded");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting().map(value => value.wanted)).toEqual([5]);
	});

	test("waits again as of the latest revision when the machine of a build at an earlier one is lost", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 8);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.rebuild(KEY, REPOSITORY, undefined, 9);
		wanted.ended("lease-1", "lost");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting().map(value => value.wanted)).toEqual([9]);
	});

	test("waits 15 minutes from a push's lost build's start before its build is taken again, as a push's", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 8);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		clock.now += 60_000;
		wanted.ended("lease-1", "lost");
		expect(wanted.waiting()).toEqual([]);
		clock.now += BASE_PUSH_EVERY_MS - 60_000;
		let [again] = wanted.waiting();
		// Still a push's build, which storage holds to the same spacing.
		expect(again?.wanted).toBe(8);
		expect(again?.notBefore).toBeDefined();
	});

	test("waits again at once when the machine of a Planner's build is lost", async () => {
		let { wanted } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "lost");
		expect(wanted.waiting().map(value => [...value.documents])).toEqual([["doc-1"]]);
		expect(wanted.waiting()[0]?.notBefore).toBeUndefined();
	});

	test("reads the current base again when a build of it ends during the read, so a Planner's ask doesn't build it twice", async () => {
		let bases: SnapshotBase[] = [];
		let late: PromiseWithResolvers<void> | undefined;
		let wanted = new BaseBuilds(
			async () => {
				// What storage held when the read began.
				let found = bases.at(-1);
				await late?.promise;
				return found && { base: found, due: false };
			},
			() => NOW,
			async () => undefined,
		);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
		wanted.take(wanted.waiting()[0]!, "lease-1");
		late = Promise.withResolvers<void>();
		let asked = wanted.request(KEY, REPOSITORY, "doc-2");
		// The build records its base and ends while that read is under way.
		let base = recorded(NOW);
		bases.push(base);
		wanted.ended("lease-1", "recorded");
		let read = late;
		late = undefined;
		read.resolve();
		expect(await asked).toEqual({ base, building: false });
		expect(wanted.waiting()).toEqual([]);
	});

	test("waits again with no revision when the machine of a Planner's build is lost after a build here ended at the latest", async () => {
		let { wanted } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 6);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "recorded");
		// Storage is still told the base is built at 6 when a Planner asks for another build.
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
		wanted.take(wanted.waiting()[0]!, "lease-2");
		wanted.ended("lease-2", "lost");
		expect(wanted.waiting().map(value => value.wanted)).toEqual([undefined]);
	});

	test("restores a builder read back after a restart at the revision its build is for", () => {
		let { wanted } = builds();
		wanted.restore({
			id: "lease-1",
			machineId: "machine-0",
			baseId: crypto.randomUUID(),
			repositoryId: KEY.repositoryId,
			repositoryOwner: REPOSITORY.owner,
			repositoryName: REPOSITORY.name,
			commit: "a".repeat(40),
			os: KEY.os,
			image: KEY.image,
			keyId: "0123456789abcdef",
			leasedAt: new Date(NOW),
			expiresAt: new Date(NOW + 60 * 60_000),
			wantedRevision: 4,
		});
		expect(wanted.carried("lease-1")).toBe(4);
		expect(wanted.carries(KEY, 4)).toBe(true);
		// Lost, it waits again as a push's build, which storage spaces.
		wanted.ended("lease-1", "lost");
		expect(wanted.waiting()[0]?.notBefore).toBeDefined();
	});

	test("keeps an ended build's revision until storage stops wanting it, and after, so a read from before isn't asked for again", async () => {
		let { wanted } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 7);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "recorded");
		expect(wanted.carries(KEY, 7)).toBe(true);
		wanted.fulfilled(KEY, 7, true);
		expect(wanted.carries(KEY, 7)).toBe(true);
		// A later revision is asked for.
		expect(wanted.carries(KEY, 8)).toBe(false);
	});

	test("ignores a revision older than one it was asked for or told is built, and keeps asking for the same one", async () => {
		let { wanted } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 9);
		// A read from before revision 9 comes back late.
		expect(wanted.carries(KEY, 8)).toBe(true);
		wanted.rebuild(KEY, REPOSITORY, undefined, 8);
		expect(wanted.waiting().map(value => value.wanted)).toEqual([9]);
		expect(wanted.carries(KEY, 9)).toBe(true);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "recorded");
		wanted.fulfilled(KEY, 9, true);
		expect(wanted.carries(KEY, 8)).toBe(true);
		wanted.rebuild(KEY, REPOSITORY, undefined, 8);
		expect(wanted.waiting()).toEqual([]);
		// A later revision is asked for.
		expect(wanted.carries(KEY, 10)).toBe(false);
	});

	test("asks again for an ended build's revision when storage couldn't be told it is built", async () => {
		let { wanted } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 7);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "recorded");
		wanted.fulfilled(KEY, 7, false);
		expect(wanted.carries(KEY, 7)).toBe(false);
	});

	test("spaces a push's build from the later of this process's last start and storage's", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY, undefined, 1);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "recorded");
		clock.now += 60_000;
		// Storage says the last build started an hour ago: this process's, a minute ago, is later.
		wanted.rebuild(KEY, REPOSITORY, 60 * 60_000, 2);
		clock.now += BASE_PUSH_EVERY_MS - 60_000 - 1;
		expect(wanted.waiting()).toEqual([]);
		clock.now += 1;
		expect(wanted.waiting().map(value => value.wanted)).toEqual([2]);
	});

	test("keeps the latest revision through a push that names none, for a wait and for the build that follows one", async () => {
		let { wanted, clock } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		// A Planner's wait a push reaches carries the push's revision.
		wanted.rebuild(KEY, REPOSITORY, undefined, 5);
		wanted.rebuild(KEY, REPOSITORY);
		expect(wanted.waiting().map(value => value.wanted)).toEqual([5]);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.rebuild(KEY, REPOSITORY, undefined, 6);
		wanted.rebuild(KEY, REPOSITORY);
		wanted.ended("lease-1", "recorded");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting().map(value => value.wanted)).toEqual([6]);
	});

	test("lets a push of one base wait while another base of the repository builds, and names the build that follows by the push's repository name", async () => {
		let { wanted, clock } = builds();
		let windows = { ...KEY, os: "windows" as const };
		wanted.rebuild(KEY, REPOSITORY, undefined, 1);
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.rebuild(windows, REPOSITORY, undefined, 2);
		expect(wanted.waiting().map(value => value.key)).toEqual([windows]);
		// Renamed while the Linux base builds: the build that follows clones it by its new name.
		wanted.rebuild(KEY, { owner: "octo-org", name: "renamed" }, undefined, 3);
		wanted.ended("lease-1", "recorded");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(
			wanted.waiting().filter(value => value.key.os === "linux").map(value => value.repository),
		).toEqual([{ owner: "octo-org", name: "renamed" }]);
	});

	test("follows a build with one more when a push came while its builder read the head it builds", async () => {
		let { wanted, clock } = builds();
		wanted.rebuild(KEY, REPOSITORY);
		let wait = wanted.waiting()[0]!;
		// The builder reads the default branch's head, then a push arrives before it takes the build.
		let pushes = wait.pushes ?? 0;
		wanted.rebuild(KEY, REPOSITORY);
		wanted.take(wait, "lease-1", { pushes, wanted: wait.wanted });
		wanted.ended("lease-1", "recorded");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting()).toHaveLength(1);
	});

	test("tries a build that left no base again after a push, and follows one that fails after a push with another", async () => {
		let { wanted, clock } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		wanted.take(wanted.waiting()[0]!, "lease-1");
		wanted.ended("lease-1", "none");
		clock.now += 1;
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: false });
		// The push may be the fix: no hour's wait, only the 15 minutes since the last build started.
		wanted.rebuild(KEY, REPOSITORY);
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting()).toHaveLength(1);
		let wait = wanted.waiting()[0]!;
		wanted.take(wait, "lease-2");
		wanted.rebuild(KEY, REPOSITORY);
		wanted.ended("lease-2", "none");
		clock.now += BASE_PUSH_EVERY_MS;
		expect(wanted.waiting()).toHaveLength(1);
	});

	test("counts a builder read back after a restart as building its lease's base", async () => {
		let { wanted } = builds();
		let helper = freshKey();
		let lease = builderLeaseFor(
			"machine-1",
			helper.publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		wanted.restore(lease);
		expect(wanted.building(lease.id)).toEqual(KEY);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: true });
		expect(wanted.waiting()).toEqual([]);
		expect(wanted.ended(lease.id, "recorded")).toEqual(["doc-1"]);
	});

	test("keeps each repository, OS and image's build apart, and tells only a document that asked", async () => {
		let { wanted } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		wanted.take(wanted.waiting()[0]!, "lease-1");
		// Another image's build, asked for while the first builds, waits on its own.
		let other = { ...KEY, image: "2026.1206.0900" };
		expect(await wanted.request(other, REPOSITORY, "doc-2")).toEqual({ building: true });
		expect(wanted.waiting().map(wait => [wait.key.image, [...wait.documents]])).toEqual([
			["2026.1206.0900", ["doc-2"]],
		]);
		// Asked for with no document, it tells nobody when it ends.
		expect(await wanted.request(KEY, REPOSITORY)).toEqual({ building: true });
		expect(wanted.ended("lease-1", "recorded")).toEqual(["doc-1"]);
	});

	test("lists the waiting builds oldest first", async () => {
		let { wanted, clock } = builds();
		let later = { ...KEY, os: "windows" as const };
		await wanted.request(later, REPOSITORY, "doc-2");
		clock.now -= 60_000;
		await wanted.request(KEY, REPOSITORY, "doc-1");
		expect(wanted.waiting().map(wait => wait.key.os)).toEqual(["linux", "windows"]);
	});

	test("lets go of a build its repository's App can't read only while that same wait is the one asked for", async () => {
		let { wanted } = builds();
		await wanted.request(KEY, REPOSITORY, "doc-1");
		let first = wanted.waiting()[0]!;
		wanted.take(first, "lease-1");
		wanted.ended("lease-1", "lost");
		// The wait read before the builder was lost is no longer the one that waits: nothing changes.
		wanted.unbuildable(first);
		expect(wanted.waiting()).toHaveLength(1);
		wanted.unbuildable(wanted.waiting()[0]!);
		expect(wanted.waiting()).toEqual([]);
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toEqual({ building: false });
	});

	test("forgets a build that left no base once another build of the same base is recorded", async () => {
		let bases: SnapshotBase[] = [];
		let { wanted } = builds(bases);
		await wanted.request(KEY, REPOSITORY, "doc-1");
		wanted.take(wanted.waiting()[0]!, "lease-1");
		// A builder of the same base, read back after a restart, builds too.
		let lease = builderLeaseFor(
			"machine-2",
			freshKey().publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		wanted.restore(lease);
		wanted.ended("lease-1", "none");
		wanted.ended(lease.id, "recorded");
		// Its base already a day old, the next ask builds again at once: the failure was forgotten.
		bases.push(recorded(NOW - BASE_REFRESH_MS));
		expect(await wanted.request(KEY, REPOSITORY, "doc-1")).toMatchObject({ building: true });
	});

	test("reads a builder back once, with its repository's name as its lease recorded it", async () => {
		let { wanted } = builds();
		let lease = builderLeaseFor(
			"machine-1",
			freshKey().publicKey,
			{ key: KEY, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
		wanted.restore(lease);
		await wanted.request(KEY, REPOSITORY, "doc-1");
		// Read back again, it keeps the document that waited on it.
		wanted.restore(lease);
		expect(wanted.ended(lease.id, "recorded")).toEqual(["doc-1"]);
	});

	test("rebuilds a base a day after it was recorded, and waits an hour after a build that left none", () => {
		expect(BASE_REFRESH_MS).toBe(24 * 60 * 60_000);
		expect(BASE_RETRY_MS).toBe(60 * 60_000);
	});
});

describe("a published base's descriptor", () => {
	let raw = "1".repeat(64);
	let compact = "2".repeat(64);
	let id = `base-${createHash("sha256").update(`raw\0${raw}`).digest("hex").slice(0, 32)}`;
	let lease = (os: "linux" | "windows") =>
		builderLeaseFor(
			"machine-1",
			freshKey().publicKey,
			{ key: { ...KEY, os }, repository: REPOSITORY },
			COMMIT,
			NOW,
		);
	let descriptor = (os: string, baseId = id) =>
		JSON.stringify({
			version: 1,
			baseId,
			os,
			imageFormat: "raw",
			rawSha256: raw,
			compactKey: `data/sha256/22/${compact}`,
			compactSha256: compact,
			compactBytes: 10,
			repoUrl: "https://github.com/octo-org/score.git",
			head: COMMIT,
		});
	let reported = { contentId: id, rawSha256: raw, compactSha256: compact };

	test("names the OS as the snapshot engine does: linux, and win32 for Windows", () => {
		expect(publishedBase(descriptor("linux"), reported, lease("linux"))).toEqual({
			key: `data/sha256/22/${compact}`,
			bytes: 10,
		});
		expect(publishedBase(descriptor("win32"), reported, lease("windows"))).toEqual({
			key: `data/sha256/22/${compact}`,
			bytes: 10,
		});
		expect(typeof publishedBase(descriptor("windows"), reported, lease("windows"))).toBe("string");
		expect(typeof publishedBase(descriptor("win32"), reported, lease("linux"))).toBe("string");
	});

	test("takes only a content id that is exactly the one the engine derives from its image, though its descriptor names it", () => {
		for (let contentId of [`${id}0`, `x${id}`]) {
			expect(
				publishedBase(descriptor("linux", contentId), { ...reported, contentId }, lease("linux")),
			).toBe("its descriptor's id isn't the one reported, from its image");
		}
	});
});
