import { afterEach, describe, expect, it } from "bun:test";

import * as Room from "../../apps/server/src/plan/room";
import { Y } from "../../apps/server/src/testing/typing-peer";
import { EditorClient } from "./client";

import type { Server, ServerWebSocket } from "bun";

type Frame = { kind: string; rid?: string; id?: string; update?: string; [key: string]: unknown };

let servers: Server<unknown>[] = [];
let clients: EditorClient[] = [];
afterEach(() => {
	for (let client of clients) client.stop();
	clients = [];
	for (let server of servers) server.stop(true);
	servers = [];
});

/**
 * A Chopin stand-in for one document whose paragraph starts with `ed1`: it answers every open with
 * the document, records each update frame, and acknowledges updates only while `acking` is set.
 */
async function stand() {
	let document = await Room.create("# Plan\n\ned1\n");
	let state = Buffer.from(Y.encodeStateAsUpdate(document.doc)).toString("base64");
	let updates: Frame[] = [];
	let sockets = new Set<ServerWebSocket<unknown>>();
	let at = { acking: false };
	let server = Bun.serve({
		port: 0,
		fetch(request, server) {
			return server.upgrade(request) ? undefined : new Response("no", { status: 400 });
		},
		websocket: {
			open(ws) {
				sockets.add(ws);
			},
			close(ws) {
				sockets.delete(ws);
			},
			message(ws, raw) {
				let frame = JSON.parse(String(raw)) as Frame;
				if (frame.kind === "plan:open") {
					ws.send(
						JSON.stringify({
							kind: "plan:open",
							rid: frame.rid,
							epoch: "e1",
							revision: 0,
							update: state,
						}),
					);
				} else if (frame.kind === "plan:update") {
					updates.push(frame);
					if (at.acking) ws.send(JSON.stringify({ kind: "plan:ack", id: frame.id }));
				}
			},
		},
	});
	servers.push(server);
	return {
		origin: `http://127.0.0.1:${server.port}`,
		updates,
		at,
		/** Drops every connection, as a restart does. */
		drop: () => {
			for (let ws of sockets) ws.close(1012, "restarting");
		},
	};
}

describe("the load run's editor", () => {
	it(
		"sends a backlog again in a few merged frames after a reconnect, as a tab does, and counts each word acknowledged",
		async () => {
			let server = await stand();
			let client = new EditorClient({
				origin: server.origin,
				cookie: "",
				document: "doc",
				marker: "ed1",
				typeMs: 1,
				jitterMs: 0,
			});
			clients.push(client);
			await client.start();
			client.typeContinuously();
			while (client.tokens.length < 400) await Bun.sleep(5);
			client.stopTyping();
			await Bun.sleep(20);
			let sentBefore = server.updates.length;
			expect(sentBefore).toBeGreaterThanOrEqual(400);

			server.at.acking = true;
			server.drop();
			expect(await client.drain(20_000)).toBe(true);

			let replayed = server.updates.length - sentBefore;
			expect(replayed).toBeGreaterThan(0);
			expect(replayed).toBeLessThanOrEqual(4);
			expect(client.acknowledged).toBe(client.tokens.length);
			expect(client.ackMs).toHaveLength(client.tokens.length);
			expect(client.unacknowledged).toBe(0);
		},
		30_000,
	);

	it(
		"sends a large backlog again a window at a time after a reconnect, as a tab does",
		async () => {
			let server = await stand();
			let client = new EditorClient({
				origin: server.origin,
				cookie: "",
				document: "doc",
				marker: "ed1",
				typeMs: 1,
				jitterMs: 0,
			});
			clients.push(client);
			await client.start();
			// 40 blocks of 200 KiB pasted and deleted again: about 8 MB, none of it acknowledged.
			for (let i = 0; i < 40; i++) client.pasteAndDelete(200 * 1024);
			await Bun.sleep(20);
			let sentBefore = server.updates.length;

			server.drop();
			while (client.losses.at(-1)?.reopenedAt === undefined) await Bun.sleep(5);
			await Bun.sleep(1_000);
			let replayed = server.updates.slice(sentBefore);
			let bytes = replayed.reduce(
				(sum, frame) => sum + Buffer.from(String(frame.update), "base64").length,
				0,
			);
			expect(replayed.length).toBeGreaterThan(0);
			expect(replayed.length).toBeLessThanOrEqual(64);
			expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);

			server.at.acking = true;
			expect(await client.drain(20_000)).toBe(true);
			expect(client.unacknowledged).toBe(0);
		},
		30_000,
	);
});
