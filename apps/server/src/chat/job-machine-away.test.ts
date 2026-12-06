import { installJobCleanup } from "./job.test-fixtures";
import { expect, test } from "bun:test";
import * as Chat from "./service";
import { runJobTool } from "../agent/job-scope";
import { PlannerLinkClosedError } from "../harness/remote/link";
import { harness, JOB, member, socket, until } from "./job.test-fixtures";

installJobCleanup();

/** What a job reports that found its Planner's machine away as its turn opened. */
const WAITS_FOR_MACHINE = {
	status: "preempted",
	reason: "The Planner's machine was away, so the job waits for it.",
};

/** A harness whose Planner's machine can leave and come back: no session opens while it's away. */
function comingAndGoing(away: boolean) {
	let h = harness();
	let opened = h.context.openPlannerSession!;
	let opens = 0;
	h.context.openPlannerSession = async (...args) => {
		opens++;
		if (!away) return opened(...args);
		return {
			ok: false,
			error: {
				kind: "Unavailable",
				cause: new PlannerLinkClosedError("No machine is connected to this document."),
			},
		};
	};
	return {
		...h,
		leave: () => away = true,
		back: () => away = false,
		opens: () => opens,
	};
}

test("a background job whose Planner's machine is away as its turn opens goes back to wait, and runs once the machine is back", async () => {
	let h = comingAndGoing(true);
	expect<unknown>(await Chat.job(h.context, JOB, "prompt", "session")).toEqual(WAITS_FOR_MACHINE);
	expect(h.chat.entries).toEqual([]);
	expect(h.chat.busy).toBe(false);
	expect(h.chat.job).toBeUndefined();

	h.back();
	let running = Chat.job(h.context, JOB, "prompt", "session");
	await until(() => h.prompts.length === 1);
	await runJobTool(h.chat, "refine_decision", async () => ({ output: { added: 1 } }));
	h.emit("session.idle");
	expect(await running).toEqual({ status: "done", output: '{"added":1}' });
	expect(h.opens()).toBe(2);
});

test("a job waiting behind a person's turn that its machine's leaving cut short goes back to wait rather than being skipped", async () => {
	let h = comingAndGoing(false);
	await Chat.send(h.context, socket(), member("@chopin go on"));
	await until(() => h.prompts.length === 1);
	let waiting = Chat.job(h.context, JOB, "prompt", "session");
	expect(h.chat.waiting).toHaveLength(1);
	h.leave();
	h.emit("session.error", { message: "The machine disconnected during the turn." });
	expect<unknown>(await waiting).toEqual(WAITS_FOR_MACHINE);
	expect(h.chat.waiting).toEqual([]);
	await until(() => !h.chat.busy);
});

test("a job whose prompt went out before its machine left still fails, so it isn't run a second time", async () => {
	let h = harness();
	h.setSendError(new PlannerLinkClosedError("The machine disconnected during the turn."));
	let outcome = await Chat.job(h.context, JOB, "prompt", "session");
	expect(outcome.status).toBe("failed");
});
