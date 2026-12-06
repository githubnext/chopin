import { SQL } from "bun";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { StorageUnreachable } from "../errors";
import { PostgresStorage } from "./adapter";

import type { Server as NetServer, Socket } from "node:net";
import type { Subprocess } from "bun";

let database = process.env.TEST_DATABASE_URL;
let running: Subprocess[] = [];
let proxies: Proxy[] = [];
let client = mkdtempSync(join(tmpdir(), "chopin-client-"));
writeFileSync(join(client, "index.html"), "<!doctype html><title>Chopin</title>");
mkdirSync(join(client, "assets"));
writeFileSync(join(client, "assets", "app-abcd1234.js"), "export {};");

afterAll(() => rmSync(client, { recursive: true, force: true }));
afterEach(async () => {
	for (let child of running) child.kill();
	await Promise.all(running.map(child => child.exited));
	running = [];
	for (let proxy of proxies) await proxy.cut();
	proxies = [];
});

/**
 * A TCP proxy in front of the test database, which the test opens and cuts as a failover would:
 * cut, it drops every connection and refuses new ones.
 */
type Proxy = { url: string; port: number; open(): Promise<void>; cut(): Promise<void> };

function proxy(port: number): Proxy {
	let target = new URL(database!);
	let listener: NetServer | undefined;
	let sockets = new Set<Socket>();
	let url = new URL(database!);
	url.hostname = "127.0.0.1";
	url.port = String(port);
	let made: Proxy = {
		url: url.href,
		port,
		open: () =>
			new Promise(resolve => {
				listener = createServer(inbound => {
					let outbound = connect(Number(target.port || 5432), target.hostname);
					sockets.add(inbound);
					sockets.add(outbound);
					inbound.pipe(outbound).pipe(inbound);
					for (let socket of [inbound, outbound]) {
						socket.on("error", () => {
							inbound.destroy();
							outbound.destroy();
						});
						socket.on("close", () => sockets.delete(socket));
					}
				});
				listener.listen(port, "127.0.0.1", () => resolve());
			}),
		cut: async () => {
			for (let socket of sockets) socket.destroy();
			sockets.clear();
			let closing = listener;
			listener = undefined;
			if (closing) await new Promise(resolve => closing.close(resolve));
		},
	};
	proxies.push(made);
	return made;
}

type Server = { child: Subprocess; port: number; output: () => string };

function spawn(port: number, databaseUrl: string): Server {
	let child = Bun.spawn(["bun", join(import.meta.dir, "../../main.ts")], {
		env: {
			...process.env,
			AGENT: "off",
			JEV_API_KEY: "synthetic-test-key",
			APP_ORIGIN: `http://127.0.0.1:${port}`,
			CLIENT_DIR: client,
			DATABASE_URL: databaseUrl,
			GITHUB_APP_SLUG: "chopin-test",
			GITHUB_APP_CLIENT_ID: "client-id",
			GITHUB_APP_CLIENT_SECRET: "client-secret",
			GITHUB_ALLOWED_USERS: "",
			GITHUB_ALLOWED_ORGANIZATIONS: "",
			GITHUB_ALLOWED_TEAMS: "",
			PORT: String(port),
			SESSION_ENCRYPTION_KEY: "22".repeat(32),
			SERVER_HOST: "127.0.0.1",
			STORAGE_DRIVER: "postgres",
		},
		stdout: "pipe",
		stderr: "pipe",
	});
	running.push(child);
	let text = "";
	for (let stream of [child.stdout, child.stderr] as ReadableStream<Uint8Array>[]) {
		void (async () => {
			for await (let chunk of stream) text += new TextDecoder().decode(chunk);
		})();
	}
	return { child, port, output: () => text };
}

async function ready(port: number): Promise<boolean> {
	try {
		return (await fetch(`http://127.0.0.1:${port}/api/health/ready`)).status === 200;
	} catch {
		return false;
	}
}

async function until(
	what: string,
	read: () => Promise<boolean> | boolean,
	ms = 20_000,
): Promise<void> {
	let deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (await read()) return;
		await Bun.sleep(20);
	}
	throw new Error(`timed out waiting for ${what}`);
}

