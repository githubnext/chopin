import { describe, expect, it } from "bun:test";

import { stopper } from "./stop";

function recorder() {
	let exits: number[] = [];
	let errors: string[] = [];
	return {
		exits,
		errors,
		exit: (code: number) => exits.push(code),
		log: { error: (message: string) => errors.push(message) },
	};
}

describe("stopping the process", () => {
	it("exits within the deadline when a stop it couldn't go on from never finishes its last steps", async () => {
		let r = recorder();
		let drains: boolean[] = [];
		let stops = stopper(
			graceful => {
				drains.push(graceful);
				return new Promise<void>(() => {});
			},
			r.exit,
			{ abandonExitMs: 30 },
			r.log,
		);

		stops.abandon();
		await Bun.sleep(60);

		expect(drains).toEqual([false]);
		expect(r.exits).toEqual([1]);
		expect(r.errors).toEqual([
			"chopin: stopping took over 0.03 s, so the process exits without the steps left",
		]);
	});

	it("exits once, cleanly, when that stop finishes in time", async () => {
		let r = recorder();
		let stops = stopper(async () => {}, r.exit, { abandonExitMs: 30 }, r.log);

		stops.abandon();
		stops.abandon();
		await Bun.sleep(60);

		expect(r.exits).toEqual([0]);
		expect(r.errors).toEqual([]);
	});

	it("lets a hand-over already under way finish however long it takes, when the process then can't go on", async () => {
		let r = recorder();
		let drains: boolean[] = [];
		let handedOver = Promise.withResolvers<void>();
		let stops = stopper(
			graceful => {
				drains.push(graceful);
				return handedOver.promise;
			},
			r.exit,
			{ abandonExitMs: 30 },
			r.log,
		);

		stops.signal();
		stops.abandon();
		await Bun.sleep(60);
		expect(r.exits).toEqual([]);

		handedOver.resolve();
		await Bun.sleep(1);
		expect(drains).toEqual([true]);
		expect(r.exits).toEqual([0]);
	});

	it("exits a hand-over under way within the deadline once the process loses the writer lease, draining only once", async () => {
		let r = recorder();
		let drains: boolean[] = [];
		let stops = stopper(
			graceful => {
				drains.push(graceful);
				return new Promise<void>(() => {});
			},
			r.exit,
			{ abandonExitMs: 30 },
			r.log,
		);

		stops.signal();
		await Bun.sleep(40);
		expect(r.exits).toEqual([]);
		stops.leaseLost();
		await Bun.sleep(60);

		expect(drains).toEqual([true]);
		expect(r.exits).toEqual([1]);
	});

	it("stops fast, with the deadline, when losing the writer lease is what starts the stop", async () => {
		let r = recorder();
		let drains: boolean[] = [];
		let stops = stopper(
			graceful => {
				drains.push(graceful);
				return new Promise<void>(() => {});
			},
			r.exit,
			{ abandonExitMs: 30 },
			r.log,
		);

		stops.leaseLost();
		stops.abandon();
		await Bun.sleep(60);

		expect(drains).toEqual([false]);
		expect(r.exits).toEqual([1]);
	});

	it("exits with a failure when the last steps fail, and only once", async () => {
		let r = recorder();
		let stops = stopper(
			async () => {
				throw new Error("cannot release storage lease");
			},
			r.exit,
			{ abandonExitMs: 30 },
			r.log,
		);

		stops.abandon();
		await Bun.sleep(60);

		expect(r.exits).toEqual([1]);
		expect(r.errors).toEqual(["chopin: shutdown failed -"]);
	});
});
