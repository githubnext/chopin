import { SQL } from "bun";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import * as Service from "../../plan/service";
import { backgroundJob } from "../contract-support";
import { PostgresStorage } from "./adapter";

import type { FileSink, Subprocess } from "bun";
import type { SocketData } from "../../wire";
import type { Server } from "bun";

let database = process.env.TEST_DATABASE_URL;
let running: Subprocess[] = [];
// A server is ready only when it has a built client to serve; these tests have no build.
let client = mkdtempSync(join(tmpdir(), "chopin-client-"));
writeFileSync(join(client, "index.html"), "<!doctype html><title>Chopin</title>");
mkdirSync(join(client, "assets"));
writeFileSync(join(client, "assets", "app-abcd1234.js"), "export {};");

// Loaded before the server's own code, it holds the start until the test writes a line to the server, as a busy
// runner can hold a start for a second or more before the server first reads the writer lease.
let holding = mkdtempSync(join(tmpdir(), "chopin-held-start-"));
let heldStart = join(holding, "held-start.ts");
writeFileSync(heldStart, 'require("node:fs").readSync(0, Buffer.alloc(1));\n');

afterAll(() => {
	rmSync(client, { recursive: true, force: true });
	rmSync(holding, { recursive: true, force: true });
});

afterEach(async () => {
	for (let child of running) child.kill();
	await Promise.all(running.map(child => child.exited));
	running = [];
});

/** Binds each server's listener to a port the kernel picks, and has it print the port (`listenedOn`). */
let anyPort = join(import.meta.dir, "../../testing/listen-on-any-port.ts");

function spawn(
	stderr: "ignore" | "pipe" = "ignore",
	extra: Record<string, string> = {},
	stdout: "ignore" | "pipe" = "ignore",
	preload?: string,
): Subprocess {
	let child = Bun.spawn([
		"bun",
		"--preload",
		anyPort,
		...(preload ? ["--preload", preload] : []),
		join(import.meta.dir, "../../main.ts"),
	], {
		env: {
			...process.env,
			AGENT: "off",
			JEV_API_KEY: "synthetic-test-key",
			// The port configured, which the preload swaps for one the kernel picks.
			APP_ORIGIN: "http://127.0.0.1:9071",
			CLIENT_DIR: client,
			DATABASE_URL: database!,
			GITHUB_APP_SLUG: "chopin-test",
			GITHUB_APP_CLIENT_ID: "client-id",
			GITHUB_APP_CLIENT_SECRET: "client-secret",
			GITHUB_ALLOWED_USERS: "",
			GITHUB_ALLOWED_ORGANIZATIONS: "",
			GITHUB_ALLOWED_TEAMS: "",
			// No proxy checks these servers, so a stop has no window to wait out.
			HANDOVER_UNREADY_MS: "0",
			PORT: "9071",
			SESSION_ENCRYPTION_KEY: "22".repeat(32),
			SERVER_HOST: "127.0.0.1",
			STORAGE_DRIVER: "postgres",
			...extra,
		},
		stdin: preload ? "pipe" : "ignore",
		stdout,
		stderr,
	});
	running.push(child);
	return child;
}

/** The port a server says it listens on, in what it printed (`started`). */
function listenedOn(said: string): number {
	let port = Number(said.match(/^test listening on (\d+)\n/m)?.[1]);
	if (!port) throw new Error(`the server printed no port it listens on:\n${said}`);
	return port;
}

/** Resolves with what the server printed once it has started serving. */
function started(child: Subprocess): Promise<string> {
	return printed(child, "chopin http");
}

/** Resolves with what the server printed, after `before`, once that matches `until`. */
async function printed(child: Subprocess, until: string | RegExp, before = ""): Promise<string> {
	let output = child.stdout as ReadableStream<Uint8Array>;
	let reader = output.getReader();
	let content = before;
	try {
		while (typeof until === "string" ? !content.includes(until) : !until.test(content)) {
			let next = await reader.read();
			if (next.done) throw new Error(`server exited before it printed ${until}`);
			content += new TextDecoder().decode(next.value);
		}
	} finally {
		reader.releaseLock();
	}
	return content;
}

async function ready(port: number): Promise<void> {
	for (let attempt = 0; attempt < 200; attempt++) {
		try {
			await fetch(`http://127.0.0.1:${port}/`);
			return;
		} catch {
			await Bun.sleep(20);
		}
	}
	throw new Error(`server on ${port} did not become ready`);
}

