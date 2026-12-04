import { serverInstruction } from "../chat/server-instruction";

import type { Instruction, ServerInstructionDeps } from "../chat/server-instruction";
import type * as Service from "../plan/service";

/**
 * Start a turn that settles finished work in a document, as the server asks it (an
 * investigation's evidence reviewed): true once Chat accepted it. A child document has no Planner
 * of its own, so it is dropped (`drop`). Under the remote harness only an attached Planner may
 * take the turn; otherwise, and without an owner, it stays pending (false). It never claims an
 * owner.
 */
export async function startSettle(
	deps: {
		instruction: ServerInstructionDeps;
		channel: (channelId: string) => Promise<{ parentChannelId?: string } | undefined>;
		/** Present under the remote harness: whether a Planner is attached to the document. */
		attached?: (channelId: string) => Promise<boolean>;
	},
	channelId: string,
	compose: (plan: Service.Plan) => Instruction | undefined,
): Promise<boolean | "drop"> {
	let channel = await deps.channel(channelId);
	if (!channel || channel.parentChannelId) return "drop";
	if (deps.attached && !await deps.attached(channelId)) return false;
	return serverInstruction(deps.instruction, channelId, compose);
}
