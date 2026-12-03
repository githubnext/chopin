import { describe, expect, test } from "bun:test";

import { FrameBatch } from "./frame-batch";
import { manualClock, random } from "./frame-batch.test-fixtures";
import { LiveFrames } from "./live-frames";
import { initialThreadsState, threadsReducer } from "./threads/thread-model";
import { initialTranscript, transcriptReducer } from "./transcript-state";

import type { Chat as Wire } from "@chopin/protocol";
import type { ThreadsAction } from "./threads/thread-model";
import type { TranscriptAction } from "./transcript-state";

/** Chat's two reducers, the real ones, behind `LiveFrames` on a clock the test moves. */
function chat() {
	let time = manualClock();
	let state = { transcript: initialTranscript, threads: initialThreadsState };
	let log: string[] = [];
	let frames = new LiveFrames({
		transcript: action => {
			log.push(`transcript ${action.kind}`);
			state.transcript = transcriptReducer(state.transcript, action);
		},
		threads: action => {
			log.push(`threads ${action.kind}`);
			state.threads = threadsReducer(state.threads, action);
		},
	}, new FrameBatch(time.clock));
	return { frames, state, time, log };
}

let ROOT: Wire.Entry = {
	id: "root",
	author: { kind: "member", handle: "ana" },
	text: "Look at the cart?",
	ts: 10,
};

function agentEntry(id: string, text: string, streaming = true): Wire.Entry {
	return { id, author: { kind: "agent" }, text, ts: 20, ...(streaming ? { streaming } : {}) };
}

let delta = (id: string, text: string, at?: number): Wire.Delta => ({
	kind: "chat:delta",
	ts: 0,
	id,
	text,
	...(at === undefined ? {} : { at }),
});

let tool = (entry: string, id: string, status: Wire.ToolStatus, rev: number): Wire.Tool => ({
	kind: "chat:tool",
	ts: 0,
	entry,
	activity: { id, name: "grep", status, rev, order: Number(id.slice(1)) },
});

let inThread = (frame: Wire.InThreadFrame): Wire.InThread => ({
	kind: "chat:in-thread",
	ts: 0,
	rootId: "root",
	frame,
});

let opened = (entries: Wire.Entry[]): Wire.ThreadOpened => ({
	kind: "chat:thread",
	ts: 0,
	rootId: "root",
	root: ROOT,
	forkedAt: 10,
	entries,
	busy: true,
});

