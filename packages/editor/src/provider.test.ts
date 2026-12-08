/**
 * Opening the document, when something beside it is broken.
 *
 * A plan is the point of the room; anchors decorate it. Resolving them used to
 * happen between applying the document and declaring it synced, so anything
 * that threw while working out where a decision pointed skipped the emit — and
 * because `connect` is started and forgotten, the editor stayed locked for the
 * rest of the session with nothing said about it anywhere.
 *
 * These pin the ordering and the guard. Painting is not tested: it needs real
 * layout, and happy-dom returns zero for every measurement.
 */

import { hasPendingWork } from "@chopin/protocol/pending-work";
import { afterEach, describe, expect, it, jest } from "bun:test";
import * as Y from "yjs";

import { PlanProvider } from "./provider";

import type { Plan } from "@chopin/protocol";
import type { EarlyOpen, Transport, Unsubscribe } from "./transport";

/** base64 of an empty Yjs update, which is what an empty plan opens with. */
function emptyUpdate(): string {
	let update = Y.encodeStateAsUpdate(new Y.Doc());
	let binary = "";
	for (let byte of update) binary += String.fromCharCode(byte);
	return btoa(binary);
}

const EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8YJ";

function reply(epoch = EPOCH): Plan.Open.Reply {
	return {
		kind: "plan:open",
		ts: 0,
		epoch,
		seq: 1,
		update: emptyUpdate(),
		revision: 1,
		anchors: [],
		threads: [],
		prose: [],
		limits: { source: 1_000, update: 1_000, depth: 10 },
	};
}

/**
 * A transport that answers `plan:open` and records what was asked of it.
 *
 * `connected` is settable, because the thing being tested is what happens when
 * a socket has not finished its handshake by the time something mounts against
 * it — and refuses the request the way the real one does.
 */
function wire(open = true): Transport & {
	sent: string[];
	asked: object[];
	up: boolean;
	epoch: string;
	emit: (kind: string, frame: unknown) => void;
} {
	let sent: string[] = [];
	let asked: object[] = [];
	let handlers = new Map<string, Set<(frame: never) => void>>();

	return {
		sent,
		asked,
		up: open,
		epoch: EPOCH,
		get connected(): boolean {
			return this.up;
		},
		on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
			let set = handlers.get(kind);
			if (!set) handlers.set(kind, set = new Set());
			set.add(handler as (frame: never) => void);
			return () => set!.delete(handler as (frame: never) => void);
		},
		emit(kind: string, frame: unknown) {
			for (let handler of handlers.get(kind) ?? []) handler(frame as never);
		},
		send(kind: string) {
			sent.push(kind);
		},
		ask<T>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
			if (!this.up) return Promise.reject(new Error("not connected"));
			sent.push(kind);
			asked.push(payload);
			if (kind === "plan:open") return Promise.resolve(reply(this.epoch) as T);
			return Promise.resolve(undefined as T);
		},
	};
}

function quietly<T>(run: () => T): T {
	let complain = console.error;
	console.error = () => {};
	try {
		return run();
	} finally {
		console.error = complain;
	}
}

