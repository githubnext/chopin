/**
 * Opening a document from the copy this browser kept on an earlier visit.
 *
 * Two rules keep the copy from parting the reader from everyone else, and each is pinned here
 * against a stand-in server that answers an open with only what the client's state vector lacks:
 *
 * - The copy is never sent back as an edit. It is the server's state from that visit; sent as an
 *   edit, it would arrive whole as this client's work.
 * - The copy never holds an edit the server has not acknowledged. The outbox goes with the page,
 *   so such an edit would come back on the next visit as state the client already has: its state
 *   vector would never ask for it and nothing would ever send it.
 */

import { afterEach, describe, expect, it, jest } from "bun:test";
import * as Y from "yjs";

import { PlanProvider } from "./provider";

import type { Plan } from "@chopin/protocol";
import type { CachedDocument, DocumentCache } from "./provider";
import type { Transport, Unsubscribe } from "./transport";

const EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8YJ";
const OTHER_EPOCH = "01K0N4TR8K7JGM4R1J7PW4R8Z0";

function encode(value: Uint8Array): string {
	let binary = "";
	for (let byte of value) binary += String.fromCharCode(byte);
	return btoa(binary);
}

function decode(value: string): Uint8Array {
	return Uint8Array.from(atob(value), char => char.charCodeAt(0));
}

/**
 * The server's side of one room: its document, which answers an open of the same epoch with the
 * difference from the client's state vector and any other with the whole state, and which applies
 * each update it is sent and acknowledges it. While `holding`, updates are still on their way:
 * neither applied nor acknowledged until `release`, and lost if the page goes first.
 */
function room(epoch = EPOCH) {
	let doc = new Y.Doc();
	let handlers = new Map<string, Set<(frame: never) => void>>();
	let emit = (kind: string, frame: unknown) => {
		for (let handler of handlers.get(kind) ?? []) handler(frame as never);
	};
	let server = {
		doc,
		epoch,
		/** Every open asked, with what it carried, and every update sent. */
		opens: [] as Array<{ epoch?: string; vector?: string }>,
		updates: [] as string[],
		/** The size of each open's reply, in bytes of Yjs update. */
		replies: [] as number[],
		holding: false,
		held: [] as Array<{ id: string; update: Uint8Array }>,
		/** Called with the open's answer, to hold it back while a test looks at the client. */
		answer: (reply: Plan.Open.Reply) => Promise.resolve(reply),
		release() {
			for (let { id, update } of server.held.splice(0)) {
				Y.applyUpdate(doc, update);
				emit("plan:ack", { kind: "plan:ack", id });
			}
		},
		/** Someone else's edit, committed and relayed. */
		remote(text: string) {
			let before = Y.encodeStateVector(doc);
			doc.getText("plan").insert(doc.getText("plan").length, text);
			emit("plan:update", {
				kind: "plan:update",
				epoch: server.epoch,
				seq: 0,
				update: encode(Y.encodeStateAsUpdate(doc, before)),
			});
		},
		transport: {
			on<T>(kind: string, handler: (frame: T) => void): Unsubscribe {
				let set = handlers.get(kind);
				if (!set) handlers.set(kind, set = new Set());
				set.add(handler as (frame: never) => void);
				return () => set!.delete(handler as (frame: never) => void);
			},
			send(kind: string, payload: Record<string, unknown> = {}) {
				if (kind !== "plan:update" || payload.epoch !== server.epoch) return;
				let id = payload.id as string;
				let update = decode(payload.update as string);
				server.updates.push(id);
				if (server.holding) return void server.held.push({ id, update });
				Y.applyUpdate(doc, update);
				emit("plan:ack", { kind: "plan:ack", id });
			},
			ask<T>(kind: string, payload: Record<string, unknown> = {}): Promise<T> {
				if (kind !== "plan:open") return Promise.resolve(undefined as T);
				let asked = payload as { epoch?: string; vector?: string };
				server.opens.push(asked);
				let vector = asked.epoch === server.epoch && asked.vector
					? decode(asked.vector)
					: undefined;
				let update = Y.encodeStateAsUpdate(doc, vector);
				server.replies.push(update.byteLength);
				return server.answer({
					kind: "plan:open",
					ts: 0,
					epoch: server.epoch,
					seq: 1,
					update: encode(update),
					revision: 1,
					anchors: [],
					threads: [],
					prose: [],
					limits: { source: 1_000_000, update: 1_000_000, depth: 10 },
				}) as Promise<T>;
			},
		} satisfies Transport,
	};
	return server;
}

/** A kept copy in memory, as the browser's store would hold it. */
function kept(copy?: CachedDocument) {
	let cache = {
		copy,
		kept: [] as CachedDocument[],
		forgotten: 0,
		take: () => {
			let taken = cache.copy;
			cache.copy = undefined;
			return Promise.resolve(taken);
		},
		keep: (value: CachedDocument) => {
			cache.kept.push(value);
			cache.copy = value;
		},
		forget: () => {
			cache.forgotten++;
			cache.copy = undefined;
		},
	};
	return cache satisfies DocumentCache;
}

