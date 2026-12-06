/**
 * A tab that edited through a long outage sends its whole backlog again when the document reopens, and the
 * server lets a socket's frames in only once the room has finished opening (`inTurn`). Past
 * `INTAKE_FRAMES` frames or `INTAKE_BYTES` waiting, the server closes the socket (4429, frames too fast);
 * the tab reconnects and sends the same backlog again. These run the editor's real provider against the
 * server's real intake, with the room still opening when the backlog arrives.
 */

import { afterEach, describe, expect, it, jest } from "bun:test";
import * as Y from "yjs";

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
	let applied = new Map<string, number>();
	let sent: Array<{ id: string; bytes: number; connection: number }> = [];
	let closed: number[] = [];
	let connection = 0;
	let up = true;

	let emit = (kind: string, frame: unknown) => {
		for (let handler of handlers.get(kind) ?? []) handler(frame as never);
	};

	let transport: Transport = {
		get connected() {
			return up;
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
			let on = connection;
			let intake = socket;
			sent.push({ id, bytes: update.byteLength, connection: on });
			let admitted = inTurn(intake, raw.length, async () => {
				await opened.promise;
				return on === connection && up ? true : undefined;
			}, async () => {
				Y.applyUpdate(doc, update);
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
		ask<T>(kind: string): Promise<T> {
			if (!up) return Promise.reject(new Error("not connected"));
			if (kind !== "plan:open") return Promise.resolve(undefined as T);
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
			return Promise.resolve(reply as T);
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
			opened = Promise.withResolvers<void>();
			up = true;
		},
		open() {
			opened.resolve();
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
			let before = room.sent.length;

			room.open();
			await run(1_000);

			expect(room.closed).toEqual([]);
			expect(provider.unsaved).toBe(false);
			expect(room.doc.getText("typed").toString()).toBe("x".repeat(70));
			await run(60_000);
			expect(room.sent.length).toBe(before);
		},
		60_000,
	);
});
