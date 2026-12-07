/**
 * The one gate through which a message waiting in a document's line asks for its Planner: it asks
 * only for a message that still waits within its hour, while no Planner is attached, whose sender
 * may still edit the document and, for a kept MCP instruction, whose caller still stands; and it
 * says why it didn't ask, for the line to act on.
 */
import { expect, test } from "bun:test";

import { askForWaiting } from "./line-ask";

import type { Chat as Wire } from "@chopin/protocol";
import type { Queued } from "./message-queue";
import type { WaitingAsk, WaitingAsked } from "./line-ask";

const KEPT: Queued = {
	entry: "e1",
	handle: "ana",
	text: "draft it",
	userId: "U_ana",
	sessionId: "login-1",
	invoked: true,
	caller: { asked: "2026-12-07T00:00:00.000Z", generation: 3, grant: "grant-ana" },
};

/** The message's entry, sent `ago` seconds ago. */
function sent(ago = 0): Wire.Entry {
	return {
		id: "e1",
		author: { kind: "member", handle: "ana" },
		text: "draft it",
		ts: Math.floor(Date.now() / 1000) - ago,
		queued: { rev: 1, position: 1, machine: true },
	};
}

/** A gate where everything allows the ask, but what `changes` says, and the asks it made. */
function gate(changes: Partial<WaitingAsk> = {}) {
	let asked: string[] = [];
	let made: WaitingAsk = {
		attached: () => false,
		current: () => true,
		entry: () => sent(),
		writes: async () => true,
		stands: async () => true,
		ask: async userId => void asked.push(userId),
		...changes,
	};
	return { made, asked };
}

test("a message that still waits, while nothing is attached, asks once for its sender", async () => {
	let { made, asked } = gate();
	expect(await askForWaiting(made, KEPT)).toBe("asked");
	expect(asked).toEqual(["U_ana"]);
});

test("one it doesn't ask for asks for nothing, and the gate says why", async () => {
	let cases: Array<[WaitingAsked, Partial<WaitingAsk>]> = [
		["denied", { writes: async () => false }],
		["unknown", { writes: async () => undefined }],
		["unknown", { writes: async () => Promise.reject(new Error("GitHub")) }],
		["ended", { stands: async () => false }],
		["unknown", { stands: async () => undefined }],
		["unknown", { stands: async () => Promise.reject(new Error("storage")) }],
		["gone", { current: () => false }],
		["attached", { attached: () => true }],
		["over", { entry: () => sent(61 * 60) }],
	];
	for (let [outcome, changes] of cases) {
		let { made, asked } = gate(changes);
		expect(await askForWaiting(made, KEPT), outcome).toBe(outcome);
		expect(asked, outcome).toEqual([]);
	}
});

test("what changes while its sender's access and its caller are read is read again before it asks", async () => {
	// Taken out of line meanwhile.
	let waiting = true;
	let taken = gate({
		current: () => waiting,
		writes: async () => {
			waiting = false;
			return true;
		},
	});
	expect(await askForWaiting(taken.made, KEPT)).toBe("gone");
	expect(taken.asked).toEqual([]);
	// Its hour ran out meanwhile.
	let entry = sent(60 * 60 - 1);
	let late = gate({
		entry: () => entry,
		stands: async () => {
			entry = sent(60 * 60 + 1);
			return true;
		},
	});
	expect(await askForWaiting(late.made, KEPT)).toBe("over");
	expect(late.asked).toEqual([]);
	// A Planner attached meanwhile.
	let attached = false;
	let came = gate({
		attached: () => attached,
		stands: async () => {
			attached = true;
			return true;
		},
	});
	expect(await askForWaiting(came.made, KEPT)).toBe("attached");
	expect(came.asked).toEqual([]);
});

test("a person's own waiting message isn't asked about a caller", async () => {
	let { caller: _caller, invoked: _invoked, ...message } = KEPT;
	let { made, asked } = gate({ stands: async () => false });
	expect(await askForWaiting(made, message)).toBe("asked");
	expect(asked).toEqual(["U_ana"]);
});
