import { expect, test } from "bun:test";
import { poolFeed } from "./pool-summary";

import type { PoolGroup } from "./pool-summary";

/** The pool with `waiting` documents waiting for a Linux runner. */
function poolOf(waiting: number): PoolGroup {
	return {
		sizes: { linux: 8, windows: 8 },
		counts: [{ os: "linux", runners: 1, spares: 1, waiting }],
	};
}

test("the pool is asked again every few seconds while something polls, and stops after", async () => {
	let answers = 0;
	let waiting = 0;
	let third = Promise.withResolvers<void>();
	let feed = poolFeed(async () => {
		if (++answers === 3) third.resolve();
		return poolOf(waiting);
	}, { interval: 20 });
	let heard: number[] = [];
	let initial = Promise.withResolvers<void>();
	let unwatch = feed.watch(() => {
		heard.push(feed.snapshot().pool!.counts[0]!.waiting);
		if (heard.length === 1) initial.resolve();
	});
	let stop = feed.poll();
	let stopped = false;
	try {
		await initial.promise;
		expect(answers).toBe(1);
		waiting = 2;
		await third.promise;
		stop();
		stopped = true;
		let after = answers;
		await Bun.sleep(60);
		expect(answers).toBe(after);
		// Each answer was heard once it said something new: documents waiting, not the answers that
		// repeated it.
		expect(heard).toEqual([0, 2]);
	} finally {
		unwatch();
		if (!stopped) stop();
	}
});

test("two pollers share one pool, which keeps polling until both stop", async () => {
	let answers = 0;
	let refreshed = Promise.withResolvers<void>();
	let feed = poolFeed(async () => {
		// Two pollers started two asks at once; the third is the pool asked again after the interval.
		if (++answers === 3) refreshed.resolve();
		return undefined;
	}, { interval: 20 });
	let initial = Promise.withResolvers<void>();
	let unwatch = feed.watch(() => initial.resolve());
	let first = feed.poll();
	let second = feed.poll();
	first();
	let stopped = false;
	try {
		await initial.promise;
		let before = answers;
		await refreshed.promise;
		expect(answers).toBeGreaterThan(before);
		second();
		stopped = true;
		let after = answers;
		await Bun.sleep(50);
		expect(answers).toBe(after);
	} finally {
		unwatch();
		if (!stopped) second();
	}
});

test("a failed answer keeps the pool it had and says why; a hidden page asks nothing", async () => {
	let fail = false;
	let visible = true;
	let answers = 0;
	let feed = poolFeed(async () => {
		answers++;
		if (fail) throw new Error("unavailable");
		return poolOf(0);
	}, { visible: () => visible });
	await feed.load();
	fail = true;
	await feed.load();
	expect(feed.snapshot()).toEqual({ loaded: true, pool: poolOf(0), error: "unavailable" });
	visible = false;
	await feed.load();
	expect(answers).toBe(2);
});

test("an answer that changes nothing is not published again; a change, a failure and a recovery are", async () => {
	let waiting = 0;
	let fail = "";
	let feed = poolFeed(async () => {
		if (fail) throw new Error(fail);
		return poolOf(waiting);
	});
	let heard = 0;
	feed.watch(() => heard++);
	// The first answer is news, and says the pool is known.
	await feed.load();
	expect(heard).toBe(1);
	expect(feed.snapshot().loaded).toBe(true);
	let held = feed.snapshot();
	// Answers that say what the page already holds publish nothing, and keep the very same pool, so
	// nothing that renders it renders again.
	await feed.load();
	await feed.load();
	expect(heard).toBe(1);
	expect(feed.snapshot()).toBe(held);
	waiting = 1;
	await feed.load();
	expect(heard).toBe(2);
	// A failure is told once; the same failure again is not news, a different one is.
	fail = "unavailable";
	await feed.load();
	await feed.load();
	expect(heard).toBe(3);
	fail = "offline";
	await feed.load();
	expect(heard).toBe(4);
	// A good answer after a failure clears the error, though the pool is the one it held.
	fail = "";
	await feed.load();
	expect(heard).toBe(5);
	expect(feed.snapshot().error).toBe("");
});

test("a server that runs no pool is known to have none once it answers", async () => {
	let feed = poolFeed(async () => undefined);
	expect(feed.snapshot()).toEqual({ loaded: false, error: "" });
	await feed.load();
	expect(feed.snapshot()).toEqual({ loaded: true, error: "" });
});
