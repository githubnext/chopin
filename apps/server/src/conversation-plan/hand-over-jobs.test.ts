import { describe, expect, test } from "bun:test";
import type { ConversationPlan } from "@chopin/protocol";

import * as Service from "../plan/service";
import { openPlan } from "../testing/plan";
import * as Jobs from "./jobs";
import { createConversationRuntime } from "./runtime";

type Job = ConversationPlan.Job;

const AT = "2026-09-25T10:00:00.000Z";

function job(
	kind: Job["kind"],
	target: string,
	trigger: string,
	status: Job["status"],
	attempts = 0,
): Job {
	let base = {
		id: `${kind}:${target}:${trigger}`,
		kind,
		target,
		trigger,
		status,
		attempts,
		at: AT,
	};
	if (status === "done") return { ...base, attempts: Math.max(attempts, 1), output: "{}" } as Job;
	if (status === "failed" || status === "skipped") {
		return { ...base, attempts: Math.max(attempts, 1), reason: "it stopped" } as Job;
	}
	return base as Job;
}

function runtime() {
	return createConversationRuntime({
		config: { agent: false, conversationPlan: true },
		server: () => {
			throw new Error("no server");
		},
		unavailable: () => false,
	});
}

/** Opens the stored document again, counting what opening it writes. */
async function reopen(context: Awaited<ReturnType<typeof openPlan>>) {
	let commit = context.storage.collaboration.commit;
	let writes = 0;
	context.storage.collaboration.commit = input => {
		writes++;
		return commit(input);
	};
	try {
		let opened = await Service.open(context.channel.id, context.backend, context.server);
		return { opened, writes };
	} finally {
		context.storage.collaboration.commit = commit;
	}
}

describe("Planner jobs at a hand-over", () => {
	test("a job cut off by a hand-over is settled as the next process restores it, which opens the document without a write", async () => {
		let context = await openPlan();
		// What a stopped job service leaves: its run was cut off, so the job still says running.
		context.plan.conversationPlanJobs = [
			job("heading", "document", "m1", "running", 2),
			job("refine", "W1", "m1", "done", 1),
		];
		await runtime().handOver(context.plan);
		await Service.close(context.plan);

		let { opened, writes } = await reopen(context);
		try {
			expect<unknown[]>(opened.conversationPlanJobs).toEqual([
				{
					...job("heading", "document", "m1", "running", 2),
					status: "failed",
					reason: "interrupted",
				},
				job("refine", "W1", "m1", "done", 1),
			]);
			expect(writes).toBe(0);
		} finally {
			await Service.close(opened);
		}
	});

	test("a decision's follow-up cut off by a hand-over waits to run again, and the next process opens without a write", async () => {
		let context = await openPlan();
		context.plan.conversationPlanJobs = [job("decision-followup", "W1", "m1", "running")];
		await runtime().handOver(context.plan);
		await Service.close(context.plan);

		let { opened, writes } = await reopen(context);
		try {
			expect(opened.conversationPlanJobs).toEqual([
				job("decision-followup", "W1", "m1", "pending"),
			]);
			expect(writes).toBe(0);
		} finally {
			await Service.close(opened);
		}
	});

	test("every job list the next process can restore is settled at a hand-over exactly as it restores it", () => {
		let kinds: Array<[Job["kind"], string]> = [
			["heading", "document"],
			["refine", "W1"],
			["suggest", "W1"],
			["refine", "W2"],
			["prose", "W1"],
			["decision-followup", "W1"],
		];
		let statuses: Job["status"][] = ["pending", "running", "done", "failed", "skipped"];
		let one: Job[] = [];
		for (let [kind, target] of kinds) {
			for (let status of statuses) {
				for (let trigger of ["m1", "m2"]) one.push(job(kind, target, trigger, status, 1));
			}
		}
		let restored = (jobs: Job[]) => {
			try {
				return Jobs.restore(structuredClone(jobs));
			} catch {
				return undefined;
			}
		};
		let checked = 0;
		for (let a of one) {
			for (let b of [undefined, ...one]) {
				let jobs = b ? [a, b] : [a];
				let expected = restored(jobs);
				if (!expected) continue;
				checked++;
				let settled = Jobs.interruptRunning(jobs);
				expect(settled).toEqual(expected);
				// What the hand-over writes, the next process restores unchanged.
				expect(restored(settled)).toEqual(settled);
			}
		}
		expect(checked).toBeGreaterThan(500);
	});
});
