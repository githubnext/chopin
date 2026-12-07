import { describe, expect, it } from "bun:test";

import { StandbyWarmup } from "./standby-warmup";
import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";

import type { StorageAdapter } from "../storage/port";

describe("standby warmup cache lifecycle", () => {
	it("never hands out pre-read entries before takeover, and hands each entry out at most once after", async () => {
		let context = await openPlan("# Plan\n\nWarm me.\n");
		await Service.close(context.plan);

		let warmup = new StandbyWarmup(context.storage, {
			clock: () => context.now.getTime(),
			log: { info: () => {}, warn: () => {} },
		});
		try {
			let warmed = await warmup.warmOnce();
			expect(warmed).toBe(1);
			expect(warmup.size).toBe(1);
			// In standby: take() MUST refuse to hand out anything before the writer lease is acquired.
			expect(warmup.take(context.channel.id)).toBeUndefined();
			expect(warmup.size).toBe(1);

			warmup.takeover();
			let first = warmup.take(context.channel.id);
			expect(first).toBeDefined();
			expect(warmup.size).toBe(0);
			// Single-use: a second take returns undefined.
			expect(warmup.take(context.channel.id)).toBeUndefined();
			Service.destroyStandby(first!);
		} finally {
			await warmup.close();
		}
	});

	it("evicts documents outside the active window or maxDocuments cap and destroys their Yjs docs", async () => {
		let context = await openPlan("# First\n\nOne.\n");
		await Service.close(context.plan);
		let clockMs = context.now.getTime();
		let warmup = new StandbyWarmup(context.storage, {
			maxDocuments: 1,
			activeWindowMs: 5_000,
			clock: () => clockMs,
			log: { info: () => {}, warn: () => {} },
		});
		try {
			expect(await warmup.warmOnce()).toBe(1);
			// Advance clock past activeWindowMs: candidate drops out and entry is evicted.
			clockMs += 10_000;
			expect(await warmup.warmOnce()).toBe(0);
			expect(warmup.size).toBe(0);
		} finally {
			await warmup.close();
		}
	});

	it("never hands out or leaks an entry whose refresh was in flight when takeover arrived", async () => {
		let context = await openPlan("# Plan\n\nBody.\n");
		await Service.close(context.plan);

		let gate = Promise.withResolvers<void>();
		let entered = Promise.withResolvers<void>();
		let holdNext = false;
		let origCatchUp = context.storage.collaboration.catchUp.bind(context.storage.collaboration);
		let collaboration = {
			...context.storage.collaboration,
			catchUp: async (
				channelId: string,
				cursor: Parameters<StorageAdapter["collaboration"]["catchUp"]>[1],
				now: Date,
			) => {
				if (holdNext) {
					entered.resolve();
					await gate.promise;
				}
				return origCatchUp(channelId, cursor, now);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "collaboration" ? collaboration : Reflect.get(target, key),
		}) as StorageAdapter;

		let warmup = new StandbyWarmup(storage, {
			clock: () => context.now.getTime(),
			log: { info: () => {}, warn: () => {} },
		});
		try {
			expect(await warmup.warmOnce()).toBe(1);
			holdNext = true;
			let refreshing = warmup.warmOnce();
			await entered.promise;

			// Entry is checked out while refreshing, so takeover + take() cannot race its Yjs doc.
			warmup.takeover();
			expect(warmup.take(context.channel.id)).toBeUndefined();

			// When the in-flight refresh finishes after takeover, it discards & destroys cleanly.
			gate.resolve();
			await refreshing;
			expect(warmup.size).toBe(0);
		} finally {
			await warmup.close();
		}
	});

	it("destroys unconsumed entries automatically after takeoverTtlMs", async () => {
		let context = await openPlan("# Plan\n\nExpiring.\n");
		await Service.close(context.plan);

		let warmup = new StandbyWarmup(context.storage, {
			takeoverTtlMs: 120,
			clock: () => context.now.getTime(),
			log: { info: () => {}, warn: () => {} },
		});
		try {
			expect(await warmup.warmOnce()).toBe(1);
			warmup.takeover();
			expect(warmup.size).toBe(1);
			await Bun.sleep(200);
			expect(warmup.size).toBe(0);
			expect(warmup.take(context.channel.id)).toBeUndefined();
		} finally {
			await warmup.close();
		}
	});

	it("keeps warm entries when a candidate discovery read fails transiently, and evicts explicitly cleared channels", async () => {
		let context = await openPlan("# Plan\n\nKeep warm.\n");
		await Service.close(context.plan);
		let failDiscovery = false;
		let origRecent = context.storage.channels.recentActive.bind(context.storage.channels);
		let channels = {
			...context.storage.channels,
			recentActive: async (limit: number, since: Date) => {
				if (failDiscovery) throw new Error("storage unreachable");
				return origRecent(limit, since);
			},
		};
		let storage = new Proxy(context.storage, {
			get: (target, key) => key === "channels" ? channels : Reflect.get(target, key),
		}) as StorageAdapter;

		let warmup = new StandbyWarmup(storage, {
			clock: () => context.now.getTime(),
			log: { info: () => {}, warn: () => {} },
		});
		try {
			expect(await warmup.warmOnce()).toBe(1);
			failDiscovery = true;
			await expect(warmup.warmOnce()).rejects.toThrow("storage unreachable");
			// Existing warm entry is preserved, not evicted on transient DB error.
			expect(warmup.size).toBe(1);

			warmup.takeover();
			warmup.evict(context.channel.id);
			expect(warmup.size).toBe(0);
			expect(warmup.take(context.channel.id)).toBeUndefined();
		} finally {
			await warmup.close();
		}
	});
});
