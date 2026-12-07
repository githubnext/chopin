/**
 * The one gate through which a message waiting in a document's line asks for its Planner, as its
 * sender's request (`queued-message`): as the line resumes (`resumeLine`), and as a kept MCP
 * instruction finds nothing starting its machine once its caller is known to stand
 * (`Room.askForWaiting`).
 */
import { machineWaitOver } from "./service";

import type { Chat as Wire } from "@chopin/protocol";
import type { KeptCaller, Queued } from "./message-queue";

export type WaitingAsk = {
	/** Whether a Planner is attached to the document now: then nothing is asked. */
	attached: () => boolean;
	/** Whether the message still waits, where it must, in the document's open Chat. */
	current: () => boolean;
	/** The message's entry, for its hour. */
	entry: () => Wire.Entry | undefined;
	/** Whether its sender may still edit the document (`chat/sender-access.ts`). */
	writes: (item: Queued) => Promise<boolean | undefined>;
	/** Whether a kept MCP instruction's caller still stands (`KeptCaller`). */
	stands: (userId: string, sessionId: string | undefined, caller: KeptCaller) => Promise<
		boolean | undefined
	>;
	/** Asks for the Planner for the sender, and lets what waits for it through. */
	ask: (userId: string) => Promise<void>;
};

/**
 * How the gate ended: it `asked`; or it didn't, because a Planner is `attached`, the message is
 * `gone` from where it must wait, its hour is `over`, its sender can't edit the document any more
 * (`denied`), a kept instruction's caller `ended`, or either of those can't be told now (`unknown`).
 */
export type WaitingAsked = "asked" | "attached" | "gone" | "over" | "denied" | "ended" | "unknown";

/**
 * Asks for the document's Planner for `item` only while no Planner is attached, it still waits
 * (`current`) within its hour, its sender may still edit the document, and, for a kept MCP
 * instruction, its caller still stands. Where it waits, and its hour, are read again after the
 * slower reads, just before it asks. A message it doesn't ask for asks for nothing: the line lets
 * it go, holds it, or ends its hour, as the outcome says.
 */
export async function askForWaiting(gate: WaitingAsk, item: Queued): Promise<WaitingAsked> {
	let still = (): WaitingAsked | undefined => {
		if (!gate.current()) return "gone";
		if (gate.attached()) return "attached";
		let entry = gate.entry();
		if (entry && machineWaitOver(entry, Date.now())) return "over";
		return undefined;
	};
	let before = still();
	if (before) return before;
	let writes = await gate.writes(item).catch(() => undefined);
	if (writes === false) return "denied";
	if (writes === undefined) return "unknown";
	if (item.caller) {
		let stands = await gate.stands(item.userId, item.sessionId, item.caller).catch(() => undefined);
		if (stands === false) return "ended";
		if (stands === undefined) return "unknown";
	}
	let after = still();
	if (after) return after;
	await gate.ask(item.userId);
	return "asked";
}
