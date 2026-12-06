/**
 * A tab that edited through a long outage sends its whole backlog again when the document reopens, and the
 * server lets a socket's frames in only once the room has finished opening (`inTurn`). Past
 * `INTAKE_FRAMES` frames or `INTAKE_BYTES` waiting, the server closes the socket (4429, frames too fast);
 * the tab reconnects and sends the same backlog again. These run the editor's real provider against the
 * server's real intake, with the room still opening when the backlog arrives.
 */

import { afterEach, describe, expect, it, jest } from "bun:test";
import * as Y from "yjs";
import { limits } from "@chopin/dialect";

import { PlanProvider } from "../../../../packages/editor/src/provider";
import { inTurn } from "./service-opening";

import type { Plan } from "@chopin/protocol";
import type { Transport, Unsubscribe } from "../../../../packages/editor/src/transport";
import type { Intake } from "./service-opening";

const EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8YJ";

function base64(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("base64");
}

/**
 * A server for one document: each connection's frames go through the real intake, wait there until the
 * room has opened, and are applied to the server's copy and acknowledged on that connection.
 */
function server() {
	let doc = new Y.Doc();
	let handlers = new Map<string, Set<(frame: never) => void>>();
	let socket: Intake = {};
	let opened = Promise.withResolvers<void>();
	let isOpen = false;
	let oversized: string[] = [];
	/** While set, an open is answered only once it resolves. */
	let answering: PromiseWithResolvers<void> | undefined;
	let applied = new Map<string, number>();
	let sent: Array<{ id: string; bytes: number; connection: number; rid: string; in?: boolean }> =
		[];
	let closed: number[] = [];
	/** Updates the server's copy couldn't integrate when they came, for want of one they build on. */
	let early = 0;
	let connection = 0;
	let up = true;

	let emit = (kind: string, frame: unknown) => {
		for (let handler of handlers.get(kind) ?? []) handler(frame as never);
	};

	let transport: Transport = {
		get connected() {
			return up;
		},
		get generation() {
			return connection;
		},
		on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
			let set = handlers.get(kind) ?? new Set();
			handlers.set(kind, set);
			set.add(handler as (frame: never) => void);
			return () => set.delete(handler as (frame: never) => void);
		},
		send(kind: string, payload: Record<string, unknown> = {}) {
			if (!up || kind !== "plan:update") return;
			let raw = JSON.stringify({ ...payload, kind, ts: 0, rid: `rid-${sent.length}` });
			let id = payload.id as string;
			let update = Buffer.from(payload.update as string, "base64");
			// The server refuses an update larger than this, for good.
			if (update.byteLength > limits.MAX_UPDATE_BYTES) {
				oversized.push(id);
				return;
			}
			let on = connection;
			let intake = socket;
			let frame: (typeof sent)[number] = {
				id,
				bytes: update.byteLength,
				connection: on,
				rid: payload.rid as string,
			};
			sent.push(frame);
			let admitted = inTurn(intake, raw.length, async () => {
				await opened.promise;
				return on === connection && up ? true : undefined;
			}, async () => {
				frame.in = true;
				Y.applyUpdate(doc, update);
				if (doc.store.pendingStructs || doc.store.pendingDs) early++;
				applied.set(id, (applied.get(id) ?? 0) + 1);
				emit("plan:ack", { kind: "plan:ack", id });
			});
			void admitted.then(taken => {
				if (!taken && on === connection && up) {
					closed.push(4429);
					up = false;
				}
			});
		},
		async ask<T>(kind: string): Promise<T> {
			if (!up) throw new Error("not connected");
			if (kind !== "plan:open") return undefined as T;
			let on = connection;
			await answering?.promise;
			if (!up || on !== connection) throw new Error("not connected");
			let reply: Plan.Open.Reply = {
				kind: "plan:open",
				ts: 0,
				epoch: EPOCH,
				seq: 1,
				update: base64(Y.encodeStateAsUpdate(doc)),
				revision: 1,
				anchors: [],
				threads: [],
				prose: [],
				limits: { source: 1_000_000, update: 1_000_000, depth: 20 },
			};
			return reply as T;
		},
	};

	return {
		doc,
		transport,
		applied,
		sent,
		closed,
		/** The connection drops: whatever waited in its intake goes with it. */
		drop() {
			up = false;
		},
		/** A new connection to a room that is opening again: nothing is let in until `open`. */
		reconnect() {
			connection++;
			socket = {};
			isOpen = false;
			opened = Promise.withResolvers<void>();
			up = true;
		},
		open() {
			isOpen = true;
			opened.resolve();
		},
		/** The database stops answering while the connection stays up: nothing more is let in until `open`. */
		stall() {
			if (!isOpen) return;
			isOpen = false;
			opened = Promise.withResolvers<void>();
		},
		/** A build starts: the server refuses the update sent as `rid` outright, as it refuses every one. */
		refuse(rid: string) {
			emit("session:error", { kind: "session:error", message: "implementation is active", rid });
		},
		/** Opens asked from now on wait for `answerOpen`. */
		holdOpen() {
			answering = Promise.withResolvers<void>();
		},
		answerOpen() {
			answering?.resolve();
			answering = undefined;
		},
		oversized,
		get early() {
			return early;
		},
		/** Bytes of updates sent on this connection and not yet applied, each update counted once. */
		/** Bytes of updates waiting in this connection's intake, every copy counted. */
		intake() {
			let bytes = 0;
			for (let frame of sent) {
				if (frame.connection === connection && !frame.in) bytes += frame.bytes;
			}
			return bytes;
		},
		unacknowledged() {
			let waiting = new Map<string, number>();
			for (let frame of sent) {
				if (frame.connection === connection && !applied.has(frame.id)) {
					waiting.set(frame.id, frame.bytes);
				}
			}
			return [...waiting.values()].reduce((sum, bytes) => sum + bytes, 0);
		},
	};
}

