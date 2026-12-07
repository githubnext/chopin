import { SQL } from "bun";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { $createParagraphNode, $createTextNode, $getRoot } from "lexical";
import { startHoldingProxy } from "../../../../../e2e/holding-proxy";
import { acquireWhenFree } from "../../handover/lease-wait";
import * as room from "../../plan/room";
import { peer } from "../../testing/peer";
import { Y } from "../../testing/typing-peer";
import { PostgresStorage } from "./adapter";

import type { Subprocess } from "bun";

let database = process.env.TEST_DATABASE_URL;
let running: Subprocess[] = [];
let client = mkdtempSync(join(tmpdir(), "chopin-client-"));
writeFileSync(join(client, "index.html"), "<!doctype html><title>Chopin</title>");
mkdirSync(join(client, "assets"));
writeFileSync(join(client, "assets", "app-abcd1234.js"), "export {};");

afterAll(() => rmSync(client, { recursive: true, force: true }));
afterEach(async () => {
	for (let child of running) child.kill();
	await Promise.all(running.map(child => child.exited));
	running = [];
});

/** `port()` is the port once the server says it listens, and throws once it ended without saying so. */
type Server = { child: Subprocess; port: () => number | undefined; output: () => string };

/** Binds each server's listener to a port the kernel picks, and has it print the port. */
let anyPort = join(import.meta.dir, "../../testing/listen-on-any-port.ts");
let fakeGitHub = join(import.meta.dir, "../../../../../e2e/github.ts");

function spawn(extra: Record<string, string> = {}, preloads: string[] = []): Server {
	let child = Bun.spawn(
		[
			"bun",
			"--preload",
			anyPort,
			...preloads.flatMap(preload => ["--preload", preload]),
			join(import.meta.dir, "../../main.ts"),
		],
		{
			env: {
				...process.env,
				AGENT: "off",
				JEV_API_KEY: "synthetic-test-key",
				// The port configured, which the preload swaps for one the kernel picks.
				APP_ORIGIN: "http://127.0.0.1:9161",
				CLIENT_DIR: client,
				DATABASE_URL: database!,
				GITHUB_APP_SLUG: "chopin-test",
				GITHUB_APP_CLIENT_ID: "client-id",
				GITHUB_APP_CLIENT_SECRET: "client-secret",
				GITHUB_ALLOWED_USERS: "",
				GITHUB_ALLOWED_ORGANIZATIONS: "",
				GITHUB_ALLOWED_TEAMS: "",
				PORT: "9161",
				SESSION_ENCRYPTION_KEY: "22".repeat(32),
				SERVER_HOST: "127.0.0.1",
				STORAGE_DRIVER: "postgres",
				...extra,
			},
			stdout: "pipe",
			stderr: "pipe",
		},
	);
	running.push(child);
	let text = "";
	let said = "";
	let port: number | undefined;
	let ended: Error | undefined;
	let reading = ([child.stdout, child.stderr] as ReadableStream<Uint8Array>[]).map(
		async (stream, index) => {
			let decoder = new TextDecoder();
			for await (let chunk of stream) {
				let decoded = decoder.decode(chunk, { stream: true });
				text += decoded;
				if (index > 0) continue;
				// Its own line of standard output, read whole: a line can arrive in pieces.
				said += decoded;
				port ??= Number(said.match(/^test listening on (\d+)\n/m)?.[1]) || undefined;
			}
		},
	);
	// Once all it printed is read, or reading failed: a process that ended without listening, as one refused the
	// lease does, fails whatever waits for its port from then on.
	void Promise.all(reading).then(
		() => {
			if (port === undefined) ended = new Error(`the server ended without listening:\n${text}`);
		},
		error => {
			if (port === undefined) ended = error instanceof Error ? error : new Error(String(error));
		},
	);
	return {
		child,
		port: () => {
			if (ended) throw ended;
			return port;
		},
		output: () => text,
	};
}

