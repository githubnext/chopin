/**
 * A turn whose prompt never went out to the machine that runs its model (its link dropped first, it
 * was refused, or stopped) read nothing the room said nor what threads told the Planner: the next
 * turn reads them. A turn whose prompt went out read them, and they are not given again.
 */
import { expect, test } from "bun:test";

import * as Chat from "./service";
import { harness, installJobCleanup, member, until } from "./job.test-fixtures";

import type { PlannerChannel } from "../harness/session";
import type { Socket } from "../wire";

installJobCleanup();

const ANA = { data: { handle: "ana", principalId: "U_ana" }, send() {} } as unknown as Socket;

/**
 * A Chat whose Planner runs on a machine: a turn's prompt goes out only as its `turn` is sent. Its
 * link drops as the next turn would be sent (`drop: "before"`), or just after (`"after"`).
 */
function machine() {
	let h = harness();
	let prompts: string[] = [];
	let notes = ["Ship on Friday."];
	let returned = 0;
	let drop: "before" | "after" | undefined;
	h.context.sessionForks = {
		prepareTurn: () => ({}),
		finishTurn: () => {},
		takeNotes: async () => {
			let taken = notes.splice(0);
			return taken.length ? `Threads decided: ${taken.join(" ")}` : undefined;
		},
		returnNotes: async () => {
			returned++;
			notes.unshift("Ship on Friday.");
		},
	};
	h.context.openPlannerSession = async (_binding, channel: PlannerChannel) => {
		let session = h.session();
		return {
			ok: true,
			value: {
				...session,
				sendsLater: true,
				stream: async (...args: Parameters<typeof session.stream>) => {
					prompts.push(args[0]);
					if (drop === "before") throw new Error("The agent connection could not carry this turn.");
					channel.sent?.();
					if (drop === "after") throw new Error("The machine's connection dropped.");
					return session.stream(...args);
				},
			},
		};
	};
	return {
		h,
		prompts,
		returned: () => returned,
		drop: (when: typeof drop) => {
			drop = when;
		},
	};
}

test("a turn whose link drops before its prompt is sent gives back what the room said and what threads told the Planner, and the next turn reads them once", async () => {
	let m = machine();
	m.h.chat.backscroll.push({ handle: "bo", text: "Keep the budget in mind" });
	m.drop("before");
	await Chat.send(m.h.context, ANA, member("@chopin draft the rollout"));
	await until(() => !m.h.chat.busy);
	expect(m.h.chat.entries.at(-1)?.turnFailure).toBeDefined();
	expect(m.h.chat.backscroll.map(said => said.text)).toEqual(["Keep the budget in mind"]);
	expect(m.returned()).toBe(1);

	m.drop(undefined);
	await Chat.send(m.h.context, ANA, member("@chopin and the rollback"));
	await until(() => m.h.prompts.length === 1);
	m.h.emit("session.idle");
	await until(() => !m.h.chat.busy);
	let read = m.prompts.at(-1)!;
	expect(read).toContain("Keep the budget in mind");
	expect(read.match(/Ship on Friday/g)).toHaveLength(1);
	expect(m.h.chat.backscroll).toEqual([]);
});

test("a turn whose link drops after its prompt was sent gives nothing back: its machine had it", async () => {
	let m = machine();
	m.h.chat.backscroll.push({ handle: "bo", text: "Keep the budget in mind" });
	m.drop("after");
	await Chat.send(m.h.context, ANA, member("@chopin draft the rollout"));
	await until(() => !m.h.chat.busy);
	expect(m.h.chat.entries.at(-1)?.turnFailure).toBeDefined();
	expect(m.prompts.at(-1)).toContain("Keep the budget in mind");
	expect(m.h.chat.backscroll).toEqual([]);
	expect(m.returned()).toBe(0);
});
