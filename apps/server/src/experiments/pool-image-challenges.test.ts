import { expect, test } from "bun:test";
import { PoolImageAdmission } from "./pool-image-challenges";

test("one slot refuses new issuance after its cold burst and admits at the refill rate", () => {
	let admission = new PoolImageAdmission();
	let now = new Date("2026-01-01T00:00:00Z");
	for (let issued = 0; issued < 2_000; issued++) admission.issue(now);
	expect(() => admission.issue(now)).toThrow("Pool image pairing is busy");
	expect(() => admission.issue(new Date(now.getTime() + 49))).toThrow("Pool image pairing is busy");
	admission.issue(new Date(now.getTime() + 50));
	expect(() => admission.issue(new Date(now.getTime() + 50))).toThrow("Pool image pairing is busy");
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
