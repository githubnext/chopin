import { describe, expect, it } from "bun:test";

import { makeGroupCache } from "./group-cache";
import { group } from "./model";
import { researchTranscript } from "./research-transcript";
import { initialTranscript, progressOf, transcriptReducer } from "./transcript-state";

import type { Chat, ConversationPlan } from "@chopin/protocol";
import type { Local } from "./chronology";
import type { Group, Message } from "./model";
import type { TranscriptAction, TranscriptState } from "./transcript-state";

/** A small seeded generator, so a failing case can be run again. */
function random(seed: number): () => number {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let value = Math.imul(seed ^ (seed >>> 15), seed | 1);
		value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

function pick<T>(next: () => number, items: readonly T[]): T {
	return items[Math.floor(next() * items.length)]!;
}

/** What a value says as the page reads it: keys in any order, and a key holding `undefined` absent. */
function said(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(said).join(",")}]`;
	if (value && typeof value === "object") {
		let record = value as Record<string, unknown>;
		return `{${
			Object.keys(record).filter(key => record[key] !== undefined).sort()
				.map(key => `${JSON.stringify(key)}:${said(record[key])}`).join(",")
		}}`;
	}
	return JSON.stringify(value);
}

type Args = Parameters<typeof group>;

/** What `Transcript` groups for a transcript state, as Chat gives it. */
function argsOf(state: TranscriptState, current: boolean, local: Local[]): Args {
	let progress = progressOf(state, current, false);
	return [state.entries, progress.working, state.completedWork, progress.suspended, local];
}

/**
 * What a Chat hears over its life, one frame at a time: messages from people and from the agent,
 * some blank or drawing nothing; words streamed into them; tool calls whose arguments, results and
 * errors change; turns that start and end; reactions whose people change at the same count; entries
 * taken out; the whole transcript again, as new objects saying the same, as a reconnect brings it.
 */
function frame(next: () => number, state: TranscriptState, clock: { n: number; ts: number }) {
	clock.ts += next() < 0.5 ? 0 : 1 + Math.floor(next() * 20);
	let agents = state.entries.filter(entry => entry.author.kind === "agent");
	let roll = next();
	if (roll < 0.2) {
		let agent = next() < 0.6;
		return {
			kind: "message",
			entry: {
				id: `m${clock.n++}`,
				author: agent
					? { kind: "agent" }
					: { kind: "member", handle: pick(next, ["ana", "bo"]) },
				text: pick(next, ["", " ", "---", "Probe it.", "x"]),
				ts: clock.ts,
				...(agent && next() < 0.5 ? { streaming: true } : {}),
			},
		} satisfies TranscriptAction;
	}
	if (roll < 0.25 && state.entries.length) {
		let entry = structuredClone(pick(next, state.entries));
		if (next() < 0.5) delete entry.streaming;
		return { kind: "message", entry } satisfies TranscriptAction;
	}
	if (roll < 0.5 && agents.length) {
		return {
			kind: "delta",
			id: pick(next, agents).id,
			text: pick(next, ["a", " ", "\n", "---", "word "]),
		} satisfies TranscriptAction;
	}
	if (roll < 0.65 && agents.length) {
		return {
			kind: "tool",
			entryId: pick(next, agents).id,
			activity: {
				id: `t${pick(next, [1, 2, 3])}`,
				name: pick(next, ["read_plan", "edit_doc", "ask"]),
				status: pick(next, ["running", "done", "failed"] as const),
				...(next() < 0.3 ? { args: pick(next, ["{}", '{"a":1}']) } : {}),
				...(next() < 0.3 ? { result: pick(next, ["ok", "partial", ""]) } : {}),
				...(next() < 0.3
					? {
						error: {
							code: pick(next, ["E1", "E2"]),
							...(next() < 0.5 ? { kind: pick(next, ["Timeout", "Refused"]) } : {}),
						},
					}
					: {}),
			},
		} satisfies TranscriptAction;
	}
	if (roll < 0.72) {
		return {
			kind: "turn",
			turn: state.turn ? undefined : {
				id: `turn${clock.n++}`,
				handle: "ana",
				started: clock.ts,
				entryOffset: state.entries.length,
				responded: false,
			},
		} satisfies TranscriptAction;
	}
	if (roll < 0.82 && state.entries.length) {
		let entry = pick(next, state.entries);
		return {
			kind: "reactions",
			id: entry.id,
			reactions: structuredClone(pick(next, [
				[],
				[{ emoji: "✅", handles: ["ana"] }],
				[{ emoji: "✅", handles: ["bo"] }],
				[{ emoji: "✅", handles: ["ana", "bo"] }],
				[{ emoji: "👍", handles: ["ana"] }],
				[{ emoji: "✅", handles: ["ana"] }, { emoji: "👍", handles: ["bo"] }],
			])),
			// A change of who reacted, at the same count, is all that differs without a sequence.
			...(next() < 0.5 ? { reactionsSeq: (entry.reactionsSeq ?? 0) + 1 } : {}),
		} satisfies TranscriptAction;
	}
	if (roll < 0.87 && state.entries.length) {
		return { kind: "removed", ids: [pick(next, state.entries).id] } satisfies TranscriptAction;
	}
	if (roll < 0.93) {
		return {
			kind: "history",
			entries: structuredClone(state.entries),
			...(state.turn ? { turn: structuredClone(state.turn) } : {}),
		} satisfies TranscriptAction;
	}
	return { kind: "responded" } satisfies TranscriptAction;
}

/** What only this browser has: sometimes a message still sending, sometimes chopin's note. */
function localOf(next: () => number, ts: number): Local[] {
	return [
		...next() < 0.3
			? [{
				kind: "entry" as const,
				entry: { id: "echo", author: { kind: "member" as const, handle: "ana" }, text: "Sent", ts },
			}]
			: [],
		...next() < 0.2 ? [{ kind: "note" as const, id: "note", ts }] : [],
	];
}

function offer(id: string, messageId: string): ConversationPlan.ResearchOffer {
	return {
		id,
		needId: `need-${id}`,
		contextId: "context",
		brief: "Compare the options",
		status: "offered",
		source: {
			messageId,
			author: { kind: "member", handle: "ana" },
			quote: "Probe it.",
			start: 0,
			end: 9,
		},
	};
}

function messagesOf(groups: readonly Group[]): Message[] {
	return groups.flatMap(item => item.kind === "messages" ? item.messages : []);
}

function keyOf(item: Group): string {
	return item.kind === "messages" ? `m:${item.messages[0]!.id}` : `${item.kind}:${item.id}`;
}

/**
 * Where what a call handed out breaks the cache's promise against what the call before it handed
 * out: a Message or Group that is the earlier object though it says something else, or a new object
 * though it says the same; a Group of messages is the earlier object exactly when its messages are.
 */
function broken(before: readonly Group[], after: readonly Group[]): string[] {
	let problems: string[] = [];
	let messages = new Map(messagesOf(before).map(message => [message.id, message]));
	for (let message of messagesOf(after)) {
		let old = messages.get(message.id);
		if (!old) continue;
		let unchanged = said(old) === said(message);
		if (unchanged && old !== message) problems.push(`${message.id} is new but says the same`);
		if (!unchanged && old === message) problems.push(`${message.id} is kept but changed`);
	}
	let groups = new Map(before.map(item => [keyOf(item), item]));
	for (let item of after) {
		let old = groups.get(keyOf(item));
		if (!old) continue;
		let unchanged = item.kind === "messages" && old.kind === "messages"
			? old.messages.length === item.messages.length
				&& item.messages.every((message, at) => message === old.messages[at])
				&& said(old.author) === said(item.author)
			: said(old) === said(item);
		if (unchanged !== (old === item)) {
			problems.push(`${keyOf(item)} is ${old === item ? "kept" : "new"}`);
		}
	}
	let whole = before.length === after.length && after.every((item, at) => item === before[at]);
	if (whole !== (before === after)) problems.push(`the list is ${whole ? "new" : "kept"}`);
	return problems;
}

describe("a memoized group()", () => {
	it("is group(), and keeps exactly what says the same, after every frame of a Chat", () => {
		let steps = 0;
		let kept = 0;
		for (let seed = 1; seed <= 150; seed++) {
			let next = random(seed);
			let grouped = makeGroupCache();
			let state = initialTranscript;
			let clock = { n: 0, ts: 1_700_000_000 };
			let states: TranscriptState[] = [];
			let before: Group[] | undefined;
			let shown = "";
			for (let step = 0; step < 60; step++) {
				// One frame at a time, or several between two renders, as frames batched for one paint.
				for (let count = next() < 0.3 ? 2 + Math.floor(next() * 3) : 1; count > 0; count--) {
					state = transcriptReducer(state, frame(next, state, clock));
				}
				states.push(state);
				// A render React throws away still asks: sometimes for a state already gone.
				let stale = next() < 0.15 ? pick(next, states) : undefined;
				for (let asked of stale ? [stale, state] : [state]) {
					let args = argsOf(asked, next() < 0.9, localOf(next, clock.ts));
					let got = grouped(...args);
					steps++;
					expect({ seed, step, groups: got }).toEqual({ seed, step, groups: group(...args) });
					if (before) {
						expect({ seed, step, before: JSON.stringify(before) }).toEqual({
							seed,
							step,
							before: shown,
						});
						expect({ seed, step, problems: broken(before, got) }).toEqual({
							seed,
							step,
							problems: [],
						});
						kept += messagesOf(got).filter(message => messagesOf(before!).includes(message))
							.length;
					}
					before = got;
					shown = JSON.stringify(got);
				}
			}
		}
		// The scripts exercise reuse, not only change.
		expect(steps).toBeGreaterThan(9_000);
		expect(kept).toBeGreaterThan(steps);
	});

	it("leaves researchTranscript drawing the same items, and a group no offer splits as itself", () => {
		for (let seed = 1; seed <= 60; seed++) {
			let next = random(seed);
			let grouped = makeGroupCache();
			let state = initialTranscript;
			let clock = { n: 0, ts: 1_700_000_000 };
			for (let step = 0; step < 40; step++) {
				state = transcriptReducer(state, frame(next, state, clock));
				let ids = state.entries.map(entry => entry.id);
				let offers = ids.length && next() < 0.6
					? [offer("a", pick(next, ids)), offer("b", pick(next, ids))]
					: [];
				let args = argsOf(state, true, []);
				let got = grouped(...args);
				let items = researchTranscript(got, offers);
				expect({ seed, step, items }).toEqual({
					seed,
					step,
					items: researchTranscript(group(...args), offers),
				});
				// An offer after a group's last message follows the group without splitting it.
				let split = new Set(offers.map(item => item.source.messageId));
				for (let item of got) {
					if (
						item.kind !== "messages"
						|| item.messages.slice(0, -1).some(message => split.has(message.id))
					) continue;
					expect({ seed, step, kept: items.includes(item) }).toEqual({ seed, step, kept: true });
				}
			}
		}
	});
});

function long(count: number): Chat.Entry[] {
	return Array.from({ length: count }, (_, index) => ({
		id: `message-${index}`,
		author: index % 4 === 2
			? { kind: "agent" as const }
			: { kind: "member" as const, handle: ["ana", "ben", "cy"][index % 3]! },
		text: `Message ${index}`,
		ts: 1_700_000_000 + index,
		...(index % 3 === 0 ? { reactions: [{ emoji: "👍", handles: ["ben"] }] } : {}),
	}));
}

/** The ids of the messages, and the first ids of the groups, that a call gave new objects. */
function renewed(before: readonly Group[], after: readonly Group[]) {
	let messages = new Set(messagesOf(before));
	return {
		messages: messagesOf(after).filter(message => !messages.has(message)).map(item => item.id),
		groups: after.filter(item => !before.includes(item)).map(keyOf),
	};
}

describe("one change in a long Chat", () => {
	let start = (actions: TranscriptAction[]) => {
		let grouped = makeGroupCache();
		let state = [{ kind: "history", entries: long(200) } as TranscriptAction, ...actions]
			.reduce(transcriptReducer, initialTranscript);
		return { grouped, state, groups: grouped(...argsOf(state, true, [])) };
	};

	it("gives only the message a streamed word went to a new object", () => {
		let live: Chat.Entry = {
			id: "live",
			author: { kind: "agent" },
			text: "Look",
			ts: 1_700_001_000,
			streaming: true,
		};
		let { grouped, state, groups } = start([{ kind: "message", entry: live }]);
		state = transcriptReducer(state, { kind: "delta", id: "live", text: "ing" });
		expect(renewed(groups, grouped(...argsOf(state, true, [])))).toEqual({
			messages: ["live"],
			groups: ["m:live"],
		});
	});

	it("gives only the working row new objects for a tool call of the turn", () => {
		let turn = {
			id: "turn",
			handle: "ana",
			started: 1_700_001_000,
			entryOffset: 200,
			responded: false,
		};
		let { grouped, state, groups } = start([
			{ kind: "turn", turn },
			{
				kind: "message",
				entry: { id: "live", author: { kind: "agent" }, text: "", ts: 1_700_001_000, tools: [] },
			},
			{
				kind: "tool",
				entryId: "live",
				activity: { id: "t1", name: "read_plan", status: "running" },
			},
		]);
		state = transcriptReducer(state, {
			kind: "tool",
			entryId: "live",
			activity: { id: "t1", name: "read_plan", status: "done" },
		});
		expect(renewed(groups, grouped(...argsOf(state, true, [])))).toEqual({
			messages: ["live"],
			groups: ["m:live"],
		});
	});

	it("gives only the message a reaction went to a new object, in its group", () => {
		let { grouped, state, groups } = start([]);
		state = transcriptReducer(state, {
			kind: "reactions",
			id: "message-10",
			reactions: [{ emoji: "✅", handles: ["ana"] }],
		});
		expect(renewed(groups, grouped(...argsOf(state, true, [])))).toEqual({
			messages: ["message-10"],
			groups: ["m:message-10"],
		});
	});

	it("hands back the same list for the whole transcript again, as a reconnect brings it", () => {
		let { grouped, state, groups } = start([]);
		state = transcriptReducer(state, { kind: "history", entries: structuredClone(long(200)) });
		expect(grouped(...argsOf(state, true, []))).toBe(groups);
	});
});
