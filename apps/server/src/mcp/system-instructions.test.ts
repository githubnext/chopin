import { expect, test } from "bun:test";

import { openPlan } from "../testing/plan";
import { PendingSystemInstructions, type SystemDelivery } from "./system-instructions";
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
				return "done" as const;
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

test("an instruction kept for work a person already asked for reaches the Planner without a later request", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let available = false;
		let delivered: string[] = [];
		let pending = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => available,
			deliver: async (value: { instruction: { text: string } }) => {
				delivered.push(value.instruction.text);
				return "done" as const;
			},
		});
		let id = room.channel.id;
		// The person's message woke the Planner; the note about it is kept after that request.
		await pending.requested(id, new Date(++time));
		time++;
		let keep = (text: string, asked: boolean) =>
			pending.keep(
				{
					channelId: id,
					id: crypto.randomUUID(),
					instruction: { userId: "U_member", handle: "member", text },
				},
				false,
				asked,
			);
		expect(await keep("Waits for a request", false)).toBe("kept");
		expect(await keep("Setup didn't run for newer commits", true)).toBe("kept");
		await pending.resume(id);
		expect(delivered).toEqual([]);
		available = true;
		await pending.resume(id);
		expect(delivered).toEqual(["Setup didn't run for newer commits"]);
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
				return "done" as const;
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

test("a person's request lets a waiting instruction through for a writer that takes over before the Planner attaches", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let delivered: string[] = [];
		let writer = (available: boolean) =>
			new PendingSystemInstructions({
				store: room.storage.systemInstructions,
				lease: () => room.lease,
				now: () => new Date(time),
				available: async () => available,
				deliver: async row => {
					delivered.push(row.instruction.text);
					return "done";
				},
			});
		let id = room.channel.id;
		let before = writer(false);
		let keep = (text: string) =>
			before.keep({
				channelId: id,
				id: crypto.randomUUID(),
				instruction: { userId: "U_member", handle: "member", text },
			}, false);
		await keep("Update the summary.");
		await before.requested(id, new Date(++time));
		time++;
		await keep("Check the build.");
		expect(delivered).toEqual([]);

		await writer(true).resume(id);
		expect(delivered).toEqual(["Update the summary."]);
	} finally {
		await Service.close(room.plan);
	}
});

test("an instruction kept let through reaches the next writer's Planner once, with no request first, whatever its clock reads", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let delivered: string[] = [];
		let writer = (available: boolean) =>
			new PendingSystemInstructions({
				store: room.storage.systemInstructions,
				lease: () => room.lease,
				now: () => new Date(time),
				available: async () => available,
				deliver: async row => {
					delivered.push(row.instruction.text);
					return "done";
				},
			});
		let id = room.channel.id;
		let stopping = writer(false);
		let keep = (text: string, eligible: boolean) =>
			stopping.keep(
				{
					channelId: id,
					id: crypto.randomUUID(),
					instruction: { userId: "U_member", handle: "member", text },
				},
				false,
				eligible,
			);
		expect(await keep("Update the summary.", true)).toBe("kept");
		expect(await keep("Check the build.", false)).toBe("kept");

		// The next writer's clock reads earlier than the one that kept it.
		time -= 5_000;
		let next = writer(true);
		await next.resume(id);
		await next.resume(id);
		expect(delivered).toEqual(["Update the summary."]);
	} finally {
		await Service.close(room.plan);
	}
});

test("a Planner that attaches while a person's Build waits for it takes the Build's drafting before a waiting instruction", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let turns: string[] = [];
		let queue = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => true,
			deliver: async row => {
				turns.push(row.instruction.text);
				return "done";
			},
		});
		let id = room.channel.id;
		await queue.keep({
			channelId: id,
			id: "follow-up",
			instruction: { userId: "U_member", handle: "member", text: "Update the summary." },
		}, true);
		let attached = Promise.withResolvers<void>();
		let build = queue.during(async requested => {
			requested(id, new Date(++time));
			await attached.promise;
			turns.push("Draft the tasks.");
		});
		// The Planner the Build asked for attaches while the Build still waits for it.
		await queue.resume(id);
		expect(turns).toEqual([]);
		attached.resolve();
		await build;
		await queue.resume(id);
		expect(turns).toEqual(["Draft the tasks.", "Update the summary."]);
	} finally {
		await Service.close(room.plan);
	}
});

