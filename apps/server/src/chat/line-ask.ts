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
	/** Whether the message still waits, first where it must be, in the document's open Chat. */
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
 * Asks for the document's Planner for `item` only while no Planner is attached, it still waits
 * (`current`) within its hour, its sender may still edit the document, and, for a kept MCP
 * instruction, its caller still stands, read again after the slower reads. Says whether it asked. A
 * message it refuses asks for nothing: the line lets it go, or holds it, as it reaches it.
 */
export async function askForWaiting(gate: WaitingAsk, item: Queued): Promise<boolean> {
	let live = () => gate.current() && !gate.attached();
	if (!live()) return false;
	let entry = gate.entry();
	if (entry && machineWaitOver(entry, Date.now())) return false;
	if (await gate.writes(item).catch(() => undefined) !== true) return false;
	if (
		item.caller
		&& await gate.stands(item.userId, item.sessionId, item.caller).catch(() => undefined) !== true
	) return false;
	if (!live()) return false;
	await gate.ask(item.userId);
	return true;
}
