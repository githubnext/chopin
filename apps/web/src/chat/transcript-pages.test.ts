import { describe, expect, it } from "bun:test";

import { readsAfter } from "./chronology";
import {
	initialTranscript,
	pageAsk,
	progressOf,
	shownWork,
	transcriptReducer,
} from "./transcript-state";

import type { Chat } from "@chopin/protocol";
import type { TranscriptAction } from "./transcript-state";

/** A small seeded generator, so a failing case can be run again. */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

const ids = (entries: readonly Chat.Entry[]) => entries.map(entry => entry.id);

type Ask = Omit<Chat.PageAsk, "kind" | "ts">;

/**
 * The server's page (`apps/server/src/chat/pages.ts`): the entries read before the place asked for,
 * cut by its time and sequence, the entry that was there ending them only where it still is.
 */
function answer(entries: readonly Chat.Entry[], ask: Ask, cap: number) {
	let place = { ts: ask.time, ...(ask.seq === undefined ? {} : { seq: ask.seq }) };
	let end = entries.findIndex(entry =>
		readsAfter(entry, place)
		|| entry.id === ask.before && entry.ts === ask.time && entry.seq === ask.seq
	);
	if (end < 0) end = entries.length;
	let start = Math.max(0, end - Math.min(cap, ask.limit ?? 200));
	if (ask.until !== undefined) {
		// With a screenful of what led to it (`UNTIL_CONTEXT`).
		let until = entries.findIndex(entry => entry.id === ask.until);
		if (until >= 0 && until < start + 40) start = Math.max(0, Math.min(start, until - 40));
	}
	return { entries: entries.slice(start, end), more: start > 0 };
}

type Socket = {
	/** Frames sent and not yet read, in the order they were sent. */
	frames: Array<{ action: TranscriptAction } | { page: Ask; found: ReturnType<typeof answer> }>;
	/** The page this connection's reader asked for and has no answer to yet. */
	asked?: { ask: Ask; generation: number; answered: boolean };
};

/**
 * A server's Chat as `apps/server` keeps it, in the order it is read, and one reader's connection
 * to it: every frame the server sends reaches the reader in order, a page is read from the
 * transcript and sent in one step, and a lost connection takes what it had not delivered with it.
 */
