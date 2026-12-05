import { mock } from "node:test";
import { expect, test } from "bun:test";
import { startExperimentSweeps } from "./sweep";

test("a sweep skips a tick while busy and runs on the next tick after settling", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	let gate = Promise.withResolvers<void>();
	let calls = 0;
	let stop = startExperimentSweeps(() => {
		calls++;
		return gate.promise;
	}, 15_000);
	try {
		mock.timers.tick(15_000);
		expect(calls).toBe(1);
		mock.timers.tick(15_000);
		expect(calls).toBe(1);
		gate.resolve();
		await Bun.sleep(0);
		expect(calls).toBe(1);
		mock.timers.tick(15_000);
		expect(calls).toBe(2);
	} finally {
		gate.resolve();
		await stop();
		mock.timers.reset();
	}
});

test("stopping the timer waits for the running sweep without starting another", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	let gate = Promise.withResolvers<void>();
	let calls = 0;
	let stop = startExperimentSweeps(() => {
		calls++;
		return gate.promise;
	}, 15_000);
	try {
		mock.timers.tick(15_000);
		expect(calls).toBe(1);
		let stopped = false;
		let joining = Promise.resolve(stop()).then(() => {
			stopped = true;
		});
		await Bun.sleep(0);
		expect(stopped).toBe(false);
		mock.timers.tick(15_000);
		expect(calls).toBe(1);
		gate.resolve();
		await joining;
		mock.timers.tick(15_000);
		expect(calls).toBe(1);
	} finally {
		gate.resolve();
		await stop();
		mock.timers.reset();
	}
});
