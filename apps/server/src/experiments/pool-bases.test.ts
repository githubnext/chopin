import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
	attestedBase,
	BASE_REFRESH_MS,
	BASE_RETRY_MS,
	BaseBuilds,
	BaseRefused,
	BUILDER_LEASE_MS,
	builderLeaseFor,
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
});

describe("the base builds Chopin wants", () => {
	/** Base builds over a store that holds `bases`, as the clock reads `now`. */
	function builds(bases: SnapshotBase[] = []) {
		let clock = { now: NOW };
		let wanted = new BaseBuilds(
			async key => {
				let base = bases.findLast(value =>
					value.repositoryId === key.repositoryId && value.os === key.os
					&& value.image === key.image
				);
				return base && { base, due: clock.now - base.recordedAt.getTime() >= BASE_REFRESH_MS };
			},
			() => clock.now,
		);
		return { wanted, clock };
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
});