function chat(next: () => number, size: number, page: number, cap: number) {
	let entries: Chat.Entry[] = [];
	let ts = 1_700_000_000;
	let seq = 0;
	let made = 0;
	let socket: Socket = { frames: [] };
	let send = (action: TranscriptAction) => socket.frames.push({ action: structuredClone(action) });
	let stamp = () => {
		ts += next() < 0.6 ? 0 : 1 + Math.floor(next() * 30);
		seq += 1 + Math.floor(next() * 3);
		return { ts, seq };
	};
	/** Where an entry goes: after every entry read before it (`appendEntries`). */
	let place = (entry: Chat.Entry) => {
		let at = entries.length;
		while (at > 0 && readsAfter(entries[at - 1]!, entry)) at--;
		entries.splice(at, 0, entry);
		send({ kind: "message", entry });
	};
	let add = () => {
		let entry: Chat.Entry = next() < 0.4
			? { id: `e${made++}`, author: { kind: "member", handle: "ana" }, text: "hi", ...stamp() }
			: {
				id: `e${made++}`,
				author: { kind: "agent" },
				text: "Lo",
				...stamp(),
				streaming: true,
			};
		place(entry);
	};
	// Thread replies stamped in their thread, to be copied into Chat later, where their time puts them.
	let replies: Chat.Entry[] = [];
	for (let index = 0; index < size; index++) add();
	for (let entry of entries) delete entry.streaming;
	let greet = () => {
		// A history taken between a reply's stamp and its copy lacks it though its sequence covers it,
		// and every reader then drops the copy as taken out: that is not paging's, and is left out here.
		while (replies.length) place(replies.shift()!);
		let start = Math.max(0, entries.length - page);
		send({ kind: "history", entries: entries.slice(start), seq, more: start > 0 });
	};
	let anyEntry = () => entries[Math.floor(next() * entries.length)];
	let changes = {
		add,
		stream() {
			let entry = entries.findLast(item => item.streaming);
			if (!entry) return;
			let at = entry.text.length;
			entry.text += "o";
			send({ kind: "delta", id: entry.id, text: "o", at });
		},
		finish() {
			let entry = entries.findLast(item => item.streaming);
			if (!entry) return;
			delete entry.streaming;
			send({ kind: "message", entry });
		},
		tool() {
			let entry = entries.findLast(item => item.author.kind === "agent");
			if (!entry) return;
			let tools = entry.tools ??= [];
			let activity: Chat.Activity = {
				id: `${entry.id}-t${tools.length}`,
				name: "read_plan",
				status: "done",
				order: tools.length,
				rev: 1,
			};
			tools.push(activity);
			send({ kind: "tool", entryId: entry.id, activity });
		},
		react() {
			let entry = anyEntry();
			if (!entry) return;
			entry.reactionsSeq = (entry.reactionsSeq ?? 0) + 1;
			entry.reactions = [{ emoji: "👀", handles: [`r${entry.reactionsSeq}`] }];
			send({
				kind: "reactions",
				id: entry.id,
				reactions: entry.reactions,
				reactionsSeq: entry.reactionsSeq,
			});
		},
		// A Retry or a cancelled message: an old entry as often as a new one, to find every case.
		remove() {
			let entry = anyEntry();
			if (!entry) return;
			entries = entries.filter(item => item !== entry);
			seq += 1;
			send({ kind: "removed", ids: [entry.id] });
		},
		// A message waiting in line, edited: the whole entry again, its words changed.
		edit() {
			let entry = anyEntry();
			if (!entry || entry.author.kind !== "member") return;
			let rev = (entry.queued?.rev ?? 0) + 1;
			entry.queued = { rev, position: 1 };
			entry.text = `edited ${rev}`;
			send({ kind: "message", entry });
		},
		// A message waiting in line starts its turn: stamped again, it moves to the end.
		restamp() {
			let entry = anyEntry();
			if (!entry || entry.author.kind !== "member") return;
			entries = entries.filter(item => item !== entry);
			Object.assign(entry, stamp(), { queued: { rev: (entry.queued?.rev ?? 0) + 1 } });
			place(entry);
		},
		// A reply in a thread, stamped there now and copied into Chat later.
		reply() {
			replies.push({
				id: `t${made++}`,
				author: { kind: "member", handle: "cy" },
				text: "also",
				...stamp(),
				fromThread: "root",
			});
		},
		copy() {
			let reply = replies.shift();
			if (reply) place(reply);
		},
	};
	return {
		get entries() {
			return entries;
		},
		socket: () => socket,
		changes,
		/** The connection is lost with what it had not delivered, and the next one is greeted. */
		reconnect() {
			socket = { frames: [] };
			greet();
		},
		/** The document's room is rebuilt and the same connection opens it again: a second greeting. */
		reopen: greet,
		/** The server reads the page asked for, between whatever else it sends. */
		serve() {
			let asked = socket.asked;
			if (!asked || asked.answered) return;
			asked.answered = true;
			socket.frames.push({
				page: asked.ask,
				found: structuredClone(answer(entries, asked.ask, cap)),
			});
		},
		/** Copies every thread reply still to be copied. */
		copyAll() {
			while (replies.length) changes.copy();
		},
	};
}

