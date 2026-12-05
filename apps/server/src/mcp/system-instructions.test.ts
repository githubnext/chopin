import { expect, test } from "bun:test";

import { openPlan } from "../testing/plan";
import { PendingSystemInstructions } from "./system-instructions";
import * as Service from "../plan/service";

test("a sleeping Planner keeps automatic instructions and delivers only those before a later request", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let available = false;
		let delivered: string[] = [];
		let deps = {
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => available,
			deliver: async (value: { instruction: { text: string } }) => {
				delivered.push(value.instruction.text);
				return true;
			},
		};
		let first = new PendingSystemInstructions(deps);
		let id = room.channel.id;
		let keep = (text: string) =>
			first.keep({
				channelId: id,
				id: crypto.randomUUID(),
				instruction: { userId: "U_member", handle: "member", text },
			}, false);
		expect(await keep("First instruction")).toBe("kept");
		expect(await keep("First instruction")).toBe("kept");
		await first.resume(id);
		expect(delivered).toEqual([]);

		let next = new PendingSystemInstructions(deps);
		available = true;
		await next.resume(id);
		expect(delivered).toEqual([]);
		let request = new Date(++time);
		time++;
		await keep("Later instruction");
		await next.requested(id, request);
		await next.resume(id);
		expect(delivered).toEqual(["First instruction"]);
		await next.requested(id, new Date(++time));
		expect(delivered).toEqual(["First instruction", "Later instruction"]);
		available = false;
		expect(await keep("First instruction")).toBe("kept");
		available = true;
		await next.requested(id, new Date(++time));
		expect(delivered).toEqual(["First instruction", "Later instruction", "First instruction"]);
	} finally {
		await Service.close(room.plan);
	}
});

test("the automatic instruction queue rejects an eleventh pending item and does not deliver expired work", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let delivered: string[] = [];
		let queue = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => true,
			deliver: async row => {
				delivered.push(row.instruction.text);
				return true;
			},
		});
		let keep = (index: number) =>
			queue.keep({
				channelId: room.channel.id,
				id: `entry-${index}`,
				instruction: { userId: "U_member", handle: "member", text: `Instruction ${index}` },
			}, true);
		for (let index = 0; index < 10; index++) expect(await keep(index)).toBe("kept");
		expect(await keep(10)).toBe("full");
		time += 60 * 60_000;
		await queue.requested(room.channel.id, new Date(time));
		expect(delivered).toEqual([]);
		expect(await keep(10)).toBe("kept");
		await queue.requested(room.channel.id, new Date(++time));
		expect(delivered).toEqual(["Instruction 10"]);
	} finally {
		await Service.close(room.plan);
	}
});
