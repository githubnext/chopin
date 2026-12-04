import { expect, test } from "bun:test";
import { launchGate, startCap } from "./launch-gate";

/** Resolves once the promises queued so far have run. */
let settle = () => new Promise(resolve => setTimeout(resolve, 0));

test("as many launches boot at once as the cap, the rest wait in the order they asked, and a slot goes on the moment it frees", async () => {
	let gate = launchGate(2);
	let order: string[] = [];
	let take = (name: string) =>
		gate.acquire().then(release => {
			order.push(name);
			return release;
		});
	let [a, b] = await Promise.all([take("a"), take("b")]);
	let c = take("c");
	let d = take("d");
	let e = take("e");
	await settle();
	expect(order).toEqual(["a", "b"]);
	expect(gate.counts()).toEqual({ held: 2, waiting: 3 });
	b!();
	// Released twice, a slot is still one slot.
	b!();
	await settle();
	expect(order).toEqual(["a", "b", "c"]);
	a!();
	await settle();
	expect(order).toEqual(["a", "b", "c", "d"]);
	(await c)();
	(await d)();
	(await e)();
	expect(gate.counts()).toEqual({ held: 0, waiting: 0 });
});

test("a waiter that gives up leaves its place, and one whose signal had ended gets no slot", async () => {
	let gate = launchGate(1);
	let order: string[] = [];
	let held = await gate.acquire();
	let quitting = new AbortController();
	let quit = gate.acquire(quitting.signal);
	let next = gate.acquire().then(release => {
		order.push("next");
		return release;
	});
	quitting.abort(new Error("stopped"));
	await expect(quit).rejects.toThrow("stopped");
	held();
	await settle();
	expect(order).toEqual(["next"]);
	(await next)();
	expect(gate.counts()).toEqual({ held: 0, waiting: 0 });
	let ended = new AbortController();
	ended.abort(new Error("gone"));
	await expect(gate.acquire(ended.signal)).rejects.toThrow("gone");
	expect(gate.counts().held).toBe(0);
});

test("the cap is half the machine's processors, at least 2 and at most 8", () => {
	expect(startCap(1)).toBe(2);
	expect(startCap(4)).toBe(2);
	expect(startCap(12)).toBe(6);
	expect(startCap(80)).toBe(8);
});
