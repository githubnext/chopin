import { describe, expect, it } from "bun:test";

import { guardedUpgrade } from "./upgrade-guard";

describe("guardedUpgrade pre-upgrade readiness and cancellation recheck", () => {
	it("refuses immediately with 503 without running admission when already draining or not ready", async () => {
		let admitted = 0;
		let upgraded = 0;
		let response = await guardedUpgrade({
			mayUpgrade: () => false,
			admit: async () => {
				admitted++;
				return "ok";
			},
			upgrade: () => {
				upgraded++;
				return undefined;
			},
		});
		expect(response?.status).toBe(503);
		expect(response?.headers.get("retry-after")).toBe("1");
		expect(admitted).toBe(0);
		expect(upgraded).toBe(0);
	});

	it("never upgrades if drain, lease loss, or request abandonment occurs while admission awaits", async () => {
		for (let cause of ["drain", "lease-loss", "abandoned"] as const) {
			let ready = true;
			let holdsLease = true;
			let abandoned = false;
			let upgraded = 0;
			let admitStarted = Promise.withResolvers<void>();
			let finishAdmit = Promise.withResolvers<string>();

			let running = guardedUpgrade({
				mayUpgrade: () => ready && holdsLease && !abandoned,
				admit: () => {
					admitStarted.resolve();
					return finishAdmit.promise;
				},
				upgrade: () => {
					upgraded++;
					return undefined;
				},
			});

			await admitStarted.promise;
			if (cause === "drain") ready = false;
			if (cause === "lease-loss") holdsLease = false;
			if (cause === "abandoned") abandoned = true;
			finishAdmit.resolve("admitted-data");

			let response = await running;
			expect(response?.status).toBe(503);
			expect(upgraded).toBe(0);
		}
	});

	it("upgrades once when readiness, lease, and request remain valid across admission", async () => {
		let upgradedWith: string | undefined;
		let response = await guardedUpgrade({
			mayUpgrade: () => true,
			admit: async () => "session-data",
			upgrade: data => {
				upgradedWith = data;
				return undefined;
			},
		});
		expect(response).toBeUndefined();
		expect(upgradedWith).toBe("session-data");
	});
});
