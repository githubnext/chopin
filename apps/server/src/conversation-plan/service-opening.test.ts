import { describe, expect, test } from "bun:test";
import type { Server } from "bun";
import type {
	Chat as ChatWire,
	ConversationPlan,
	Plan as PlanWire,
	Request,
} from "@chopin/protocol";
import * as Chat from "../chat/service";
import * as Service from "../plan/service";
import { MemoryStorage } from "../storage/memory/adapter";
import { openPlan } from "../testing/plan";
import type { Room } from "../rooms";
import type { Socket, SocketData } from "../wire";
import { createProcessor, type Processor } from "./service";
import * as Jobs from "./jobs";
import { initialState } from "./domain";
import {
	admitFrame,
	answerOpen,
	answerWhenRestored,
	greetJoinedPlan,
	INTAKE_FRAMES,
	inTurn,
	letIn,
	presentAfterAccess,
	publishOpenedPlan,
	readyPlan,
	recoverOpenedPlan,
	restoring,
	stopAnswering,
} from "./service-opening";

function deferred() {
	let resolve!: () => void;
	let promise = new Promise<void>(done => resolve = done);
	return { promise, resolve };
}

async function hosted() {
	let now = new Date("2026-08-13T12:00:00.000Z");
	let storage = new MemoryStorage();
	await storage.users.put({ id: "U_ana", login: "ana", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_test",
		repositoryOwner: "team",
		repositoryName: "demo",
		title: "Demo",
		createdBy: "U_ana",
		now,
	});
	let lease = await storage.leases.acquire("writer", "test", 60_000);
	if (!lease) throw new Error("test lease missing");
	let server = { publish() {} } as unknown as Server<SocketData>;
	let plan = await Service.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: () => {},
	}, server);
	return { channel, storage, server, plan };
}

function socket() {
	let frames: Array<Record<string, unknown>> = [];
	let ws = {
		data: { handle: "ana", principalId: "U_ana" },
		send(value: string) {
			frames.push(JSON.parse(value) as Record<string, unknown>);
		},
	} as unknown as Socket;
	return { ws, frames };
}

function processorFor(plan: Service.Plan, active: () => boolean): Processor {
	return createProcessor({
		plan,
		exclusive: action => Service.exclusive(plan, action),
		persist: () => Service.persistExclusive(plan),
		publish: () => {},
		active,
	});
}

