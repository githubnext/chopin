import { expect, test } from "bun:test";
import {
	attestPoolImageChallenge,
	PoolImageAdmission,
	PoolImageTimingRefused,
} from "./pool-image-challenges";
import { azureSubscription, imdsFixture } from "./pool-imds.test-fixtures";

test("one slot refuses new issuance after its cold burst and admits at the refill rate", () => {
	let admission = new PoolImageAdmission();
	let now = new Date("2026-01-01T00:00:00Z");
	for (let issued = 0; issued < 2_000; issued++) admission.issue(now);
	expect(() => admission.issue(now)).toThrow("Pool image pairing is busy");
	expect(() => admission.issue(new Date(now.getTime() + 49))).toThrow("Pool image pairing is busy");
	admission.issue(new Date(now.getTime() + 50));
	expect(() => admission.issue(new Date(now.getTime() + 50))).toThrow("Pool image pairing is busy");
});

test("the public pairing budget cannot exhaust the key enrollment budget", () => {
	let admission = new PoolImageAdmission();
	let now = new Date("2026-01-01T00:00:00Z");
	for (let issued = 0; issued < 1_000; issued++) admission.pair(now);
	expect(() => admission.pair(now)).toThrow("Pool image pairing is busy");
	admission.issue(now);
});

test("one slot caps concurrent Azure verification and releases a slot on error", async () => {
	let admission = new PoolImageAdmission();
	let pending = Promise.withResolvers<void>();
	let active = Array.from({ length: 16 }, () => admission.verify(() => pending.promise));
	let ran = false;
	await expect(admission.verify(async () => {
		ran = true;
	})).rejects.toMatchObject({ status: 503, retryAfter: 1 });
	expect(ran).toBe(false);
	pending.reject(new Error("verification failed"));
	await Promise.allSettled(active);
	expect(await admission.verify(async () => "new work")).toBe("new work");
});

test("distinguishes timing refusals from a mismatching Azure nonce or subscription", async () => {
	let fixture = imdsFixture();
	try {
		let issuedAt = new Date(Math.floor(Date.now() / 1_000) * 1_000 - 60_000);
		let issued = {
			nonce: "0123456789",
			purpose: "pair" as const,
			payload: "payload",
			issuedAt,
			expiresAt: new Date(issuedAt.getTime() + 5 * 60_000),
		};
		let attest = (
			document: ReturnType<typeof fixture.document>,
			at = new Date(),
			challenge = issued,
		) =>
			attestPoolImageChallenge(
				challenge,
				document,
				azureSubscription,
				() => at,
				new PoolImageAdmission(),
				fixture.verify,
			).then(() => "taken", (error: { check?: string }) =>
				error instanceof PoolImageTimingRefused ? "timing" : error.check);
		let now = new Date();
		let late = {
			...issued,
			issuedAt: new Date(Math.floor(now.getTime() / 1_000) * 1_000 - 270_000),
			expiresAt: new Date(Math.floor(now.getTime() / 1_000) * 1_000 + 30_000),
		};
		expect(await attest(fixture.document("0123456789", now))).toBe("taken");
		expect(await attest(fixture.document("0123456789", now), now, late)).toBe("taken");
		let second = new Date(Math.floor(now.getTime() / 1_000) * 1_000);
		expect(await attest(fixture.document("0123456789", second), second)).toBe("taken");
		for (
			let [label, expected, outcome] of [
				[
					"another nonce",
					"IMDS nonce, subscription or challenge expiry",
					attest(fixture.document("9876543210", now)),
				],
				[
					"made before its challenge beyond tolerance",
					"timing",
					attest(fixture.document("0123456789", new Date(issuedAt.getTime() - 121_000))),
				],
				[
					"made after now beyond tolerance",
					"timing",
					attest(fixture.document("0123456789", new Date(now.getTime() + 121_000)), now),
				],
				[
					"its challenge expired while Azure answered",
					"IMDS nonce, subscription or challenge expiry",
					// Issued long enough ago that it ends before the document does.
					attest(fixture.document("0123456789", now), new Date(late.expiresAt.getTime()), late),
				],
				[
					"the document expired beyond tolerance",
					"timing",
					attest(fixture.document("0123456789", now), new Date(now.getTime() + 180_001)),
				],
				[
					"another subscription",
					"IMDS nonce, subscription or challenge expiry",
					attest(
						fixture.document("0123456789", now, {
							subscriptionId: "99999999-2222-3333-4444-555555555555",
						}),
					),
				],
			] as const
		) {
			expect([label, await outcome]).toEqual([label, expected]);
		}
	} finally {
		fixture.close();
	}
});
