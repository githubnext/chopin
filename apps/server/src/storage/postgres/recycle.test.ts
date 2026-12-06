import { expect, it } from "bun:test";

import { contractId } from "../contract-support";
import { PostgresStorage } from "./adapter";

import type { Socket } from "bun";

let url = process.env.TEST_DATABASE_URL;

const NOW = new Date("2026-01-03T03:00:00.000Z");

type Link = { upstream?: Socket<undefined>; held: Uint8Array[]; stuck: boolean };

/**
 * A TCP proxy in front of the test database whose connections open so far can be made to stall:
 * what either side sends on them is dropped, as on a network path that stopped carrying them,
 * while connections opened later carry everything.
 */
async function stallingProxy(target: URL) {
	let links = new Set<Socket<Link>>();
	let server = Bun.listen<Link>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			async open(client) {
				client.data = { held: [], stuck: false };
				links.add(client);
				let upstream = await Bun.connect<undefined>({
					hostname: target.hostname,
					port: Number(target.port || 5432),
					socket: {
						data(_, chunk) {
							if (!client.data.stuck) client.write(chunk);
						},
						close() {
							client.end();
						},
						error() {
							client.end();
						},
					},
				});
				client.data.upstream = upstream;
				for (let chunk of client.data.held) upstream.write(chunk);
				client.data.held = [];
			},
			data(client, chunk) {
				if (client.data.stuck) return;
				if (client.data.upstream) client.data.upstream.write(chunk);
				else client.data.held.push(new Uint8Array(chunk));
			},
			close(client) {
				links.delete(client);
				client.data.upstream?.end();
			},
		},
	});
	let proxied = new URL(target);
	proxied.hostname = "127.0.0.1";
	proxied.port = String(server.port);
	return {
		url: proxied.toString(),
		stall() {
			for (let link of links) link.data.stuck = true;
		},
		stop() {
			server.stop(true);
		},
	};
}

/** How `pending` stands after `ms`: answered, failed, or still waiting. */
async function after(pending: Promise<unknown>, ms: number) {
	return Promise.race([
		pending.then(() => "answered", () => "failed"),
		Bun.sleep(ms).then(() => "waiting"),
	]);
}

if (url) {
	it("answers again on new connections once the pool is recycled, though the ones it had stay stuck", async () => {
		let setup = new PostgresStorage(url);
		await setup.migrate();
		await setup.close();
		let proxy = await stallingProxy(new URL(url));
		let storage = new PostgresStorage(proxy.url);
		try {
			let userId = contractId("user");
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
			// The connections the pool has stop carrying anything: a call on one waits.
			proxy.stall();
			let stuck = storage.users.get(userId);
			expect(await after(stuck, 500)).toBe("waiting");
			// Recycled, the call under way fails, and later calls are answered on new connections.
			await storage.recycle();
			expect(await after(stuck, 2_000)).toBe("failed");
			expect((await storage.users.get(userId))?.login).toBe(userId);
		} finally {
			await storage.close().catch(() => {});
			proxy.stop();
		}
	});
}