describe("conversation-plan open and join ordering", () => {
	test("failed archive suspension waits for a held opening before reattaching jobs", async () => {
		let context = await hosted();
		let room: { plan?: Service.Plan; opening?: Promise<Service.Plan> } = {};
		let entered = deferred();
		let release = deferred();
		let archiving = true;
		let attachments = 0;
		room.opening = publishOpenedPlan(room, context.plan, async () => {
			entered.resolve();
			await release.promise;
			if (!archiving) attachments++;
		});
		await entered.promise;
		let recovered = Promise.reject(new Error("summary suspension failed")).catch(async () => {
			let opened = await recoverOpenedPlan(room);
			archiving = false;
			if (opened) attachments++;
		});
		await Bun.sleep(2);
		expect(room.plan).toBeUndefined();
		expect(attachments).toBe(0);
		release.resolve();
		await recovered;
		expect(room.plan).toBe(context.plan);
		expect(attachments).toBe(1);
		await Service.close(context.plan);
	});

	test("a joining member sees the durable Planner job queue in the locked snapshot", async () => {
		let context = await hosted();
		context.plan.conversationPlanJobs = Jobs.enqueue([], {
			kind: "heading",
			target: "document",
			trigger: "m1",
		}, "2026-09-25T10:00:00.000Z");
		await Service.persist(context.plan);
		let joiner = socket();
		await greetJoinedPlan(
			context.plan,
			joiner.ws,
			{
				kind: "plan:open",
				ts: 0,
				rid: "open-jobs",
			},
			true,
			() => true,
		);
		expect(joiner.frames.find(frame => frame.kind === "conversation-plan:snapshot")?.jobs)
			.toEqual(context.plan.conversationPlanJobs);
		await Service.close(context.plan);
	});

	test("a child document greets without any Chat frames", async () => {
		let { plan } = await openPlan("# Child\n", { parent: "Root" });
		expect(plan.parentChannelId).toBeDefined();
		// A kept child still holds what its Chat derived; none of it is served.
		plan.conversationPlan = {
			...initialState(),
			threads: [{ id: "t", question: "Quoted from Chat?" }] as never,
		};
		plan.conversationPlanJobs = [{ id: "j" }] as never;
		let joiner = socket();
		await greetJoinedPlan(
			plan,
			joiner.ws,
			{ kind: "plan:open", ts: 0, rid: "open-child" },
			true,
			() => true,
		);
		let kinds = joiner.frames.map(frame => frame.kind);
		expect(kinds).toContain("plan:open");
		expect(kinds.filter(kind => String(kind).startsWith("chat:"))).toEqual([]);
		expect(joiner.frames.find(frame => frame.kind === "conversation-plan:snapshot"))
			.toMatchObject({ state: initialState(), jobs: [] });
		await Service.close(plan);
	});

	test("answers an opener with the restored document only while its open is under way", async () => {
		let { plan } = await openPlan("# Restored\n");
		try {
			let room: Parameters<typeof restoring>[0] = {};
			let answered: string[] = [];
			let opener = (name: string) => () => answered.push(name);
			// The first opener starts the open; a second joins before the document is restored.
			let ready = restoring(room, opener("first"));
			answerWhenRestored(room, opener("second"));
			ready(plan);
			// A third joins after it is restored, while the Chat is read: answered at once.
			answerWhenRestored(room, opener("third"));
			expect(answered).toEqual(["first", "second", "third"]);
			// Once the open has settled, an opener is greeted in full instead, and nothing is kept.
			stopAnswering(room);
			answerWhenRestored(room, opener("late"));
			expect(answered).toEqual(["first", "second", "third"]);
			expect(room).toEqual({});
			// An open that failed before its document was restored leaves no one to answer the next.
			restoring(room, opener("failed"));
			stopAnswering(room);
			restoring(room, opener("next"))(plan);
			expect(answered).toEqual(["first", "second", "third", "next"]);
		} finally {
			await Service.close(plan);
		}
	});

	test("a frame that waited for its document to open is dropped if the socket lost its place meanwhile", async () => {
		let setting = () => {
			let opening = deferred();
			let ws = {
				data: { client: "c", room: "r", canEdit: true },
				close() {},
			} as unknown as Socket;
			let room = {
				id: "r",
				members: new Map([["c", ws]]),
				opening: opening.promise,
			} as unknown as Room;
			let refused: string[] = [];
			let world = { cutting: false, rooms: new Map([["r", room]]), deleting: new Set<string>() };
			let at = {
				cutting: () => world.cutting,
				rooms: (id: string) => world.rooms.get(id),
				deleting: (id: string) => world.deleting.has(id),
				viewer: (kind: string) => kind === "chat:react",
				access: async () => "allowed" as const,
				fail: (_ws: Socket, _rid: string, message: string) => void refused.push(message),
			};
			// Let in after its waits, and checked again as it is handled.
			let edit = async (kind = "plan:update") => {
				let frame = { kind, rid: "x" };
				let room = await admitFrame(ws, frame, at);
				return room && letIn(ws, frame, room, at) ? room : undefined;
			};
			return { opening, ws, room, world, edit, refused };
		};
		// Nothing changed while it waited: it is let in once the document is open.
		let same = setting();
		let waiting = same.edit();
		same.room.opening = undefined;
		same.opening.resolve();
		expect(await waiting).toBe(same.room);
		// Demoted to reading while it waited: refused, as a reader's edit is.
		let demoted = setting();
		waiting = demoted.edit();
		demoted.ws.data.canEdit = false;
		demoted.opening.resolve();
		expect(await waiting).toBeUndefined();
		expect(demoted.refused).toEqual(["repository write access is required"]);
		// A reader's frame (a reaction) is still let in.
		let reader = setting();
		reader.ws.data.canEdit = false;
		waiting = reader.edit("chat:react");
		reader.opening.resolve();
		expect(await waiting).toBe(reader.room);
		// The cut began or the socket closed: dropped, nothing said, as it is sent again to what serves
		// next. The room was replaced, or the socket left it: refused, so nothing waits on it.
		for (
			let [change, refused] of [
				[(it: ReturnType<typeof setting>) => it.world.cutting = true, []],
				[(it: ReturnType<typeof setting>) => it.ws.data.closed = true, []],
				[
					(it: ReturnType<typeof setting>) => it.world.rooms.set("r", { ...it.room } as Room),
					["document is unavailable"],
				],
				[(it: ReturnType<typeof setting>) => it.room.members.delete("c"), [
					"document is unavailable",
				]],
			] as Array<[(it: ReturnType<typeof setting>) => unknown, string[]]>
		) {
			let it = setting();
			waiting = it.edit();
			change(it);
			it.opening.resolve();
			expect(await waiting).toBeUndefined();
			expect(it.refused).toEqual(refused);
		}
		// Who is typing, and where a cursor is, sent while the document opens: dropped at once.
		let fleeting = setting();
		expect(await fleeting.edit("plan:awareness")).toBeUndefined();
		expect(await fleeting.edit("chat:typing")).toBeUndefined();
		// Deleted while it waited: refused as at its arrival.
		let deleted = setting();
		waiting = deleted.edit();
		deleted.world.deleting.add("r");
		deleted.opening.resolve();
		expect(await waiting).toBeUndefined();
		expect(deleted.refused).toEqual(["document is unavailable"]);
		// A closed socket's frame is not even looked at.
		let closed = setting();
		closed.ws.data.closed = true;
		expect(await closed.edit("chat:react")).toBeUndefined();
	});

	test("a socket may have only so many frames waiting to be let in", async () => {
		let holder: { intake?: Promise<void>; waiting?: number; waitingBytes?: number } = {};
		let gate = deferred();
		let take = (size = 10) =>
			inTurn(holder, size, async () => {
				await gate.promise;
				return 1;
			}, async () => {});
		let taken = Array.from({ length: INTAKE_FRAMES }, () => take());
		expect(await take()).toBe(false);
		gate.resolve();
		expect(await Promise.all(taken)).toEqual(taken.map(() => true));
		expect(holder.waiting).toBe(0);
		// And so many bytes of them.
		let big = deferred();
		let first = inTurn(holder, 15 * 1024 * 1024, async () => {
			await big.promise;
			return 1;
		}, async () => {});
		expect(await take(2 * 1024 * 1024)).toBe(false);
		big.resolve();
		expect(await first).toBe(true);
		expect(await take()).toBe(true);
	});

	test("a socket's frames are handled in the order they came, however long each waited to be let in", async () => {
		let holder: { intake?: Promise<void> } = {};
		let events: string[] = [];
		let late = deferred();
		let frame = (name: string, wait?: Promise<void>, admit = true) =>
			inTurn(
				holder,
				1,
				async () => {
					await wait;
					events.push(`admitted ${name}`);
					if (name === "broken") throw new Error("access check failed");
					return admit ? name : undefined;
				},
				async value => {
					events.push(`handling ${value}`);
					await Bun.sleep(5);
					events.push(`handled ${value}`);
				},
			);
		// The first waits longest (a document still opening), the rest not at all.
		let all = [
			frame("first", late.promise),
			frame("refused", undefined, false),
			frame("broken").catch(() => {}),
			frame("second"),
			frame("third"),
		];
		await Bun.sleep(5);
		expect(events).toEqual([]);
		late.resolve();
		await Promise.all(all);
		// Each is let in after the one before has started being handled, and a frame turned away, or
		// whose check failed, holds up nothing.
		expect(events.filter(event => !event.startsWith("handled"))).toEqual([
			"admitted first",
			"handling first",
			"admitted refused",
			"admitted broken",
			"admitted second",
			"handling second",
			"admitted third",
			"handling third",
		]);
	});

	test("an opener gone before its answer is refused where the answer is awaited, never unhandled", async () => {
		let { plan } = await openPlan("# Answered\n");
		let unhandled: unknown[] = [];
		let note = (reason: unknown) => unhandled.push(reason);
		process.on("unhandledRejection", note);
		try {
			let opener = socket();
			let presented = false;
			// The opener leaves while its Chat is still read: the answer is refused before the plan opens,
			// which is when the answer is awaited.
			let answer = answerOpen(
				plan,
				opener.ws,
				{ kind: "plan:open", ts: 0, rid: "open-gone" },
				() => false,
				async () => {
					presented = true;
				},
			);
			await Bun.sleep(10);
			expect(unhandled).toEqual([]);
			expect(presented).toBe(true);
			await expect(answer).rejects.toThrow("document is unavailable");
			expect(opener.frames).toEqual([]);
		} finally {
			process.off("unhandledRejection", note);
			await Service.close(plan);
		}
	});

	test("a send during deferred open waits for processor attachment and commits its pending ID", async () => {
		let context = await hosted();
		let gate = deferred();
		let room: { plan?: Service.Plan; opening?: Promise<Service.Plan> } = {};
		let processor: Processor | undefined;
		room.opening = publishOpenedPlan(room, context.plan, async () => {
			await gate.promise;
			processor = processorFor(context.plan, () => room.plan === context.plan);
		});
		let sender = socket();
		let message: Request<ChatWire.Send> = {
			kind: "chat:send",
			ts: 0,
			rid: "send-1",
			requestId: crypto.randomUUID(),
			text: "Should we use an optional outline?",
			to: "room",
		};
		let sending = (async () => {
			let opened = await readyPlan(room);
			if (!opened) throw new Error("plan did not open");
			await Chat.send(
				{
					chat: opened.chat,
					plan: opened,
					server: context.server,
					room: context.channel.id,
					config: { agent: false } as Chat.Room["config"],
					auth: {} as Chat.Room["auth"],
					claimantSessionId: "session",
					repository: {
						id: "R_test",
						owner: "team",
						name: "demo",
						defaultBranch: "main",
					},
					persist: () => Service.persist(opened),
					commitRoomMessage: entry => processor!.accept(entry),
				},
				sender.ws,
				message,
			);
		})();
		await Bun.sleep(2);
		expect(room.plan).toBeUndefined();
		expect(sender.frames).toEqual([]);
		gate.resolve();
		await Promise.all([room.opening, sending]);
		expect(sender.frames).toContainEqual(expect.objectContaining({
			kind: "chat:send",
			rid: "send-1",
			id: message.requestId,
		}));
		let loaded = await context.storage.collaboration.load(context.channel.id, new Date());
		let sidecar = loaded!.sidecar as Record<string, unknown>;
		expect((sidecar.transcript as ChatWire.Entry[]).map(entry => entry.id)).toEqual([
			message.requestId,
		]);
		expect((sidecar.conversationPlan as { queue: ConversationPlan.QueueItem[] }).queue)
			.toEqual([{ messageId: message.requestId, status: "pending", attempts: 0 }]);
		processor!.stop();
		await Service.close(context.plan);
	});

	for (let fails of [false, true]) {
		test(`joining while a message commit is ${fails ? "failing" : "delayed"} sees only committed state`, async () => {
			let context = await hosted();
			let processor = processorFor(context.plan, () => true);
			let entered = deferred();
			let release = deferred();
			let original = context.storage.collaboration.commit;
			context.storage.collaboration.commit = async input => {
				entered.resolve();
				await release.promise;
				if (fails) throw new Error("storage failed");
				return original(input);
			};
			let accepting = processor.accept({
				id: "message-1",
				author: { kind: "member", handle: "ana" },
				text: "Use an optional outline.",
				ts: 1,
			});
			await entered.promise;
			expect(context.plan.chat.entries.map(entry => entry.id)).toEqual(["message-1"]);
			let joiner = socket();
			let opening: Request<PlanWire.Open.Ask> = {
				kind: "plan:open",
				ts: 0,
				rid: "open-1",
			};
			let greeting = greetJoinedPlan(context.plan, joiner.ws, opening, true, () => true);
			await Bun.sleep(2);
			expect(joiner.frames).toEqual([]);
			release.resolve();
			if (fails) await expect(accepting).rejects.toThrow("storage failed");
			else await accepting;
			await greeting;
			let history = joiner.frames.find(frame => frame.kind === "chat:history")!;
			let snapshot = joiner.frames.find(frame => frame.kind === "conversation-plan:snapshot")!;
			expect((history.entries as ChatWire.Entry[]).map(entry => entry.id))
				.toEqual(fails ? [] : ["message-1"]);
			expect((snapshot.state as { queue: ConversationPlan.QueueItem[] }).queue)
				.toEqual(fails ? [] : [{ messageId: "message-1", status: "pending", attempts: 0 }]);
			context.storage.collaboration.commit = original;
			processor.stop();
			await Service.close(context.plan);
		});
	}

	test("answers plan:open while pictures are held, then sends present only after access while here(), and tolerates picture failures", async () => {
		let context = await openPlan("# Pictures\n\nBody.\n");
		try {
			let opener = socket();
			let holdPictures = Promise.withResolvers<Array<{ login: string; avatarUrl: string }>>();
			let order: string[] = [];

			// 1. plan:open answers immediately without waiting on the held pictures read.
			await answerOpen(
				context.plan,
				opener.ws,
				{ kind: "plan:open", ts: 0, rid: "open-pic-1" },
				() => true,
			);
			expect(opener.frames.map(frame => frame.kind)).toEqual(["plan:open"]);

			// 2. Access is applied, then present runs ahead of history frames when pictures resolve.
			order.push("access-applied");
			let presenting = presentAfterAccess(
				holdPictures.promise,
				() => true,
				people => {
					order.push(`present:${people.map(p => p.login).join(",")}`);
				},
			);
			holdPictures.resolve([{ login: "ana", avatarUrl: "https://example.test/ana.png" }]);
			await presenting;
			expect(order).toEqual(["access-applied", "present:ana"]);

			// 3. A failed pictures read never fails or delays the open.
			let failed = Promise.reject(new Error("users store unavailable"));
			let sentOnFailure = 0;
			await presentAfterAccess(failed, () => true, () => {
				sentOnFailure++;
			});
			expect(sentOnFailure).toBe(0);

			// 4. A socket no longer here() (closed or cutting) when pictures resolve gets nothing.
			let late = Promise.withResolvers<Array<{ login: string; avatarUrl: string }>>();
			let stillHere = true;
			let sentWhenGone = 0;
			let latePresent = presentAfterAccess(late.promise, () => stillHere, () => {
				sentWhenGone++;
			});
			stillHere = false;
			late.resolve([{ login: "ben", avatarUrl: "https://example.test/ben.png" }]);
			await latePresent;
			expect(sentWhenGone).toBe(0);

			// 5. Already-open room (`answered = false`): greetJoinedPlan sends plan:open before
			// awaiting pictures, then sends present ahead of history frames.
			let joiner = socket();
			let joinPictures = Promise.withResolvers<Array<{ login: string; avatarUrl: string }>>();
			let enteredPictures = Promise.withResolvers<void>();
			let joinOrder: string[] = [];
			let greeting = greetJoinedPlan(
				context.plan,
				joiner.ws,
				{ kind: "plan:open", ts: 0, rid: "open-pic-2" },
				true,
				() => true,
				undefined,
				false,
				async () => {
					enteredPictures.resolve();
					await presentAfterAccess(
						joinPictures.promise,
						() => true,
						people => {
							joinOrder.push(`present:${people.map(p => p.login).join(",")}`);
							joiner.frames.push({ kind: "session:people" });
						},
					);
				},
			);
			await enteredPictures.promise;
			// plan:open is already sent while pictures are still held, and history frames have not run.
			expect(joiner.frames.map(frame => frame.kind)).toEqual(["plan:open"]);
			joinPictures.resolve([{ login: "ana", avatarUrl: "https://example.test/ana.png" }]);
			expect(await greeting).toBe(true);
			expect(joinOrder).toEqual(["present:ana"]);
			let kinds = joiner.frames.map(frame => frame.kind);
			expect(kinds.indexOf("plan:open")).toBe(0);
			expect(kinds.indexOf("session:people")).toBe(1);
			expect(kinds.indexOf("chat:history")).toBeGreaterThan(kinds.indexOf("session:people"));
		} finally {
			await Service.close(context.plan);
		}
	});
});