if (database) {
	describe("postgres server lifecycle", () => {
		it("preserves hosted sessions and resets owners under the writer lease", async () => {
			let setup = new PostgresStorage(database);
			await setup.migrate();
			await setup.close();
			let first = spawn("ignore", {}, "pipe");
			let port = listenedOn(await started(first));
			await ready(port);
			let session = await fetch(`http://127.0.0.1:${port}/api/session`);
			expect(await session.json()).toEqual({ user: null, agent: false });
			// Started means the lease is held and recovery has finished, for a caller with no login.
			for (let [path, answer] of [["live", "live"], ["ready", "ready"]]) {
				let health = await fetch(`http://127.0.0.1:${port}/api/health/${path}`);
				expect([health.status, await health.text()]).toEqual([200, answer]);
			}

			let storage = new PostgresStorage(database);
			let now = new Date();
			let userId = `user-${crypto.randomUUID()}`;
			let sessionId = crypto.randomUUID();
			let channelId = crypto.randomUUID();
			await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
			await storage.sessions.create({
				id: sessionId,
				userId,
				expiresAt: new Date(now.getTime() + 60_000),
				createdAt: now,
			});
			let persistentId = crypto.randomUUID();
			await storage.sessions.create({
				id: persistentId,
				userId,
				createdAt: now,
				expiresAt: new Date(now.getTime() + 60_000),
				credentials: {
					secretHash: new Uint8Array(32).fill(1),
					ciphertext: new Uint8Array(64).fill(2),
					revision: 1,
				},
			});
			await storage.channels.create({
				id: channelId,
				repositoryId: `repository-${crypto.randomUUID()}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Plan",
				createdBy: userId,
				now,
			});
			let owner = await storage.channels.claimAgentOwner(channelId, persistentId, now);
			await storage.channels.updateAgentContext({
				channelId,
				ownerSessionId: persistentId,
				generation: owner.generation,
				summary: "keep this",
				transcriptCursor: 4,
				status: "ready",
				now,
			});

			// A running server renews its lease: one started beside it waits out the time the lease
			// had left, finds it renewed, and is refused, saying until when it's held and what to do.
			let refused = spawn("pipe", {}, "pipe");
			expect(await refused.exited).toBe(1);
			let said = await new Response(refused.stdout as ReadableStream).text();
			expect(said).toMatch(/waiting up to \d+s for the previous server's writer lease to expire/);
			let reason = await new Response(refused.stderr as ReadableStream).text();
			expect(reason).toContain(
				"another Chopin instance is running and still renews the database's writer lease, held until",
			);
			expect(reason).toContain(
				"stop it, or start this one with HANDOVER=wait to take over once it stops",
			);
			expect(await storage.sessions.get(sessionId, now)).toBeDefined();
			expect(await storage.sessions.get(persistentId, now)).toBeDefined();
			expect((await storage.collaboration.load(channelId, now))!.agent!.ownerSessionId)
				.toBe(persistentId);

			first.kill("SIGTERM");
			expect(await first.exited).toBe(0);
			let replacement = spawn("ignore", {}, "pipe");
			await ready(listenedOn(await started(replacement)));
			expect(await storage.sessions.get(sessionId, now)).toBeUndefined();
			expect(await storage.sessions.get(persistentId, now)).toBeDefined();
			expect((await storage.collaboration.load(channelId, now))!.agent).toMatchObject({
				ownerSessionId: undefined,
				generation: owner.generation,
				summary: "keep this",
				transcriptCursor: 4,
				status: "unavailable",
			});
			replacement.kill("SIGTERM");
			expect(await replacement.exited).toBe(0);
			await storage.close();
		}, 60_000);

		it(
			"started while a stopped server's lease has a few seconds left, waits them out and starts, saying the seconds the lease had left when it read it, however long its start took",
			async () => {
				let setup = new PostgresStorage(database);
				await setup.migrate();
				// Taken by a server that stopped without warning, with eight seconds left: longer than this one's
				// start, held as below, takes to read it.
				let held = (await setup.leases.acquire("chopin:writer", "stopped-instance", 8_000))!;
				await setup.close();
				let sql = new SQL(database);
				let most: number, least: number, waiting: string, child: Subprocess;
				try {
					// The stopped server's lease as storage keeps it, to the microsecond: once it expires the started
					// server's own takes its row.
					let [{ expiry }] = await sql<{ expiry: string }[]>`
						SELECT expires_at::text AS expiry FROM storage_leases WHERE name = 'chopin:writer'
					`;
					// The seconds that lease has left now, on storage's clock, rounded up as the server says them.
					let secondsLeft = async () => {
						let [row] = await sql<{ seconds: string }[]>`
							SELECT CEIL(
								GREATEST(0, CEIL(EXTRACT(EPOCH FROM ${expiry}::timestamptz - clock_timestamp()) * 1000)) / 1000.0
							) AS seconds
						`;
						return Number(row!.seconds);
					};
					// Its start held for a second and a half, as a busy runner's can be, before it reads the lease.
					child = spawn("ignore", {}, "pipe", heldStart);
					await Bun.sleep(1_500);
					most = await secondsLeft();
					let stdin = child.stdin as FileSink;
					stdin.write("\n");
					await stdin.end();
					waiting = await printed(
						child,
						/for the previous server's writer lease to expire .*seconds after that\n/,
					);
					least = await secondsLeft();
				} finally {
					await sql.close();
				}
				// It read the lease between those two reads of it, so it says what was left at some moment
				// between them.
				let line = waiting.split("\n").find(text =>
					text.includes("for the previous server's writer lease")
				)!;
				let seconds = Number(line.match(/^chopin: waiting up to (\d+)s /)?.[1]);
				expect(seconds).toBeGreaterThanOrEqual(least);
				expect(seconds).toBeLessThanOrEqual(most);
				expect(line).toBe(
					`chopin: waiting up to ${seconds}s for the previous server's writer lease to expire (held until `
						+ `${held.expiresAt.toISOString()}); if a running server still renews it, this one exits 5 seconds after that`,
				);
				await ready(listenedOn(await printed(child, "chopin http", waiting)));
			},
			30_000,
		);

		it(
			"started by hand 5 seconds after the server before was killed, starts once its lease expires",
			async () => {
				let setup = new PostgresStorage(database);
				await setup.migrate();
				await setup.close();
				let first = spawn("ignore", {}, "pipe");
				await ready(listenedOn(await started(first)));
				first.kill("SIGKILL");
				await first.exited;
				await Bun.sleep(5_000);
				let next = spawn("ignore", {}, "pipe");
				let said = await started(next);
				expect(said).toMatch(
					/chopin: waiting up to \d+s for the previous server's writer lease to expire/,
				);
				await ready(listenedOn(said));
			},
			60_000,
		);

		it("releases the writer lease when stopped while it is still starting", async () => {
			let storage = new PostgresStorage(database);
			await storage.migrate();
			let sql = new SQL(database);
			let held = async () => {
				let [row] = await sql<{ owner: string }[]>`
					SELECT owner FROM storage_leases
					WHERE name = 'chopin:writer' AND expires_at > clock_timestamp()
				`;
				return row?.owner;
			};
			let before = await held();
			let child = spawn("pipe");
			let owner: string | undefined;
			for (let attempt = 0; attempt < 2_000 && (!owner || owner === before); attempt++) {
				owner = await held();
				if (!owner || owner === before) await Bun.sleep(5);
			}
			expect(owner).toBeDefined();
			expect(owner).not.toBe(before);
			child.kill("SIGTERM");
			await child.exited;
			expect(await held()).toBeUndefined();
			let next = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			expect(next).toBeDefined();
			await storage.leases.release(next!);
			await sql.close();
			await storage.close();
		}, 20_000);

		it("recovers an inline Research card without an open room, once across restarts", async () => {
			let storage = new PostgresStorage(database);
			await storage.migrate();
			let now = new Date();
			let userId = `user-${crypto.randomUUID()}`;
			let channelId = crypto.randomUUID();
			let workspaceId = crypto.randomUUID();
			await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `repository-${crypto.randomUUID()}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Research recovery",
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			if (!lease) throw new Error("could not acquire setup lease");
			await storage.research.start({
				id: workspaceId,
				channelId,
				title: "Research request",
				question: "What changed?",
				origin: "planner",
				originMessageId: crypto.randomUUID(),
				inlineReference: "pending",
				createdBy: userId,
				turnId: crypto.randomUUID(),
				messageId: crypto.randomUUID(),
				requestId: crypto.randomUUID(),
				idempotencyKey: `research-recovery-${workspaceId}`,
				fingerprint: `research-recovery-${workspaceId}`,
				now,
				lease,
			});
			await storage.leases.release(lease);

			let countCards = async () => {
				let stored = await storage.collaboration.load(channelId, new Date());
				if (!stored) throw new Error("document is missing");
				let source = (await Service.readStored(stored)).source;
				return source.split(`<Research id="${workspaceId}" />`).length - 1;
			};
			for (let start = 0; start < 2; start++) {
				let child = spawn("ignore", {}, "pipe");
				await ready(listenedOn(await started(child)));
				// Recovery runs once the server is ready, so a proxy never waits for it.
				for (let attempt = 0; attempt < 400; attempt++) {
					let current = await storage.research.get(channelId, workspaceId);
					if (current?.workspace.inlineReference === "placed") break;
					await Bun.sleep(25);
				}
				expect((await storage.research.get(channelId, workspaceId))?.workspace.inlineReference)
					.toBe("placed");
				expect(await countCards()).toBe(1);
				child.kill("SIGTERM");
				expect(await child.exited).toBe(0);
			}
			await storage.close();
		});

		it("recovers one missed terminal Chat notice across repeated server starts", async () => {
			let storage = new PostgresStorage(database);
			await storage.migrate();
			let now = new Date();
			let userId = `user-${crypto.randomUUID()}`;
			let channelId = crypto.randomUUID();
			let workspaceId = crypto.randomUUID();
			await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `repository-${crypto.randomUUID()}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Terminal notice recovery",
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			if (!lease) throw new Error("could not acquire setup lease");
			let request = await storage.research.start({
				id: workspaceId,
				channelId,
				title: "Research request",
				question: "What failed?",
				origin: "planner",
				originMessageId: crypto.randomUUID(),
				inlineReference: "pending",
				createdBy: userId,
				turnId: crypto.randomUUID(),
				messageId: crypto.randomUUID(),
				requestId: crypto.randomUUID(),
				idempotencyKey: `terminal-${workspaceId}`,
				fingerprint: `terminal-${workspaceId}`,
				now,
				lease,
			});
			await storage.research.markReferencePlaced({ channelId, workspaceId, lease });
			let queued = await storage.jobs.enqueue(backgroundJob(channelId, lease, {
				type: "research-evidence",
				targetKey: `research-evidence:workspace:${workspaceId}:turn:${request.turn.id}:evidence`,
				availableAt: now,
				now,
			}));
			await storage.research.linkJob({
				channelId,
				workspaceId,
				turnId: request.turn.id,
				role: "evidence",
				jobId: queued.job.id,
				now,
				lease,
			});
			let [claimed] = await storage.jobs.claim({
				channelId,
				claimOwner: "failing-worker",
				count: 1,
				ttlMs: 30_000,
				now,
				lease,
			});
			await storage.jobs.fail({
				channelId,
				jobId: claimed!.id,
				claimOwner: "failing-worker",
				claimGeneration: claimed!.claimGeneration,
				reason: "failure",
				now,
				lease,
			});
			await storage.leases.release(lease);

			let noticeId = `research-failed:${workspaceId}:${queued.job.id}`;
			for (let start = 0; start < 2; start++) {
				let child = spawn("ignore", {}, "pipe");
				await ready(listenedOn(await started(child)));
				child.kill("SIGTERM");
				expect(await child.exited).toBe(0);
				let durable = await storage.collaboration.load(channelId, new Date());
				expect(JSON.stringify(durable?.sidecar).split(noticeId).length - 1).toBe(1);
			}
			await storage.close();
		});

		it("starts while placement is locked and recovers one card and job after release", async () => {
			let storage = new PostgresStorage(database);
			await storage.migrate();
			let now = new Date();
			let userId = `user-${crypto.randomUUID()}`;
			let channelId = crypto.randomUUID();
			let workspaceId = crypto.randomUUID();
			await storage.users.put({ id: userId, login: "mona", avatarUrl: "", now });
			await storage.channels.create({
				id: channelId,
				repositoryId: `repository-${crypto.randomUUID()}`,
				repositoryOwner: "octo-org",
				repositoryName: "score",
				title: "Locked research recovery",
				createdBy: userId,
				now,
			});
			let lease = await storage.leases.acquire("chopin:writer", crypto.randomUUID(), 30_000);
			if (!lease) throw new Error("could not acquire setup lease");
			let backend: Service.Backend = {
				storage,
				lease: () => lease,
				fatal: error => {
					throw error;
				},
			};
			let server = {
				publish() {
					return 0;
				},
			} as unknown as Server<SocketData>;
			let plan = await Service.open(channelId, backend, server);
			plan.graph = {
				versions: [{
					number: 1,
					revision: 1,
					planRevision: plan.revision,
					state: "locked",
					definition: {
						tasks: [{
							id: "task",
							title: "Implement",
							context: "Research is pending.",
							goal: "Complete the work.",
							acceptance: ["Implementation is complete.", "Verification is recorded."],
							dependsOn: [],
						}],
					},
				}],
			};
			plan.execution = {
				id: crypto.randomUUID(),
				user: "mona",
				client: { name: "Codex", version: "1" },
				session: crypto.randomUUID(),
				planRevision: plan.revision,
				graphVersion: 1,
				graphRevision: 1,
				repository: "octo-org/score",
				branch: "test/locked-research",
				commit: "deadbeef",
				startedAt: now.toISOString(),
			};
			await Service.persist(plan);
			await Service.close(plan);
			await storage.research.start({
				id: workspaceId,
				channelId,
				title: "Research request",
				question: "What changed?",
				origin: "planner",
				originMessageId: crypto.randomUUID(),
				inlineReference: "pending",
				createdBy: userId,
				turnId: crypto.randomUUID(),
				messageId: crypto.randomUUID(),
				requestId: crypto.randomUUID(),
				idempotencyKey: `research-recovery-${workspaceId}`,
				fingerprint: `research-recovery-${workspaceId}`,
				now,
				lease,
			});
			await storage.leases.release(lease);

			let countCards = async () => {
				let stored = await storage.collaboration.load(channelId, new Date());
				if (!stored) throw new Error("document is missing");
				let source = (await Service.readStored(stored)).source;
				return source.split(`<Research id="${workspaceId}" />`).length - 1;
			};
			let child = spawn("pipe", { AGENT: "on" }, "pipe");
			await ready(listenedOn(await started(child)));
			expect(await countCards()).toBe(0);
			expect((await storage.research.get(channelId, workspaceId))?.workspace.inlineReference)
				.toBe("pending");
			expect((await storage.research.get(channelId, workspaceId))?.turns[0]?.evidenceJobId)
				.toBeUndefined();

			// Simulate a durable lifecycle release while this server has no open room.
			let sql = new SQL(database);
			try {
				// The sidecar less its Chat, which a document opens from, is released with it.
				await sql`
					UPDATE channel_state
					SET
						sidecar = to_jsonb(jsonb_set(
							(sidecar #>> '{}')::jsonb - 'execution',
							'{graph,versions,0,state}',
							'"approved"'::jsonb
						)::text),
						sidecar_core = to_jsonb(jsonb_set(
							(sidecar_core #>> '{}')::jsonb - 'execution',
							'{graph,versions,0,state}',
							'"approved"'::jsonb
						)::text)
					WHERE channel_id = ${channelId}
				`;
			} finally {
				await sql.close();
			}
			// Nothing tells the server of a release made in the database. It places the card on its next pass
			// over the research it couldn't place: 10 seconds after the pass that found placement locked,
			// which may have run before this release, or 10 seconds after a pass that couldn't reach the
			// database. A pass on a loaded host can take seconds, so this waits for up to three of them.
			let placed = false;
			for (let deadline = Date.now() + 35_000; !placed && Date.now() < deadline;) {
				let detail = await storage.research.get(channelId, workspaceId);
				placed = detail?.workspace.inlineReference === "placed" && !!detail.turns[0]?.evidenceJobId;
				if (!placed) await Bun.sleep(100);
			}
			expect(placed).toBe(true);
			expect(await countCards()).toBe(1);
			let researchJobs = async () =>
				(await storage.jobs.list(channelId, 100))?.jobs
					.filter(job => job.type === "research-evidence") ?? [];
			expect(await researchJobs()).toHaveLength(1);
			child.kill("SIGTERM");
			expect(await child.exited).toBe(0);

			let replacement = spawn("pipe", { AGENT: "on" }, "pipe");
			await ready(listenedOn(await started(replacement)));
			expect(await countCards()).toBe(1);
			expect(await researchJobs()).toHaveLength(1);
			replacement.kill("SIGTERM");
			expect(await replacement.exited).toBe(0);
			await storage.close();
		}, 60_000);
	});
} else {
	describe("postgres server lifecycle", () => {
		it.skip("needs TEST_DATABASE_URL", () => {});
	});
}
