/**
 * Greeting a socket that opens a document: the document's reply goes first, the event loop turns
 * once, and the rest is read and sent from what is committed by then.
 */
import { describe, expect, spyOn, test } from "bun:test";
import { ulid } from "@chopin/dialect";
import * as Question from "@chopin/question";

import { appendEntries } from "../chat/chronology";
import * as Chat from "../chat/service";
import * as Comments from "../comments/service";
import * as Room from "../plan/room";
import * as Service from "../plan/service";
import * as Questions from "../questions/service";
import { openPlan, seedOpenThread, storedQuestion } from "../testing/plan";
import { initialState } from "./domain";
import { answerPage, greetJoinedPlan } from "./service-opening";

import type { Server } from "bun";
import type {
	Chat as ChatWire,
	Comment as CommentWire,
	Plan as PlanWire,
	Request,
} from "@chopin/protocol";
import type { Socket, SocketData } from "../wire";

type Frame = Record<string, unknown> & { kind: string };

const OPEN: Request<PlanWire.Open.Ask> = { kind: "plan:open", ts: 0, rid: "open" };

function said(text: string, handle = "ana"): ChatWire.Entry {
	return { id: ulid(), author: { kind: "member", handle }, text, ts: 1 };
}

/** A socket that records what it is sent, and runs `sent` after each frame. */
function socket(sent?: (frame: Frame) => void, handle = "ana") {
	let frames: Frame[] = [];
	let ws = {
		data: { handle, principalId: `U_${handle}`, client: `client-${handle}`, room: "room" },
		send(value: string) {
			let frame = JSON.parse(value) as Frame;
			frames.push(frame);
			sent?.(frame);
		},
		publish() {},
	} as unknown as Socket;
	return { ws, frames, kinds: () => frames.map(frame => frame.kind) };
}

/** Every frame but its timestamp, which says when it was sent rather than what it holds. */
function content(frames: Frame[]) {
	return frames.map(({ ts: _ts, ...rest }) => rest);
}

/** The greeting as it was before the event loop's turn: everything in one turn of the queue. */
function inOneTurn(
	opened: Service.Plan,
	ws: Socket,
	conversationPlan: boolean,
): Promise<void> {
	return Service.exclusive(opened, async () => {
		Service.greet(opened, ws, OPEN);
		Questions.greet(opened, ws);
		Comments.greet(opened, ws);
		let child = !!opened.parentChannelId;
		if (!child) Chat.greet(opened.chat, ws);
		if (conversationPlan) {
			ws.send(JSON.stringify({
				kind: "conversation-plan:snapshot",
				ts: 0,
				state: child ? initialState() : opened.conversationPlan,
				jobs: child ? [] : opened.conversationPlanJobs,
			}));
		}
	});
}

function chatRoom(plan: Service.Plan, server: Server<SocketData>): Chat.Room {
	return {
		chat: plan.chat,
		plan,
		server,
		room: plan.id,
		config: { agent: false } as Chat.Room["config"],
		auth: {} as Chat.Room["auth"],
		claimantSessionId: "session",
		repository: { id: "R_test", owner: "owner", name: "repository", defaultBranch: "main" },
		persist: chat => Service.persist(plan, chat),
	};
}

function send(text: string): Request<ChatWire.Send> {
	return {
		kind: "chat:send",
		ts: 0,
		rid: crypto.randomUUID(),
		requestId: crypto.randomUUID(),
		text,
		to: "room",
	};
}

/** The next commit to storage fails, as a write the database refuses does. */
function failNextCommit(storage: Awaited<ReturnType<typeof openPlan>>["storage"]) {
	let original = storage.collaboration.commit;
	storage.collaboration.commit = async () => {
		storage.collaboration.commit = original;
		throw new Error("storage refused the write");
	};
}

