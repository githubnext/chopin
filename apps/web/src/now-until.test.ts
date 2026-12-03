import { expect, test } from "bun:test";

import { wake } from "./now-until";

test("a wait whose time came between the render and its effect frees what waited on it at once", () => {
	let at = Date.UTC(2026, 11, 3, 15, 20);
	let ticks = 0;
	wake(at, () => ticks++, () => at + 1);
	expect(ticks).toBe(1);
});

test("a wait still to come frees what waited once its time comes, and never before, nor once stopped", async () => {
	let at = Date.UTC(2026, 11, 3, 15, 20);
	let now = at - 5;
	let ticks = 0;
	wake(at, () => ticks++, () => now);
	expect(ticks).toBe(0);
	// A timer that fires before the time has come, as a browser's may, waits again.
	await Bun.sleep(20);
	expect(ticks).toBe(0);
	now = at;
	await Bun.sleep(20);
	expect(ticks).toBe(1);

	let stopped = 0;
	now = at - 5;
	let stop = wake(at, () => stopped++, () => now);
	stop();
	now = at;
	await Bun.sleep(20);
	expect(stopped).toBe(0);
});
