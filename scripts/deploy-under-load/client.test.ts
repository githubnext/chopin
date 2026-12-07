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
 * While `holding` is set it keeps updates unacknowledged, as a document still opening does, until
 * `release` acknowledges them in the order they came.
 */
async function stand() {
	let document = await Room.create("# Plan\n\ned1\n");
	let state = Buffer.from(Y.encodeStateAsUpdate(document.doc)).toString("base64");
	let updates: Frame[] = [];
	let sockets = new Set<ServerWebSocket<unknown>>();
	let at = { acking: false, holding: false };
	let held: Array<{ ws: ServerWebSocket<unknown>; id: unknown }> = [];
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
					else if (at.holding) held.push({ ws, id: frame.id });
				}
			},
		},
	});
	servers.push(server);
	return {
		origin: `http://127.0.0.1:${server.port}`,
		updates,
		at,
		release: () => {
			at.holding = false;
			for (let { ws, id } of held.splice(0)) ws.send(JSON.stringify({ kind: "plan:ack", id }));
		},
		/** Says to every connection that the server is restarting, as the server's cut does. */
		announce: (reconnectSpreadMs: number) => {
			let frame = {
				kind: "session:restarting",
				ts: 0,
				reconnectWithinMs: 10_000,
				reconnectSpreadMs,
			};
			for (let ws of sockets) ws.send(JSON.stringify(frame));
		},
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
			// A window of them is sent, and the rest wait for room.
			let sentBefore = server.updates.length;
			expect(sentBefore).toBe(64);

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

	it("comes back at once after a restart whose notice says not to spread it, as a tab does", async () => {
		let server = await stand();
		// Without `jitterMs`, it spreads its return as a tab does.
		let client = new EditorClient({
			origin: server.origin,
			cookie: "",
			document: "doc",
			marker: "ed1",
			typeMs: 1,
		});
		clients.push(client);
		await client.start();
		let random = Math.random;
		// The widest spread a tab draws, which the notice takes away.
		Math.random = () => 0.999;
		try {
			server.announce(0);
			server.drop();
			while (client.losses.at(-1)?.socketOpenedAt === undefined) await Bun.sleep(5);
		} finally {
			Math.random = random;
		}
		let loss = client.losses.at(-1)!;
		expect(loss.announced).toBe(true);
		expect(loss.socketOpenedAt! - loss.lostAt).toBeLessThan(500);
	});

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

	it(
		"counts each word acknowledged once what waited for the document is acknowledged, without sending it again",
		async () => {
			let server = await stand();
			let client = new EditorClient({
				origin: server.origin,
				cookie: "",
				document: "doc",
				marker: "ed1",
				typeMs: 20,
				jitterMs: 0,
			});
			clients.push(client);
			await client.start();
			server.at.holding = true;
			client.typeContinuously();
			while (client.tokens.length < 70) await Bun.sleep(5);
			client.stopTyping();
			// Past several resend checks, with what the server holds filling the window.
			await Bun.sleep(3_000);

			server.at.acking = true;
			server.release();
			await Bun.sleep(200);
			expect(client.unacknowledged).toBe(0);
			expect(client.acknowledged).toBe(client.tokens.length);
			// Each word's wait is from when it was typed, the time it waited for the window included.
			expect(Math.min(...client.ackMs)).toBeGreaterThanOrEqual(2_900);
			await Bun.sleep(2_500);
			// Each went once: what the window held went once there was room, and none went again.
			let ids = server.updates.map(frame => frame.id);
			expect(new Set(ids).size).toBe(ids.length);
		},
		30_000,
	);

	it(
		"never has more than 4 MiB unacknowledged from pastes the server holds, as a tab does",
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
			// 40 blocks of 200 KiB pasted and deleted again while the server holds what it is sent.
			server.at.holding = true;
			for (let i = 0; i < 40; i++) {
				client.pasteAndDelete(200 * 1024);
				await Bun.sleep(5);
			}
			await Bun.sleep(500);
			let bytes = server.updates.reduce(
				(sum, frame) => sum + Buffer.from(String(frame.update), "base64").length,
				0,
			);
			expect(bytes).toBeLessThanOrEqual(4 * 1024 * 1024);

			server.at.acking = true;
			server.release();
			expect(await client.drain(20_000)).toBe(true);
			expect(client.unacknowledged).toBe(0);
		},
		30_000,
	);

	it("pre-connects to /ws/handover on early notice and promotes cleanly, or falls back to /ws on 503", async () => {
		let document = await Room.create("# Plan\n\ned1\n");
		let state = Buffer.from(Y.encodeStateAsUpdate(document.doc)).toString("base64");
		let holdHandover = Promise.withResolvers<void>();
		let handoverMode: "hold" | "503" = "hold";
		let requestedPaths: string[] = [];
		let primarySockets = new Set<ServerWebSocket<{ handover: boolean }>>();
		let handoverSockets = new Set<ServerWebSocket<{ handover: boolean }>>();
		let server = Bun.serve<{ handover: boolean }>({
			port: 0,
			async fetch(request, self) {
				let url = new URL(request.url);
				requestedPaths.push(url.pathname);
				if (url.pathname === "/ws/handover") {
					if (handoverMode === "503") return new Response("busy", { status: 503 });
					await holdHandover.promise;
					return self.upgrade(request, { data: { handover: true } })
						? undefined
						: new Response("no", { status: 400 });
				}
				return self.upgrade(request, { data: { handover: false } })
					? undefined
					: new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) {
					(ws.data.handover ? handoverSockets : primarySockets).add(ws);
				},
				close(ws) {
					(ws.data.handover ? handoverSockets : primarySockets).delete(ws);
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
						ws.send(JSON.stringify({ kind: "plan:ack", id: frame.id }));
					}
				},
			},
		});
		servers.push(server);
		let client = new EditorClient({
			origin: `http://127.0.0.1:${server.port}`,
			cookie: "",
			document: "doc",
			marker: "ed1",
			typeMs: 5,
			jitterMs: 0,
		});
		clients.push(client);
		await client.start();

		// Early handover notice triggers /ws/handover pre-connect while primary keeps serving.
		let early = JSON.stringify({
			kind: "session:restarting",
			ts: 0,
			reconnectWithinMs: 10_000,
			reconnectSpreadMs: 0,
			early: true,
			nextPath: "/ws/handover",
		});
		for (let ws of primarySockets) ws.send(early);
		while (!requestedPaths.includes("/ws/handover")) await Bun.sleep(5);

		// Primary closes 1012; releasing the held /ws/handover promotes directly with zero extra /ws dial.
		let wsCountBefore = requestedPaths.filter(p => p === "/ws").length;
		for (let ws of Array.from(primarySockets)) ws.close(1012, "restarting");
		await Bun.sleep(25);
		holdHandover.resolve();
		while (handoverSockets.size === 0 || !client.synced) await Bun.sleep(5);
		expect(requestedPaths.filter(p => p === "/ws").length).toBe(wsCountBefore);

		// When /ws/handover returns 503 (e.g. at cap), closing promotes cleanly via /ws fallback.
		handoverMode = "503";
		for (let ws of handoverSockets) ws.send(early);
		await Bun.sleep(25);
		for (let ws of Array.from(handoverSockets)) ws.close(1012, "restarting");
		while (requestedPaths.filter(p => p === "/ws").length < wsCountBefore + 1 || !client.synced) {
			await Bun.sleep(5);
		}
		expect(client.synced).toBe(true);
	});
});
