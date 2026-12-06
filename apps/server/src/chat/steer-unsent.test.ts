/**
 * A person's message given to a remote Planner's running turn that the machine refuses unread,
 * because that turn had already ended there, runs as a turn of its own instead of being said maybe
 * unread.
 */
import { HarnessAgent } from "@ai-sdk/harness/agent";
import { expect, test } from "bun:test";

import * as Chat from "./service";
import { harness, installJobCleanup, member, socket, until } from "./job.test-fixtures";
import { createRemoteAdapter } from "../harness/remote/adapter";
import { attach, linkAuth, linkServer } from "../testing/agent-link";
import { steerRefusal } from "../harness/remote/link";
import { SteerUnsent } from "../harness/turn-errors";

import type { AgentHandlers } from "@chopin/agent-link/client";

installJobCleanup();

/**
 * A Chat whose Planner is a remote client attached over a real agent link. While `holdEnds` is set,
 * the server does not yet hear the client's `turn-end`: the turn has ended on the machine while it
 * still runs here, which is the moment a steer can cross it.
 */
async function remote(handlers: AgentHandlers) {
	let h = harness();
	let { auth, channel, storage } = await linkAuth();
	let server = linkServer(auth, 1_000);
	let client = await attach(server.url, channel.id, handlers);
	let link = server.links.at(-1)!;
	let receive = link.receive.bind(link);
	let held: Array<() => void> = [];
	let holding = { ends: false };
	link.receive = raw => {
		let text = typeof raw === "string" ? raw : new TextDecoder().decode(raw as Uint8Array);
		let frame = JSON.parse(text) as { type?: string };
		if (holding.ends && frame.type === "turn-end") {
			held.push(() => receive(raw));
			return;
		}
		receive(raw);
	};
	let adapter = createRemoteAdapter(() => ({
		link: server.links.at(-1)!,
		planner: { channelId: channel.id, isolated: false },
	}));
	let agent = new HarnessAgent({
		harness: adapter,
		tools: {},
		activeTools: [],
		permissionMode: "allow-reads",
	});
	h.context.openPlannerSession = async () => {
		let session = await agent.createSession({
			sandboxSession: {
				defaultWorkingDirectory: "/tmp",
				async run() {
					return { exitCode: 0, stdout: "", stderr: "" };
				},
				async destroy() {},
			} as never,
		});
		return {
			ok: true,
			value: {
				activeTools: [],
				stream: (prompt: string, signal: AbortSignal) =>
					agent.stream({ session, prompt, abortSignal: signal }),
				steer: (text: string) => session.experimental_steerTurn(text),
				destroy: () => session.destroy(),
			},
		} as never;
	};
	return {
		h,
		client,
		holding,
		releaseEnds() {
			holding.ends = false;
			for (let release of held.splice(0)) release();
		},
		async close() {
			await Chat.close(h.chat);
			await client.detach();
			await server.stop();
			await storage.close();
		},
	};
}

test("a message the machine refuses unread, its turn having ended there, runs as a turn of its own and is not said maybe unread", async () => {
	let prompts: string[] = [];
	let ending = Promise.withResolvers<void>();
	let steered: string[] = [];
	let link = await remote({
		async turn(context) {
			prompts.push(context.message.prompt);
			context.emit({ type: "stream-start", modelId: "scripted" });
			// The first turn ends on the machine when the test says; any later one at once.
			if (prompts.length === 1) await ending.promise;
		},
		steer(message) {
			steered.push(message.prompt);
		},
	});
	try {
		expect(link.client.features).toContain("steer-unsent");
		await Chat.send(link.h.context, socket(), member("@chopin draft it"));
		await until(() => prompts.length === 1);
		// The turn ends on the machine, and the server has not heard it yet.
		link.holding.ends = true;
		ending.resolve();
		await Bun.sleep(30);
		let ask = member("@chopin keep it short");
		await Chat.send(link.h.context, socket(), ask);
		await Bun.sleep(50);
		link.releaseEnds();
		await until(() => prompts.length === 2);
		expect(prompts[1]).toContain("keep it short");
		expect(steered).toEqual([]);
		let entry = link.h.chat.entries.find(value => value.id === ask.requestId)!;
		expect(entry.unconfirmed).toBeUndefined();
		await until(() => !link.h.chat.busy);
		expect(prompts).toHaveLength(2);
	} finally {
		await link.close();
	}
});

test("a refused steer says it never reached the turn only on a link that took steer-unsent", () => {
	let refused = { message: "The turn has ended.", unsent: true as const };
	expect(steerRefusal(refused, ["steer-turn", "steer-unsent"])).toBeInstanceOf(SteerUnsent);
	// A link that took only steer-turn: whatever it says, the message may have been read.
	for (let features of [["steer-turn"], [], undefined]) {
		let error = steerRefusal(refused, features);
		expect(error).not.toBeInstanceOf(SteerUnsent);
		expect(error.message).toBe("The turn has ended.");
	}
	expect(steerRefusal({ message: "The model is between steps." }, ["steer-turn", "steer-unsent"]))
		.not.toBeInstanceOf(SteerUnsent);
	expect(steerRefusal({}, ["steer-turn"]).message).toBe("The machine refused.");
});
