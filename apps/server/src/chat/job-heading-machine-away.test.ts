import { installJobCleanup } from "./job.test-fixtures";
import { expect, test } from "bun:test";
import * as Chat from "./service";
import { PlannerLinkClosedError } from "../harness/remote/link";
import { headingMemory } from "./job-heading-memory.test-fixtures";
import { socket, until } from "./job.test-fixtures";

installJobCleanup();

/** Asks for a heading: a room message the conversation plan names the document from. */
async function askForHeading(h: Awaited<ReturnType<typeof headingMemory>>) {
	await Chat.send(h.context, socket(), {
		kind: "chat:send",
		rid: "send",
		requestId: crypto.randomUUID(),
		to: "room",
		text: "Choose our authentication approach.",
		ts: 0,
	});
}

/**
 * Its Planner's machine is away until `back()`: a job's session doesn't open meanwhile. Each wake
 * of the document's owner-bound work wakes the conversation plan, as `main.ts` wires it, so a job's
 * own attempt and its end wake it too.
 */
function machineComesBack(h: Awaited<ReturnType<typeof headingMemory>>) {
	let away = true;
	let opens = 0;
	let open = h.context.openPlannerSession!;
	h.context.openPlannerSession = async (owner, channel) => {
		if (channel.room.plan.chat.job) opens++;
		if (!away) return open(owner, channel);
		return {
			ok: false,
			error: {
				kind: "Unavailable",
				cause: new PlannerLinkClosedError("No machine is connected to this document."),
			},
		};
	};
	h.context.ownerAvailable = async () => h.runtime.wake(h.plan);
	return { back: () => away = false, opens: () => opens };
}

async function finishes(h: Awaited<ReturnType<typeof headingMemory>>) {
	let finished = false;
	h.onResult(async () => {
		finished = true;
	});
	await until(() => finished);
	h.driver.finish();
	await until(() => h.plan.conversationPlanJobs[0]?.status === "done");
}

test("a job whose machine was away tries once, then waits for a machine to attach, whatever else wakes it", async () => {
	let h = await headingMemory();
	try {
		let machine = machineComesBack(h);
		await askForHeading(h);
		await until(() => machine.opens() === 1 && !h.plan.chat.busy);
		await h.jobs.idle();
		for (let wakes = 0; wakes < 5; wakes++) {
			await h.context.ownerAvailable!();
			h.runtime.wake(h.plan);
			await h.jobs.idle();
		}
		expect(machine.opens()).toBe(1);
		expect(h.plan.conversationPlanJobs).toMatchObject([{
			kind: "heading",
			status: "pending",
			attempts: 0,
		}]);
		expect(h.driver.starts()).toBe(0);

		machine.back();
		h.runtime.machineAttached(h.plan);
		await finishes(h);
		expect(machine.opens()).toBe(2);
		expect(h.plan.conversationPlanJobs).toMatchObject([{ status: "done", attempts: 1 }]);
	} finally {
		await h.close();
	}
});

test("a machine that attaches while the job's attempt is failing still lets it run", async () => {
	let h = await headingMemory();
	try {
		let machine = machineComesBack(h);
		let open = h.context.openPlannerSession!;
		h.context.openPlannerSession = async (owner, channel) => {
			let result = await open(owner, channel);
			// It attaches after the open was refused, before the job's outcome reaches the queue.
			if (!result.ok && channel.room.plan.chat.job) {
				machine.back();
				h.runtime.machineAttached(h.plan);
			}
			return result;
		};
		await askForHeading(h);
		await finishes(h);
		expect(machine.opens()).toBe(2);
	} finally {
		await h.close();
	}
});

test("a job doesn't try at all while no machine has the document's Planner, and runs once one attaches", async () => {
	let away = true;
	let h = await headingMemory(true, true, undefined, { plannerAway: () => away });
	try {
		let machine = machineComesBack(h);
		machine.back();
		await askForHeading(h);
		await until(() => h.plan.conversationPlanJobs.length === 1);
		await h.jobs.idle();
		expect(machine.opens()).toBe(0);
		expect(h.plan.conversationPlanJobs).toMatchObject([{ status: "pending", attempts: 0 }]);

		away = false;
		h.runtime.machineAttached(h.plan);
		await finishes(h);
		expect(machine.opens()).toBe(1);
	} finally {
		await h.close();
	}
});