describe("opening the plan", () => {
	it("declares the document synced", async () => {
		let synced: boolean[] = [];
		let provider = new PlanProvider({ wire: wire(), doc: new Y.Doc() });
		provider.on("sync", value => synced.push(value));

		await provider.connect();

		expect(synced).toContain(true);
	});

	/**
	 * The ordering that matters: a throw from anchors resolution must arrive
	 * after the document is usable, not instead of it.
	 */
	it("stays usable when working out where decisions point throws", async () => {
		let synced: boolean[] = [];
		let provider = new PlanProvider({
			wire: wire(),
			doc: new Y.Doc(),
			onAnchors() {
				throw new Error("could not resolve");
			},
		});
		provider.on("sync", value => synced.push(value));

		await quietly(async () => {
			await expect(provider.connect()).resolves.toBeUndefined();
		});

		expect(synced).toContain(true);
	});

	it("hands over the anchors it was given", async () => {
		let seen: Array<{ widgets: unknown[]; threads: unknown[]; prose: unknown[] }> = [];
		let provider = new PlanProvider({
			wire: wire(),
			doc: new Y.Doc(),
			onAnchors: snapshot => seen.push(snapshot),
		});

		await provider.connect();

		expect(seen).toHaveLength(1);
		expect(seen[0]).toEqual({ widgets: [], threads: [], prose: [] });
	});

	it("passes current-epoch prose snapshots through and drops stale ones", async () => {
		let transport = wire();
		let seen: Array<{ widgets: unknown[]; threads: unknown[]; prose: unknown[] }> = [];
		let provider = new PlanProvider({
			wire: transport,
			doc: new Y.Doc(),
			onAnchors: snapshot => seen.push(snapshot),
		});
		await provider.connect();
		let prose: Plan.ProseAnchors = {
			widget: "card-a",
			anchors: [],
			orphaned: true,
		};
		transport.emit(
			"plan:anchors",
			{
				kind: "plan:anchors",
				ts: 0,
				epoch: "old-epoch",
				widgets: [],
				threads: [],
				prose: [prose],
			} satisfies Plan.Anchors,
		);
		expect(seen).toHaveLength(1);
		transport.emit(
			"plan:anchors",
			{
				kind: "plan:anchors",
				ts: 0,
				epoch: reply().epoch,
				widgets: [],
				threads: [],
				prose: [prose],
			} satisfies Plan.Anchors,
		);
		expect(seen.at(-1)?.prose).toEqual([prose]);
	});

	it("treats a pre-prose anchors frame as an empty prose snapshot", async () => {
		let transport = wire();
		let seen: Array<{ prose: Plan.ProseAnchors[] }> = [];
		let provider = new PlanProvider({
			wire: transport,
			doc: new Y.Doc(),
			onAnchors: snapshot => seen.push(snapshot),
		});
		await provider.connect();

		transport.emit("plan:anchors", {
			kind: "plan:anchors",
			ts: 0,
			epoch: reply().epoch,
			widgets: [],
			threads: [],
		} as unknown as Plan.Anchors);

		expect(seen.at(-1)?.prose).toEqual([]);
	});

	/**
	 * `connect` is started and forgotten, so a rejection has nowhere to go.
	 * Whoever started it says so instead, and the chrome stops claiming the
	 * plan is still loading.
	 */
	/**
	 * The bug this exists for.
	 *
	 * A socket comes up on its own schedule and the editor mounts on React's;
	 * nothing makes the two coincide. Opening against a handshake that has not
	 * finished used to reject once and never be tried again, leaving the editor
	 * locked for the session with the chrome still claiming to be loading.
	 */
	it("waits rather than failing when the socket is not up yet", async () => {
		let transport = wire(false);
		let synced: boolean[] = [];
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		provider.on("sync", value => synced.push(value));

		await expect(provider.connect()).resolves.toBeUndefined();

		expect(transport.sent).toEqual([]);
		expect(synced).not.toContain(true);
	});

	it("opens as soon as the socket comes up", async () => {
		let transport = wire(false);
		let synced: boolean[] = [];
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		provider.on("sync", value => synced.push(value));
		await provider.connect();

		transport.up = true;
		await provider.resume();

		expect(transport.sent).toEqual(["plan:open"]);
		expect(synced).toContain(true);
	});

	it("stays quiet on a connection that never comes up", async () => {
		let transport = wire(false);
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		await provider.connect();

		await provider.resume();
		await provider.resume();

		expect(transport.sent).toEqual([]);
	});

	/**
	 * The second half of the same gap. `#open` is the only thing that asks for
	 * what was missed and the only thing that replays the outbox, so a
	 * reconnect that does not re-open leaves the editor unlocked over a
	 * document quietly short of everybody else's edits.
	 */
	it("asks again after a reconnect, for only what it missed", async () => {
		let transport = wire();
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		await provider.connect();

		await provider.resume();

		expect(transport.sent).toEqual(["plan:open", "plan:open"]);
		// The second carries what it already has, so the server replies with
		// the difference rather than the whole document.
		expect(transport.asked[1]).toMatchObject({
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
			vector: expect.any(String),
		});
	});

	/*
	 * The server rebuilt the document while this client was away, so it never
	 * heard the reset. Merging the new state into the old document kept edits
	 * nobody else had, and every later edit was acknowledged but never applied.
	 */
	it("rebuilds rather than merges when the epoch rotated while it was away", async () => {
		let transport = wire();
		let doc = new Y.Doc();
		let resets: Array<[string, boolean]> = [];
		let provider = new PlanProvider({
			wire: transport,
			doc,
			onReset: (reason, lost) => resets.push([reason, lost]),
		});
		await provider.connect();

		transport.up = false;
		doc.getText("plan").insert(0, "typed during a blip");
		transport.up = true;
		transport.epoch = "01K0N4TR8K7JGM4R1J7PW4R8Z0";
		transport.sent.length = 0;
		await provider.resume();

		expect(resets).toEqual([["replaced", true]]);
		// Nothing from the old history is replayed into the new one.
		expect(transport.sent).toEqual(["plan:open"]);
		expect(provider.synced).toBe(false);
	});

	it("says nothing was lost when a rotated epoch finds the outbox empty", async () => {
		let transport = wire();
		let resets: boolean[] = [];
		let provider = new PlanProvider({
			wire: transport,
			doc: new Y.Doc(),
			onReset: (_, lost) => resets.push(lost),
		});
		await provider.connect();

		transport.epoch = "01K0N4TR8K7JGM4R1J7PW4R8Z0";
		await provider.resume();

		expect(resets).toEqual([false]);
	});

	it("does not ask twice while an open is already in flight", async () => {
		let transport = wire();
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		await provider.connect();
		transport.sent.length = 0;

		await Promise.all([provider.resume(), provider.resume(), provider.resume()]);

		expect(transport.sent).toEqual(["plan:open"]);
	});

	/*
	 * The page asks for its document as it starts, before any editor exists, and the connection holds
	 * whatever arrives after the reply until the editor has applied it.
	 */
	it("takes the open asked before it existed, and lets what followed it through once applied", async () => {
		let transport = wire();
		let events: string[] = [];
		let early: EarlyOpen<never> | undefined = {
			reply: Promise.resolve(reply() as never),
			done: () => events.push("done"),
			again: () => events.push("again"),
		};
		transport.takeOpen = <T>() => {
			let taken = early as EarlyOpen<T> | undefined;
			early = undefined;
			return taken;
		};
		let provider = new PlanProvider({ wire: transport, doc: new Y.Doc() });
		provider.on("sync", synced => events.push(synced ? "synced" : "unsynced"));

		await provider.connect();

		expect(transport.sent).not.toContain("plan:open");
		expect(events).toEqual(["synced", "done"]);
	});

	it("lets what followed an early reply through when a reset made it give the reply up", async () => {
		let transport = wire();
		let answer = Promise.withResolvers<Plan.Open.Reply>();
		let done = 0;
		let early: EarlyOpen<never> | undefined = {
			reply: answer.promise as Promise<never>,
			done: () => done++,
			again: () => {
				throw new Error("offered again");
			},
		};
		transport.takeOpen = <T>() => {
			let taken = early as EarlyOpen<T> | undefined;
			early = undefined;
			return taken;
		};
		let resets: string[] = [];
		let provider = new PlanProvider({
			wire: transport,
			doc: new Y.Doc(),
			onReset: reason => resets.push(reason),
		});

		let opening = provider.connect();
		// The room was rebuilt before the reply was read.
		transport.emit("plan:reset", { kind: "plan:reset", ts: 0, epoch: EPOCH, reason: "replaced" });
		answer.resolve(reply());
		await opening;

		expect(resets).toEqual(["replaced"]);
		expect(done).toBe(1);
		expect(provider.synced).toBe(false);
		expect(transport.sent).not.toContain("plan:open");

		// What opens it next asks for itself.
		await provider.resume();
		expect(transport.sent).toEqual(["plan:open"]);
		expect(provider.synced).toBe(true);
	});

	it("can be told it failed, so the chrome does not say loading forever", () => {
		let states: Array<{ status: string; message?: string }> = [];
		let provider = new PlanProvider({ wire: wire(), doc: new Y.Doc() });
		provider.on("status", value => states.push(value));

		provider.fail("the plan could not be opened");

		expect(states).toContainEqual({
			status: "failed",
			message: "the plan could not be opened",
		});
	});
});

