import { describe, expect, test } from "bun:test";
import { chopinWords } from "@chopin/protocol/agent-failure";

import * as Jobs from "./jobs";
import { AT, card } from "./jobs.test-fixtures";

describe("Planner job queue", () => {
	test("heading work keeps one latest pending trigger beside a running job", () => {
		let heading = (trigger: string) => ({ kind: "heading" as const, target: "document", trigger });
		let jobs = Jobs.enqueue([], heading("m1"), AT);
		jobs = Jobs.start(jobs, jobs[0]!.id, AT);
		let running = jobs[0];
		jobs = Jobs.enqueue(jobs, heading("m2"), AT);
		jobs = Jobs.enqueue(jobs, heading("m3"), AT);
		expect(jobs.map(job => [job.trigger, job.status])).toEqual([
			["m1", "running"],
			["m3", "pending"],
		]);
		expect(jobs[0]).toBe(running);
		expect(Jobs.enqueue(jobs, heading("m3"), AT)).toBe(jobs);
		expect(() => Jobs.restore([...jobs, { ...jobs[1]!, id: "heading:document:m4", trigger: "m4" }]))
			.toThrow("invalid Planner job");
		let failed = Jobs.restore(jobs);
		expect(Jobs.retry(failed, failed[0]!.id, AT)).toBe(failed);
		expect(Jobs.enqueue(failed, heading("m1"), AT)).toBe(failed);
	});

	test("a trigger mints one stable pending job", () => {
		let once = Jobs.enqueue([], card("m1"), AT);
		expect(once).toEqual([{
			id: "refine:W1:m1",
			kind: "refine",
			target: "W1",
			trigger: "m1",
			status: "pending",
			attempts: 0,
			at: AT,
		}]);
		expect(Jobs.enqueue(once, card("m1"), AT)).toBe(once);
	});

	test("pending card work coalesces, with refine taking the pending place", () => {
		let jobs = Jobs.enqueue([], { kind: "heading", target: "document", trigger: "m0" }, AT);
		jobs = Jobs.enqueue(jobs, card("m1", "suggest"), AT);
		expect(Jobs.enqueue(jobs, card("m2", "suggest"), AT)).toBe(jobs);
		jobs = Jobs.enqueue(jobs, card("m3", "refine"), AT);
		expect(jobs.map(job => job.id)).toEqual([
			"heading:document:m0",
			"refine:W1:m3",
		]);
		expect(Jobs.enqueue(jobs, card("m4", "suggest"), AT)).toBe(jobs);
		expect(Jobs.enqueue(jobs, card("m5", "refine"), AT)).toBe(jobs);
	});

	test("only the first pending job starts, and running work keeps later work queued", () => {
		let jobs = Jobs.enqueue([], card("m1"), AT);
		jobs = Jobs.enqueue(jobs, { kind: "suggest", target: "W2", trigger: "m2" }, AT);
		expect(Jobs.next(jobs)?.id).toBe("refine:W1:m1");
		expect(Jobs.start(jobs, "suggest:W2:m2", AT)).toBe(jobs);
		jobs = Jobs.start(jobs, "refine:W1:m1", AT);
		expect(Jobs.next(jobs)).toBeUndefined();
		expect(Jobs.start(jobs, "suggest:W2:m2", AT)).toBe(jobs);
		let queued = Jobs.enqueue(jobs, card("m3", "suggest"), AT);
		expect(queued.map(job => [job.id, job.status])).toEqual([
			["refine:W1:m1", "running"],
			["suggest:W2:m2", "pending"],
			["suggest:W1:m3", "pending"],
		]);
		let done = Jobs.settle(queued, "refine:W1:m1", { status: "done", output: "{}" }, AT);
		expect(done[0]).toMatchObject({ status: "done", attempts: 1, output: "{}" });
		expect(Jobs.next(done)?.id).toBe("suggest:W2:m2");
	});

	test("full unfinished queue rejects new work but evicts the oldest done job", () => {
		let jobs: Jobs.Job[] = [];
		for (let index = 0; index < Jobs.MAX_JOBS; index++) {
			jobs = Jobs.enqueue(jobs, {
				kind: "suggest",
				target: `W${index}`,
				trigger: "m",
			}, AT);
		}
		let same = Jobs.enqueue(jobs, { kind: "suggest", target: "W1", trigger: "new" }, AT);
		expect(same).toBe(jobs);
		let late = { kind: "refine" as const, target: "W129", trigger: "late" };
		expect(() => Jobs.enqueue(jobs, late, AT)).toThrow("Planner job queue is full");
		expect(jobs).toHaveLength(Jobs.MAX_JOBS);
		jobs = Jobs.settle(Jobs.start(jobs, "suggest:W0:m", AT), "suggest:W0:m", {
			status: "done",
			output: "{}",
		}, AT);
		let grown = Jobs.enqueue(jobs, late, AT);
		expect(grown).toHaveLength(Jobs.MAX_JOBS);
		expect(grown.some(job => job.id === "suggest:W0:m")).toBe(false);
		expect(grown.at(-1)?.id).toBe("refine:W129:late");
	});

	test("128 skipped jobs leave room for new Planner work", () => {
		let jobs: Jobs.Job[] = [];
		for (let index = 0; index < Jobs.MAX_JOBS; index++) {
			let intent = card(`m${index}`);
			jobs = Jobs.enqueue(jobs, intent, AT);
			jobs = Jobs.start(jobs, Jobs.jobId(intent), AT);
			jobs = Jobs.settle(jobs, Jobs.jobId(intent), {
				status: "skipped",
				reason: chopinWords("The Planner is off (AGENT=off)."),
			}, AT);
		}
		let next = Jobs.enqueue(jobs, card("m128"), AT);
		expect(next).toHaveLength(Jobs.MAX_JOBS);
		expect(next.some(job => job.id === "refine:W1:m0")).toBe(false);
		expect(next.at(-1)).toMatchObject({ id: "refine:W1:m128", status: "pending" });
		expect(Jobs.enqueue(next, card("m128"), AT)).toBe(next);
	});

	test("evicting skipped history preserves retryable failed work", () => {
		let failedIntent = card("failed");
		let jobs = Jobs.enqueue([], failedIntent, AT);
		jobs = Jobs.start(jobs, Jobs.jobId(failedIntent), AT);
		jobs = Jobs.settle(jobs, Jobs.jobId(failedIntent), {
			status: "failed",
			reason: chopinWords("The Planner could not be reached."),
		}, AT);
		for (let index = 0; index < Jobs.MAX_JOBS - 1; index++) {
			let intent = card(`skipped-${index}`);
			jobs = Jobs.enqueue(jobs, intent, AT);
			jobs = Jobs.start(jobs, Jobs.jobId(intent), AT);
			jobs = Jobs.settle(jobs, Jobs.jobId(intent), {
				status: "skipped",
				reason: chopinWords("The Planner is off (AGENT=off)."),
			}, AT);
		}
		let next = Jobs.enqueue(jobs, { kind: "suggest", target: "W2", trigger: "new" }, AT);
		expect(next.some(job => job.id === Jobs.jobId(failedIntent))).toBe(true);
		expect(next.some(job => job.id === "refine:W1:skipped-0")).toBe(false);
		expect(Jobs.retry(next, Jobs.jobId(failedIntent), AT)[0]?.status).toBe("pending");
	});

	test("only failed work can be retried, without forgetting its attempt", () => {
		let jobs = Jobs.enqueue([], card("m1"), AT);
		expect(Jobs.retry(jobs, "refine:W1:m1", AT)).toBe(jobs);
		jobs = Jobs.start(jobs, "refine:W1:m1", AT);
		expect(Jobs.retry(jobs, "refine:W1:m1", AT)).toBe(jobs);
		jobs = Jobs.settle(jobs, "refine:W1:m1", {
			status: "failed",
			reason: chopinWords("Planner unavailable"),
		}, AT);
		expect(jobs[0]).toMatchObject({ status: "failed", reason: "Planner unavailable", attempts: 1 });
		expect(Jobs.next(jobs)).toBeUndefined();
		let retried = Jobs.retry(jobs, "refine:W1:m1", AT);
		expect(retried[0]).toMatchObject({ status: "pending", attempts: 1 });
		expect(retried[0]?.reason).toBeUndefined();
		expect(Jobs.retry(retried, "refine:W1:m1", AT)).toBe(retried);
		let skipped = Jobs.settle(Jobs.start(retried, "refine:W1:m1", AT), "refine:W1:m1", {
			status: "skipped",
			reason: chopinWords("AGENT=off"),
		}, AT);
		expect(skipped[0]).toMatchObject({ status: "skipped", attempts: 2 });
		expect(Jobs.retry(skipped, "refine:W1:m1", AT)).toBe(skipped);
	});

	test("refining and message diagnostics show only their matching work", () => {
		let jobs = Jobs.enqueue([], card("m1", "suggest"), AT);
		expect(Jobs.refining(jobs, "W1")).toBe(false);
		jobs = Jobs.enqueue(jobs, { kind: "refine", target: "W2", trigger: "m2" }, AT);
		expect(Jobs.refining(jobs, "W2")).toBe(true);
		expect(Jobs.forTrigger(jobs, "m2").map(job => job.id)).toEqual(["refine:W2:m2"]);
		expect(Jobs.forTrigger(jobs, "m3")).toEqual([]);
		jobs = Jobs.settle(Jobs.start(jobs, "suggest:W1:m1", AT), "suggest:W1:m1", {
			status: "done",
			output: "{}",
		}, AT);
		jobs = Jobs.settle(Jobs.start(jobs, "refine:W2:m2", AT), "refine:W2:m2", {
			status: "done",
			output: "{}",
		}, AT);
		expect(Jobs.refining(jobs, "W2")).toBe(false);
		expect(Jobs.forTrigger(jobs, "m2")).toHaveLength(1);
	});
});