test("an instruction whose turn ends before its prompt goes out is tried again, once per later chance", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let outcomes: SystemDelivery[] = ["unsent", "done"];
		let attempts: boolean[] = [];
		let queue = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => true,
			deliver: async (_row, sending) => {
				attempts.push(await sending());
				return outcomes.shift()!;
			},
		});
		let id = room.channel.id;
		await queue.keep({
			channelId: id,
			id: "follow-up",
			instruction: { userId: "U_member", handle: "member", text: "Update the summary." },
		}, true);
		await queue.requested(id, new Date(++time));
		expect(attempts).toEqual([true]);
		await queue.resume(id);
		expect(attempts).toEqual([true, true]);
		await queue.resume(id);
		expect(attempts).toEqual([true, true]);
		expect(await queue.seen(id, "follow-up")).toBe(true);
	} finally {
		await Service.close(room.plan);
	}
});

test("an instruction an earlier attempt may have sent is never sent again", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let time = 10_000;
		let attempts = 0;
		let store = room.storage.systemInstructions;
		let queue = new PendingSystemInstructions({
			store,
			lease: () => room.lease,
			now: () => new Date(time),
			available: async () => true,
			deliver: async () => {
				attempts++;
				return "done";
			},
		});
		let id = room.channel.id;
		await queue.keep({
			channelId: id,
			id: "follow-up",
			instruction: { userId: "U_member", handle: "member", text: "Update the summary." },
		}, true);
		await queue.allow(id, new Date(++time));
		// An attempt records that it is sending, and its process stops before it can say more.
		let now = new Date(time);
		let claim = { channelId: id, now, token: "stopped", until: new Date(time + 60_000) };
		expect(await store.claim(room.lease, claim)).toMatchObject({ id: "follow-up", sending: false });
		expect(await store.sending(room.lease, id, "follow-up", "stopped", now)).toBe(true);

		time += 60_001;
		await queue.resume(id);
		expect(attempts).toBe(0);
		expect(await store.claim(room.lease, { ...claim, now: new Date(time), token: "next" }))
			.toBeUndefined();
	} finally {
		await Service.close(room.plan);
	}
});

test("an instruction whose turn keeps ending before its prompt goes out is dropped on the third try", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let attempts = 0;
		let queue = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(10_000),
			available: async () => true,
			deliver: async () => {
				attempts++;
				return "unsent";
			},
		});
		let id = room.channel.id;
		await queue.keep({
			channelId: id,
			id: "follow-up",
			instruction: { userId: "U_member", handle: "member", text: "Update the summary." },
		}, true);
		await queue.requested(id, new Date(10_001));
		for (let chance = 0; chance < 4; chance++) await queue.resume(id);
		expect(attempts).toBe(3);
	} finally {
		await Service.close(room.plan);
	}
});

test("an instruction whose turn ends before its prompt goes out is dropped on the third try, even with a restart between tries", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let attempts = 0;
		// Each try runs in a new process, which knows only what the store keeps.
		let process = () =>
			new PendingSystemInstructions({
				store: room.storage.systemInstructions,
				lease: () => room.lease,
				now: () => new Date(10_000),
				available: async () => true,
				deliver: async () => {
					attempts++;
					return "unsent";
				},
			});
		let id = room.channel.id;
		await process().keep({
			channelId: id,
			id: "follow-up",
			instruction: { userId: "U_member", handle: "member", text: "Update the summary." },
		}, true);
		await process().requested(id, new Date(10_001));
		for (let restart = 0; restart < 3; restart++) await process().resume(id);
		expect(attempts).toBe(3);
		expect(await process().seen(id, "follow-up")).toBe(true);
	} finally {
		await Service.close(room.plan);
	}
});

