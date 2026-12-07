import { describe, expect, it } from "bun:test";

import { restoreHeldChannels } from "./startup-holds";

describe("startup holds and channel batch join", () => {
	it("waits for logins before starting restore, and returns the channel batch when both succeed", async () => {
		let order: string[] = [];
		let logins = Promise.withResolvers<void>();
		let running = restoreHeldChannels({
			logins: logins.promise.then(() => {
				order.push("logins");
			}),
			channels: async () => {
				order.push("channels");
				return new Map([["doc-1", "ch-1"]]);
			},
			restore: async () => {
				order.push("restore");
			},
		});
		await Bun.sleep(10);
		expect(order).toEqual(["channels"]);
		logins.resolve();
		let channels = await running;
		expect(order).toEqual(["channels", "logins", "restore"]);
		expect(channels.get("doc-1")).toBe("ch-1");
	});

	it("catches an early channel-read failure while logins is still pending and waits for restore to settle before propagating", async () => {
		let logins = Promise.withResolvers<void>();
		let restoreFinished = false;
		let restoreStarted = Promise.withResolvers<void>();
		let finishRestore = Promise.withResolvers<void>();

		let running = restoreHeldChannels({
			logins: logins.promise,
			channels: async () => {
				throw new Error("channel batch read failed early");
			},
			restore: async () => {
				restoreStarted.resolve();
				await finishRestore.promise;
				restoreFinished = true;
			},
		});

		// Give the early rejection time to surface if no handler were attached immediately.
		await Bun.sleep(20);
		let settledEarly = await Promise.race([
			running.then(() => "resolved", () => "rejected"),
			Bun.sleep(10).then(() => "pending"),
		]);
		expect(settledEarly).toBe("pending");

		logins.resolve();
		await restoreStarted.promise;
		// Even after restore starts, cleanup cannot run until restore finishes settling.
		let settledMidRestore = await Promise.race([
			running.then(() => "resolved", () => "rejected"),
			Bun.sleep(10).then(() => "pending"),
		]);
		expect(settledMidRestore).toBe("pending");

		finishRestore.resolve();
		await expect(running).rejects.toThrow("channel batch read failed early");
		expect(restoreFinished).toBe(true);
	});

	it("waits for an in-flight restore to finish before propagating a channel failure that lands mid-restore", async () => {
		let failChannels = Promise.withResolvers<Map<string, string>>();
		let restoreStarted = Promise.withResolvers<void>();
		let finishRestore = Promise.withResolvers<void>();
		let restoreSettled = false;

		let running = restoreHeldChannels({
			logins: Promise.resolve(),
			channels: () => failChannels.promise,
			restore: async () => {
				restoreStarted.resolve();
				await finishRestore.promise;
				restoreSettled = true;
			},
		});

		await restoreStarted.promise;
		failChannels.reject(new Error("channel batch read failed mid-restore"));
		let midState = await Promise.race([
			running.then(() => "resolved", () => "rejected"),
			Bun.sleep(20).then(() => "pending"),
		]);
		expect(midState).toBe("pending");
		expect(restoreSettled).toBe(false);

		finishRestore.resolve();
		await expect(running).rejects.toThrow("channel batch read failed mid-restore");
		expect(restoreSettled).toBe(true);
	});
});
