import { describe, expect, it } from "bun:test";

import { appendEntries, takeOut } from "./chronology";
import { HISTORY_PAGE, MAX_PAGE, newestPage, pageBefore, UNTIL_CONTEXT } from "./pages";
import { greet, page } from "./service";

import type { Chat as Wire } from "@chopin/protocol";
import type { Transcript } from "./chronology";

function said(id: string, ts: number, seq?: number): Wire.Entry {
	return { id, author: { kind: "system" }, text: id, ts, ...(seq === undefined ? {} : { seq }) };
}

function numbered(count: number): Wire.Entry[] {
	return Array.from({ length: count }, (_, at) => said(`m${at}`, 1000 + at, at + 1));
}

const ids = (entries: readonly Wire.Entry[]) => entries.map(entry => entry.id);

function ask(entry: Wire.Entry, more: Partial<Wire.PageAsk> = {}): Wire.PageAsk {
	return {
		kind: "chat:page",
		ts: 0,
		before: entry.id,
		time: entry.ts,
		...(entry.seq === undefined ? {} : { seq: entry.seq }),
		...more,
	};
}

describe("Chat history in pages", () => {
	it("greets with the newest entries and says older ones are left out", () => {
		let entries = numbered(450);
		let page = newestPage(entries);
		expect(page.entries).toHaveLength(HISTORY_PAGE);
		expect(page.entries[0]!.id).toBe("m250");
		expect(page.entries.at(-1)!.id).toBe("m449");
		expect(page.more).toBe(true);
		expect(newestPage(numbered(12))).toEqual({ entries: numbered(12), more: false });
	});

	it("sends the entries right before the oldest one held, back to the first", () => {
		let entries = numbered(450);
		let first = pageBefore(entries, ask(entries[250]!));
		expect(ids(first.entries)).toEqual(ids(entries.slice(50, 250)));
		expect(first.more).toBe(true);
		let last = pageBefore(entries, ask(entries[50]!));
		expect(ids(last.entries)).toEqual(ids(entries.slice(0, 50)));
		expect(last.more).toBe(false);
	});

	it("caps what a page holds, and reaches back to a linked message in one page", () => {
		let entries = numbered(2000);
		expect(pageBefore(entries, ask(entries[1500]!, { limit: 5000 })).entries).toHaveLength(
			MAX_PAGE,
		);
		// The linked message comes with a screenful of what led to it, so it is not the first held.
		let linked = pageBefore(entries, ask(entries[1500]!, { until: "m1100" }));
		expect(linked.entries[0]!.id).toBe(`m${1100 - UNTIL_CONTEXT}`);
		expect(linked.entries.at(-1)!.id).toBe("m1499");
		// And so does one the page would have held anyway, near its start.
		let near = pageBefore(entries, ask(entries[1500]!, { until: "m1305" }));
		expect(near.entries[0]!.id).toBe(`m${1305 - UNTIL_CONTEXT}`);
		// Context never takes a page past the first entry, or past what a page may hold.
		expect(pageBefore(entries, ask(entries[1500]!, { until: "m10" })).entries[0]!.id)
			.toBe(`m${1500 - MAX_PAGE}`);
		expect(pageBefore(entries, ask(entries[100]!, { until: "m10" })).entries[0]!.id).toBe("m0");
		let far = pageBefore(entries, ask(entries[1500]!, { until: "m3" }));
		expect(far.entries).toHaveLength(MAX_PAGE);
		expect(far.entries.at(-1)!.id).toBe("m1499");
	});

	it("places an oldest entry that was taken out by its time and sequence, leaving nothing out", () => {
		let transcript: Transcript = { entries: numbered(300) };
		let oldest = transcript.entries[100]!;
		takeOut(transcript, [oldest.id]);
		let page = pageBefore(transcript.entries, ask(oldest));
		expect(ids(page.entries)).toEqual(ids(numbered(100).slice(0, 100)).slice(-HISTORY_PAGE));
		expect(page.entries.at(-1)!.id).toBe("m99");
	});

	it("cuts at the place asked for, where its entry has since moved to the end", () => {
		// A message that waited in line is stamped again when its turn starts.
		let entries = numbered(300);
		let oldest = { ...entries[100]! };
		let moved = entries.splice(100, 1)[0]!;
		Object.assign(moved, { ts: 5000, seq: 900 });
		entries.push(moved);
		let page = pageBefore(entries, ask(oldest, { limit: 3 }));
		expect(ids(page.entries)).toEqual(["m97", "m98", "m99"]);
	});

	it("takes in entries of the same second whose order is unknown rather than leave one out", () => {
		// Saved before sequences: only their place in the list orders them.
		let entries = [said("a", 5), said("b", 7), said("c", 7), said("d", 7), said("e", 9)];
		let gone = said("c", 7);
		let page = pageBefore(entries.filter(entry => entry.id !== "c"), ask(gone));
		expect(ids(page.entries)).toEqual(["a", "b", "d"]);
	});

	it("gives a reader paging back every entry exactly once, in order, while Chat goes on", () => {
		let random = seeded(7);
		for (let round = 0; round < 40; round++) {
			let transcript: Transcript = { entries: [] };
			let next = 0;
			// Each new entry is also sent live, as `chat:message` is.
			let add = (count: number) =>
				Array.from({ length: count }, () => {
					let entry = said(`e${next++}`, 1000 + Math.floor(next / 3));
					appendEntries(transcript, entry);
					return entry;
				});
			add(200 + Math.floor(random() * 900));
			let greeted = newestPage(transcript.entries, 50);
			let held = [...greeted.entries];
			let more = greeted.more;
			while (more) {
				// Between asks, Chat goes on and a Retry may take out entries anywhere, the oldest held too.
				held.push(...add(Math.floor(random() * 5)));
				if (random() < 0.3) {
					let victim = random() < 0.3
						? held[0]!
						: transcript.entries[Math.floor(random() * transcript.entries.length)]!;
					takeOut(transcript, [victim.id]);
					// The reader is told only once the removal is saved, after it asked.
					if (victim !== held[0]) held = held.filter(entry => entry.id !== victim.id);
				}
				let oldest = held[0]!;
				let page = pageBefore(transcript.entries, ask(oldest, { limit: 37 }));
				let known = new Set(ids(held));
				held = [...page.entries.filter(entry => !known.has(entry.id)), ...held];
				if (!transcript.entries.includes(oldest)) held = held.filter(entry => entry !== oldest);
				more = page.more;
			}
			expect(ids(held)).toEqual(ids(transcript.entries));
		}
	});
});

