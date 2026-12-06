/**
 * What a launch is given, and when it stops working, decided against everything that can change
 * while it is prepared or used: a key its provider refuses, a machine revoked, and the run or
 * session it was handed to ending.
 */
import type { StorageAdapter } from "../storage/port";
import { afterEach, expect, test } from "bun:test";

import { AI_LAUNCH_HEADER, AI_PROXY_PATH } from "@chopin/protocol/ai-credentials";

import { testLease } from "../storage/contract-support";
import { machine } from "../storage/machine-contract";
import { MemoryStorage } from "../storage/memory/adapter";
import { runnerKey } from "../experiments/runner-key";
import { AiCredentials } from "./credentials";
import { McpTokens } from "../experiments/mcp-token";
import { endLaunch, runOwner } from "./launches";
import { aiProxy } from "./proxy";
import { storedMachineMay } from "../testing/machine-may";

import type { AiProvider } from "@chopin/protocol/ai-credentials";
import type { AiCredentialsOptions, AiDeadlines, AiLaunch, AiLaunchGrants } from "./credentials";
import type { AiTransport } from "./proxy";
import type { Lease } from "../storage/model";

const ORIGIN = "https://chopin.test";
const OPENAI_KEY = "sk-mona-openai-key-0123456789";
const ANTHROPIC_KEY = "sk-ant-mona-anthropic-key-0123456789";
const NEW_OPENAI_KEY = "sk-mona-new-openai-key-0123456789";

let servers: Array<{ stop: (force: boolean) => void }> = [];
afterEach(() => {
	for (let server of servers.splice(0)) server.stop(true);
});

/**
 * A provider standing in for OpenAI and Anthropic: it accepts every key it is asked to check, and
 * answers a model request as `answer` says, recording each it was sent.
 */
function provider() {
	let state = { answer: "ok" as "ok" | "invalid" | "throttled", sent: 0 };
	let server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(request) {
			let path = new URL(request.url).pathname;
			if (path === "/v1/models") return Response.json({ data: [] });
			state.sent++;
			if (state.answer === "invalid") {
				return Response.json(
					{ error: { message: "Incorrect API key provided", code: "invalid_api_key" } },
					{ status: 401 },
				);
			}
			if (state.answer === "throttled") {
				return Response.json({ error: { message: "Rate limit reached" } }, { status: 429 });
			}
			return Response.json({ choices: [{ message: { content: "hello" } }] });
		},
	});
	servers.push(server);
	return { url: `http://127.0.0.1:${server.port}`, state };
}

/** A world with mona, her document and the pool machine leased as its runner for her. */
async function world(options: Partial<AiCredentialsOptions> = {}) {
	let storage = new MemoryStorage();
	let now = new Date();
	await storage.users.put({ id: "U_mona", login: "mona", avatarUrl: "", now });
	let channel = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Release plan",
		createdBy: "U_mona",
		now,
	});
	let lease = await testLease(storage);
	/** A pool machine leased as `documentId`'s runner for mona. */
	let runner = async (documentId: string) => {
		let pool = machine("U_mona", {
			id: crypto.randomUUID(),
			owner: { kind: "pool" },
			repositories: [],
			autoRun: false,
		});
		delete pool.credentials;
		await storage.machines.create(pool);
		let key = { key: runnerKey(documentId, "U_mona"), document: documentId, userId: "U_mona" };
		expect(await storage.machines.lease(lease, pool.id, key, now)).toBe(true);
		return pool;
	};
	let paired = await runner(channel.id);
	let upstream = provider();
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		lease: () => lease,
		key: new Uint8Array(32).fill(7),
		origin: ORIGIN,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		upstreams: { openai: upstream.url, anthropic: upstream.url },
		...options,
	});
	let launch = (overrides: Partial<AiLaunch> = {}) =>
		credentials.launch({
			userId: "U_mona",
			machineId: paired.id,
			channelId: channel.id,
			expiresAt: new Date(Date.now() + 60 * 60_000),
			...overrides,
		});
	return { storage, channel, machine: paired, runner, lease, upstream, credentials, launch };
}

/** Sends one model request through the proxy with `launched`'s stand-in for `provider`. */
async function ask(
	proxy: ReturnType<typeof aiProxy>,
	launched: AiLaunchGrants,
	provider: AiProvider,
	body: BodyInit = JSON.stringify({ model: "m", messages: [] }),
) {
	let grant = launched.grants.find(value => value.provider === provider)!;
	let path = provider === "anthropic" ? "/v1/messages" : "/v1/chat/completions";
	let url = new URL(`${ORIGIN}${AI_PROXY_PATH}/${provider}${path}`);
	let request = new Request(url, {
		method: "POST",
		headers: {
			...(provider === "anthropic"
				? { "x-api-key": grant.placeholder }
				: { authorization: `Bearer ${grant.placeholder}` }),
			[AI_LAUNCH_HEADER]: launched.launchToken,
			"content-type": "application/json",
		},
		body,
		...(typeof body === "string" ? {} : { duplex: "half" }),
	} as RequestInit);
	return proxy(request, url);
}

