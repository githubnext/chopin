import { afterEach, describe, expect, it } from "bun:test";
import { AGENT_VERSION } from "@chopin/agent-link";

import { isPlannerDisconnectedError } from "./link";
import { linkAuth, linkServer, rawLink } from "../../testing/agent-link";

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

describe("a session asked of a link whose machine has gone", () => {
	it("fails as the machine being disconnected, not as an unknown failure, so Chat offers Retry and a job waits for the machine", async () => {
		let { auth, channel } = await linkAuth();
		let server = linkServer(auth);
		cleanups.push(server.stop);
		let raw = await rawLink(server.url);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await raw.next("attached");
		let link = server.links.at(-1)!;
		raw.socket.close();
		await raw.closed;
		let failure = await link.startSession("after-it-left", {
			channelId: channel.id,
			isolated: false,
		}).then(() => undefined, (error: unknown) => error);
		expect(failure).toBeInstanceOf(Error);
		expect(isPlannerDisconnectedError(failure)).toBe(true);
		expect((failure as Error).message).toBe("No machine is connected to this document.");
	});

	it("fails the same way when the link closes while the session is starting", async () => {
		let { auth, channel } = await linkAuth();
		let server = linkServer(auth);
		cleanups.push(server.stop);
		let raw = await rawLink(server.url);
		raw.send({ type: "attach", version: AGENT_VERSION, document: channel.id });
		await raw.next("attached");
		let opening = server.links.at(-1)!.startSession("starting", {
			channelId: channel.id,
			isolated: false,
		}).then(() => undefined, (error: unknown) => error);
		await raw.next("start");
		raw.socket.close();
		let failure = await opening;
		expect(failure).toBeInstanceOf(Error);
		expect(isPlannerDisconnectedError(failure)).toBe(true);
	});
});