/** Paste a 200 KiB block and delete it again, `times` times, leaving one line typed after it. */
function pasteChurn(doc: Y.Doc, times: number, tick: () => void) {
	let text = doc.getText("typed");
	for (let i = 0; i < times; i++) {
		text.insert(0, String.fromCharCode(97 + (i % 26)).repeat(200 * 1024));
		tick();
		text.delete(0, text.length);
		tick();
	}
	text.insert(0, "kept after the outage");
	tick();
}

/** Seeded runs of the order test, each a different mix of typing, pastes, stalls, drops and reopens. */
const SEEDS = 12;

/** A seeded source of numbers in [0, 1) (mulberry32), so a failing run can be run again. */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** Let timers run for `ms` of fake time, a step at a time, with the promises they settle in between. */
async function run(ms: number) {
	for (let elapsed = 0; elapsed < ms; elapsed += 10) {
		jest.advanceTimersByTime(10);
		for (let i = 0; i < 5; i++) await Promise.resolve();
	}
}

describe("sending a large backlog again after an outage", () => {
	afterEach(() => {
		jest.useRealTimers();
	});

	it(
		"saves a 20 MB backlog through the server's intake while the room is still opening",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			room.drop();
			pasteChurn(doc, 100, () => jest.advanceTimersByTime(20));

			room.reconnect();
			await provider.resume();
			// The room takes its time to open again, and the backlog waits in the intake meanwhile.
			await run(3_000);
			expect(room.closed).toEqual([]);

			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("kept after the outage");
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
			// Every update sent again after the outage was applied once.
			expect([...room.applied.values()].every(count => count === 1)).toBe(true);
		},
		60_000,
	);

	it(
		"keeps what waits in the intake within the window while the room takes longer to open than every resend interval",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			room.drop();
			pasteChurn(doc, 100, () => jest.advanceTimersByTime(20));

			room.reconnect();
			let before = room.sent.length;
			await provider.resume();
			// Longer than the resends' 2 s, 4 s, 8 s, 16 s and 30 s together.
			await run(90_000);
			expect(room.closed).toEqual([]);
			// Nothing leaves the intake while the room opens, so everything sent meanwhile waits there.
			let waiting = room.sent.slice(before);
			expect(waiting.length).toBeLessThanOrEqual(64);
			expect(waiting.reduce((sum, frame) => sum + frame.bytes, 0)).toBeLessThanOrEqual(
				4 * 1024 * 1024,
			);

			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("kept after the outage");
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
		},
		60_000,
	);

	it(
		"sends only what is still unacknowledged when the connection drops halfway through",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			room.drop();
			pasteChurn(doc, 100, () => jest.advanceTimersByTime(20));

			room.reconnect();
			await provider.resume();
			room.open();
			await run(1_000);
			let saved = new Set(room.applied.keys());
			expect(saved.size).toBeGreaterThan(0);
			expect(provider.unsaved).toBe(true);

			room.drop();
			room.reconnect();
			let before = room.sent.length;
			await provider.resume();
			await run(3_000);
			expect(room.closed).toEqual([]);
			room.open();
			await run(60_000);

			let again = room.sent.slice(before).map(frame => frame.id);
			expect(again.length).toBeGreaterThan(0);
			expect(again.filter(id => saved.has(id))).toEqual([]);
			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("kept after the outage");
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
		},
		60_000,
	);

	it(
		"is saved once what waited in the intake is acknowledged, without sending it again",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			// A new connection to a room still opening, and 70 small edits typed one by one meanwhile.
			room.reconnect();
			await provider.resume();
			let text = doc.getText("typed");
			for (let i = 0; i < 70; i++) {
				text.insert(text.length, "x");
				await run(20);
			}
			// Past several resend intervals, with the intake full of the edits.
			await run(10_000);

			room.open();
			await run(1_000);

			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("x".repeat(70));
			await run(60_000);
			// Each went once: the ones the window held went once there was room, and none went again.
			let ids = room.sent.map(frame => frame.id);
			expect(new Set(ids).size).toBe(ids.length);
		},
		60_000,
	);

	it(
		"never has more than 4 MiB unacknowledged, nor a 4429, from an editor pasting through a 22 s outage while connected",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			// 200 KiB pasted and deleted every 400 ms for 30 s; the database stops answering 2 s in, for 22 s.
			let text = doc.getText("typed");
			let most = 0;
			for (let step = 0; step < 75; step++) {
				if (step === 5) room.stall();
				if (step === 60) room.open();
				text.insert(0, String.fromCharCode(97 + (step % 26)).repeat(200 * 1024));
				text.delete(0, text.length);
				for (let tick = 0; tick < 40; tick++) {
					await run(10);
					most = Math.max(most, room.unacknowledged());
				}
			}
			text.insert(0, "kept after the outage");
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(most).toBeLessThanOrEqual(4 * 1024 * 1024);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("kept after the outage");
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
		},
		120_000,
	);

	it(
		"sends what is typed while a backlog waits after that backlog, so the server never gets an edit before the one it builds on",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();

			room.drop();
			pasteChurn(doc, 100, () => jest.advanceTimersByTime(20));

			// Back to a room still opening: the backlog fills the window, and an edit typed after the backlog's last line,
			// which builds on it, waits behind it.
			room.reconnect();
			await provider.resume();
			await run(500);
			let text = doc.getText("typed");
			text.insert(text.length, "!");
			await run(500);
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.early).toBe(0);
			expect(room.doc.getText("typed").toString()).toBe("kept after the outage!");
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
		},
		60_000,
	);

	it(
		"keeps edits in the order they were made through stalls, drops and reopens, so the server never gets one before the one it builds on",
		async () => {
			jest.useFakeTimers();
			for (let seed = 1; seed <= SEEDS; seed++) {
				let next = random(seed);
				let room = server();
				room.open();
				let doc = new Y.Doc();
				let provider = new PlanProvider({ wire: room.transport, doc });
				await provider.connect();
				let text = doc.getText("typed");
				let type = () => text.insert(text.length, "x".repeat(1 + Math.floor(next() * 20)));
				let down = false;
				for (let step = 0; step < 40; step++) {
					let pick = next();
					if (pick < 0.3) type();
					else if (pick < 0.45) text.insert(0, "p".repeat(200 * 1024));
					else if (pick < 0.55) text.delete(0, Math.min(text.length, 200 * 1024));
					else if (pick < 0.65) room.stall();
					else if (pick < 0.75) room.open();
					else if (pick < 0.85 && !down) {
						room.drop();
						down = true;
					} else if (down) {
						room.reconnect();
						down = false;
						// Typed between the connection coming back and the document opening on it.
						if (next() < 0.5) type();
						await provider.resume();
					}
					await run(10 + Math.floor(next() * 3_000));
				}
				if (down) {
					room.reconnect();
					await provider.resume();
				}
				room.open();
				await run(120_000);

				expect({ seed, early: room.early }).toEqual({ seed, early: 0 });
				expect(room.closed).toEqual([]);
				expect(provider.unsaved).toBe(false);
				expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
				provider.disconnect();
			}
		},
		600_000,
	);

	it(
		"holds what is typed while the document opens again, and sends it after what the open sends",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");

			// Edits the server doesn't let in before the connection drops.
			room.stall();
			for (let i = 0; i < 10; i++) {
				text.insert(text.length, `word${i} `);
				await run(20);
			}
			room.drop();

			// Back, and the document opening again: an edit typed meanwhile builds on the ones above.
			room.reconnect();
			room.holdOpen();
			let resuming = provider.resume();
			await run(50);
			text.insert(text.length, "!");
			await run(500);
			room.answerOpen();
			await resuming;
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		60_000,
	);

	it(
		"sends none of the rest of a backlog cut off by a drop before the open sends what went first",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");

			// A backlog of 30 KiB edits typed while away, opened again on a connection whose room stalls.
			room.stall();
			room.drop();
			for (let i = 0; i < 30; i++) {
				text.insert(text.length, String.fromCharCode(97 + (i % 26)).repeat(30 * 1024));
			}
			room.reconnect();
			await provider.resume();
			// Part of it is sent, a frame each `REPLAY_MS`, when the connection drops again.
			await run(50);
			room.drop();
			room.reconnect();
			room.holdOpen();
			let resuming = provider.resume();
			await run(50);
			text.insert(text.length, "!");
			await run(500);
			room.answerOpen();
			await resuming;
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		60_000,
	);

	it(
		"keeps what is typed while the connection is down behind what waited for the window",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");
			text.insert(0, "base");
			await run(100);

			// Pastes the server doesn't let in fill the window, each deleted with a word typed after it, and
			// the rest wait for room.
			room.stall();
			let words = "";
			for (let i = 0; i < 30; i++) {
				text.insert(text.length, String.fromCharCode(97 + (i % 26)).repeat(200 * 1024));
				await run(20);
				text.delete(4 + words.length, text.length - 4 - words.length);
				text.insert(text.length, `w${i}`);
				words += `w${i}`;
				await run(20);
			}
			text.insert(text.length, "Z");
			await run(20);
			// Typed while the connection is down, after what waits: it builds on it.
			room.drop();
			text.insert(text.length, "!");
			await run(20);
			room.reconnect();
			await provider.resume();
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(`base${words}Z!`);
		},
		60_000,
	);

	it(
		"sends nothing on a new connection, not even what is overdue, before its open sends the backlog again",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");

			// Pastes and words the server doesn't let in before the connection drops: most of the window.
			room.stall();
			let words = "";
			for (let i = 0; i < 19; i++) {
				text.insert(text.length, String.fromCharCode(97 + (i % 26)).repeat(200 * 1024));
				await run(20);
				text.delete(words.length, text.length - words.length);
				text.insert(text.length, `w${i}`);
				words += `w${i}`;
				await run(20);
			}
			room.drop();

			// Back, with the document's open slow to answer, past several resend intervals.
			room.reconnect();
			room.holdOpen();
			let resuming = provider.resume();
			await run(10_000);
			let connection = room.transport.generation;
			expect(room.sent.filter(frame => frame.connection === connection)).toEqual([]);

			room.answerOpen();
			await resuming;
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(words);
		},
		60_000,
	);

	it(
		"keeps what waits in the intake, every copy counted, within 4 MiB when edits come after resends",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");
			let most = 0;
			let type = async (count: number) => {
				for (let i = 0; i < count; i++) {
					text.insert(text.length, String.fromCharCode(97 + (i % 26)).repeat(100 * 1024));
					for (let tick = 0; tick < 10; tick++) {
						await run(10);
						most = Math.max(most, room.intake());
					}
				}
			};

			// Edits the server doesn't let in, sent again once they are overdue, and more edits after them.
			room.stall();
			await type(10);
			for (let tick = 0; tick < 500; tick++) {
				await run(10);
				most = Math.max(most, room.intake());
			}
			await type(40);
			room.open();
			await run(120_000);

			expect(room.closed).toEqual([]);
			expect(most).toBeLessThanOrEqual(4 * 1024 * 1024);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		60_000,
	);

	it(
		"keeps every edit through three minutes of a connection that stays up with nothing let in, and saves them all after",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");
			let most = 0;

			// A word every 100 ms, and every 2 s a 100 KiB paste deleted again, while nothing is let in.
			room.stall();
			for (let step = 0; step < 1_800; step++) {
				text.insert(text.length, `w${step} `);
				if (step % 20 === 0) {
					let at = text.length;
					text.insert(at, String.fromCharCode(97 + (step % 26)).repeat(100 * 1024));
					text.delete(at, 100 * 1024);
				}
				await run(100);
				most = Math.max(most, room.intake());
			}
			room.open();
			await run(120_000);

			expect(room.closed).toEqual([]);
			expect(most).toBeLessThanOrEqual(4 * 1024 * 1024);
			expect(provider.unsaved).toBe(false);
			expect(room.early).toBe(0);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		120_000,
	);

	it(
		"doesn't try again after a build's refusal on a new connection before its open answers",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");

			// Edits the server holds; a build refuses the first, and the connection drops.
			room.stall();
			for (let i = 0; i < 5; i++) {
				text.insert(text.length, `word${i} `);
				await run(20);
			}
			room.refuse(room.sent[0]!.rid);
			room.drop();

			// Back, with the open slow to answer past the time the refusal would be tried again.
			room.reconnect();
			room.holdOpen();
			let resuming = provider.resume();
			await run(5_000);
			let connection = room.transport.generation;
			expect(room.sent.filter(frame => frame.connection === connection)).toEqual([]);

			room.answerOpen();
			await resuming;
			room.open();
			await run(60_000);

			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		60_000,
	);

	it(
		"pauses an editor pasting through a three-minute stall once 64 MiB is unsaved, and loses nothing after",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let paused: boolean[] = [];
			provider.on("paused", value => paused.push(value));
			let text = doc.getText("typed");

			// 400 KiB pasted and deleted, and a word typed, every 400 ms for three minutes while nothing is let
			// in, as a person does until the editor stops taking input.
			room.stall();
			let held = 0;
			for (let step = 0; step < 450; step++) {
				if (provider.paused) {
					held++;
				} else {
					let at = text.length;
					text.insert(at, String.fromCharCode(97 + (step % 26)).repeat(400 * 1024));
					text.delete(at, 400 * 1024);
					text.insert(text.length, `w${step} `);
				}
				await run(400);
			}
			expect(paused).toEqual([true]);
			expect(held).toBeGreaterThan(200);

			room.open();
			await run(300_000);

			expect(paused).toEqual([true, false]);
			expect(room.closed).toEqual([]);
			expect(room.early).toBe(0);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe(text.toString());
		},
		300_000,
	);

	it(
		"sends a deletion recorded by more ranges than the server takes in one update in parts, and saves it",
		async () => {
			jest.useFakeTimers();
			let room = server();
			room.open();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: room.transport, doc });
			await provider.connect();
			let text = doc.getText("typed");
			text.insert(0, "x".repeat(400_000));
			await run(1_000);

			// Every other letter deleted in one update, a range of its own each, as a document typed a letter at
			// a time in scattered places deletes.
			let ranges: number[] = [0, 1];
			let varUint = (n: number) => {
				while (n > 0x7f) {
					ranges.push(0x80 | (n & 0x7f));
					n = Math.floor(n / 0x80);
				}
				ranges.push(n);
			};
			varUint(doc.clientID);
			varUint(200_000);
			for (let clock = 0; clock < 400_000; clock += 2) {
				varUint(clock);
				varUint(1);
			}
			Y.applyUpdate(doc, Uint8Array.from(ranges), "local");
			await run(60_000);

			expect(room.oversized).toEqual([]);
			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("x".repeat(200_000));
			expect(Y.encodeStateVector(room.doc)).toEqual(Y.encodeStateVector(doc));
		},
		60_000,
	);
});
