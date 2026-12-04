import { afterAll, expect, jest, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAIN_TIMED_OUT, drainFile, onDrainRequest, requestDrain } from "./drain";
import { connectors, drainingRecord, lockWorkspace } from "./workspace";

let scratch = await mkdtemp(join(tmpdir(), "chopin-drain-"));
afterAll(() => rm(scratch, { recursive: true, force: true }));

test("a drain asks the connector running for the state directory, which hears it once, by its own process", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let said: string[] = [];
	// Nothing runs there: there is nothing to drain.
	expect(await requestDrain(directory, { say: line => said.push(line) })).toBe(0);
	expect(said[0]).toContain("No chopin connector runs");
	let release = await lockWorkspace(directory, directory);
	try {
		let drained = 0;
		let heard = Promise.withResolvers<void>();
		let unwatch = onDrainRequest(directory, () => {
			drained++;
			heard.resolve();
		}, 10);
		expect(await requestDrain(directory, { say: line => said.push(line) })).toBe(0);
		expect((await readFile(drainFile(directory), "utf8")).trim()).toBe(String(process.pid));
		await heard.promise;
		expect(drained).toBe(1);
		unwatch();
	} finally {
		await release();
	}
});

test("a drain request is heard once, though a second check starts before the first one's read is back", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	await writeFile(drainFile(directory), `${process.pid}\n`);
	let drained = 0;
	// Each check's read is held until the test lets it go, as a slow disk holds it.
	let held: Array<{ letGo: () => void; read: Promise<unknown> }> = [];
	let read = fs.readFile;
	let slow = spyOn(fs, "readFile").mockImplementation(
		((...args: Parameters<typeof read>) => {
			let gate = Promise.withResolvers<void>();
			let answer = gate.promise.then(() => read(...args));
			held.push({ letGo: gate.resolve, read: answer });
			return answer;
		}) as typeof read,
	);
	jest.useFakeTimers();
	let unwatch: (() => void) | undefined;
	try {
		unwatch = onDrainRequest(directory, () => drained++, 10);
		jest.advanceTimersByTime(10);
		jest.advanceTimersByTime(10);
	} finally {
		jest.useRealTimers();
		slow.mockRestore();
	}
	try {
		expect(held).toHaveLength(2);
		for (let { letGo } of held) letGo();
		await Promise.all(held.map(each => each.read));
		// What each check does with its answer runs before anything the event loop does next.
		await new Promise(resolve => setImmediate(resolve));
		expect(drained).toBe(1);
	} finally {
		unwatch?.();
	}
});

test("drain --wait returns once the connector runs nothing, and exits 75 when its time runs out first", async () => {
	let directory = await mkdtemp(join(scratch, "state-"));
	let release = await lockWorkspace(directory, directory);
	let record = drainingRecord(directory, directory);
	try {
		await record.record({ since: Date.now(), runs: 1, planners: 1 });
		let said: string[] = [];
		// One run and one Planner still going, and a wait shorter than they take.
		expect(
			await requestDrain(directory, { waitMs: 50, intervalMs: 10, say: line => said.push(line) }),
		).toBe(DRAIN_TIMED_OUT);
		expect(said).toContain("Waiting for 1 run and 1 Planner to end.");
		expect((await connectors(directory))[0]?.draining).toMatchObject({ runs: 1, planners: 1 });
		// They end while it waits.
		let waiting = requestDrain(directory, {
			waitMs: Infinity,
			intervalMs: 10,
			say: line => said.push(line),
		});
		await Bun.sleep(50);
		await record.record({ since: Date.now(), runs: 0, planners: 0 });
		expect(await waiting).toBe(0);
		expect(said.at(-1)).toBe("Drained: nothing runs there now.");
	} finally {
		await release();
	}
	// The record goes with the connector's lock.
	expect(await connectors(directory)).toEqual([]);
});