/** Holds the next call of `method` on `target` until released, saying when it was called. */
function pause<T extends object, K extends keyof T>(target: T, method: K) {
	let original = target[method] as (...args: unknown[]) => Promise<unknown>;
	let reached = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let paused = false;
	(target[method] as unknown) = async (...args: unknown[]) => {
		if (!paused) {
			paused = true;
			reached.resolve();
			await release.promise;
		}
		return original.apply(target, args);
	};
	return { reached: reached.promise, release: () => release.resolve() };
}

/** Holds `list` the `nth` time it is called, the final read of a launch's credentials. */
function pauseList(storage: MemoryStorage, nth: number) {
	let store = storage.aiCredentials;
	let list = store.list.bind(store);
	let calls = 0;
	let reached = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	store.list = async userId => {
		calls++;
		if (calls === nth) {
			reached.resolve();
			await release.promise;
		}
		return list(userId);
	};
	return { reached: reached.promise, release: () => release.resolve() };
}

test("a key its provider refuses while a launch is handed out is left out of it, and the other is given", async () => {
	let { storage, credentials, launch, upstream } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	await credentials.connect("U_mona", "anthropic", { kind: "api-key", secret: ANTHROPIC_KEY });
	let proxy = aiProxy({
		credentials,
		upstreams: { openai: upstream.url, anthropic: upstream.url },
	});
	let first = await launch();
	expect(first.grants.map(grant => grant.provider)).toEqual(["openai", "anthropic"]);

	// The next launch is paused once its placeholders are stored, before its final reads.
	let held = pause(storage.aiPlaceholders, "put");
	let second = launch();
	await held.reached;
	upstream.state.answer = "invalid";
	expect((await ask(proxy, first, "openai")).status).toBe(401);
	held.release();
	expect((await second).grants.map(grant => grant.provider)).toEqual(["anthropic"]);
});

test("a rate limit while a launch is handed out leaves both keys in it", async () => {
	let { storage, credentials, launch, upstream } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	await credentials.connect("U_mona", "anthropic", { kind: "api-key", secret: ANTHROPIC_KEY });
	let proxy = aiProxy({
		credentials,
		upstreams: { openai: upstream.url, anthropic: upstream.url },
	});
	let first = await launch();
	let held = pause(storage.aiPlaceholders, "put");
	let second = launch();
	await held.reached;
	upstream.state.answer = "throttled";
	expect((await ask(proxy, first, "openai")).status).toBe(429);
	held.release();
	expect((await second).grants.map(grant => grant.provider)).toEqual(["openai", "anthropic"]);
});

test("a refusal of a key already replaced while a launch is handed out leaves the new key in it", async () => {
	let { storage, credentials, launch } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	await credentials.connect("U_mona", "anthropic", { kind: "api-key", secret: ANTHROPIC_KEY });
	let old = (await storage.aiCredentials.get("U_mona", "openai"))!;
	let held = pause(storage.aiPlaceholders, "put");
	let second = launch();
	await held.reached;
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: NEW_OPENAI_KEY });
	await credentials.rejected(old, OPENAI_KEY);
	held.release();
	expect((await second).grants.map(grant => grant.provider)).toEqual(["openai", "anthropic"]);
	expect((await storage.aiCredentials.get("U_mona", "openai"))?.rejectedAt).toBeUndefined();
});

test("a machine revoked while a launch is prepared on it gives the launch nothing", async () => {
	let { storage, credentials, launch, machine: paired, lease } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let held = pauseList(storage, 2);
	let launching = launch();
	await held.reached;
	await storage.machines.revokePool(lease, paired.id, new Date());
	await credentials.machineEnded(paired.id);
	held.release();
	let launched = await launching;
	expect(launched.grants).toEqual([]);
	expect(launched.ended).toBe(true);
});

test("a pool machine's launch is given AI accounts only while the machine is its document's runner, and is cut off once it is spent", async () => {
	let { storage, credentials, channel, lease, upstream, machine: first } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	// The document's first runner is spent, so the next can be leased.
	expect(await storage.machines.spend(lease, first.id, new Date())).toBe(true);
	let pool = machine("U_mona", { owner: { kind: "pool" }, repositories: [], autoRun: false });
	delete pool.credentials;
	await storage.machines.create(pool);
	let launch = (channelId?: string) =>
		credentials.launch({
			userId: "U_mona",
			machineId: pool.id,
			...channelId ? { channelId } : {},
			expiresAt: new Date(Date.now() + 60 * 60_000),
		});
	// A spare, and a launch that names no document: nothing.
	expect((await launch(channel.id)).grants).toEqual([]);
	expect(
		await storage.machines.lease(lease, pool.id, {
			key: runnerKey(channel.id, "U_mona"),
			document: channel.id,
			userId: "U_mona",
		}, new Date()),
	).toBe(true);
	expect((await launch()).grants).toEqual([]);
	// The document's runner: its launch is given its person's accounts, and they answer.
	let launched = await launch(channel.id);
	expect(launched.grants.map(grant => grant.provider)).toEqual(["openai"]);
	let proxy = aiProxy({ credentials, upstreams: { openai: upstream.url } });
	expect((await ask(proxy, launched, "openai")).status).toBe(200);
	let sent = upstream.state.sent;
	// Spent: nothing new, and what it was given no longer reaches the provider.
	expect(await storage.machines.spend(lease, pool.id, new Date())).toBe(true);
	expect((await launch(channel.id)).grants).toEqual([]);
	expect((await ask(proxy, launched, "openai")).status).not.toBe(200);
	expect(upstream.state.sent).toBe(sent);
});