if (database) {
	describe("postgres outage", () => {
		let sql: SQL;
		let lease = async () => {
			let [row] = await sql<{ owner: string; fencing: string }[]>`
				SELECT owner, fencing::text FROM storage_leases WHERE name = 'chopin:writer'
			`;
			return row;
		};

		let migrate = async () => {
			let setup = new PostgresStorage(database!);
			await setup.migrate();
			await setup.close();
			sql = new SQL(database!);
		};

		afterEach(async () => {
			await sql?.close();
		});

		it("takes a database that dropped the connection as one it can't reach", async () => {
			await migrate();
			let front = proxy(9191);
			await front.open();
			let storage = new PostgresStorage(front.url);
			try {
				await storage.health();
				await front.cut();
				let failure = await storage.health().then(() => undefined, (err: unknown) => err);
				expect(failure).toBeInstanceOf(StorageUnreachable);
			} finally {
				await storage.close().catch(() => {});
			}
		});

		it("says a refused password as such, and doesn't wait for a database that refused it", async () => {
			await migrate();
			let wrong = new URL(database!);
			wrong.password = "not-the-password";
			let storage = new PostgresStorage(wrong.href);
			try {
				let failure = await storage.health().then(() => undefined, (err: unknown) => err);
				expect(failure).not.toBeInstanceOf(StorageUnreachable);
				expect((failure as Error).message).toBe(
					"cannot check storage: the database refused the password (28P01)",
				);
			} finally {
				await storage.close().catch(() => {});
			}
		});

		it(
			"takes a database that answers the first check but then stops answering as one it can't reach, within seconds",
			async () => {
				await migrate();
				// Another session holds the migrations table, so the check of what is applied waits for it.
				let holder = new SQL(database!, { max: 1 });
				let storage = new PostgresStorage(database!);
				let release = Promise.withResolvers<void>();
				let holding = Promise.withResolvers<void>();
				let held = holder.begin(async tx => {
					await tx`LOCK TABLE chopin_migrations IN ACCESS EXCLUSIVE MODE`;
					holding.resolve();
					await release.promise;
				});
				try {
					await holding.promise;
					let started = performance.now();
					let failure = await storage.health().then(() => undefined, (err: unknown) => err);
					expect(failure).toBeInstanceOf(StorageUnreachable);
					expect(performance.now() - started).toBeLessThan(12_000);

					// The start asks again: neither try leaves a session waiting on the database behind it.
					let again = await storage.health().then(() => undefined, (err: unknown) => err);
					expect(again).toBeInstanceOf(StorageUnreachable);
					await Bun.sleep(2_500);
					let [waiting] = await sql<{ count: number }[]>`
						SELECT count(*)::int AS count FROM pg_stat_activity
						WHERE datname = current_database() AND wait_event_type = 'Lock'
					`;
					expect(waiting!.count).toBe(0);
				} finally {
					release.resolve();
					await held.catch(() => {});
					await holder.close();
					await storage.close().catch(() => {});
				}
			},
			40_000,
		);

		it(
			"a server that starts while the database can't be reached waits for it, then serves",
			async () => {
				await migrate();
				let front = proxy(9192);
				let server = spawn(9181, front.url);
				await until(
					"the server to say it waits",
					() => server.output().includes("can't reach the database at 127.0.0.1:9192"),
				);
				await Bun.sleep(1_500);
				expect(server.child.exitCode).toBeNull();
				expect(server.output()).not.toContain("storage could not start");

				await front.open();
				await until("the server to be ready", () => ready(9181));
				expect(server.output()).toContain("the database at 127.0.0.1:9192 answered after");
			},
			40_000,
		);

		it(
			"the writer keeps serving, and keeps its lease, through a database outage of a few seconds",
			async () => {
				await migrate();
				let front = proxy(9193);
				await front.open();
				let server = spawn(9182, front.url);
				await until("the server to be ready", () => ready(9182));
				let before = await lease();

				await front.cut();
				await Bun.sleep(4_000);
				await front.open();
				await Bun.sleep(2_000);

				expect(server.child.exitCode).toBeNull();
				expect(await ready(9182)).toBe(true);
				expect(await lease()).toEqual(before);
				expect(server.output()).not.toContain("lost the storage writer lease");
				expect(server.output()).not.toContain("safety deadline");
			},
			40_000,
		);
	});
}
