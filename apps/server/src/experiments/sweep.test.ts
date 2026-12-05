import { mock } from "node:test";
import { expect, spyOn, test } from "bun:test";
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

test("reports a sweep delaying shutdown at 30 seconds and every 30 seconds until it finishes", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	let pending = Promise.withResolvers<void>();
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	let stop = startExperimentSweeps(() => pending.promise, 15_000);
	try {
		mock.timers.tick(15_000);
		let stopped = stop();
		mock.timers.tick(29_999);
		expect(warn).not.toHaveBeenCalled();
		mock.timers.tick(1);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toMatch(/experiment sweep.*experiment_sweep_drain_ms=\d+/);
		mock.timers.tick(30_000);
		expect(warn).toHaveBeenCalledTimes(2);
		pending.resolve();
		await stopped;
		mock.timers.tick(30_000);
		expect(warn).toHaveBeenCalledTimes(2);
	} finally {
		pending.resolve();
		await stop();
		warn.mockRestore();
		mock.timers.reset();
	}
});

test("waits for and reports connection expiry cleanup when no experiment sweep is running", async () => {
	mock.timers.enable({ apis: ["setInterval"] });
	let expiry = Promise.withResolvers<void>();
	let warn = spyOn(console, "warn").mockImplementation(() => {});
	let sweep = () => {
		throw new Error("an experiment sweep was not expected");
	};
	let stop = startExperimentSweeps(sweep, 15_000);
	try {
		let stopped = stop(expiry.promise);
		mock.timers.tick(30_000);
		expect(warn.mock.calls[0]?.[0]).toMatch(
			/expired machine connection cleanup.*experiment_sweep_drain_ms=\d+/,
		);
		expiry.resolve();
		await stopped;
		mock.timers.tick(30_000);
		expect(warn).toHaveBeenCalledTimes(1);
	} finally {
		expiry.resolve();
		await stop();
		warn.mockRestore();
		mock.timers.reset();
	}
});