/**
 * A world whose launches belong to runs and sessions, as `main.ts` keeps them, with a transport
 * that records what it was handed to send and sends nothing.
 */
async function owned() {
	let runs = new Set<string>(["run:run-1"]);
	let sessions = new Set<string>();
	let ownerLive = ({ launchId, owner }: { launchId: string; owner?: string }) =>
		owner?.startsWith("run:") ? runs.has(owner) : sessions.has(launchId);
	let made = await world({ ownerLive });
	await made.credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let submitted: string[] = [];
	let transport: AiTransport = (_target, init) => {
		submitted.push(String((init.headers as Headers).get("authorization")));
		return { sent: Promise.resolve(Response.json({ ok: true })), at: Date.now() };
	};
	let proxy = aiProxy({
		credentials: made.credentials,
		transport,
		upstreams: { openai: made.upstream.url },
	});
	return { ...made, runs, sessions, ownerLive, submitted, proxy, transport };
}

/** A request whose body arrives only once `release` is called: held before its final check. */
function heldBody() {
	let release!: () => void;
	let body = new ReadableStream<Uint8Array>({
		async start(controller) {
			await new Promise<void>(resolve => release = resolve);
			controller.enqueue(new TextEncoder().encode("{}"));
			controller.close();
		},
	});
	return { body, release: () => release() };
}

/** Holds each call of `method` on `target` until released, saying when the first came. */
function delay<T extends object, K extends keyof T>(target: T, method: K) {
	let original = target[method] as (...args: unknown[]) => Promise<unknown>;
	let reached = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	(target[method] as unknown) = async (...args: unknown[]) => {
		reached.resolve();
		await release.promise;
		return original.apply(target, args);
	};
	return {
		reached: reached.promise,
		release: () => release.resolve(),
		restore: () => (target[method] as unknown) = original,
	};
}

test("a launch handed out before its person was signed out everywhere sends nothing more, and one handed out after does", async () => {
	let { launch, proxy, submitted, storage, sessions, lease } = await owned();
	let launched = await launch({ owner: "session:session-1" });
	sessions.add(launched.launchId);
	expect((await ask(proxy, launched, "openai")).status).toBe(200);
	await storage.sessions.deleteForUser(
		"U_mona",
		new Date(),
		lease,
		"11111111-1111-4111-8111-111111111111",
	);
	await storage.sessions.finishSignOutEverywhere(
		"U_mona",
		"11111111-1111-4111-8111-111111111111",
		new Date(),
		lease,
	);
	await Bun.sleep(2);
	let answer = await ask(proxy, launched, "openai");
	expect(answer.status).toBe(401);
	expect(await answer.json()).toMatchObject({ error: { code: "launch-ended" } });
	let later = await launch({ owner: "session:session-2" });
	sessions.add(later.launchId);
	expect((await ask(proxy, later, "openai")).status).toBe(200);
	expect(submitted).toHaveLength(2);
});

test("a launch handed out before its person was signed out everywhere sends nothing more, though the database's clock read earlier when the sign-out finished", async () => {
	let { launch, proxy, storage, sessions, lease } = await owned();
	let adapter: StorageAdapter = storage;
	let database = Date.now();
	adapter.now = async () => new Date(database);
	let launched = await launch({ owner: "session:session-1" });
	sessions.add(launched.launchId);
	expect((await ask(proxy, launched, "openai")).status).toBe(200);
	// The database's clock steps back an hour, as after a failover, before the sign-out is written
	// and finished: its time is earlier than the launch's.
	let earlier = new Date(database - 60 * 60_000);
	let operation = crypto.randomUUID();
	await storage.sessions.deleteForUser("U_mona", earlier, lease, operation);
	await storage.sessions.finishSignOutEverywhere("U_mona", operation, earlier, lease);
	let answer = await ask(proxy, launched, "openai");
	expect(answer.status).toBe(401);
	expect(await answer.json()).toMatchObject({ error: { code: "launch-ended" } });
});

test("a launch whose person is signed out everywhere while it is handed out is refused, though this server's clock runs ahead of the database's", async () => {
	let { launch, proxy, storage, sessions, lease } = await owned();
	// The database's clock is two hours behind this server's.
	let database = () => new Date(Date.now() - 2 * 60 * 60_000);
	let adapter: StorageAdapter = storage;
	adapter.now = async () => database();
	// Signed out everywhere, on the database's clock, after the launch began and before it is stored.
	let storing = delay(storage.aiPlaceholders, "put");
	let launching = launch({ owner: "session:session-1" });
	await storing.reached;
	await Bun.sleep(2);
	await storage.sessions.deleteForUser("U_mona", database(), lease);
	storing.release();
	let launched = await launching;
	sessions.add(launched.launchId);
	let answer = await ask(proxy, launched, "openai");
	expect(answer.status).toBe(401);
	expect(await answer.json()).toMatchObject({ error: { code: "launch-ended" } });
});