test("archiving a child drops the instructions about it, so restoring it brings none back", async () => {
	let room = await openPlan("# Finding\n", { parent: "Root" });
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
				return "done";
			},
		});
		let child = room.channel;
		let rootId = child.parentChannelId!;
		let keep = (text: string, focus?: { channelId: string; title: string }) =>
			queue.keep({
				channelId: rootId,
				id: crypto.randomUUID(),
				instruction: { userId: "U_member", handle: "member", text, ...(focus ? { focus } : {}) },
			}, false);
		let focus = { channelId: child.id, title: child.title };
		expect(await keep("Review the finding.", focus)).toBe("kept");
		expect(await keep("Update the root.")).toBe("kept");
		await room.storage.channels.archive({ id: child.id, now: new Date(time), lease: room.lease });
		expect(await keep("Review it again.", focus)).toBe("closed");
		await room.storage.channels.restore({ id: child.id, now: new Date(++time) });
		await queue.requested(rootId, new Date(++time));
		expect(delivered).toEqual(["Update the root."]);
	} finally {
		await Service.close(room.plan);
	}
});

test("asks that come while one is being written take one write, at the latest time asked, and never stack", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let writes: number[] = [];
		let held = Promise.withResolvers<void>();
		let store = room.storage.systemInstructions;
		let allow = store.allow.bind(store);
		store.allow = async (lease, channelId, at) => {
			writes.push(at.getTime());
			if (writes.length === 1) await held.promise;
			return await allow(lease, channelId, at);
		};
		let queue = new PendingSystemInstructions({
			store,
			lease: () => room.lease,
			now: () => new Date(10_000),
			available: async () => false,
			deliver: async () => "done",
		});
		let id = room.channel.id;
		let asked = [10_001, 10_009, 10_003, 10_005].map(time => queue.allow(id, new Date(time)));
		await Bun.sleep(10);
		// One write is under way; the three that came meanwhile wait for one more.
		expect(writes).toEqual([10_001]);
		held.resolve();
		await Promise.all(asked);
		expect(writes).toEqual([10_001, 10_009]);
	} finally {
		await Service.close(room.plan);
	}
});

test("a lease refused at once leaves no write behind: the next ask writes again", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let refused = true;
		let writes = 0;
		let store = room.storage.systemInstructions;
		let allow = store.allow.bind(store);
		store.allow = async (lease, channelId, at) => {
			writes++;
			return await allow(lease, channelId, at);
		};
		let quiet = console.error;
		console.error = () => {};
		let queue = new PendingSystemInstructions({
			store,
			lease: () => {
				if (refused) throw new Error("storage lease writer is no longer held");
				return room.lease;
			},
			now: () => new Date(10_000),
			available: async () => false,
			deliver: async () => "done",
		});
		try {
			await expect(queue.allow(room.channel.id, new Date(10_001))).rejects.toThrow(
				"no longer held",
			);
		} finally {
			console.error = quiet;
		}
		refused = false;
		await queue.allow(room.channel.id, new Date(10_002));
		expect(writes).toBe(1);
	} finally {
		await Service.close(room.plan);
	}
});

test("actions that end while the write they asked in is held hand their instructions on with one resume", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let held = Promise.withResolvers<void>();
		let store = room.storage.systemInstructions;
		let allow = store.allow.bind(store);
		let first = true;
		store.allow = async (lease, channelId, at) => {
			if (first) {
				first = false;
				await held.promise;
			}
			return await allow(lease, channelId, at);
		};
		let looked = 0;
		let queue = new PendingSystemInstructions({
			store,
			lease: () => room.lease,
			now: () => new Date(10_000),
			available: async () => {
				looked++;
				return false;
			},
			deliver: async () => "done",
		});
		let id = room.channel.id;
		await Promise.all(
			[1, 2, 3, 4, 5].map(step =>
				queue.during(async requested => requested(id, new Date(10_000 + step)))
			),
		);
		expect(looked).toBe(0);
		held.resolve();
		await Bun.sleep(20);
		expect(looked).toBe(1);
	} finally {
		await Service.close(room.plan);
	}
});

test("an action that ends after the write it asked in has finished hands its instructions on at once", async () => {
	let room = await openPlan("# Notes\n");
	try {
		let looked = 0;
		let queue = new PendingSystemInstructions({
			store: room.storage.systemInstructions,
			lease: () => room.lease,
			now: () => new Date(10_000),
			available: async () => {
				looked++;
				return false;
			},
			deliver: async () => "done",
		});
		let id = room.channel.id;
		await queue.during(async requested => {
			requested(id, new Date(10_001));
			// The action goes on well after its write is done.
			await Bun.sleep(50);
		});
		await Bun.sleep(20);
		expect(looked).toBe(1);
	} finally {
		await Service.close(room.plan);
	}
});
