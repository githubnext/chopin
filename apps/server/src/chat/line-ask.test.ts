/**
 * The one gate through which a message waiting in a document's line asks for its Planner: it asks
 * only for a message that still waits within its hour, while no Planner is attached, whose sender
 * may still edit the document and, for a kept MCP instruction, whose caller still stands.
 */
import { expect, test } from "bun:test";

import { askForWaiting } from "./line-ask";

import type { Chat as Wire } from "@chopin/protocol";
import type { Queued } from "./message-queue";
import type { WaitingAsk } from "./line-ask";

const KEPT: Queued = {
	entry: "e1",
	handle: "ana",
	text: "draft it",
	userId: "U_ana",
	sessionId: "login-1",
	invoked: true,
	caller: { asked: "2026-12-07T00:00:00.000Z", generation: 3, grant: "grant-ana" },
};

/** A gate where everything allows the ask, but what `changes` says, and the asks it made. */
function gate(changes: Partial<WaitingAsk> = {}) {
	let asked: string[] = [];
	let entry: Wire.Entry = {
		id: "e1",
		author: { kind: "member", handle: "ana" },
		text: "draft it",
		ts: Math.floor(Date.now() / 1000),
		queued: { rev: 1, position: 1, machine: true },
	};
	let made: WaitingAsk = {
		attached: () => false,
		current: () => true,
		entry: () => entry,
		writes: async () => true,
		stands: async () => true,
		ask: async userId => void asked.push(userId),
		...changes,
	};
	return { made, asked };
}

test("a message that still waits, while nothing is attached, asks once for its sender", async () => {
	let { made, asked } = gate();
	expect(await askForWaiting(made, KEPT)).toBe(true);
	expect(asked).toEqual(["U_ana"]);
});

test("one refused, taken out, past its hour, behind an attached Planner, or whose caller ended or can't be told about asks for nothing", async () => {
	let hourAgo: Wire.Entry = {
		id: "e1",
		author: { kind: "member", handle: "ana" },
		text: "draft it",
		ts: Math.floor(Date.now() / 1000) - 61 * 60,
		queued: { rev: 1, position: 1, machine: true },
	};
	let cases: Array<[string, Partial<WaitingAsk>]> = [
		["its sender can no longer edit", { writes: async () => false }],
		["its sender's access can't be read", { writes: async () => undefined }],
		["its caller ended", { stands: async () => false }],
		["its caller can't be told about", { stands: async () => undefined }],
		["its caller's read failed", { stands: async () => Promise.reject(new Error("storage")) }],
		["it no longer waits", { current: () => false }],
		["a Planner is attached", { attached: () => true }],
		["its hour is up", { entry: () => hourAgo }],
	];
	for (let [why, changes] of cases) {
		let { made, asked } = gate(changes);
		expect(await askForWaiting(made, KEPT), why).toBe(false);
		expect(asked, why).toEqual([]);
	}
	// Taken out of line while its sender's access was read: it asks for nothing either.
	let waiting = true;
	let { made, asked } = gate({
		current: () => waiting,
		writes: async () => {
			waiting = false;
			return true;
		},
	});
	expect(await askForWaiting(made, KEPT)).toBe(false);
	expect(asked).toEqual([]);
});

test("a person's own waiting message isn't asked about a caller", async () => {
	let { caller: _caller, invoked: _invoked, ...message } = KEPT;
	let { made, asked } = gate({ stands: async () => false });
	expect(await askForWaiting(made, message)).toBe(true);
	expect(asked).toEqual(["U_ana"]);
});