test("a request waiting when its run's end is asked is never sent, though storage has not ended the launch yet", async () => {
	let { credentials, launch, proxy, submitted, storage, machine: paired } = await owned();
	let launched = await launch({ owner: "run:run-1" });
	let held = heldBody();
	let asking = ask(proxy, launched, "openai", held.body);
	await Bun.sleep(10);
	let deleting = delay(storage.aiPlaceholders, "deleteHeldLaunch");
	let ending = credentials.endHeld(launched.launchToken, paired.id);
	await deleting.reached;
	held.release();
	let answer = await asking;
	expect(answer.status).toBe(401);
	expect(await answer.json()).toMatchObject({ error: { code: "launch-ended" } });
	expect(submitted).toEqual([]);
	deleting.release();
	expect(await ending).toBe(true);
});

test("a request waiting when its Planner session closes, or its launch is replaced, is never sent on the launch that ended", async () => {
	for (let how of ["closed", "replaced"] as const) {
		let { credentials, launch, proxy, submitted, storage, sessions } = await owned();
		let launched = await launch({ owner: "session:session-1" });
		sessions.add(launched.launchId);
		let held = heldBody();
		let asking = ask(proxy, launched, "openai", held.body);
		await Bun.sleep(10);
		let deleting = delay(storage.aiPlaceholders, "deleteLaunch");
		let next: AiLaunchGrants | undefined;
		if (how === "replaced") {
			deleting.restore();
			next = await launch({ owner: "session:session-1" });
			sessions.add(next.launchId);
			deleting = delay(storage.aiPlaceholders, "deleteLaunch");
		}
		// As a session does: it no longer holds the launch, and asks for its end.
		sessions.delete(launched.launchId);
		endLaunch(credentials, launched.launchId);
		await deleting.reached;
		held.release();
		expect((await asking).status, how).toBe(401);
		expect(submitted, how).toEqual([]);
		deleting.release();
		if (next) {
			deleting.restore();
			expect((await ask(proxy, next, "openai")).status, how).toBe(200);
			expect(submitted, how).toHaveLength(1);
		}
	}
});

test("a run that ended without its end reaching Chopin sends nothing more, and its launch is ended for it", async () => {
	let { credentials, launch, proxy, submitted, runs, storage } = await owned();
	let launched = await launch({ owner: "run:run-1" });
	let held = heldBody();
	let asking = ask(proxy, launched, "openai", held.body);
	await Bun.sleep(10);
	// The run ended in Chopin; the connector's end call never came.
	runs.delete("run:run-1");
	held.release();
	expect((await asking).status).toBe(401);
	expect(submitted).toEqual([]);
	expect(await credentials.retire()).toBe(0);
	// Moments later, once the launch is no longer one being taken up, the lease holder ends it.
	let later = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		lease: (await testLeaseOf(storage))!,
		key: new Uint8Array(32).fill(7),
		origin: ORIGIN,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		ownerLive: ({ owner }) => runs.has(owner!),
	});
	expect(await later.retire()).toBe(1);
	expect(await storage.aiPlaceholders.owned(new Date())).toEqual([]);
});

test("a run taken from its machine ends its launches there, and none it was given on another since", async () => {
	let { credentials, launch, proxy, storage, runs, runner } = await owned();
	runs.add("run:run-2");
	runs.add("run:run-3");
	// Another pool machine of hers, the runner of another of her documents.
	let other = await storage.channels.create({
		id: crypto.randomUUID(),
		repositoryId: "R_score",
		repositoryOwner: "octo-org",
		repositoryName: "score",
		title: "Notes",
		createdBy: "U_mona",
		now: new Date(),
	});
	let elsewhere = await runner(other.id);
	let old = await launch({ owner: "run:run-1" });
	// The same run's launch on that machine for its second attempt, as after it was retried.
	let retried = await launch({ owner: runOwner("run-1", 2) });
	let moved = await launch({ owner: "run:run-1", machineId: elsewhere.id, channelId: other.id });
	let second = await launch({ owner: "run:run-2" });
	let from = (await storage.aiPlaceholders.owned(new Date()))
		.find(value => value.launchId === old.launchId)!.machineId!;
	expect(await credentials.endOwnedBy("run:run-1", from)).toBe(2);
	expect((await ask(proxy, old, "openai")).status).toBe(401);
	expect((await ask(proxy, retried, "openai")).status).toBe(401);
	expect((await ask(proxy, moved, "openai")).status).toBe(200);
	expect((await ask(proxy, second, "openai")).status).toBe(200);
	// One storage refuses to end is refused to the caller, and admits nothing here meanwhile.
	let again = await launch({ owner: "run:run-3" });
	let store = storage.aiPlaceholders;
	store.deleteLaunch = async () => {
		throw new Error("connection reset");
	};
	await expect(credentials.endOwnedBy("run:run-3", from)).rejects.toThrow("connection reset");
	expect((await ask(proxy, again, "openai")).status).toBe(401);
});

