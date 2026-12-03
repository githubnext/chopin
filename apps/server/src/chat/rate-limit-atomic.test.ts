/**
 * A full Atomic Planner whose model's provider answers 429 with a Retry-After longer than a turn
 * waits (Atomic's 60 seconds): the turn fails at once, never waiting on the provider, says why in
 * Chopin's words with the status and the Planner's own model, and says when the wait ends, before
 * which its Retry is refused. One whose provider refuses its key in words that echo credentials
 * says so without any of them. Runs the real Atomic adapter against a local provider.
 */
import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ActiveOwnerBindings } from "../agent/active-owner";
import { decideReplying } from "../conversation-plan/decisions.test-fixtures";
import { createPlannerAgent } from "../harness/agents";
import { createAtomicAdapter } from "../harness/atomic/adapter";
import { openPlannerSession } from "../harness/session";
import * as Plan from "../plan/service";
import { linkAuth } from "../testing/agent-link";
import { JOB } from "./job.test-fixtures";
import { configured } from "../testing/config";
import { PROVIDER_SECRETS, providerWordsWithSecrets } from "./provider-secrets.test-fixtures";
import { retryTarget } from "./retry";
import * as Chat from "./service";
import * as Threads from "./threads";

import type { Server } from "bun";
import type { HostedAuth } from "../auth/routes";
import type { Socket, SocketData } from "../wire";

/** Every request the provider was sent, and its answer: 429 with a wait of 70 seconds. */
let requests = 0;
let provider = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		await request.text();
		requests++;
		return Response.json(
			{
				error: {
					message: "Rate limit reached for requests",
					type: "requests",
					code: "rate_limit_exceeded",
				},
			},
			{ status: 429, headers: { "retry-after": "70" } },
		);
	},
});

/**
 * Another provider, which refuses its key in words that echo credentials. Atomic holds back any
 * request to the first while its wait lasts, so this one has its own address.
 */
let refusing = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		await request.text();
		return Response.json(
			{ error: { message: providerWordsWithSecrets().all, type: "invalid_request_error" } },
			{ status: 401 },
		);
	},
});

/** A model Atomic is given for a provider at `port`. */
function providerAt(port: number) {
	return {
		baseUrl: `http://127.0.0.1:${port}/v1`,
		apiKey: "limited",
		api: "openai-completions" as const,
		models: [{
			id: "model",
			name: "Model",
			reasoning: false,
			input: ["text" as const],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 4096,
		}],
	};
}

let root = "";
let previous: Record<string, string | undefined> = {};
beforeAll(async () => {
	root = await mkdtemp(join(tmpdir(), "chopin-rate-limit-"));
	for (
		let [name, value] of [
			["ATOMIC_CODING_AGENT_DIR", join(root, "agent")],
			["XDG_STATE_HOME", join(root, "state")],
		] as const
	) {
		previous[name] = process.env[name];
		process.env[name] = value;
	}
});
afterAll(async () => {
	await provider.stop(true);
	await refusing.stop(true);
	for (let [name, value] of Object.entries(previous)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	await rm(root, { recursive: true, force: true });
});

let cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0).toReversed()) await cleanup();
});

async function until(check: () => boolean, ms = 15_000) {
	for (let deadline = Date.now() + ms; Date.now() < deadline && !check(); await Bun.sleep(5));
	expect(check()).toBe(true);
}