/** The reader's side: the reducer, and the page it asks for whenever it may. */
function reader(server: ReturnType<typeof chat>) {
	let state = initialTranscript;
	let check = () => {
		let held = ids(state.entries);
		expect(new Set(held).size).toBe(held.length);
		// Once everything sent has been read, every entry held that the server still has is where the
		// server has it, and what was read since the latest history is every entry of the server's from
		// the place the pages have reached, none missing.
		if (server.socket().frames.length) return;
		let order = new Map(server.entries.map((entry, at) => [entry.id, at]));
		let places = held.map(id => order.get(id)).filter(at => at !== undefined);
		expect(places).toEqual(places.toSorted((a, b) => a - b));
		let low = state.low;
		let expected = server.entries.filter(entry => !low || !readsAfter(low, entry));
		expect(ids(state.entries.slice(state.stale ?? 0))).toEqual(ids(expected));
		if (!state.stale && !state.older) expect(ids(state.entries)).toEqual(ids(server.entries));
	};
	return {
		get state() {
			return state;
		},
		/** Asks for a page if it has none outstanding: what the reader scrolled to, or a link. */
		ask(wants: boolean, until?: string) {
			let socket = server.socket();
			if (socket.asked) return;
			let ask = pageAsk(state, wants, until);
			if (!ask) return;
			socket.asked = { ask, generation: state.generation ?? 0, answered: false };
		},
		/** Reads the next frame the server sent, if any. */
		read(): boolean {
			let socket = server.socket();
			let frame = socket.frames.shift();
			if (!frame) return false;
			if ("action" in frame) state = transcriptReducer(state, frame.action);
			else {
				let generation = socket.asked!.generation;
				socket.asked = undefined;
				state = transcriptReducer(state, {
					kind: "page",
					generation,
					before: frame.page.before,
					entries: structuredClone(frame.found.entries),
					more: frame.found.more,
				});
			}
			check();
			return true;
		},
	};
}

/** Delivers everything, asking for pages until the reader holds the whole of Chat. */
function settle(server: ReturnType<typeof chat>, client: ReturnType<typeof reader>) {
	server.copyAll();
	for (let step = 0; step < 10_000; step++) {
		client.ask(true);
		server.serve();
		if (!client.read() && !pageAsk(client.state, true)) return;
	}
	throw new Error("the reader never settled");
}

/** A member's message said at `at`, its time and sequence alike. */
function said(id: string, at: number): Chat.Entry {
	return { id, author: { kind: "member", handle: "ana" }, text: id, ts: at, seq: at };
}

/** A message saved before sequences: no `seq`, many in one second, kept in the list's order. */
function legacy(id: string, ts: number): Chat.Entry {
	return { id, author: { kind: "member", handle: "ana" }, text: id, ts };
}

/** A Planner's message said at `at` with one finished tool call. */
function worked(id: string, at: number): Chat.Entry {
	return {
		id,
		author: { kind: "agent" },
		text: id,
		ts: at,
		seq: at,
		tools: [{ id: `${id}-t`, name: "read_plan", status: "done" }],
	};
}

const CHANGES = [
	"add",
	"add",
	"stream",
	"finish",
	"tool",
	"react",
	"remove",
	"edit",
	"restamp",
	"reply",
	"copy",
] as const;