function text(doc: Y.Doc): string {
	return doc.getText("plan").toString();
}

/** Whether `state` holds anything `server` lacks: an insertion or a deletion. */
function beyond(state: Uint8Array, server: Y.Doc): boolean {
	let probe = new Y.Doc();
	Y.applyUpdate(probe, Y.encodeStateAsUpdate(server));
	let before = { text: text(probe), vector: encode(Y.encodeStateVector(probe)) };
	Y.applyUpdate(probe, state);
	return text(probe) !== before.text || encode(Y.encodeStateVector(probe)) !== before.vector;
}

afterEach(() => {
	jest.useRealTimers();
});

describe("opening from a kept copy", () => {
	it("starts from the copy and asks the server only for what it lacks", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "The gateway renews the lease.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };
		let vector = encode(Y.encodeStateVector(server.doc));
		server.doc.getText("plan").insert(server.doc.getText("plan").length, " Each team signs off.");

		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache: kept(copy) });
		await provider.connect();

		expect(server.opens).toEqual([{ epoch: EPOCH, vector }]);
		expect(server.replies[0]).toBeLessThan(Y.encodeStateAsUpdate(server.doc).byteLength);
		expect(text(doc)).toBe("The gateway renews the lease. Each team signs off.");
		expect(provider.synced).toBe(true);
	});

	it("shows the copy, read-only, before the server answers", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "Kept from last time.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };
		let answer: (() => void) | undefined;
		server.answer = reply => new Promise(resolve => answer = () => resolve(reply));

		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache: kept(copy) });
		let connected = provider.connect();
		await Bun.sleep(0);

		expect(text(doc)).toBe("Kept from last time.");
		expect(provider.synced).toBe(false);
		answer!();
		await connected;
		expect(provider.synced).toBe(true);
	});

	it("asks the server before building the copy, so its answer is on the way meanwhile", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "Kept.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };
		let doc = new Y.Doc();
		let ask = server.transport.ask;
		let shown: string[] = [];
		server.transport.ask = (kind, payload) => {
			shown.push(text(doc));
			return ask(kind, payload);
		};

		await new PlanProvider({ wire: server.transport, doc, cache: kept(copy) }).connect();

		expect(shown).toEqual([""]);
		expect(server.opens[0]?.vector).toBe(encode(Y.encodeStateVector(server.doc)));
		expect(text(doc)).toBe("Kept.");
	});

	it("shows the copy at once while the connection can't carry the open yet", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "Kept.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };
		let transport = { ...server.transport, connected: false };
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: transport, doc, cache: kept(copy) });

		await provider.connect();
		expect(text(doc)).toBe("Kept.");
		expect(server.opens).toEqual([]);

		transport.connected = true;
		await provider.resume();
		expect(server.opens[0]?.epoch).toBe(EPOCH);
		expect(provider.synced).toBe(true);
	});

	it("never sends the copy back as an edit", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "Kept from last time.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };

		let provider = new PlanProvider({
			wire: server.transport,
			doc: new Y.Doc(),
			cache: kept(copy),
		});
		await provider.connect();

		expect(server.updates).toEqual([]);
		expect(provider.unsaved).toBe(false);
	});

	it("waits for the copy before an open the connection asks for meanwhile", async () => {
		let server = room();
		server.doc.getText("plan").insert(0, "Kept.");
		let copy = { epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) };
		let release: (() => void) | undefined;
		let cache = kept(copy);
		let take = cache.take;
		cache.take = () => new Promise(resolve => release = () => resolve(take()));

		let provider = new PlanProvider({ wire: server.transport, doc: new Y.Doc(), cache });
		let connected = provider.connect();
		await provider.resume();
		release!();
		await connected;

		expect(server.opens).toHaveLength(1);
		expect(server.opens[0]?.epoch).toBe(EPOCH);
	});

	it("drops a copy of another epoch and rebuilds from the server, losing nothing", async () => {
		let server = room(OTHER_EPOCH);
		server.doc.getText("plan").insert(0, "Compacted since.");
		let old = new Y.Doc();
		old.getText("plan").insert(0, "Compacted since.");
		let cache = kept({ epoch: EPOCH, state: Y.encodeStateAsUpdate(old) });
		let resets: Array<[string, boolean]> = [];

		let provider = new PlanProvider({
			wire: server.transport,
			doc: new Y.Doc(),
			cache,
			onReset: (reason, lost) => resets.push([reason, lost]),
		});
		await provider.connect();

		expect(cache.forgotten).toBe(1);
		expect(resets).toEqual([["replaced", false]]);
		expect(provider.synced).toBe(false);
		expect(server.updates).toEqual([]);
		// The document built next opens from the server alone.
		expect(await cache.take()).toBeUndefined();
	});

	it("drops a copy that will not apply and rebuilds from the server", async () => {
		let server = room();
		let cache = kept({ epoch: EPOCH, state: new Uint8Array([0, 255, 255, 255, 255, 1, 2, 3]) });
		let resets: Array<[string, boolean]> = [];

		let provider = new PlanProvider({
			wire: server.transport,
			doc: new Y.Doc(),
			cache,
			onReset: (reason, lost) => resets.push([reason, lost]),
		});
		await provider.connect();

		expect(cache.forgotten).toBe(1);
		expect(resets).toEqual([["replaced", false]]);
		// The open had already gone; its answer is not applied to a document being rebuilt.
		expect(provider.synced).toBe(false);
	});
});

