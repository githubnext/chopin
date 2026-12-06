import { expect, it } from "bun:test";

import { SQL } from "bun";

import { contractId } from "../contract-support";
import { PostgresStorage } from "./adapter";

import type { Socket } from "bun";

let url = process.env.TEST_DATABASE_URL;

const NOW = new Date("2026-01-03T03:00:00.000Z");

type Link = { upstream?: Socket<undefined>; held: Uint8Array[]; stuck: boolean; seq: number };

/**
 * A TCP proxy in front of the test database whose connections open so far, from the `from`-th one
 * on, can be made to stall: what either side sends on them is dropped, as on a network path that
 * stopped carrying them, while connections opened later carry everything.
 */
async function stallingProxy(target: URL) {
	let links = new Set<Socket<Link>>();
	let opened = 0;
	let server = Bun.listen<Link>({
		hostname: "127.0.0.1",
		port: 0,
		socket: {
			async open(client) {
				client.data = { held: [], stuck: false, seq: opened++ };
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
		/** How many connections it has opened. */
		opened: () => opened,
		stall(from = 0) {
			for (let link of links) if (link.data.seq >= from) link.data.stuck = true;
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
	it("answers again on new connections once a storage of its own is recycled, though the ones it had stay stuck, and another caller's write in flight lands", async () => {
		let setup = new PostgresStorage(url);
		await setup.migrate();
		await setup.close();
		let proxy = await stallingProxy(new URL(url));
		let shared = new PostgresStorage(proxy.url);
		let { storage, recycle } = shared.detached();
		let holder = new SQL(url);
		let held = await holder.reserve();
		try {
			let userId = contractId("user");
			let otherId = contractId("user");
			await shared.users.put({ id: otherId, login: otherId, avatarUrl: "", now: NOW });
			// Another caller's write waits on a row lock this test holds, on the shared connections.
			await held`BEGIN`;
			await held`SELECT 1 FROM users WHERE id = ${otherId} FOR UPDATE`;
			let writing = shared.users.put({
				id: otherId,
				login: `${otherId}-renamed`,
				avatarUrl: "",
				now: NOW,
			});
			expect(await after(writing, 300)).toBe("waiting");
			// The detached storage's connections, opened since, stop carrying anything: a call on
			// one waits.
			let from = proxy.opened();
			await storage.users.put({ id: userId, login: userId, avatarUrl: "", now: NOW });
			proxy.stall(from);
			let stuck = storage.users.get(userId);
			expect(await after(stuck, 500)).toBe("waiting");
			// Recycled: the stuck call fails, and later calls are answered on new connections.
			await recycle();
			expect(await after(stuck, 2_000)).toBe("failed");
			expect((await storage.users.get(userId))?.login).toBe(userId);
			// The other caller's write was untouched, and lands once the lock is let go.
			await held`COMMIT`;
			expect(await after(writing, 2_000)).toBe("answered");
			expect((await shared.users.get(otherId))?.login).toBe(`${otherId}-renamed`);
		} finally {
			held.release();
			await holder.close().catch(() => {});
			await storage.close().catch(() => {});
			await shared.close().catch(() => {});
			proxy.stop();
		}
	});
}