describe("Chat history in pages", () => {
	it("holds every entry once, in the server's order, through pages, live frames and reconnects", () => {
		for (let seed = 1; seed <= 400; seed++) {
			let next = random(seed);
			let server = chat(
				next,
				30 + Math.floor(next() * 120),
				10 + Math.floor(next() * 20),
				3 + Math.floor(next() * 20),
			);
			server.reconnect();
			let client = reader(server);
			for (let step = 0; step < 150; step++) {
				let roll = next();
				if (roll < 0.25) client.read();
				else if (roll < 0.35) client.ask(next() < 0.7, next() < 0.1 ? "e3" : undefined);
				else if (roll < 0.45) server.serve();
				else if (roll < 0.47) server.reconnect();
				else if (roll < 0.49) server.reopen();
				else if (roll < 0.5) {
					// A long outage: more is said than a greeting holds before the reader is back.
					let count = 10 + Math.floor(next() * 40);
					for (let added = 0; added < count; added++) server.changes.add();
					server.reconnect();
				} else server.changes[CHANGES[Math.floor(next() * CHANGES.length)]!]();
			}
			settle(server, client);
			let state = client.state;
			expect({ seed, entries: state.entries }).toEqual({ seed, entries: server.entries });
			expect({ seed, older: state.older, stale: state.stale, low: state.low }).toEqual({
				seed,
				older: undefined,
				stale: undefined,
				low: undefined,
			});
		}
	});

	it("keeps entries read before a reconnect where they were, and reads them again", () => {
		let next = random(11);
		let server = chat(next, 100, 20, 500);
		server.reconnect();
		let client = reader(server);
		settle(server, client);
		expect(ids(client.state.entries)).toEqual(ids(server.entries));
		server.changes.react();
		let reacted = server.entries.find(entry => entry.reactions)!;
		server.reconnect();
		client.read();
		// Before anything is read again, nothing the reader saw has gone.
		expect(ids(client.state.entries)).toEqual(ids(server.entries));
		expect(client.state.stale).toBe(80);
		settle(server, client);
		expect(client.state.entries.find(entry => entry.id === reacted.id)?.reactions)
			.toEqual(reacted.reactions);
		expect(client.state.stale).toBeUndefined();
	});

	// The formal model's counterexample: the oldest entry held is taken out while a page is asked for
	// before it, and a thread's reply stamped before it lands between it and the next.
	it("keeps a thread reply copied in above the first entry held once that entry is taken out", () => {
		let state = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [said("b", 2), said("d", 4)],
			seq: 4,
			more: true,
		});
		let ask = pageAsk(state, true)!;
		expect(ask).toMatchObject({ before: "b", time: 2, seq: 2 });
		state = transcriptReducer(state, { kind: "removed", ids: ["b"] });
		state = transcriptReducer(state, { kind: "message", entry: { ...said("c", 3), seq: 5 } });
		state = transcriptReducer(state, { kind: "message", entry: said("c", 3) });
		state = transcriptReducer(state, {
			kind: "page",
			generation: state.generation!,
			before: ask.before,
			entries: [said("a", 1)],
			more: false,
		});
		expect(ids(state.entries)).toEqual(["a", "c", "d"]);
		expect(state.older).toBeUndefined();
	});

	it("reads back to the first entry of a Chat said before sequences, whatever is taken out", () => {
		// The review's case: the place's own entry is taken out, and the page before it is entries of
		// its second the reader already holds.
		let server = [
			legacy("a", 5),
			legacy("b", 6),
			legacy("c", 7),
			legacy("d", 7),
			legacy("e", 7),
			legacy("f", 8),
		];
		let state = transcriptReducer(initialTranscript, { kind: "history", entries: server });
		state = transcriptReducer(state, { kind: "history", entries: server.slice(2), more: true });
		expect(state.stale).toBe(2);
		server = server.filter(entry => entry.id !== "c");
		state = transcriptReducer(state, { kind: "removed", ids: ["c"] });
		let asks: Ask[] = [];
		for (let ask = pageAsk(state, true); ask; ask = pageAsk(state, true)) {
			asks.push(ask);
			if (asks.length > 10) break;
			let found = answer(server, ask, 1);
			state = transcriptReducer(state, {
				kind: "page",
				generation: state.generation!,
				before: ask.before,
				entries: found.entries,
				more: found.more,
			});
		}
		expect(ids(state.entries)).toEqual(ids(server));
		expect(asks.length).toBeLessThan(10);

		// And from any list order of one second, whatever is taken out between pages.
		for (let seed = 1; seed <= 300; seed++) {
			let next = random(seed);
			let size = 6 + Math.floor(next() * 20);
			let entries = Array.from(
				{ length: size },
				(_, index) => legacy(`l${index}`, 100 + Math.floor(next() * 3)),
			)
				.toSorted((one, other) => one.ts - other.ts);
			let paged = transcriptReducer(initialTranscript, {
				kind: "history",
				entries: entries.slice(-3),
				more: entries.length > 3,
			});
			let cap = 1 + Math.floor(next() * 4);
			let step = 0;
			for (; step < 500; step++) {
				if (next() < 0.3 && entries.length > 1) {
					let gone = entries[Math.floor(next() * entries.length)]!;
					entries = entries.filter(entry => entry !== gone);
					paged = transcriptReducer(paged, { kind: "removed", ids: [gone.id] });
				}
				let ask = pageAsk(paged, true);
				if (!ask) break;
				let found = answer(entries, ask, cap);
				paged = transcriptReducer(paged, {
					kind: "page",
					generation: paged.generation!,
					before: ask.before,
					entries: found.entries,
					more: found.more,
				});
			}
			expect({ seed, settled: step < 500 }).toEqual({ seed, settled: true });
			expect({ seed, entries: ids(paged.entries) }).toEqual({ seed, entries: ids(entries) });
		}
	});

	it("still reads what is older after the only entry held from before a reconnect is taken out", () => {
		let state = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [said("e0", 8), said("e1", 10), said("e2", 11)],
			seq: 11,
		});
		state = transcriptReducer(state, {
			kind: "history",
			entries: [said("e1", 10), said("e2", 11)],
			seq: 11,
			more: true,
		});
		expect(state.stale).toBe(1);
		state = transcriptReducer(state, { kind: "removed", ids: ["e0"] });
		// A thread's reply copied in, stamped before the place the pages reached: a page brings it.
		let reply = { ...said("t", 9), seq: 12 };
		state = transcriptReducer(state, { kind: "message", entry: reply });
		let ask = pageAsk(state, true);
		expect(ask).toMatchObject({ before: "e1" });
		state = transcriptReducer(state, {
			kind: "page",
			generation: state.generation!,
			before: ask!.before,
			entries: [reply],
			more: false,
		});
		expect(ids(state.entries)).toEqual(["t", "e1", "e2"]);
		expect(state.low).toBeUndefined();
	});

	it("counts the messages that arrive, live or in a history, and none a page brings", () => {
		let state = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [said("c", 3), said("d", 4)],
			seq: 4,
			more: true,
		});
		let start = state.arrived ?? 0;
		state = transcriptReducer(state, { kind: "message", entry: said("e", 5) });
		expect((state.arrived ?? 0) - start).toBe(1);
		state = transcriptReducer(state, {
			kind: "page",
			generation: state.generation!,
			before: "c",
			entries: [said("a", 1), said("b", 2)],
			more: false,
		});
		expect((state.arrived ?? 0) - start).toBe(1);
		// After a reconnect, what the history has that was not held arrived meanwhile.
		state = transcriptReducer(state, {
			kind: "history",
			entries: [said("d", 4), said("e", 5), said("f", 6), said("g", 7)],
			seq: 7,
			more: true,
		});
		expect((state.arrived ?? 0) - start).toBe(3);
		expect(state.entries).toHaveLength(7);
	});

	it("asks for a linked message's page in one go, and nothing it holds or when nothing is older", () => {
		let paged = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [said("c", 3), said("d", 4)],
			seq: 4,
			more: true,
		});
		expect(pageAsk(paged, false)).toBeUndefined();
		expect(pageAsk(paged, true, "a")).toEqual({
			before: "c",
			time: 3,
			seq: 3,
			limit: 200,
			until: "a",
		});
		expect(pageAsk(paged, true, "d")).toEqual({ before: "c", time: 3, seq: 3, limit: 200 });
		let whole = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [said("c", 3), said("d", 4)],
			seq: 4,
		});
		expect(pageAsk(whole, true, "a")).toBeUndefined();
	});

	it("draws a turn from the entries after the sequence it began at, however few are held", () => {
		let turn: Chat.Turn = {
			id: "t",
			handle: "ana",
			started: 0,
			entryOffset: 300,
			startSeq: 1,
			responded: true,
		};
		let state = transcriptReducer(initialTranscript, {
			kind: "history",
			entries: [worked("a", 1), worked("b", 2)],
			turn,
			seq: 2,
			more: true,
		});
		expect(progressOf(state, true, false).working).toMatchObject({ entryOffset: 1, anchorId: "b" });
		state = transcriptReducer(state, {
			kind: "turn",
			turn: { ...turn, id: "next", entryOffset: 303, startSeq: 2 },
		});
		expect(shownWork(state)).toEqual([
			{ turnId: "t", entryOffset: 1, endOffset: 2, anchorId: "b" },
		]);
		// A page of older entries above changes where the turn is among those held, not which it is.
		state = transcriptReducer(state, {
			kind: "page",
			generation: state.generation!,
			before: "a",
			entries: [worked("z", 0)],
			more: false,
		});
		expect(shownWork(state)).toEqual([
			{ turnId: "t", entryOffset: 2, endOffset: 3, anchorId: "b" },
		]);
	});
});