/**
 * A server that applies, acknowledges and relays updates, and drops some
 * without a word, as the real one does past its rate limit.
 *
 * The plan service accepts at most 200 updates a second from one socket and
 * silently ignores the rest. A dropped update also strands every later one
 * from the same client, because Yjs holds an update whose predecessor never
 * arrived instead of integrating it.
 */
function server(drop: (index: number) => boolean) {
	let doc = new Y.Doc();
	let transport = wire();
	let received: Array<{ id: string; bytes: number; rid: string }> = [];
	let delivered = 0;
	let send = transport.send;
	let room = {
		doc,
		transport,
		received,
		drop,
		get delivered() {
			return delivered;
		},
	};
	transport.send = (kind: string, payload: Record<string, unknown> = {}) => {
		send.call(transport, kind);
		if (kind !== "plan:update") return;
		let binary = atob(payload.update as string);
		let update = Uint8Array.from(binary, char => char.charCodeAt(0));
		received.push({
			id: payload.id as string,
			bytes: update.byteLength,
			rid: payload.rid as string,
		});
		if (room.drop(received.length - 1)) return;
		delivered++;
		Y.applyUpdate(doc, update);
		transport.emit("plan:ack", { kind: "plan:ack", id: payload.id });
	};
	return room;
}

function typing(doc: Y.Doc, count: number) {
	let text = doc.getText("typed");
	for (let i = 0; i < count; i++) text.insert(text.length, "x");
}