describe("keeping a copy", () => {
	it("keeps nothing while an edit waits for its acknowledgement, and keeps it once it has one", async () => {
		jest.useFakeTimers();
		let server = room();
		server.holding = true;
		let cache = kept();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache });
		await provider.connect();

		doc.getText("plan").insert(0, "Typed, not yet acknowledged.");
		jest.advanceTimersByTime(60_000);
		expect(cache.kept).toEqual([]);

		server.release();
		jest.advanceTimersByTime(2_000);
		expect(cache.kept).toHaveLength(1);
		expect(cache.kept[0]?.epoch).toBe(EPOCH);
		expect(beyond(cache.kept[0]!.state, server.doc)).toBe(false);
		let reopened = new Y.Doc();
		Y.applyUpdate(reopened, cache.kept[0]!.state);
		expect(text(reopened)).toBe("Typed, not yet acknowledged.");
	});

	it("keeps others' edits once quiet, while nothing of this reader's is outstanding", async () => {
		jest.useFakeTimers();
		let server = room();
		let cache = kept();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache });
		await provider.connect();

		server.remote("Written by someone else.");
		jest.advanceTimersByTime(1_000);
		server.remote(" And more.");
		jest.advanceTimersByTime(1_000);
		expect(cache.kept).toEqual([]);
		jest.advanceTimersByTime(1_000);

		expect(cache.kept).toHaveLength(1);
		let reopened = new Y.Doc();
		Y.applyUpdate(reopened, cache.kept[0]!.state);
		expect(text(reopened)).toBe("Written by someone else. And more.");
	});

	it("keeps what the document came to when it is left", async () => {
		let server = room();
		let cache = kept();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache });
		await provider.connect();
		server.remote("Read just now.");

		provider.disconnect();

		expect(cache.kept).toHaveLength(1);
		expect(text((() => {
			let reopened = new Y.Doc();
			Y.applyUpdate(reopened, cache.kept[0]!.state);
			return reopened;
		})())).toBe("Read just now.");
	});

	it("keeps nothing new after reopening a document that has not changed since", async () => {
		jest.useFakeTimers();
		let server = room();
		server.doc.getText("plan").insert(0, "Unchanged since.");
		let cache = kept({ epoch: EPOCH, state: Y.encodeStateAsUpdate(server.doc) });
		let provider = new PlanProvider({ wire: server.transport, doc: new Y.Doc(), cache });

		await provider.connect();
		jest.advanceTimersByTime(10_000);

		expect(cache.kept).toEqual([]);
	});

	it("keeps nothing of an edit left unacknowledged when the page goes", async () => {
		let server = room();
		server.holding = true;
		let cache = kept();
		let doc = new Y.Doc();
		let provider = new PlanProvider({ wire: server.transport, doc, cache });
		await provider.connect();
		server.remote("Read.");
		doc.getText("plan").insert(0, "Typed. ");

		provider.disconnect();

		expect(cache.kept).toEqual([]);
	});
});

/** The same sequence of numbers in [0, 1) for the same seed, so a failing run can be read again. */
function random(seed: number) {
	return () => {
		seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
		return seed / 2_147_483_648;
	};
}

/**
 * Visits, edits, acknowledgements and others' edits in random order, many times: after every
 * reopen, what the reader sees is what the server has once the open and the outbox's replay have
 * landed, and reopening sends nothing of the copy.
 */
describe("across visits", () => {
	it("never parts the reader from the server, and never sends the copy", async () => {
		jest.useFakeTimers();
		for (let run = 0; run < 200; run++) {
			let next = random(run + 1);
			let server = room();
			let cache = kept();
			let doc = new Y.Doc();
			let provider = new PlanProvider({ wire: server.transport, doc, cache });
			await provider.connect();

			for (let step = 0; step < 30; step++) {
				let roll = next();
				if (roll < 0.3) {
					doc.getText("plan").insert(0, `r${run}s${step} `);
					jest.advanceTimersByTime(20);
				} else if (roll < 0.45) {
					server.holding = !server.holding;
					if (!server.holding) server.release();
				} else if (roll < 0.6) {
					server.remote(`o${run}s${step} `);
				} else if (roll < 0.8) {
					jest.advanceTimersByTime(2_500);
				} else {
					// The page goes: the outbox and the acknowledgements it waited for with it.
					provider.disconnect();
					server.held.length = 0;
					server.holding = false;
					doc = new Y.Doc();
					provider = new PlanProvider({ wire: server.transport, doc, cache });
					let sent = server.updates.length;
					await provider.connect();
					expect(server.updates.length).toBe(sent);
					expect(text(doc)).toBe(text(server.doc));
				}
				for (let copy of cache.kept) expect(beyond(copy.state, server.doc)).toBe(false);
			}
		}
	});
});