test("an end storage refuses leaves the launch ended in this process, and is tried again", async () => {
	let { credentials, launch, proxy, submitted, storage } = await owned();
	let launched = await launch({ owner: "run:run-1" });
	let store = storage.aiPlaceholders;
	let deleteLaunch = store.deleteLaunch.bind(store);
	let refusals = 1;
	store.deleteLaunch = async (lease, launchId) => {
		if (refusals-- > 0) throw new Error("connection reset");
		return deleteLaunch(lease, launchId);
	};
	await expect(credentials.end(launched.launchId)).rejects.toThrow("connection reset");
	expect((await ask(proxy, launched, "openai")).status).toBe(401);
	expect(submitted).toEqual([]);
	expect(await store.owned(new Date())).toHaveLength(1);
	await credentials.retire();
	expect(await store.owned(new Date())).toEqual([]);
});

test("after a hand-over, the next process admits nothing for a run that ended or a session it does not hold, and ends their launches; a session it holds keeps working", async () => {
	let { launch, storage, runs } = await owned();
	let ran = await launch({ owner: "run:run-1" });
	let dropped = await launch({ owner: "session:session-1" });
	let kept = await launch({ owner: "session:session-2" });
	// The first process stopped with its ends unwritten: the run ended in Chopin, one session went.
	runs.delete("run:run-1");
	let next = new Set([kept.launchId]);
	let submitted: string[] = [];
	let credentials = new AiCredentials({
		storage,
		machineMay: storedMachineMay(storage.machines),
		lease: (await testLeaseOf(storage))!,
		key: new Uint8Array(32).fill(7),
		origin: ORIGIN,
		githubToken: async () => undefined,
		copilotToken: async () => undefined,
		ownerLive: ({ launchId, owner }) =>
			owner!.startsWith("run:") ? runs.has(owner!) : next.has(launchId),
	});
	let proxy = aiProxy({
		credentials,
		transport: (_target, init) => {
			submitted.push(String((init.headers as Headers).get("authorization")));
			return { sent: Promise.resolve(Response.json({ ok: true })), at: Date.now() };
		},
	});
	expect((await ask(proxy, ran, "openai")).status).toBe(401);
	expect((await ask(proxy, dropped, "openai")).status).toBe(401);
	expect(submitted).toEqual([]);
	expect((await ask(proxy, kept, "openai")).status).toBe(200);
	expect(submitted).toEqual([`Bearer ${OPENAI_KEY}`]);
	expect(await credentials.retire()).toBe(2);
	expect((await storage.aiPlaceholders.owned(new Date())).map(value => value.launchId)).toEqual([
		kept.launchId,
	]);
});

/** The writer lease the process that takes over holds: the same lease, for this one database. */
async function testLeaseOf(storage: MemoryStorage): Promise<() => Lease> {
	let lease = await testLease(storage);
	return () => lease;
}

test("a Planner session's live launch names its person and session, and no longer once it ended or was replaced; a run's or a link's names nobody", async () => {
	let { credentials, launch, sessions, machine, channel } = await owned();
	let held = await launch({ owner: "session:session-1" });
	sessions.add(held.launchId);
	expect(await credentials.sessionLaunch(held.launchToken)).toEqual({
		launchId: held.launchId,
		expiresAt: expect.any(Number),
		userId: "U_mona",
		sessionId: "session-1",
		machineId: machine.id,
		channelId: channel.id,
	});
	let run = await launch({ owner: "run:run-1" });
	expect(await credentials.sessionLaunch(run.launchToken)).toBeUndefined();
	let catalog = await launch({ owner: "link:link-1" });
	sessions.add(catalog.launchId);
	expect(await credentials.sessionLaunch(catalog.launchToken)).toBeUndefined();
	expect(await credentials.sessionLaunch("chopin_launch_unknown")).toBeUndefined();
	// Another person's turn begins: the session no longer holds it, and its end is asked. The end is
	// marked the moment it is asked, before storage has it, for a check made before a write.
	sessions.delete(held.launchId);
	let mark = credentials.endedLaunches.mark();
	endLaunch(credentials, held.launchId);
	expect(credentials.endedLaunches.endedSince(held.launchId, mark)).toBe(true);
	expect(credentials.endedLaunches.endedSince(run.launchId, mark)).toBe(false);
	expect(await credentials.sessionLaunch(held.launchToken)).toBeUndefined();
});