/** A document's Chat served as `main.ts` serves it under `HARNESS=atomic`, on `model`. */
async function atomicRoom(model = "limited/model") {
	let { auth, storage, channel, logins } = await linkAuth();
	let lease = (await storage.leases.acquire("writer", "test", 60_000))!;
	let published: string[] = [];
	let server = {
		publish(_topic: string, message: string) {
			published.push(message);
		},
	} as unknown as Server<SocketData>;
	let plan = await Plan.open(channel.id, {
		storage,
		lease: () => lease,
		fatal: error => {
			throw error;
		},
	}, server);
	let owners = new ActiveOwnerBindings(auth as unknown as HostedAuth);
	let adapter = createAtomicAdapter({
		auth: "ai-gateway",
		model,
		providers: { limited: providerAt(provider.port!), refusing: providerAt(refusing.port!) },
	});
	let agent = createPlannerAgent(adapter);
	let context = Threads.bindTopLevel({
		decide: decideReplying({ input: { type: "noul", noul: 0 } }),
		chat: plan.chat,
		plan,
		room: channel.id,
		server,
		auth: auth as unknown as HostedAuth,
		repository: { id: "R_score", owner: "octo-org", name: "score", defaultBranch: "main" },
		config: configured({ HARNESS: "atomic", MODEL: model, BACKGROUND_JOBS: "off" }),
		claimantSessionId: logins.get("member"),
		activeOwner: () => owners.resolve(channel.id),
		persist: () => Plan.persist(plan),
		steers: () => true,
		openPlannerSession: (binding, options) =>
			openPlannerSession(binding, options, {
				githubTools: async () => ({ ok: true, value: {} }),
				createSandbox: async () =>
					({
						defaultWorkingDirectory: root,
						run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
						destroy: async () => {},
					}) as never,
				registerCredential: () => () => {},
				agent,
			}),
	});
	cleanups.push(async () => {
		owners.revokeAll();
		await Chat.close(plan.chat);
		await Plan.close(plan);
		await adapter.shutdown();
	});
	let ws = {
		data: { handle: "member", principalId: "U_member", sessionId: logins.get("member") },
		send() {},
	} as unknown as Socket;
	let send = (text: string) =>
		Chat.send(context, ws, {
			kind: "chat:send",
			rid: crypto.randomUUID(),
			requestId: crypto.randomUUID(),
			to: "planner",
			text,
			ts: 0,
		} as never);
	return { plan, send, published, context, member: logins.get("member") };
}

test(
	"a Planner turn whose provider asks for a longer wait than a turn makes fails at once, saying why and when it can run again",
	async () => {
		let room = await atomicRoom();
		let sent = Date.now();
		await room.send("@chopin hello");
		await until(() =>
			!room.plan.chat.busy && room.plan.chat.entries.some(entry => entry.turnFailure)
		);
		let failed = Date.now();
		// It never waited on the provider: one request, answered at once.
		expect(failed - sent).toBeLessThan(15_000);
		expect(requests).toBe(1);
		let notice = room.plan.chat.entries.find(entry => entry.turnFailure)!;
		let failure = notice.turnFailure!;
		expect(failure).toMatchObject({
			kind: "error",
			detail: "The AI provider's rate limit was reached (HTTP 429, limited/model).",
		});
		expect(notice.text).toBe(failure.detail!);
		expect(failure.retryAt).toBeGreaterThanOrEqual(sent + 70_000);
		expect(failure.retryAt).toBeLessThanOrEqual(failed + 70_000);
		// Its Retry is refused until the wait ends, and runs the same message again after. The
		// message is marked as one to the Planner, as a client sending it with `@chopin` marks it.
		let entries = room.plan.chat.entries.map(entry =>
			entry.id === failure.request ? { ...entry, to: "planner" as const } : entry
		);
		expect(retryTarget(entries, failure.request!, "member", failure.retryAt! - 1)).toEqual({
			refusal: "the AI provider asked to wait, and the time it gave hasn't come yet",
		});
		expect(retryTarget(entries, failure.request!, "member", failure.retryAt!)).toMatchObject({
			request: { id: failure.request },
			failure,
		});
	},
	30_000,
);

test(
	"a Planner turn whose provider refuses its key in words that echo credentials says so in Chopin's words, with none of them",
	async () => {
		let room = await atomicRoom("refusing/model");
		await room.send("@chopin hello");
		await until(() =>
			!room.plan.chat.busy && room.plan.chat.entries.some(entry => entry.turnFailure)
		);
		let notice = room.plan.chat.entries.find(entry => entry.turnFailure)!;
		expect(notice.turnFailure).toMatchObject({
			kind: "error",
			detail: "The AI provider refused the sign-in or key it was given (HTTP 401, refusing/model).",
		});
		expect(notice.turnFailure).not.toHaveProperty("retryAt");
		expect(notice.text).toBe(notice.turnFailure!.detail!);
		let told = JSON.stringify(room.plan.chat.entries) + room.published.join("\n");
		for (let secret of PROVIDER_SECRETS) expect(told).not.toContain(secret);
		// A background job on the same Planner is told the same, and so is the room.
		let job = await Chat.job(room.context, JOB, "Refine the decision.", room.member);
		expect<unknown>(job).toEqual({
			status: "failed",
			reason: "The AI provider refused the sign-in or key it was given (HTTP 401, refusing/model).",
		});
		let jobTold = JSON.stringify(job) + room.published.join("\n");
		for (let secret of PROVIDER_SECRETS) expect(jobTold).not.toContain(secret);
	},
	30_000,
);