describe("greeting a socket that opens a document", () => {
	test("sends the document's reply, lets the event loop turn, then reads and sends the rest", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let turned = false;
		let opener = socket(frame => {
			// Bun reads what other sockets sent on a timer's turn of its event loop, not before.
			if (frame.kind === "plan:open") setTimeout(() => turned = true, 0);
			if (frame.kind === "comment:sync") frame.afterTurn = turned;
		});
		try {
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, true, () => true)).toBe(true);
			expect(opener.kinds()).toEqual([
				"plan:open",
				"comment:sync",
				"chat:history",
				"conversation-plan:snapshot",
			]);
			expect(opener.frames[1]!.afterTurn).toBe(true);
		} finally {
			await Service.close(plan);
		}
	});

	test("sends an opener answered as the document was restored only the rest, once", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let opener = socket();
		let gone = socket(undefined, "ben");
		try {
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, true, () => true, undefined, true))
				.toBe(true);
			expect(opener.kinds()).toEqual([
				"comment:sync",
				"chat:history",
				"conversation-plan:snapshot",
			]);
			// One that left since its answer hears of it through its own close.
			expect(await greetJoinedPlan(plan, gone.ws, OPEN, true, () => false, undefined, true))
				.toBe(false);
			expect(gone.frames).toEqual([]);
		} finally {
			await Service.close(plan);
		}
	});

	test("sends what the one-step greeting sent, when nothing changes in between", async () => {
		let value = Questions.identify({
			questions: [{
				header: "Rollout",
				question: "How should it roll out?",
				multiple: false,
				options: [{ label: "All at once", description: "Everyone on one day." }],
			}],
		});
		let single = Question.decision(value);
		let { plan } = await openPlan("# Release\n\nBody text for the comment.\n", {
			questions: [{
				id: "w1",
				definition: value,
				status: "reopened",
				origin: "conversation",
				history: [{ choices: [value.questions[0]!.options[0]!.id], owner: "ana", at: 1 }],
				optionOrigins: {},
				editors: [],
			}],
			openQuestions: [{
				id: "w1",
				definition: single,
				widget: "w1",
				model: storedQuestion(single),
				revision: 0,
			}],
		});
		seedOpenThread(plan, 1);
		appendEntries(plan.chat, said("Ready to ship."), said("Not yet.", "ben"));
		let { plan: child } = await openPlan("# Child\n", { parent: "Root" });
		try {
			for (
				let [opened, conversationPlan] of [[plan, true], [plan, false], [child, true]] as const
			) {
				let before = socket();
				let after = socket();
				await inOneTurn(opened, before.ws, conversationPlan);
				await greetJoinedPlan(opened, after.ws, OPEN, conversationPlan, () => true);
				expect(content(after.frames)).toEqual(content(before.frames));
			}
			let kinds = socket();
			await greetJoinedPlan(plan, kinds.ws, OPEN, true, () => true);
			expect(kinds.kinds()).toEqual([
				"plan:open",
				"question:metas",
				"question:sync",
				"comment:sync",
				"chat:history",
				"conversation-plan:snapshot",
			]);
		} finally {
			await Service.close(plan);
			await Service.close(child);
		}
	});

	test("answers another socket's request between a document's reply and its Chat history", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		for (let index = 0; index < 50; index++) appendEntries(plan.chat, said(`Note ${index}.`));
		// The order the server sent in, whatever order the two client sockets read in.
		let sent: string[] = [];
		let greeting = Promise.withResolvers<boolean>();
		let server = Bun.serve<{ handle: string; principalId: string }>({
			port: 0,
			fetch(request, server) {
				let data = { handle: "ana", principalId: "U_ana" };
				return server.upgrade(request, { data }) ? undefined : new Response(null, { status: 400 });
			},
			websocket: {
				message(ws, message) {
					if (message === "ping") {
						sent.push("other session:ping");
						return void ws.send(JSON.stringify({ kind: "session:ping" }));
					}
					let opener = {
						data: ws.data,
						send(value: string, compress?: boolean) {
							sent.push(`opener ${JSON.parse(value).kind}`);
							return ws.send(value, compress);
						},
					} as unknown as Socket;
					greeting.resolve(greetJoinedPlan(plan, opener, OPEN, false, () => true));
				},
			},
		});
		let sockets: WebSocket[] = [];
		try {
			let connect = () =>
				new Promise<WebSocket>(resolve => {
					let ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
					sockets.push(ws);
					ws.addEventListener("open", () => resolve(ws), { once: true });
				});
			let opener = await connect();
			let other = await connect();
			let answered = new Promise<void>(resolve => {
				other.addEventListener("message", () => resolve(), { once: true });
			});
			opener.send("open");
			other.send("ping");
			await answered;
			expect(await greeting.promise).toBe(true);
			expect(sent).toEqual([
				"opener plan:open",
				"other session:ping",
				"opener comment:sync",
				"opener chat:history",
			]);
		} finally {
			for (let ws of sockets) ws.close();
			server.stop(true);
			await Service.close(plan);
		}
	});

	test("serves another socket while a 5,000-message Chat opens, sending the opener its newest page", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		for (let index = 0; index < 5000; index++) {
			appendEntries(plan.chat, said(`Note ${index}: ${"the rollout plan ".repeat(20)}`));
		}
		let sent: string[] = [];
		let history: { entries: ChatWire.Entry[]; more?: true } | undefined;
		let greeting = Promise.withResolvers<boolean>();
		let server = Bun.serve<{ handle: string; principalId: string; chatPages: true }>({
			port: 0,
			fetch(request, server) {
				let data = { handle: "ana", principalId: "U_ana", chatPages: true as const };
				return server.upgrade(request, { data }) ? undefined : new Response(null, { status: 400 });
			},
			websocket: {
				message(ws, message) {
					if (message === "ping") {
						sent.push("other session:ping");
						return void ws.send(JSON.stringify({ kind: "session:ping" }));
					}
					let opener = {
						data: ws.data,
						send(value: string, compress?: boolean) {
							let frame = JSON.parse(value) as Frame;
							sent.push(`opener ${frame.kind}`);
							if (frame.kind === "chat:history") history = frame as unknown as typeof history;
							return ws.send(value, compress);
						},
					} as unknown as Socket;
					greeting.resolve(greetJoinedPlan(plan, opener, OPEN, false, () => true));
				},
			},
		});
		let sockets: WebSocket[] = [];
		try {
			let connect = () =>
				new Promise<WebSocket>(resolve => {
					let ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
					sockets.push(ws);
					ws.addEventListener("open", () => resolve(ws), { once: true });
				});
			let opener = await connect();
			let other = await connect();
			let answered = new Promise<void>(resolve => {
				other.addEventListener("message", () => resolve(), { once: true });
			});
			opener.send("open");
			other.send("ping");
			await answered;
			expect(await greeting.promise).toBe(true);
			expect(sent.indexOf("other session:ping")).toBeLessThan(sent.indexOf("opener chat:history"));
			// What the opener was sent, and all that was built for it, is the newest page.
			expect(history!.entries).toHaveLength(200);
			expect(history!.entries.at(-1)!.text).toStartWith("Note 4999:");
			expect(history!.more).toBe(true);
		} finally {
			for (let ws of sockets) ws.close();
			server.stop(true);
			await Service.close(plan);
		}
	});

	test("sends nothing after the reply to a socket that left while it was on its way", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let present = true;
		let opener = socket(frame => {
			if (frame.kind === "plan:open") setTimeout(() => present = false, 0);
		});
		try {
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, true, () => present)).toBe(false);
			expect(opener.kinds()).toEqual(["plan:open"]);
			// The document's queue is free again.
			expect(await Service.exclusive(plan, async () => "next")).toBe("next");
		} finally {
			await Service.close(plan);
		}
	});

	test("greets a reconnecting socket in full while its old socket's greeting stops after the reply", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let member: Socket | undefined;
		let reconnected = socket();
		let old = socket(frame => {
			// The connection drops as the reply arrives, and the browser connects again at once.
			if (frame.kind === "plan:open") member = reconnected.ws;
		});
		member = old.ws;
		try {
			let [first, second] = await Promise.all([
				greetJoinedPlan(plan, old.ws, OPEN, true, () => member === old.ws),
				(async () => {
					while (member !== reconnected.ws) await Bun.sleep(0);
					return greetJoinedPlan(plan, reconnected.ws, OPEN, true, () => member === reconnected.ws);
				})(),
			]);
			expect([first, second]).toEqual([false, true]);
			expect(old.kinds()).toEqual(["plan:open"]);
			expect(reconnected.kinds()).toEqual([
				"plan:open",
				"comment:sync",
				"chat:history",
				"conversation-plan:snapshot",
			]);
		} finally {
			await Service.close(plan);
		}
	});

	test("greets two sockets that open at once, each in full and in order", async () => {
		let { plan } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let ana = socket(undefined, "ana");
		let ben = socket(undefined, "ben");
		try {
			let greeted = await Promise.all([
				greetJoinedPlan(plan, ana.ws, OPEN, true, () => true),
				greetJoinedPlan(plan, ben.ws, OPEN, true, () => true),
			]);
			expect(greeted).toEqual([true, true]);
			for (let opener of [ana, ben]) {
				expect(opener.kinds()).toEqual([
					"plan:open",
					"comment:sync",
					"chat:history",
					"conversation-plan:snapshot",
				]);
			}
			expect(content(ben.frames)).toEqual(content(ana.frames));
		} finally {
			await Service.close(plan);
		}
	});

	test("an edit made while the greeting waits commits before the rest, and reaches the socket between them", async () => {
		let { plan, server } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		// The socket joined the room's broadcasts before it asked to open, as a room socket does.
		let heard: Frame[] = [];
		(server as { publish: (topic: string, value: string) => void }).publish = (_topic, value) =>
			void heard.push(JSON.parse(value) as Frame);
		let editing: Promise<void> | undefined;
		let opener = socket(frame => {
			heard.push(frame);
			if (frame.kind !== "plan:open") return;
			// Someone edits while the greeting waits for the event loop.
			editing = Service.exclusive(plan, async () => {
				let mutation = Room.insertDecision(plan.document, {
					id: ulid(),
					quote: "Body.",
					by: "ana",
					at: "2026-08-13T12:00:00.000Z",
					notes: [{ by: "ana", text: "Ship it." }],
				});
				await Service.publish(plan, server, plan.id, mutation!);
			});
		});
		try {
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, false, () => true)).toBe(true);
			await editing;
			let kinds = heard.map(frame => frame.kind);
			let reply = heard.find(frame => frame.kind === "plan:open")!;
			let update = heard.find(frame => frame.kind === "plan:update")!;
			expect(kinds.indexOf("plan:open")).toBe(0);
			expect(kinds.indexOf("plan:update")).toBeLessThan(kinds.indexOf("comment:sync"));
			expect(kinds.at(-1)).toBe("chat:history");
			expect(update.seq).toBe((reply.seq as number) + 1);
			expect(Service.source(plan)).toContain("<Decision");
		} finally {
			await Service.close(plan);
		}
	});

	test("a message sent while the greeting waits is in the history only once it is saved", async () => {
		let { plan, server, storage } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let heard: Frame[] = [];
		(server as { publish: (topic: string, value: string) => void }).publish = (_topic, value) =>
			void heard.push(JSON.parse(value) as Frame);
		let sender = socket(undefined, "ben");
		let sending: Promise<void> | undefined;
		let greet = async (message: Request<ChatWire.Send>, fails: boolean) => {
			heard.length = 0;
			sending = undefined;
			let opener = socket(frame => {
				heard.push(frame);
				if (frame.kind !== "plan:open") return;
				if (fails) failNextCommit(storage);
				sending = Chat.send(chatRoom(plan, server), sender.ws, message);
			});
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, false, () => true)).toBe(true);
			await sending;
			let history = heard.find(frame => frame.kind === "chat:history")!;
			return (history.entries as ChatWire.Entry[]).map(entry => entry.text);
		};
		try {
			// Refused by storage: never shown to the opener, which is told nothing of it.
			let refused = send("This one is not saved.");
			expect(await greet(refused, true)).toEqual(["Ready to ship."]);
			expect(heard.some(frame => frame.kind === "chat:message")).toBe(false);
			expect(plan.chat.entries.map(entry => entry.text)).toEqual(["Ready to ship."]);
			// Saved: told to the room, then in the history.
			let kept = send("This one is saved.");
			expect(await greet(kept, false)).toEqual(["Ready to ship.", "This one is saved."]);
			let kinds = heard.map(frame => frame.kind);
			expect(kinds.indexOf("chat:message")).toBeGreaterThan(kinds.indexOf("plan:open"));
			expect(kinds.indexOf("chat:message")).toBeLessThan(kinds.indexOf("chat:history"));
		} finally {
			await Service.close(plan);
		}
	});

	test("a page asked for while a message is saved has it only once it is saved", async () => {
		let { plan, server, storage } = await openPlan("# Release\n\nBody.\n");
		appendEntries(plan.chat, said("Ready to ship."));
		let sender = socket(undefined, "ben");
		let place = { before: plan.chat.entries[0]!.id, time: Number.MAX_SAFE_INTEGER };
		let page = async (message: Request<ChatWire.Send>, fails: boolean) => {
			let reader = socket();
			if (fails) failNextCommit(storage);
			// The page is asked for as the message's save reaches storage.
			let commit = storage.collaboration.commit;
			let answered: Promise<boolean> | undefined;
			storage.collaboration.commit = input => {
				storage.collaboration.commit = commit;
				answered = answerPage(
					plan,
					reader.ws,
					{ kind: "chat:page", ts: 0, rid: "page", ...place },
					() => true,
				);
				return commit(input);
			};
			await Chat.send(chatRoom(plan, server), sender.ws, message);
			expect(await answered).toBe(true);
			let reply = reader.frames.find(frame => frame.kind === "chat:page")!;
			return (reply.entries as ChatWire.Entry[]).map(entry => entry.text);
		};
		try {
			expect(await page(send("This one is not saved."), true)).toEqual(["Ready to ship."]);
			expect(await page(send("This one is saved."), false))
				.toEqual(["Ready to ship.", "This one is saved."]);
			// A socket or room gone meanwhile is sent nothing.
			let gone = socket();
			expect(
				await answerPage(
					plan,
					gone.ws,
					{ kind: "chat:page", ts: 0, rid: "p", ...place },
					() => false,
				),
			).toBe(false);
			expect(gone.frames).toEqual([]);
		} finally {
			await Service.close(plan);
		}
	});

	test("a comment resolved while the greeting waits stays open for the opener when its save fails", async () => {
		let { plan, server, storage } = await openPlan("# Release\n\nBody text for the comment.\n");
		let thread = seedOpenThread(plan, 1);
		await Service.persist(plan);
		let resolver = socket(undefined, "ben");
		let logged = spyOn(console, "error").mockImplementation(() => {});
		let resolving: Promise<void> | undefined;
		let opener = socket(frame => {
			if (frame.kind !== "plan:open") return;
			failNextCommit(storage);
			let ask: Request<CommentWire.Resolve.Ask> = {
				kind: "comment:resolve",
				ts: 0,
				rid: "resolve",
				id: thread,
			};
			resolving = Comments.resolve(plan, server, plan.id, resolver.ws, ask);
		});
		try {
			expect(await greetJoinedPlan(plan, opener.ws, OPEN, false, () => true)).toBe(true);
			await resolving;
			expect(resolver.kinds()).toEqual(["session:error"]);
			let sync = opener.frames.find(frame => frame.kind === "comment:sync")!;
			expect(
				(sync.threads as Array<{ id: string; status: string }>).map(item => [item.id, item.status]),
			)
				.toEqual([[thread, "open"]]);
			expect(plan.threads.get(thread)?.status).toBe("open");
		} finally {
			logged.mockRestore();
			await Service.close(plan);
		}
	});
});