test("a launch asked for with a machine token replaced since is given nothing more, and its placeholders go", async () => {
	let { storage, credentials, launch, machine: paired } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let stolen = await launch({ machineTokenHash: paired.tokenHash });
	let served = (launched: AiLaunchGrants) =>
		credentials.forLaunch(launched.grants[0]!.placeholder, launched.launchToken, () => "served");
	expect(await served(stolen)).toBe("served");
	let replacement = new Uint8Array(32).fill(9);
	await storage.machines.issueToken(paired.id, { tokenHash: paired.tokenHash }, {
		hash: replacement,
		issuedAt: new Date(),
	});
	await storage.machines.replaceToken(paired.id, {
		tokenHash: paired.tokenHash,
		pendingHash: replacement,
		issuedAfter: new Date(0),
	});
	expect(await served(stolen)).toEqual({ refused: "launch-ended" });
	// One asked for with the replaced token before it was replaced, and stored after, gets nothing.
	let late = await launch({ machineTokenHash: paired.tokenHash });
	expect(late.grants).toEqual([]);
	expect(late.ended).toBe(true);
	let renewed = await launch({ machineTokenHash: replacement });
	expect(await served(renewed)).toBe("served");
	await credentials.machineTokenReplaced(paired.id, replacement);
	expect(await storage.aiPlaceholders.find(digest(stolen.grants[0]!.placeholder), new Date()))
		.toBeUndefined();
	expect(await storage.aiPlaceholders.find(digest(renewed.grants[0]!.placeholder), new Date()))
		.toBeDefined();
});

function digest(placeholder: string) {
	return new Uint8Array(new Bun.CryptoHasher("sha256").update(placeholder).digest());
}

test("a model relay token minted for a launch stands in for its credential on its machine, and nowhere else", async () => {
	let { storage, credentials, launch, machine: paired } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash, owner: "run:run-1" });
	let placeholder = launched.grants[0]!.placeholder;
	let held = (await credentials.heldLaunch(launched.launchToken, paired))!;
	expect(held).toMatchObject({ machineId: paired.id, userId: "U_mona" });
	let tokens = new McpTokens(new Uint8Array(32).fill(7), ORIGIN);
	let bound = Buffer.from(paired.tokenHash).toString("base64url");
	let token = tokens.mintAiLaunch({ ...held, machineToken: bound });
	expect(await credentials.launchStatus(token)).toBe("live");
	expect(await credentials.forLaunch(placeholder, token, () => "served")).toBe("served");
	expect(await credentials.authorize(placeholder, "openai", token)).not.toHaveProperty("refused");
	// It reaches the model relay alone: a Planner's /mcp calls take only the credential itself.
	expect(await credentials.sessionLaunch(token)).toBeUndefined();
	// One naming another machine, machine token, document or person, or another launch, proves
	// nothing, though everything else it names is the launch's.
	for (
		let other of [
			{ ...held, machineId: "another-machine" },
			{ ...held, machineToken: Buffer.alloc(32, 9).toString("base64url") },
			{ ...held, documentId: "another-document" },
			{ ...held, userId: "U_other" },
			{ ...held, launch: Buffer.alloc(32, 1).toString("base64url") },
			// A launch digest of another length, which no comparison of the two may meet.
			{ ...held, launch: Buffer.alloc(16, 1).toString("base64url") },
		]
	) {
		let forged = tokens.mintAiLaunch({ machineToken: bound, ...other });
		expect(await credentials.launchStatus(forged)).toBe("ended");
		expect(await credentials.forLaunch(placeholder, forged, () => "served"))
			.toEqual({ refused: "other-launch" });
		expect(await credentials.authorize(placeholder, "openai", forged))
			.toEqual({ refused: "other-launch" });
	}
	// What is neither a launch's credential nor a relay token names no launch.
	expect(await credentials.launchStatus("not-a-launch-token")).toBe("ended");
	// Another deployment's, or another origin's, is no token at all.
	let elsewhere = new McpTokens(new Uint8Array(32).fill(8), ORIGIN)
		.mintAiLaunch({ ...held, machineToken: bound });
	expect(await credentials.forLaunch(placeholder, elsewhere, () => "served"))
		.toEqual({ refused: "other-launch" });
	// The launch's own machine alone, and only under the token it holds now, is handed one.
	let other = { ...paired, id: "another-machine" };
	expect(await credentials.heldLaunch(launched.launchToken, other)).toBeUndefined();
	expect(await credentials.heldLaunch(token, paired)).toBeUndefined();
	let replacement = new Uint8Array(32).fill(9);
	await storage.machines.issueToken(paired.id, { tokenHash: paired.tokenHash }, {
		hash: replacement,
		issuedAt: new Date(),
	});
	await storage.machines.replaceToken(paired.id, {
		tokenHash: paired.tokenHash,
		pendingHash: replacement,
		issuedAfter: new Date(0),
	});
	let replaced = { ...paired, tokenHash: replacement };
	expect(await credentials.heldLaunch(launched.launchToken, replaced)).toBeUndefined();
	// And what it was handed stops with the launch's credential.
	expect(await credentials.launchStatus(token)).toBe("ended");
});

test("a launch is held for its machine on no process without the writer lease, and not once its end starts while it is read", async () => {
	let writing = true;
	let during: (() => void) | undefined;
	let { credentials, launch, machine: paired, storage } = await world({
		writer: () => writing,
		ownerLive: () => {
			during?.();
			return true;
		},
	});
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash, owner: "run:run-1" });
	expect(await credentials.heldLaunch(launched.launchToken, paired)).toMatchObject({
		machineId: paired.id,
	});
	// A process whose writer lease went can't tell whether the launch ended, so it holds nothing.
	writing = false;
	expect(await credentials.heldLaunch(launched.launchToken, paired)).toBeUndefined();
	writing = true;
	// The launch's end is asked while its run is read, and storage hasn't the end yet.
	let stored = Promise.withResolvers<void>();
	let deleteLaunch = storage.aiPlaceholders.deleteLaunch.bind(storage.aiPlaceholders);
	storage.aiPlaceholders.deleteLaunch = async (lease, launchId) => {
		await stored.promise;
		return deleteLaunch(lease, launchId);
	};
	let ending: Promise<void> | undefined;
	during = () => {
		during = undefined;
		ending = credentials.end(launched.launchId);
	};
	expect(await credentials.heldLaunch(launched.launchToken, paired)).toBeUndefined();
	stored.resolve();
	await ending;
});