/** What the server's health check answers, or nothing while it hasn't said its port or can't be reached. */
async function health(
	server: Server,
	path: "live" | "ready" | "handover",
): Promise<[number, string] | undefined> {
	let port = server.port();
	if (port === undefined) return undefined;
	try {
		let response = await fetch(`http://127.0.0.1:${port}/api/health/${path}`);
		return [response.status, await response.text()];
	} catch {
		return undefined;
	}
}

async function until<T>(
	what: string,
	read: () => Promise<T | undefined | false> | T | undefined | false,
	ms = 15_000,
): Promise<T> {
	let deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		let value = await read();
		if (value) return value;
		await Bun.sleep(5);
	}
	throw new Error(`timed out waiting for ${what}`);
}

if (database) {
	describe("postgres hand-over between two processes", () => {
		let sql: SQL;
		let lease = async () => {
			let [row] = await sql<{ owner: string; fencing: string; free: boolean }[]>`
				SELECT owner, fencing::text, expires_at <= clock_timestamp() AS free
				FROM storage_leases WHERE name = 'chopin:writer'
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

		it(
			"a second process waits in standby beside the holder, answers files at once, and holds the rest",
			async () => {
				await migrate();
				let holder = spawn({ HANDOVER: "wait" });
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				let before = await lease();
				let waiting = spawn({ HANDOVER: "wait" });
				await until(
					"the standby to answer",
					async () => (await health(waiting, "live"))?.[1] === "standby",
				);

				expect(await health(waiting, "ready")).toEqual([503, "standby"]);
				let standby = waiting.port()!;
				let asset = await fetch(`http://127.0.0.1:${standby}/assets/app-abcd1234.js`);
				expect([asset.status, await asset.text()]).toEqual([200, "export {};"]);
				let missing = await fetch(`http://127.0.0.1:${standby}/assets/gone-abcd1234.js`);
				expect(missing.status).toBe(404);

				let held = fetch(`http://127.0.0.1:${standby}/api/session`);
				let answered = false;
				void held.then(() => answered = true);
				// An upgrade is held before the server decides about it, as any request is.
				let socket = new WebSocket(`ws://127.0.0.1:${standby}/ws?room=none`);
				let upgradeAnswered = false;
				socket.addEventListener("error", () => upgradeAnswered = true);
				socket.addEventListener("close", () => upgradeAnswered = true);
				socket.addEventListener("open", () => upgradeAnswered = true);
				await Bun.sleep(700);
				expect(answered).toBe(false);
				expect(upgradeAnswered).toBe(false);
				// It waited: still alive, and the lease is the holder's, untouched.
				expect(waiting.child.exitCode).toBeNull();
				let during = await lease();
				expect(during).toMatchObject({ owner: before!.owner, fencing: before!.fencing });
				expect(waiting.output()).toContain("waiting for the writer lease");
				expect(waiting.output()).not.toContain("safety deadline");

				holder.child.kill("SIGTERM");
				expect(await holder.child.exited).toBe(0);
				await until(
					"the second process to be ready",
					async () => (await health(waiting, "ready"))?.[0] === 200,
				);
				let session = await held;
				expect(session.status).toBe(200);
				expect(await session.json()).toEqual({ user: null, agent: false });
				let after = await lease();
				expect(after!.owner).not.toBe(before!.owner);
				expect(Number(after!.fencing)).toBe(Number(before!.fencing) + 1);
				await until("the held upgrade to be answered", () => upgradeAnswered);
				expect(waiting.output()).toContain("held 2 request(s) while waiting");
			},
			40_000,
		);

		it(
			"takes the lease within a second of the holder's release, and is ready within the budget of it",
			async () => {
				await migrate();
				let holder = spawn({ HANDOVER: "wait" });
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				let waiting = spawn({ HANDOVER: "wait" });
				await until(
					"the standby to answer",
					async () => (await health(waiting, "live"))?.[1] === "standby",
				);

				let first = await lease();
				holder.child.kill("SIGTERM");
				// The lease is free for only as long as the waiting process takes to notice, which a busy
				// machine can make shorter than one look: a new owner is the release seen late.
				let released = await until("the release", async () => {
					let current = await lease();
					return current && (current.free || current.owner !== first!.owner) && performance.now();
				});
				let took = await until("a new owner", async () => {
					let current = await lease();
					return current && !current.free && current.owner !== first!.owner && performance.now();
				});
				let ready = await until(
					"ready",
					async () => (await health(waiting, "ready"))?.[0] === 200 && performance.now(),
				);
				console.info(
					`hand-over: lease taken ${Math.round(took - released)} ms after the release was seen, `
						+ `ready ${Math.round(ready - released)} ms after`,
				);
				expect(took - released).toBeLessThan(1_000);
				expect(ready - released).toBeLessThan(1_500);
				expect(await holder.child.exited).toBe(0);
				expect(waiting.child.exitCode).toBeNull();
			},
			40_000,
		);

		it(
			"the holder answers no request with an error through its cut, and nothing after it releases the lease",
			async () => {
				await migrate();
				let holder = spawn({ HANDOVER: "wait", HANDOVER_UNREADY_MS: "300" });
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				let port = holder.port()!;
				let answers: { at: number; status: number; close: string | null }[] = [];
				let refused: number[] = [];
				let probe = { stopped: false };
				let probing = (async () => {
					while (!probe.stopped) {
						let path = answers.length % 2 ? "/api/session" : "/api/health/live";
						try {
							let response = await fetch(`http://127.0.0.1:${port}${path}`, {
								keepalive: false,
							});
							answers.push({
								at: performance.now(),
								status: response.status,
								close: response.headers.get("connection"),
							});
							await response.text();
						} catch {
							refused.push(performance.now());
						}
						await Bun.sleep(5);
					}
				})();
				await Bun.sleep(100);
				let ready: string[] = [];
				// One check before the signal, so the order below does not depend on how fast the loop starts.
				ready.push("200 ready");
				expect(await health(holder, "ready")).toEqual([200, "ready"]);
				let checking = (async () => {
					while (!probe.stopped) {
						let answer = await health(holder, "ready");
						if (answer) ready.push(`${answer[0]} ${answer[1]}`);
						await Bun.sleep(20);
					}
				})();
				let termAt = performance.now();
				holder.child.kill("SIGTERM");
				let released = await until(
					"the release",
					async () => (await lease())?.free && performance.now(),
				);
				expect(await holder.child.exited).toBe(0);
				probe.stopped = true;
				await Promise.all([probing, checking]);

				expect(answers.every(answer => answer.status === 200)).toBe(true);
				// From SIGTERM on, every answer asks the proxy to close its connection; before it, none does.
				expect(answers.filter(answer => answer.at < termAt).every(answer => answer.close === null))
					.toBe(true);
				let after = answers.filter(answer => answer.at > termAt + 30);
				expect(after.length).toBeGreaterThan(5);
				expect(after.every(answer => answer.close === "close")).toBe(true);
				// Readiness went off only for the fixed window before the cut, and the holder kept serving.
				let draining = ready.filter(line => line === "503 draining").length;
				expect(ready[0]).toBe("200 ready");
				expect(draining).toBeGreaterThanOrEqual(1);
				let last = answers.at(-1)!.at;
				expect(last).toBeLessThan(released + 50);
				expect(released - termAt).toBeGreaterThanOrEqual(300);
				let log = holder.output();
				expect(log).toMatch(
					/chopin: \d+ readiness check\(s\) answered not ready in the 300 ms window/,
				);
				expect(log).toContain("cut finished");
				// Every refused dial came after the listener stopped, which was after the window.
				for (let at of refused) expect(at).toBeGreaterThan(termAt + 300);
			},
			40_000,
		);

		it(
			"a process stopped while it waits leaves at once, taking nothing and leaving the holder's lease alone",
			async () => {
				await migrate();
				let holder = spawn({ HANDOVER: "wait" });
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				let before = await lease();
				let waiting = spawn({ HANDOVER: "wait" });
				await until(
					"the standby to answer",
					async () => (await health(waiting, "live"))?.[1] === "standby",
				);
				waiting.child.kill("SIGTERM");
				expect(await waiting.child.exited).toBe(0);
				expect(await health(waiting, "live")).toBeUndefined();
				expect(await lease()).toMatchObject({ owner: before!.owner, fencing: before!.fencing });
				expect(await health(holder, "ready")).toEqual([200, "ready"]);
			},
			40_000,
		);

		it("takes over from a holder that died, as soon as its lease has expired", async () => {
			await migrate();
			let holder = spawn({ HANDOVER: "wait" });
			await until(
				"the holder to be ready",
				async () => (await health(holder, "ready"))?.[0] === 200,
			);
			let standby = spawn({ HANDOVER: "wait" });
			await until(
				"the standby to answer",
				async () => (await health(standby, "live"))?.[1] === "standby",
			);
			holder.child.kill("SIGKILL");
			await holder.child.exited;
			// The lease stays held until its time runs out, and the waiting process only waits.
			await Bun.sleep(300);
			expect(await health(standby, "ready")).toEqual([503, "standby"]);
			await sql`UPDATE storage_leases SET expires_at = clock_timestamp() WHERE name = 'chopin:writer'`;
			await until(
				"the standby to be ready",
				async () => (await health(standby, "ready"))?.[0] === 200,
			);
		}, 40_000);

		it("keeps the writer lease until the running experiment sweep finishes", async () => {
			await migrate();
			let holder = spawn({ HANDOVER: "wait" });
			// Started once the sweep waits, and still asked after the block that starts it.
			let successor: Server | undefined;
			await until(
				"the holder to be ready",
				async () => (await health(holder, "ready"))?.[0] === 200,
			);
			let first = await lease();
			let unlock = Promise.withResolvers<void>();
			let locking = sql.begin(async transaction => {
				await transaction`LOCK TABLE experiments IN ACCESS EXCLUSIVE MODE`;
				await unlock.promise;
			});
			try {
				await until("the sweep to wait on its experiment read", async () => {
					let [blocked] = await sql`
						SELECT pid FROM pg_locks
						WHERE database = (SELECT oid FROM pg_database WHERE datname = current_database())
							AND relation = 'experiments'::regclass AND NOT granted
					`;
					return blocked;
				}, 20_000);
				successor = spawn({ HANDOVER: "wait" });
				await until(
					"standby to answer",
					async () => (await health(successor!, "live"))?.[1] === "standby",
				);
				holder.child.kill("SIGTERM");
				let prematureExit = await Promise.race([holder.child.exited, Bun.sleep(1_000)]);
				expect(prematureExit).toBeUndefined();
				expect(await health(holder, "ready")).toEqual([200, "ready"]);
				expect(await health(successor!, "ready")).toEqual([503, "standby"]);
				expect(await lease()).toMatchObject({ owner: first!.owner, free: false });
			} finally {
				unlock.resolve();
				await locking;
			}
			expect(await holder.child.exited).toBe(0);
			await until(
				"the successor to be ready",
				async () => (await health(successor!, "ready"))?.[0] === 200,
			);
		}, 40_000);

		it(
			"without HANDOVER=wait a second process still exits 1 while a running holder keeps the lease",
			async () => {
				await migrate();
				let holder = spawn();
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				// It waits out the time the lease had left, as for a holder that stopped, and finds it renewed.
				let second = spawn();
				expect(await second.child.exited).toBe(1);
				expect(second.output()).toContain("for the previous server's writer lease to expire");
				expect(second.output()).toContain(
					"another Chopin instance is running and still renews the database's writer lease",
				);
			},
			60_000,
		);

		it(
			"PostgreSQL NOTIFY wakes a standby lease wait immediately on release, and ignores wakeups while held",
			async () => {
				await migrate();
				let leaseName = `chopin:notify-test-${crypto.randomUUID()}`;
				let holder = new PostgresStorage(database!);
				let waiter = new PostgresStorage(database!);
				try {
					let first = (await holder.leases.acquire(leaseName, "holder-1", 30_000))!;
					expect(first).toBeDefined();
					let controller = new AbortController();
					let waiting = Promise.withResolvers<void>();
					// Deliberately huge poll interval: only PostgreSQL LISTEN/NOTIFY can wake this in < 500 ms.
					let acquiring = acquireWhenFree(waiter.leases, {
						name: leaseName,
						owner: "standby-2",
						ttlMs: 30_000,
						pollMs: 5_000,
						signal: controller.signal,
						waiting: () => waiting.resolve(),
					});
					await waiting.promise;
					// Spurious notification while holder-1 still owns the lease must not trigger takeover.
					await sql`SELECT pg_notify('chopin_writer_lease', ${leaseName})`;
					let premature = await Promise.race([
						acquiring,
						Bun.sleep(100).then(() => "still-waiting"),
					]);
					expect(premature).toBe("still-waiting");
					let peeked = await waiter.leases.peek(leaseName);
					expect(peeked?.free).toBe(false);
					expect(peeked?.lease.owner).toBe("holder-1");

					// Actual release commits and sends a best-effort pg_notify wakeup immediately.
					let releasedAt = performance.now();
					expect(await holder.leases.release(first)).toBe(true);
					let second = await acquiring;
					let elapsedMs = performance.now() - releasedAt;
					expect(second).toMatchObject({ name: leaseName, owner: "standby-2", fencing: 2 });
					expect(elapsedMs).toBeLessThan(500);
					await waiter.leases.release(second!);
				} finally {
					await Promise.all([holder.close(), waiter.close()]);
				}
			},
			20_000,
		);

		it(
			"PostgreSQL lease release still commits and frees the lease if pg_notify fails",
			async () => {
				await migrate();
				// Valid text primary key exceeding PostgreSQL's 8000-byte pg_notify payload limit so
				// pg_notify fails while the lease UPDATE itself is completely valid.
				let oversizedName = `chopin:notify-overflow-${"x".repeat(8_001)}`;
				let holder = new PostgresStorage(database!);
				try {
					let held = (await holder.leases.acquire(oversizedName, "holder-1", 30_000))!;
					expect(held).toBeDefined();
					expect(await holder.leases.release(held)).toBe(true);
					let peeked = await holder.leases.peek(oversizedName);
					expect(peeked?.free).toBe(true);
				} finally {
					await sql`DELETE FROM storage_leases WHERE name = ${oversizedName}`.catch(() => {});
					await holder.close();
				}
			},
			20_000,
		);

		it(
			"real main.ts process acknowledges WebSocket plan edits sent during cut.unready before closing with 1012",
			async () => {
				await migrate();
				let origin = "http://127.0.0.1:9161";
				let holder = spawn(
					{
						HANDOVER: "wait",
						HANDOVER_UNREADY_MS: "500",
						GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
					},
					[fakeGitHub],
				);
				await until(
					"the holder to be ready",
					async () => (await health(holder, "ready"))?.[0] === 200,
				);
				let port = holder.port()!;
				let base = `http://127.0.0.1:${port}`;
				let setCookies = (headers: Headers) =>
					(headers as Headers & { getSetCookie(): string[] }).getSetCookie().map(v =>
						v.split(";", 1)[0]!
					);
				let started = await fetch(`${base}/auth/github`, { redirect: "manual" });
				let state = new URL(started.headers.get("location")!).searchParams.get("state")!;
				let callback = await fetch(
					`${base}/auth/github/callback?code=e2e-alice&state=${encodeURIComponent(state)}`,
					{ headers: { cookie: setCookies(started.headers)[0]! }, redirect: "manual" },
				);
				let cookie = setCookies(callback.headers).find(v => v.startsWith("chopin_session="))!;
				expect(cookie).toBeDefined();

				let created = await fetch(`${base}/api/repositories/octo-org/score/channels`, {
					method: "POST",
					headers: { cookie, origin, "content-type": "application/json" },
					body: JSON.stringify({ title: "Unready Ack Real" }),
				});
				expect(created.status).toBe(201);
				let { channel } = (await created.json()) as { channel: { id: string } };

				let HeadedWebSocket = WebSocket as unknown as new(
					url: string,
					options: { headers: Record<string, string> },
				) => WebSocket;
				let ws = new HeadedWebSocket(`ws://127.0.0.1:${port}/ws?channel=${channel.id}`, {
					headers: { cookie, origin },
				});
				let opened = Promise.withResolvers<void>();
				let openReply = Promise.withResolvers<{ epoch: string; update: string }>();
				let ackedIds: string[] = [];
				let ackedUnready = Promise.withResolvers<void>();
				let closed = Promise.withResolvers<number>();
				ws.addEventListener("open", () => opened.resolve());
				ws.addEventListener("message", event => {
					if (typeof event.data !== "string") return;
					let frame = JSON.parse(event.data) as {
						kind: string;
						rid?: string;
						id?: string;
						epoch?: string;
						update?: string;
					};
					if (frame.kind === "plan:open" && frame.rid === "open-1") {
						openReply.resolve({ epoch: frame.epoch!, update: frame.update! });
					}
					if (frame.kind === "plan:ack" && frame.id) {
						ackedIds.push(frame.id);
						if (frame.id === "upd-unready-real") ackedUnready.resolve();
					}
				});
				ws.addEventListener("close", event => closed.resolve(event.code));
				await opened.promise;
				ws.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: "open-1" }));
				let synced = await openReply.promise;

				let clientPeer = peer();
				try {
					Y.applyUpdate(
						clientPeer.doc,
						new Uint8Array(Buffer.from(synced.update, "base64")),
						"remote",
					);
					await Promise.resolve();
					clientPeer.editor.update(() => {}, { discrete: true });
					let updates: Uint8Array[] = [];
					let onUpdate = (u: Uint8Array, originTag: unknown) => {
						if (originTag !== "remote") updates.push(u);
					};
					clientPeer.doc.on("update", onUpdate);
					clientPeer.editor.update(() => {
						let p = $createParagraphNode();
						p.append($createTextNode("UnreadyLiveWord"));
						$getRoot().append(p);
					}, { discrete: true });
					clientPeer.doc.off("update", onUpdate);
					let merged = Y.mergeUpdates(updates);

					// Trigger real SIGTERM and wait until main.ts enters cut.unready (503 draining).
					holder.child.kill("SIGTERM");
					await until(
						"main.ts to answer 503 draining in cut.unready",
						async () => (await health(holder, "ready"))?.[1] === "draining",
					);

					// Send the real plan:update while main.ts is in cut.unready (503 draining).
					ws.send(JSON.stringify({
						kind: "plan:update",
						ts: 0,
						rid: "rid-unready-real",
						id: "upd-unready-real",
						epoch: synced.epoch,
						update: Buffer.from(merged).toString("base64"),
					}));
					let outcome = await Promise.race([
						ackedUnready.promise.then(() => "acked" as const),
						closed.promise.then(code => `closed:${code}` as const),
					]);
					expect(outcome).toBe("acked");
					expect(ackedIds).toContain("upd-unready-real");
					expect(await closed.promise).toBe(1012);
					expect(await holder.child.exited).toBe(0);

					// Verify the edit committed during cut.unready is durably stored in PostgreSQL
					// (replaying any post-settle journal updates on top of the latest checkpoint).
					let reader = new PostgresStorage(database!);
					try {
						let loaded = (await reader.collaboration.load(channel.id, new Date()))!;
						expect(loaded?.snapshot).toBeDefined();
						let restored = await room.restoreProjected(
							loaded.snapshot!.epoch,
							loaded.snapshot!.document,
							loaded.snapshot!.source,
							loaded.updates.map(u => ({ epoch: u.epoch, update: u.update })),
						);
						try {
							expect(restored.source).toContain("UnreadyLiveWord");
						} finally {
							restored.document.doc.destroy();
						}
					} finally {
						await reader.close();
					}
				} finally {
					clientPeer.doc.destroy();
				}
			},
			40_000,
		);

		it(
			"make-before-break: /ws/handover routes to standby, holds until ready, refuses draining/revoked/deleted, and promotes across two real main.ts processes",
			async () => {
				await migrate();
				let origin = "http://127.0.0.1:9161";
				let slotA = spawn(
					{
						HANDOVER: "wait",
						HANDOVER_UNREADY_MS: "500",
						GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
					},
					[fakeGitHub],
				);
				await until(
					"slot A to be ready",
					async () => (await health(slotA, "ready"))?.[0] === 200,
				);
				// Wait past slot A's 2 s handover grace so slot A reports 503 steady on /api/health/handover.
				await until(
					"slot A handover health to become steady",
					async () => (await health(slotA, "handover"))?.[1] === "steady",
				);

				let slotB = spawn(
					{
						HANDOVER: "wait",
						HANDOVER_UNREADY_MS: "500",
						GITHUB_ALLOWED_ORGANIZATIONS: "githubnext",
					},
					[fakeGitHub],
				);
				await until(
					"slot B to answer standby on handover health",
					async () => (await health(slotB, "handover"))?.[1] === "standby",
				);

				let proxy = await startHoldingProxy(0, { a: slotA.port()!, b: slotB.port()! });
				try {
					let base = `http://127.0.0.1:${proxy.port}`;
					let setCookies = (headers: Headers) =>
						(headers as Headers & { getSetCookie(): string[] }).getSetCookie().map(v =>
							v.split(";", 1)[0]!
						);
					let signInAs = async (handle: string) => {
						let started = await fetch(`${base}/auth/github`, { redirect: "manual" });
						let state = new URL(started.headers.get("location")!).searchParams.get("state")!;
						let callback = await fetch(
							`${base}/auth/github/callback?code=e2e-${handle}&state=${encodeURIComponent(state)}`,
							{ headers: { cookie: setCookies(started.headers)[0]! }, redirect: "manual" },
						);
						return setCookies(callback.headers).find(v => v.startsWith("chopin_session="))!;
					};

					let aliceCookie = await signInAs("alice");
					let bobCookie = await signInAs("bob");

					let createDoc = async (title: string) => {
						let res = await fetch(`${base}/api/repositories/octo-org/score/channels`, {
							method: "POST",
							headers: { cookie: aliceCookie, origin, "content-type": "application/json" },
							body: JSON.stringify({ title }),
						});
						expect(res.status).toBe(201);
						return ((await res.json()) as { channel: { id: string } }).channel.id;
					};
					let liveDoc = await createDoc("MBB Live");
					let deletedDoc = await createDoc("MBB Deleted");

					let HeadedWebSocket = WebSocket as unknown as new(
						url: string,
						options: { headers: Record<string, string> },
					) => WebSocket;
					let s1 = new HeadedWebSocket(`ws://127.0.0.1:${proxy.port}/ws?channel=${liveDoc}`, {
						headers: { cookie: aliceCookie, origin },
					});
					let s1Open = Promise.withResolvers<void>();
					let earlyNotice = Promise.withResolvers<{ early?: boolean; nextPath?: string }>();
					let open1 = Promise.withResolvers<{ epoch: string; update: string }>();
					s1.addEventListener("open", () => s1Open.resolve());
					s1.addEventListener("message", event => {
						if (typeof event.data !== "string") return;
						let frame = JSON.parse(event.data) as {
							kind: string;
							rid?: string;
							epoch?: string;
							update?: string;
							early?: boolean;
							nextPath?: string;
						};
						if (frame.kind === "plan:open" && frame.rid === "o1") {
							open1.resolve({ epoch: frame.epoch!, update: frame.update! });
						}
						if (frame.kind === "session:restarting" && frame.early) {
							earlyNotice.resolve({ early: frame.early, nextPath: frame.nextPath });
						}
					});
					await s1Open.promise;
					s1.send(JSON.stringify({ kind: "plan:open", ts: 0, rid: "o1" }));
					await open1.promise;

					// Start SIGTERM on slot A -> slot A enters cut.unready and sends early notice without closing s1.
					slotA.child.kill("SIGTERM");
					let notice = await earlyNotice.promise;
					expect(notice).toEqual({ early: true, nextPath: "/ws/handover" });
					expect(await health(slotA, "handover")).toEqual([503, "draining"]);

					// Direct /ws/handover to the draining slot A is refused with 503.
					let directDraining = await fetch(
						`http://127.0.0.1:${slotA.port()!}/ws/handover?channel=${liveDoc}`,
						{ headers: { cookie: aliceCookie, origin } },
					);
					expect(directDraining.status).toBe(503);

					// Pre-connect 3 handover sockets through the proxy directly to standby slot B:
					// 1) Alice on liveDoc (should hold until slot B ready, then upgrade & open cleanly),
					// 2) Bob on liveDoc, who signs out BEFORE slot A finishes draining (must be refused after release),
					// 3) Alice on deletedDoc, which is deleted BEFORE slot A finishes draining (must be refused after release).
					let s2 = new HeadedWebSocket(
						`ws://127.0.0.1:${proxy.port}/ws/handover?channel=${liveDoc}`,
						{ headers: { cookie: aliceCookie, origin } },
					);
					let bobHandover = new HeadedWebSocket(
						`ws://127.0.0.1:${proxy.port}/ws/handover?channel=${liveDoc}`,
						{ headers: { cookie: bobCookie, origin } },
					);
					let deletedHandover = new HeadedWebSocket(
						`ws://127.0.0.1:${proxy.port}/ws/handover?channel=${deletedDoc}`,
						{ headers: { cookie: aliceCookie, origin } },
					);
					let s2Opened = false;
					let bobOpened = false;
					let deletedOpened = false;
					let s2OpenPromise = Promise.withResolvers<void>();
					let bobClosed = Promise.withResolvers<void>();
					let deletedClosed = Promise.withResolvers<void>();
					s2.addEventListener("open", () => {
						s2Opened = true;
						s2OpenPromise.resolve();
					});
					bobHandover.addEventListener("open", () => bobOpened = true);
					bobHandover.addEventListener("close", () => bobClosed.resolve());
					bobHandover.addEventListener("error", () => bobClosed.resolve());
					deletedHandover.addEventListener("open", () => deletedOpened = true);
					deletedHandover.addEventListener("close", () => deletedClosed.resolve());
					deletedHandover.addEventListener("error", () => deletedClosed.resolve());

					// While slot B is still in standby, NONE of the held /ws/handover sockets may upgrade.
					await Bun.sleep(100);
					expect([s2Opened, bobOpened, deletedOpened]).toEqual([false, false, false]);

					// Sign Bob out and delete deletedDoc on slot A while slot A is still in unready!
					let bobOut = await fetch(`http://127.0.0.1:${slotA.port()!}/auth/logout`, {
						method: "POST",
						headers: { cookie: bobCookie, origin },
					});
					expect(bobOut.status).toBe(204);
					let delRes = await fetch(`http://127.0.0.1:${slotA.port()!}/api/channels/${deletedDoc}`, {
						method: "DELETE",
						headers: { cookie: aliceCookie, origin },
					});
					expect(delRes.status).toBe(204);

					// Once slot A finishes and slot B takes over & reaches ready, Alice's held s2 upgrades
					// cleanly on slot B while Bob's logged-out socket and deletedDoc's socket are refused!
					expect(await slotA.child.exited).toBe(0);
					await s2OpenPromise.promise;
					await Promise.all([bobClosed.promise, deletedClosed.promise]);
					expect(s2Opened).toBe(true);
					expect(bobOpened).toBe(false);
					expect(deletedOpened).toBe(false);

					// Confirm proxy routed /ws/handover straight to slot B!
					let routedHandover = proxy.served.filter(item => item.path.startsWith("/ws/handover?"));
					expect(routedHandover.length).toBeGreaterThanOrEqual(3);
					expect(routedHandover.every(item => item.slot === "b")).toBe(true);

					s1.close();
					s2.close();
				} finally {
					await proxy.stop();
				}
			},
			45_000,
		);
	});
}