describe("delivering local edits", () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it("does not send faster than the server accepts", async () => {
		jest.useFakeTimers();
		// Past 200 a second the real server drops the rest.
		let room = server(() => room.delivered >= 200);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 300);
		jest.advanceTimersByTime(1_000);

		expect(room.doc.getText("typed").toString()).toBe("x".repeat(300));
		expect(room.delivered).toBeLessThan(200);
	});

	it("resends an edit the server never acknowledged", async () => {
		jest.useFakeTimers();
		let room = server(index => index === 0);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		jest.advanceTimersByTime(100);
		typing(doc, 1);
		jest.advanceTimersByTime(100);
		// The second keystroke arrived but cannot be applied without the first.
		expect(room.doc.getText("typed").toString()).toBe("");

		jest.advanceTimersByTime(10_000);
		expect(room.doc.getText("typed").toString()).toBe("xx");
	});

	it("holds the page from reloading while an edit is unacknowledged, and lets go once it is", async () => {
		jest.useFakeTimers();
		let room = server(index => index === 0);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		expect(provider.unsaved).toBe(false);

		typing(doc, 1);
		jest.advanceTimersByTime(100);
		expect(provider.unsaved).toBe(true);
		expect(hasPendingWork()).toBe(true);

		// The resend is acknowledged.
		jest.advanceTimersByTime(10_000);
		expect(provider.unsaved).toBe(false);
	});

	it("reports an unacknowledged outbox until its last edit is acknowledged", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		let pending: boolean[] = [];
		provider.on("unsaved", value => pending.push(value));
		await provider.connect();

		typing(doc, 1);
		jest.advanceTimersByTime(20);
		typing(doc, 1);
		let [first, second] = room.received.map(entry => entry.id);
		expect(pending).toEqual([true]);
		room.transport.emit("plan:ack", { kind: "plan:ack", id: first });
		room.transport.emit("plan:ack", { kind: "plan:ack", id: first });
		expect(pending).toEqual([true]);
		room.transport.emit("plan:ack", { kind: "plan:ack", id: second });
		expect(pending).toEqual([true, false]);
		provider.disconnect();
	});

	it("reports a discarded outbox only after reporting that edits were lost", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let events: string[] = [];
		let provider = new PlanProvider({
			wire: room.transport,
			doc,
			onReset: (_reason, lost) => events.push(`lost:${lost}`),
		});
		provider.on("unsaved", value => events.push(`unsaved:${value}`));
		await provider.connect();
		typing(doc, 2);
		room.transport.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YK",
			reason: "rebuilt",
		});
		expect(events).toEqual(["unsaved:true", "lost:true", "unsaved:false"]);
		provider.disconnect();
	});

	it("leaves acknowledged edits alone", async () => {
		jest.useFakeTimers();
		let room = server(() => false);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		jest.advanceTimersByTime(10_000);

		expect(room.delivered).toBe(1);
	});

	it("backs off and then stops resending an edit nobody acknowledges", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		// Sent at once, resent at 4s, then at 8s, 16s and 32s.
		jest.advanceTimersByTime(7_000);
		expect(room.received).toHaveLength(2);
		jest.advanceTimersByTime(7_000);
		expect(room.received).toHaveLength(3);

		jest.advanceTimersByTime(10 * 60_000);
		expect(room.received).toHaveLength(5);
	});

	it("does not repeat an edit the server refused", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		// Too large, in the real server: refused without rotating the epoch.
		jest.advanceTimersByTime(100);
		room.transport.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
			reason: "rebuilt",
		});
		jest.advanceTimersByTime(10 * 60_000);
		expect(room.received).toHaveLength(1);

		// What is typed after it waits for the next open, which sends it after what was refused.
		typing(doc, 1);
		jest.advanceTimersByTime(10 * 60_000);

		expect(room.received).toHaveLength(1);
	});

	it("tries again on the same connection, in order and less often each time, after a build refuses an edit", async () => {
		jest.useFakeTimers();
		let building = true;
		let room = server(() => building);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		// The server refuses each update it gets while the build runs.
		let refuse = () => {
			for (let frame of room.received.slice(refused)) {
				room.transport.emit("session:error", {
					kind: "session:error",
					message: "implementation is active",
					rid: frame.rid,
				});
			}
			refused = room.received.length;
		};
		let refused = 0;

		text.insert(0, "a");
		refuse();
		text.insert(1, "b");
		jest.advanceTimersByTime(1_900);
		expect(room.received).toHaveLength(1);
		jest.advanceTimersByTime(200);
		expect(room.received).toHaveLength(2);
		refuse();
		jest.advanceTimersByTime(3_900);
		expect(room.received).toHaveLength(2);
		jest.advanceTimersByTime(200);
		expect(room.received).toHaveLength(3);
		refuse();

		// The build ends: the next try is let in and saves both, in the order they were made.
		building = false;
		jest.advanceTimersByTime(8_000);
		expect(provider.unsaved).toBe(false);
		expect(room.doc.getText("typed").toString()).toBe("ab");
	});

	it("counts what may still wait in the intake when it tries again after a build's refusal", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		// Edits of 1 MiB, none acknowledged: the window takes a few, and the rest wait.
		for (let i = 0; i < 8; i++) {
			text.insert(text.length, String.fromCharCode(97 + i).repeat(1024 * 1024));
			jest.advanceTimersByTime(20);
		}
		let sent = room.received.length;
		expect(sent).toBeLessThan(8);

		// The first is refused; those sent after it may still wait in the intake when it tries again.
		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[0]!.rid,
		});
		jest.advanceTimersByTime(2_100);

		expect(room.received.length).toBeGreaterThan(sent);
		let waiting = room.received.slice(1).reduce((sum, frame) => sum + frame.bytes, 0);
		expect(waiting).toBeLessThanOrEqual(4 * 1024 * 1024);
		let rids = room.received.map(frame => frame.rid);
		expect(new Set(rids).size).toBe(rids.length);
	});

	it("doesn't try again once the server refuses the same edit for good", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		typing(doc, 1);
		jest.advanceTimersByTime(20);

		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[0]!.rid,
		});
		// Too large, in the real server: refused without rotating the epoch.
		room.transport.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
			reason: "rebuilt",
		});
		jest.advanceTimersByTime(10 * 60_000);

		expect(room.received).toHaveLength(1);
	});

	it("doesn't try again after a refusal for good, even when a build refuses another edit after it", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		typing(doc, 1);
		jest.advanceTimersByTime(20);
		typing(doc, 1);
		jest.advanceTimersByTime(20);
		expect(room.received).toHaveLength(2);

		// Too large, in the real server: refused without rotating the epoch. Then a build starts.
		room.transport.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YJ",
			reason: "rebuilt",
		});
		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[1]!.rid,
		});
		jest.advanceTimersByTime(10 * 60_000);

		expect(room.received).toHaveLength(2);
	});

	it("sends more of the queue when an update sent before a retry is let in, though the retry merged it", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		// 64 edits of 2 KiB fill the window by its count of frames.
		for (let i = 0; i < 64; i++) {
			text.insert(text.length, "x".repeat(2048));
			jest.advanceTimersByTime(20);
		}
		expect(room.received).toHaveLength(64);

		// The first is refused, and the retry merges the rest into a few updates, sending one into the
		// last room in the window.
		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[0]!.rid,
		});
		jest.advanceTimersByTime(2_100);
		let sent = room.received.length;

		// The server lets in the second edit, sent before the retry.
		room.transport.emit("plan:ack", { kind: "plan:ack", id: room.received[1]!.id });
		jest.advanceTimersByTime(20);

		expect(room.received.length).toBe(sent + 1);
	});

	it("goes on sending when another request is refused because a build runs", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		text.insert(0, "a");
		jest.advanceTimersByTime(20);

		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: "a1b2c3d4",
		});
		text.insert(1, "b");
		jest.advanceTimersByTime(20);

		expect(room.received).toHaveLength(2);
	});

	it("stops resending once the epoch is replaced", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		room.transport.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "01K0N4TR8K7JGM4R1J7PW4R8YK",
			reason: "rebuilt",
		});
		jest.advanceTimersByTime(10 * 60_000);

		expect(room.received).toHaveLength(1);
	});

	it("keeps a merged resend outstanding when the old ids are acknowledged late", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();

		typing(doc, 1);
		jest.advanceTimersByTime(100);
		typing(doc, 1);
		jest.advanceTimersByTime(4_000);
		let [first, second, merged] = room.received.map(entry => entry.id);
		expect(merged).toStartWith("merged-");

		for (let id of [first, second]) {
			room.transport.emit("plan:ack", { kind: "plan:ack", id });
		}
		room.drop = () => false;
		jest.advanceTimersByTime(60_000);

		expect(room.received.at(-1)?.id).toBe(merged);
		expect(room.doc.getText("typed").toString()).toBe("xx");
	});

	it("replays a large backlog in chunks the server accepts", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		for (let i = 0; i < 64; i++) {
			text.insert(text.length, "y".repeat(4_096));
			jest.advanceTimersByTime(20);
		}

		room.drop = () => false;
		let before = room.received.length;
		await provider.resume();
		jest.advanceTimersByTime(1_000);
		let replayed = room.received.slice(before);

		expect(replayed.length).toBeGreaterThan(1);
		for (let entry of replayed) expect(entry.bytes).toBeLessThanOrEqual(64 * 1024);
		expect(room.doc.getText("typed").length).toBe(64 * 4_096);
	});

	/** Type `count` blocks of `size` characters while nothing is acknowledged, each sent on its own. */
	function backlog(doc: Y.Doc, count: number, size: number) {
		let text = doc.getText("typed");
		for (let i = 0; i < count; i++) {
			text.insert(text.length, "z".repeat(size));
			jest.advanceTimersByTime(20);
		}
	}

	it("sends a backlog no faster than the server takes updates, even when each is acknowledged at once", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		backlog(doc, 300, 33 * 1024);

		room.drop = () => false;
		let before = room.received.length;
		await provider.resume();
		jest.advanceTimersByTime(1_000);
		// The server takes at most 200 updates a second from one socket.
		expect(room.received.length - before).toBeLessThan(200);

		jest.advanceTimersByTime(10_000);
		expect(room.doc.getText("typed").length).toBe(300 * 33 * 1024);
		expect(provider.unsaved).toBe(false);
	});

	it("has at most 64 frames or 4 MiB of a backlog unacknowledged at a time", async () => {
		for (let [count, size] of [[300, 33 * 1024], [40, 200 * 1024]] as const) {
			jest.useFakeTimers();
			let room = server(() => true);
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			backlog(doc, count, size);

			let before = room.received.length;
			await provider.resume();
			// Nothing is acknowledged, and nothing is overdue yet.
			jest.advanceTimersByTime(1_900);
			let replayed = room.received.slice(before);
			expect(replayed.length).toBeLessThanOrEqual(64);
			expect(replayed.reduce((sum, entry) => sum + entry.bytes, 0)).toBeLessThanOrEqual(
				4 * 1024 * 1024,
			);
			provider.disconnect();
			jest.useRealTimers();
		}
	});

	it("holds what is typed while a backlog fills the window, rather than sending it ahead of the backlog", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		backlog(doc, 300, 33 * 1024);
		await provider.resume();
		jest.advanceTimersByTime(1_900);

		let before = room.received.length;
		doc.getText("typed").insert(0, "!");
		jest.advanceTimersByTime(100);
		expect(room.received.slice(before)).toHaveLength(0);
	});

	it("sends nothing ahead of what waits in the queue after the server refuses an edit outright", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		// More edits than the window holds, none acknowledged: 64 go, and the rest wait in the queue.
		for (let i = 0; i < 70; i++) {
			text.insert(text.length, "x");
			jest.advanceTimersByTime(20);
		}
		expect(room.received).toHaveLength(64);

		// A build starts and the server refuses an edit outright; then one sent earlier is acknowledged.
		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[1]!.rid,
		});
		room.transport.emit("plan:ack", { kind: "plan:ack", id: room.received[0]!.id });
		text.insert(text.length, "!");
		jest.advanceTimersByTime(100);

		expect(room.received).toHaveLength(64);
		expect(provider.unsaved).toBe(true);
	});

	it("sends nothing after the server refuses an edit outright, even with nothing waiting in the queue", async () => {
		jest.useFakeTimers();
		let room = server(() => true);
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		text.insert(0, "a");
		jest.advanceTimersByTime(20);
		text.insert(1, "b");
		jest.advanceTimersByTime(20);
		expect(room.received).toHaveLength(2);

		// The second is refused outright; the first is acknowledged after.
		room.transport.emit("session:error", {
			kind: "session:error",
			message: "implementation is active",
			rid: room.received[1]!.rid,
		});
		room.transport.emit("plan:ack", { kind: "plan:ack", id: room.received[0]!.id });
		text.insert(2, "c");
		jest.advanceTimersByTime(100);

		expect(room.received).toHaveLength(2);
		expect(provider.unsaved).toBe(true);
	});

	it(
		"takes no more edits past 64 MiB unsaved, and takes them again only below 48 MiB",
		async () => {
			jest.useFakeTimers();
			let room = server(() => true);
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let paused: boolean[] = [];
			provider.on("paused", value => paused.push(value));
			let text = doc.getText("typed");

			// 4 MiB pasted and deleted again, 16 times, none of it acknowledged: past 64 MiB with the last.
			for (let i = 0; i < 16; i++) {
				text.insert(0, String.fromCharCode(97 + i).repeat(4 * 1024 * 1024));
				text.delete(0, text.length);
				jest.advanceTimersByTime(20);
				expect(provider.paused).toBe(i === 15);
			}
			expect(paused).toEqual([true]);

			// Saved a paste and its deletion at a time: still paused at 48 MiB, resumed at 44 MiB.
			let acked = 0;
			let save = () => {
				let frame = room.received[acked++]!;
				room.transport.emit("plan:ack", { kind: "plan:ack", id: frame.id });
				jest.advanceTimersByTime(20);
			};
			while (acked < 8) save();
			expect(paused).toEqual([true]);
			while (!paused.includes(false)) save();
			expect(acked).toBeGreaterThan(8);
			expect(paused).toEqual([true, false]);
			expect(provider.unsaved).toBe(true);
		},
		60_000,
	);

	it("sends each keystroke within one send interval while acknowledgements flow, as before", async () => {
		jest.useFakeTimers();
		// Each acknowledged 80 ms after it was sent.
		let room = server(() => true);
		let receive = room.transport.send;
		room.transport.send = (kind: string, payload: Record<string, unknown> = {}) => {
			receive.call(room.transport, kind, payload);
			if (kind !== "plan:update") return;
			setTimeout(() => room.transport.emit("plan:ack", { kind: "plan:ack", id: payload.id }), 80);
		};
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: room.transport, doc });
		await provider.connect();
		let text = doc.getText("typed");
		let waits: number[] = [];
		for (let i = 0; i < 400; i++) {
			let before = room.received.length;
			text.insert(text.length, "x");
			let waited = 0;
			while (room.received.length === before && waited < 50) {
				jest.advanceTimersByTime(1);
				waited++;
			}
			expect(room.received.length).toBe(before + 1);
			waits.push(waited);
			jest.advanceTimersByTime(23 + (i % 37));
		}
		waits.sort((a, b) => a - b);
		// Sent with the keystroke, or at the end of the send interval it fell in.
		expect(waits[Math.floor(waits.length * 0.95)]).toBeLessThanOrEqual(10);
		expect(waits.at(-1)).toBeLessThanOrEqual(10);
	});

	it("resets a refused sender's outbox while preserving a non-sender's outbox across restart without reset, and saves a fresh post-reset edit", async () => {
		jest.useFakeTimers();

		let makeHarness = () => {
			let listeners = new Map<string, Set<(frame: unknown) => void>>();
			let sent: Array<{ kind: string; payload: Record<string, unknown> }> = [];
			let connected = true;
			let generation = 1;
			let serverDoc = new Y.Doc();
			serverDoc.getText("plan").insert(0, "Original.");
			let transport: Transport = {
				get connected() {
					return connected;
				},
				get generation() {
					return generation;
				},
				on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
					let set = listeners.get(kind) ?? new Set();
					set.add(handler as (frame: unknown) => void);
					listeners.set(kind, set);
					return () => set.delete(handler as (frame: unknown) => void);
				},
				send(kind: string, payload: Record<string, unknown> = {}) {
					sent.push({ kind, payload });
				},
				async ask<T>(kind: string): Promise<T> {
					if (kind === "plan:open") {
						let bytes = Y.encodeStateAsUpdate(serverDoc);
						let binary = "";
						for (let byte of bytes) binary += String.fromCharCode(byte);
						return { ...reply(EPOCH), update: btoa(binary) } as unknown as T;
					}
					throw new Error(`unexpected ask ${kind}`);
				},
			};
			let emit = (kind: string, frame: unknown) => {
				for (let handler of listeners.get(kind) ?? []) handler(frame);
			};
			let reconnect = () => {
				connected = false;
				connected = true;
				generation++;
			};
			return { transport, sent, emit, reconnect, serverDoc };
		};

		// 1. Refused sender receives session:error + plan:reset (empty epoch) -> drops outbox &
		//    never replays refused edit, then remounted fresh Doc saves a new post-reset edit.
		let senderWire = makeHarness();
		let senderResets: Array<[Plan.Reset["reason"], boolean]> = [];
		let senderDoc1 = new Y.Doc();
		let sender1 = new PlanProvider({
			wire: senderWire.transport,
			doc: senderDoc1,
			onReset: (reason, lost) => senderResets.push([reason, lost]),
		});
		await sender1.connect();
		senderDoc1.getText("plan").insert(senderDoc1.getText("plan").length, " REFUSED");
		jest.advanceTimersByTime(20);
		expect(sender1.unsaved).toBe(true);
		let refusedRid = senderWire.sent.find(item => item.kind === "plan:update")!.payload.rid;

		senderWire.emit("session:error", {
			kind: "session:error",
			rid: refusedRid,
			message: "document is archived",
		});
		senderWire.emit("plan:reset", {
			kind: "plan:reset",
			epoch: "",
			reason: "rebuilt",
		});
		expect(senderResets).toEqual([["rebuilt", true]]);
		expect(sender1.unsaved).toBe(false);
		sender1.disconnect();

		// Remount on fresh Y.Doc after restore: refused edit is gone, and a new edit saves cleanly.
		senderWire.reconnect();
		let senderDoc2 = new Y.Doc();
		let sender2 = new PlanProvider({ wire: senderWire.transport, doc: senderDoc2 });
		await sender2.connect();
		expect(senderDoc2.getText("plan").toString()).toBe("Original.");
		let beforeFresh = senderWire.sent.filter(item => item.kind === "plan:update").length;
		senderDoc2.getText("plan").insert(senderDoc2.getText("plan").length, " FRESH");
		jest.advanceTimersByTime(20);
		let freshUpdates = senderWire.sent.filter(item => item.kind === "plan:update").slice(
			beforeFresh,
		);
		expect(freshUpdates).toHaveLength(1);
		let freshId = freshUpdates[0]!.payload.id;
		let freshBytes = Uint8Array.from(
			atob(String(freshUpdates[0]!.payload.update)),
			c => c.charCodeAt(0),
		);
		Y.applyUpdate(senderWire.serverDoc, freshBytes);
		senderWire.emit("plan:ack", { kind: "plan:ack", id: freshId });
		expect(sender2.unsaved).toBe(false);
		expect(senderWire.serverDoc.getText("plan").toString()).toBe("Original. FRESH");
		expect(senderWire.serverDoc.getText("plan").toString()).not.toContain("REFUSED");
		sender2.disconnect();

		// 2. Non-sender peer with an unsent edit closes via SERVICE_RESTART WITHOUT plan:reset ->
		//    keeps outbox and replays + saves cleanly after an ordinary same-epoch restart.
		let peerWire = makeHarness();
		let peerResets: Array<[Plan.Reset["reason"], boolean]> = [];
		let peerDoc = new Y.Doc();
		let peer = new PlanProvider({
			wire: peerWire.transport,
			doc: peerDoc,
			onReset: (reason, lost) => peerResets.push([reason, lost]),
		});
		await peer.connect();
		peerDoc.getText("plan").insert(peerDoc.getText("plan").length, " PEER UNSENT");
		jest.advanceTimersByTime(20);
		expect(peer.unsaved).toBe(true);
		let sentBeforeRestart = peerWire.sent.filter(item => item.kind === "plan:update").length;

		// Socket closes with SERVICE_RESTART without plan:reset, then reconnects on the same epoch.
		peerWire.reconnect();
		await peer.resume();
		jest.advanceTimersByTime(20);
		expect(peerResets).toEqual([]);
		let replayed = peerWire.sent.filter(item => item.kind === "plan:update").slice(
			sentBeforeRestart,
		);
		expect(replayed.length).toBeGreaterThanOrEqual(1);
		for (let item of replayed) {
			let bytes = Uint8Array.from(atob(String(item.payload.update)), c => c.charCodeAt(0));
			Y.applyUpdate(peerWire.serverDoc, bytes);
			peerWire.emit("plan:ack", { kind: "plan:ack", id: item.payload.id });
		}
		expect(peer.unsaved).toBe(false);
		expect(peerWire.serverDoc.getText("plan").toString()).toBe("Original. PEER UNSENT");
		peer.disconnect();
	});

	it("discards an unacknowledged outbox without replaying it when the server rotates the epoch while the socket was down", async () => {
		jest.useFakeTimers();
		let currentEpoch = EPOCH;
		let sentUpdates: Array<{ epoch?: unknown; id?: unknown }> = [];
		let openRequests: Array<Record<string, unknown>> = [];
		let listeners = new Map<string, Set<(frame: unknown) => void>>();
		let connected = true;
		let generation = 1;
		let transport: Transport = {
			get connected() {
				return connected;
			},
			get generation() {
				return generation;
			},
			on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
				let set = listeners.get(kind) ?? new Set();
				set.add(handler as (frame: unknown) => void);
				listeners.set(kind, set);
				return () => set.delete(handler as (frame: unknown) => void);
			},
			send(kind: string, payload: Record<string, unknown> = {}) {
				if (kind === "plan:update") {
					sentUpdates.push({ epoch: payload.epoch, id: payload.id });
				}
			},
			async ask<T>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
				if (kind === "plan:open") {
					openRequests.push(payload);
					return reply(currentEpoch) as unknown as T;
				}
				throw new Error(`unexpected ask ${kind}`);
			},
		};

		let resets: Array<[Plan.Reset["reason"], boolean]> = [];
		let doc = new Y.Doc();
		let provider = new PlanProvider({
			wire: transport,
			doc,
			onReset: (reason, lost) => resets.push([reason, lost]),
		});
		await provider.connect();
		expect(provider.synced).toBe(true);
		expect(openRequests).toHaveLength(1);

		// Local edit enters the unacknowledged outbox and sends once on EPOCH, then socket drops
		// before any session:error or plan:reset arrives.
		doc.getText("plan").insert(0, "REFUSED OUTBOX EDIT");
		jest.advanceTimersByTime(20);
		expect(sentUpdates).toHaveLength(1);
		expect(sentUpdates[0]?.epoch).toBe(EPOCH);
		expect(provider.unsaved).toBe(true);
		connected = false;

		// While disconnected, the server rotates the persisted epoch (archive/restore).
		currentEpoch = "01K0N4TR8K7JGM4R1J7PW4R9ZZ";
		connected = true;
		generation++;
		await provider.resume();

		// Same provider instance takes its reset branch, clears the outbox, and replays nothing.
		expect(openRequests).toHaveLength(2);
		expect(openRequests[1]).toMatchObject({ epoch: EPOCH });
		expect(resets).toEqual([["replaced", true]]);
		expect(provider.unsaved).toBe(false);
		expect(provider.synced).toBe(false);
		expect(sentUpdates).toHaveLength(1);
	});
});