test("a model relay token proves nothing for a launch kept without the machine token it was asked with, however well its claims match", async () => {
	let { credentials, launch, machine: paired, channel } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	// A launch kept from before launches recorded the machine token they were asked with.
	let launched = await launch();
	let placeholder = launched.grants[0]!.placeholder;
	expect(await credentials.heldLaunch(launched.launchToken, paired)).toBeUndefined();
	let token = new McpTokens(new Uint8Array(32).fill(7), ORIGIN).mintAiLaunch({
		machineId: paired.id,
		documentId: channel.id,
		launch: Buffer.from(digest(launched.launchToken)).toString("base64url"),
		userId: "U_mona",
		expiresAt: Date.now() + 60_000,
		machineToken: Buffer.from(paired.tokenHash).toString("base64url"),
	});
	expect(await credentials.launchStatus(token)).toBe("ended");
	expect(await credentials.forLaunch(placeholder, token, () => "served"))
		.toEqual({ refused: "other-launch" });
	expect(await credentials.authorize(placeholder, "openai", token))
		.toEqual({ refused: "other-launch" });
	// Its own credential still serves it.
	expect(await credentials.forLaunch(placeholder, launched.launchToken, () => "served"))
		.toBe("served");
});

test("a model relay token of a launch handed out before its person was signed out everywhere is refused, and none is handed out for it again", async () => {
	let { credentials, launch, machine: paired, storage, lease } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash });
	let placeholder = launched.grants[0]!.placeholder;
	let held = (await credentials.heldLaunch(launched.launchToken, paired))!;
	let token = new McpTokens(new Uint8Array(32).fill(7), ORIGIN).mintAiLaunch({
		...held,
		machineToken: Buffer.from(paired.tokenHash).toString("base64url"),
	});
	expect(await credentials.authorize(placeholder, "openai", token)).not.toHaveProperty("refused");
	await storage.sessions.deleteForUser("U_mona", new Date(), lease);
	expect(await credentials.authorize(placeholder, "openai", token))
		.toEqual({ refused: "launch-ended" });
	expect(await credentials.heldLaunch(launched.launchToken, paired)).toBeUndefined();
});

test("a request authenticated with a model relay token is sent no later than that token expires, though its launch goes on", async () => {
	let now = Date.now();
	let { credentials, launch, machine: paired } = await world({ clock: () => new Date(now) });
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash });
	let placeholder = launched.grants[0]!.placeholder;
	let held = (await credentials.heldLaunch(launched.launchToken, paired))!;
	let tokens = new McpTokens(new Uint8Array(32).fill(7), ORIGIN);
	let token = tokens.mintAiLaunch({
		...held,
		expiresAt: now + 1_000,
		machineToken: Buffer.from(paired.tokenHash).toString("base64url"),
	});
	let authorized = await credentials.authorize(placeholder, "openai", token);
	if ("refused" in authorized) throw new Error(authorized.refused);
	let deadlines: AiDeadlines[] = [];
	let send = () =>
		credentials.handoff(authorized, () => given => {
			deadlines.push(given);
			return { sent: "sent", at: now };
		});
	// Sent before the token expires, the transport is told the token's deadline, not the launch's.
	expect(await send()).toBe("sent");
	expect(deadlines).toEqual([{ launch: now + 1_000 }]);
	// Its body took long enough to arrive that the token expired meanwhile: nothing goes out.
	now += 1_000;
	expect(await send()).toEqual({ refused: "launch-ended" });
	// The launch's own credential still sends, for the launch goes on.
	let own = await credentials.authorize(placeholder, "openai", launched.launchToken);
	if ("refused" in own) throw new Error(own.refused);
	expect(await credentials.handoff(own, () => () => ({ sent: "sent", at: now }))).toBe("sent");
});

