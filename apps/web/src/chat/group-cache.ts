/**
 * `group()` that hands back what it handed out last time wherever it still says the same. Each call
 * groups afresh, then keeps the previous call's Message and Group objects in place of fresh ones
 * equal to them, so a memoized row whose message did not change is given the very object it drew,
 * and a streamed word renders its own row rather than every row of the transcript.
 *
 * Equal means equal by value, compared a few levels down with `Object.is` at the leaves. Past that
 * depth, and for anything that is not an array or a plain record, only the same object is equal, so
 * a miss can only cost a row a render, never leave one drawing what it no longer says. Nothing is
 * changed once it is handed out.
 */
import { group } from "./model";

import type { Group, Message } from "./model";

/** Whether `a` and `b` say the same, comparing arrays and plain records `depth` levels down. */
function same(a: unknown, b: unknown, depth: number): boolean {
	if (Object.is(a, b)) return true;
	if (depth === 0 || typeof a !== "object" || typeof b !== "object" || !a || !b) return false;
	if (Array.isArray(a)) {
		if (!Array.isArray(b) || a.length !== b.length) return false;
		for (let i = 0; i < a.length; i++) if (!same(a[i], b[i], depth - 1)) return false;
		return true;
	}
	if (Array.isArray(b)) return false;
	// A Date, Map or Set keeps what it holds out of its keys.
	if (
		Object.getPrototypeOf(a) !== Object.prototype || Object.getPrototypeOf(b) !== Object.prototype
	) return false;
	// A key holding `undefined` reads as one that is absent, as `{ ...entry, tools: undefined }` does.
	let left = a as Record<string, unknown>;
	let right = b as Record<string, unknown>;
	let count = 0;
	for (let key in right) {
		if (right[key] === undefined) continue;
		count++;
		if (!same(left[key], right[key], depth - 1)) return false;
	}
	for (let key in left) if (left[key] !== undefined) count--;
	return count === 0;
}

/** A message's tool calls, reactions and their handles are three levels below it. */
const DEPTH = 4;

function keyOf(item: Group): string {
	return item.kind === "messages" ? `m:${item.messages[0]!.id}` : `${item.kind}:${item.id}`;
}

/** A `group()` of its own for one transcript, which remembers only what its last call handed out. */
export function makeGroupCache(): (...args: Parameters<typeof group>) => Group[] {
	let messages = new Map<string, Message>();
	let groups = new Map<string, Group>();
	let last: Group[] = [];
	return (...args) => {
		let fresh = group(...args);
		let nextMessages = new Map<string, Message>();
		let nextGroups = new Map<string, Group>();
		let unchanged = fresh.length === last.length;
		let result = fresh.map((item, index) => {
			let kept: Group = item;
			let before = groups.get(keyOf(item));
			if (item.kind === "messages") {
				let shared = item.messages.map(message => {
					let old = messages.get(message.id);
					let use = old && same(old, message, DEPTH) ? old : message;
					nextMessages.set(message.id, use);
					return use;
				});
				if (
					before?.kind === "messages" && before.messages.length === shared.length
					&& shared.every((message, at) => message === before.messages[at])
					&& same(before.author, item.author, 1)
				) kept = before;
				else kept = { ...item, messages: shared };
			} else if (before && same(before, item, DEPTH)) kept = before;
			nextGroups.set(keyOf(kept), kept);
			if (kept !== last[index]) unchanged = false;
			return kept;
		});
		messages = nextMessages;
		groups = nextGroups;
		if (unchanged) return last;
		last = result;
		return result;
	};
}
