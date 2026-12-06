import { attachedLink, remotePlanner } from "./registry";
import { PlannerLinkClosedError } from "./link";

import type { HarnessV1, HarnessV1Session, HarnessV1StartOptions } from "@ai-sdk/harness";
import type { AgentLink } from "./link";
import type { RemotePlanner } from "./registry";

export type RemoteTarget = { link: AgentLink; planner: RemotePlanner };

/**
 * Finds the attached client and Chopin's record for a session. Only sessions
 * Chopin registered for a document's Planner have one.
 */
export function attachedTarget(sessionId: string): RemoteTarget {
	let planner = remotePlanner(sessionId);
	if (!planner) {
		throw new Error(
			"HARNESS=remote runs only Planner sessions; this session has no document to attach to.",
		);
	}
	let link = attachedLink(planner.channelId);
	// Its machine's link closed before the turn could start there, as a turn's does under it.
	if (!link) throw new PlannerLinkClosedError("No machine is connected to this document.");
	return { link, planner };
}

/**
 * `HarnessV1` whose sessions run in a client attached over the agent connection.
 * The server keeps no model and no client tools: it forwards each session and
 * turn, and runs Chopin's host tools when the client calls them.
 */
export function createRemoteAdapter(
	resolve: (sessionId: string) => RemoteTarget = attachedTarget,
): HarnessV1 & { shutdown(): Promise<void>; steers: (channelId: string) => boolean } {
	let open = new Set<HarnessV1Session>();
	return {
		specificationVersion: "harness-v1",
		harnessId: "remote",
		builtinTools: {},
		supportsBuiltinToolFiltering: true,
		// Only a client that offered `steer-turn` is sent a message for the turn it is running.
		steers: channelId => attachedLink(channelId)?.steers === true,

		async doStart(options: HarnessV1StartOptions): Promise<HarnessV1Session> {
			if (options.resumeFrom || options.continueFrom) {
				throw new Error("The remote Planner cannot resume a session.");
			}
			let { link, planner } = resolve(options.sessionId);
			let session = await link.startSession(options.sessionId, planner);
			let handle: HarnessV1Session = {
				...session,
				async doDestroy() {
					open.delete(handle);
					await session.doDestroy();
				},
			};
			open.add(handle);
			return handle;
		},

		async shutdown() {
			await Promise.allSettled([...open].map(session => session.doDestroy()));
		},
	};
}