test("a model relay token serves until the millisecond before its deadline, and an authorization says that deadline only when it comes before the launch's own", async () => {
	let now = Date.now();
	let during: (() => void) | undefined;
	let { credentials, launch, machine: paired } = await world({
		clock: () => new Date(now),
		ownerLive: () => {
			during?.();
			return true;
		},
	});
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash, owner: "run:run-1" });
	let placeholder = launched.grants[0]!.placeholder;
	let held = (await credentials.heldLaunch(launched.launchToken, paired))!;
	let token = new McpTokens(new Uint8Array(32).fill(7), ORIGIN).mintAiLaunch({
		...held,
		expiresAt: now + 1_000,
		machineToken: Buffer.from(paired.tokenHash).toString("base64url"),
	});
	// Authorized by the relay token, the request carries the token's deadline; by the launch's own
	// credential, none beside the launch's.
	expect(await credentials.authorize(placeholder, "openai", token)).toMatchObject({
		proofExpiresAt: now + 1_000,
	});
	expect(await credentials.authorize(placeholder, "openai", launched.launchToken)).not
		.toHaveProperty("proofExpiresAt");
	now += 999;
	expect(await credentials.forLaunch(placeholder, token, () => "served")).toBe("served");
	// The token is read a millisecond before its deadline, and the deadline comes as the launch's
	// run is read: nothing is served.
	during = () => {
		during = undefined;
		now += 1;
	};
	expect(await credentials.forLaunch(placeholder, token, () => "served"))
		.toEqual({ refused: "launch-ended" });
	expect(await credentials.forLaunch(placeholder, launched.launchToken, () => "served"))
		.toBe("served");
	// A refusal is the refusal alone, whatever the proof's deadline.
	now -= 500;
	expect(await credentials.disconnect("U_mona", "openai")).toBe(true);
	expect(await credentials.authorize(placeholder, "openai", token))
		.toEqual({ refused: "not-connected" });
});

test("a catalog read authenticated with a model relay token is served only while that token lasts", async () => {
	let start = Date.now();
	let now = start;
	let { credentials, launch, machine: paired } = await world({ clock: () => new Date(now) });
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let launched = await launch({ machineTokenHash: paired.tokenHash });
	let placeholder = launched.grants[0]!.placeholder;
	let held = (await credentials.heldLaunch(launched.launchToken, paired))!;
	let token = new McpTokens(new Uint8Array(32).fill(7), ORIGIN).mintAiLaunch({
		...held,
		expiresAt: start + 1_000,
		machineToken: Buffer.from(paired.tokenHash).toString("base64url"),
	});
	expect(await credentials.forLaunch(placeholder, token, () => "served")).toBe("served");
	// The token expires while the launch's checks are read: what it vouched for goes no further.
	let reads = 0;
	let stepping = await world({
		clock: () => new Date(start + 600 * reads++),
	});
	await stepping.credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let other = await stepping.launch({ machineTokenHash: stepping.machine.tokenHash });
	let otherHeld = (await stepping.credentials.heldLaunch(other.launchToken, stepping.machine))!;
	reads = 0;
	let brief = new McpTokens(new Uint8Array(32).fill(7), ORIGIN).mintAiLaunch({
		...otherHeld,
		expiresAt: start + 1_000,
		machineToken: Buffer.from(stepping.machine.tokenHash).toString("base64url"),
	});
	expect(await stepping.credentials.forLaunch(other.grants[0]!.placeholder, brief, () => "served"))
		.toEqual({ refused: "launch-ended" });
});

test("no launch is made on the word of a person whose GitHub refusal is pending or recorded, and one is again once it ends", async () => {
	let { storage, credentials, launch } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let stored = 0;
	let put = storage.aiPlaceholders.put.bind(storage.aiPlaceholders);
	storage.aiPlaceholders.put = async (...args) => {
		stored++;
		return put(...args);
	};
	let at = new Date();
	await storage.githubRefusals.pend("U_mona", at, "check-failed");
	await expect(launch()).rejects.toMatchObject({
		name: "AiCredentialError",
		status: 503,
		message: expect.stringContaining("GitHub hasn't confirmed this person's sign-in yet"),
	});
	expect(stored).toBe(0);
	await storage.githubRefusals.settle("U_mona", new Date(at.getTime() + 1));
	expect((await launch()).grants.map(grant => grant.provider)).toEqual(["openai"]);

	expect(await storage.githubRefusals.refuse("U_mona", new Date(), new Date())).toBe(true);
	stored = 0;
	await expect(launch()).rejects.toMatchObject({ status: 403 });
	expect(stored).toBe(0);
});

test("a refusal recorded while a launch is prepared stops it before it is handed out, and an earlier launch goes on", async () => {
	let { storage, credentials, launch, upstream } = await world();
	await credentials.connect("U_mona", "openai", { kind: "api-key", secret: OPENAI_KEY });
	let proxy = aiProxy({ credentials, upstreams: { openai: upstream.url } });
	let first = await launch();
	let put = storage.aiPlaceholders.put.bind(storage.aiPlaceholders);
	let stored: Uint8Array[] = [];
	storage.aiPlaceholders.put = async rows => {
		stored.push(...rows.map(row => row.launchDigest));
		return put(rows);
	};
	// The next launch is paused once its placeholders are being stored, before its last reads.
	let held = pause(storage.aiPlaceholders, "put");
	let second = launch();
	await held.reached;
	await storage.githubRefusals.pend("U_mona", new Date(), "check-failed");
	held.release();
	await expect(second).rejects.toMatchObject({ name: "AiCredentialError", status: 503 });
	expect(stored.length).toBeGreaterThan(0);
	for (let digest of stored) {
		expect(await storage.aiPlaceholders.findLaunch(digest, new Date())).toBeUndefined();
	}
	expect((await ask(proxy, first, "openai")).status).toBe(200);
});