describe("LiveFrames", () => {
	test("streamed text waits for the next frame, then is drawn in the order it came", () => {
		let { frames, state, time } = chat();
		frames.transcript({
			kind: "turn",
			turn: { id: "t", handle: "ana", started: 1, entryOffset: 0, responded: false },
		});
		frames.transcript({ kind: "message", entry: agentEntry("a", "") });
		for (let piece of ["The", " cart", " holds"]) frames.delta(delta("a", piece));
		expect(state.transcript.entries[0]!.text).toBe("");
		expect(state.transcript.turn?.responded).toBe(false);
		time.frame();
		expect(state.transcript.entries[0]!.text).toBe("The cart holds");
		expect(state.transcript.turn?.responded).toBe(true);
	});

	test("a failed tool call is drawn at once, after the reports that came before it", () => {
		let { frames, state, log } = chat();
		frames.transcript({ kind: "message", entry: agentEntry("a", "Working", false) });
		frames.tool(tool("a", "c1", "running", 1));
		frames.tool(tool("a", "c2", "running", 1));
		expect(state.transcript.entries[0]!.tools).toBeUndefined();
		frames.tool(tool("a", "c1", "failed", 2));
		expect(state.transcript.entries[0]!.tools?.map(call => [call.id, call.status])).toEqual([
			["c1", "failed"],
			["c2", "running"],
		]);
		expect(log).toEqual([
			"transcript message",
			"transcript tool",
			"transcript tool",
			"transcript tool",
		]);
	});

	test("a thread's streamed text waits too, and the thread's snapshot applies it first", () => {
		let { frames, state, time, log } = chat();
		frames.threads({ kind: "open", rootId: "root", root: ROOT, nowSeconds: 10 });
		frames.inThread(inThread({ kind: "chat:message", ts: 0, entry: agentEntry("r", "Part") }));
		frames.inThread(inThread(delta("r", " one", 4)));
		frames.inThread(inThread(tool("r", "c1", "running", 1)));
		expect(state.threads.threads.root!.transcript.entries[0]!.text).toBe("Part");
		// The reply to `chat:thread` arrives: what came before it is applied first, then the snapshot.
		frames.threads({ kind: "opened", frame: opened([agentEntry("r", "Part one")]) });
		expect(log.slice(-3)).toEqual(["threads in-thread", "threads in-thread", "threads opened"]);
		// What comes after the snapshot is applied after it.
		frames.inThread(inThread(delta("r", " two", 8)));
		time.frame();
		let thread = state.threads.threads.root!;
		expect(thread.loaded).toBe(true);
		expect(thread.transcript.entries[0]!.text).toBe("Part one two");
		expect(thread.transcript.entries[0]!.tools?.map(call => call.id)).toEqual(["c1"]);
	});

	test("Stop, in Chat or a thread, draws what arrived before it is sent", () => {
		let { frames, log } = chat();
		frames.transcript({ kind: "message", entry: agentEntry("a", "") });
		frames.delta(delta("a", "Halfway"));
		frames.inThread(inThread(delta("r", " there")));
		frames.stop(() => log.push("chat:abort"));
		expect(log.slice(1)).toEqual([
			"transcript delta",
			"transcript responded",
			"threads in-thread",
			"chat:abort",
		]);
	});

	test("what waits is applied when the socket that sent it goes, and nothing is left to apply", () => {
		let { frames, state, time } = chat();
		frames.transcript({ kind: "message", entry: agentEntry("a", "") });
		frames.delta(delta("a", "Last words"));
		frames.flush();
		expect(state.transcript.entries[0]!.text).toBe("Last words");
		expect(time.pending()).toBe(0);
	});

	test("over random streams, Chat and its threads end as they would with every frame applied as it came", () => {
		for (let seed = 1; seed <= 150; seed++) {
			let next = random(seed);
			let pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)]!;
			let { frames, state, time } = chat();
			// The same frames, each applied the moment it arrives, as Chat did before.
			let direct = { transcript: initialTranscript, threads: initialThreadsState };
			let toTranscript = (action: TranscriptAction) => {
				direct.transcript = transcriptReducer(direct.transcript, action);
			};
			let toThreads = (action: ThreadsAction) => {
				direct.threads = threadsReducer(direct.threads, action);
			};
			let waiting = false;
			let entries: string[] = [];
			let calls = 0;
			let rev = 0;
			let text = new Map<string, string>();
			frames.threads({ kind: "open", rootId: "root", root: ROOT, nowSeconds: 10 });
			toThreads({ kind: "open", rootId: "root", root: ROOT, nowSeconds: 10 });
			for (let step = 0; step < 120; step++) {
				let roll = next();
				let thread = next() < 0.3;
				if (roll < 0.1 || entries.length === 0) {
					let id = `e${entries.length}`;
					entries.push(id);
					text.set(id, "");
					let frame: Wire.Message = { kind: "chat:message", ts: 0, entry: agentEntry(id, "") };
					if (thread) {
						frames.inThread(inThread(frame));
						toThreads({ kind: "in-thread", frame: inThread(frame) });
					} else {
						frames.transcript({ kind: "message", entry: frame.entry });
						toTranscript({ kind: "message", entry: frame.entry });
					}
					waiting = false;
				} else if (roll < 0.5) {
					let id = pick(entries);
					let piece = pick([" a", " b", "c", "\n\n- d", " `e`"]);
					let at = next() < 0.5 ? text.get(id)!.length : undefined;
					text.set(id, text.get(id)! + piece);
					let frame = delta(id, piece, at);
					if (thread) {
						frames.inThread(inThread(frame));
						toThreads({ kind: "in-thread", frame: inThread(frame) });
					} else {
						frames.delta(frame);
						toTranscript({ kind: "delta", id, text: piece, ...(at === undefined ? {} : { at }) });
						if (piece.trim()) toTranscript({ kind: "responded" });
					}
					waiting = true;
				} else if (roll < 0.7) {
					let status = pick<Wire.ToolStatus>(["running", "running", "done", "failed"]);
					let frame = tool(pick(entries), `c${next() < 0.5 ? calls++ : calls}`, status, ++rev);
					if (thread) {
						frames.inThread(inThread(frame));
						toThreads({ kind: "in-thread", frame: inThread(frame) });
					} else {
						frames.tool(frame);
						toTranscript({ kind: "tool", entryId: frame.entry, activity: frame.activity });
					}
					if (status === "failed") waiting = false;
					else waiting = true;
				} else if (roll < 0.76) {
					let turn = next() < 0.5
						? undefined
						: { id: `t${step}`, handle: "ana", started: step, entryOffset: 0, responded: false };
					frames.transcript({ kind: "turn", turn });
					toTranscript({ kind: "turn", turn });
					waiting = false;
				} else if (roll < 0.8) {
					let snapshot = { kind: "history" as const, entries: direct.transcript.entries };
					frames.transcript(snapshot);
					toTranscript(snapshot);
					waiting = false;
				} else if (roll < 0.84) {
					let snapshot = opened(direct.threads.threads.root?.transcript.entries ?? []);
					frames.threads({ kind: "opened", frame: snapshot });
					toThreads({ kind: "opened", frame: snapshot });
					waiting = false;
				} else if (roll < 0.92) {
					time.frame();
					waiting = false;
				} else if (roll < 0.97) {
					time.timer();
					waiting = false;
				} else {
					frames.stop(() => {});
					waiting = false;
				}
				// Whenever nothing waits, what is drawn is what Chat drew before.
				if (!waiting) expect(state).toEqual(direct);
			}
			time.timer();
			expect(state).toEqual(direct);
		}
	});
});