/** What a socket that asked for pages, or did not, is sent by `run`. */
function frames(pages: boolean, run: (ws: never) => void): Array<Record<string, unknown>> {
	let sent: Array<Record<string, unknown>> = [];
	let ws = {
		data: pages ? { chatPages: true } : {},
		send: (text: string) => sent.push(JSON.parse(text)),
	};
	run(ws as never);
	return sent;
}

describe("greeting a browser with Chat's history", () => {
	let chat = { entries: numbered(450), busy: false, lastSeq: 460 } as never;

	it("sends a browser that predates pages everything, as it always has", () => {
		let [history] = frames(false, ws => greet(chat, ws));
		expect(history).toMatchObject({ kind: "chat:history", seq: 460 });
		expect(ids(history!.entries as Wire.Entry[])).toEqual(ids(numbered(450)));
		expect(history).not.toHaveProperty("more");
		expect(history).not.toHaveProperty("start");
	});

	it("sends a browser that asks for pages the newest, and the page before its oldest when asked", () => {
		let [history] = frames(true, ws => greet(chat, ws));
		expect(history).toMatchObject({ kind: "chat:history", seq: 460, more: true });
		expect(history!.entries).toHaveLength(HISTORY_PAGE);
		let oldest = (history!.entries as Wire.Entry[])[0]!;
		let [older] = frames(true, ws => page(chat, ws, { ...ask(oldest), rid: "r1" }));
		expect(older).toMatchObject({ kind: "chat:page", rid: "r1", before: "m250", more: true });
		expect(ids(older!.entries as Wire.Entry[])).toEqual(ids(numbered(250).slice(50)));
	});
});

function seeded(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}
