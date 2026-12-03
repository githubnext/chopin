/**
 * A build's or investigation's agent on Chopin's AI accounts waits out a model provider's rate limit
 * that a Planner turn, held to Atomic's own 60 seconds, would fail on at once: Atomic, started in RPC
 * mode as atomic-acp starts it, with the agent state `agentAiEnvironment` writes for an unattended run,
 * against a local provider that answers 429 with `Retry-After: 70`. With `CHOPIN_TEST_SLOW=1` the run
 * waits the 70 seconds out and its reply arrives.
 */
import { afterAll, afterEach, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

import { agentAiEnvironment } from "../apps/connector/src/ai-agent";

const ATOMIC = fileURLToPath(
	new URL("../apps/server/node_modules/@bastani/atomic/dist/cli.js", import.meta.url),
);

/** A provider whose first answer is a rate limit of 70 seconds, and every later one a reply. */
let requests = 0;
let provider = Bun.serve({
	port: 0,
	hostname: "127.0.0.1",
	async fetch(request) {
		await request.text();
		if (requests++ === 0) {
			return Response.json(
				{ error: { message: "Rate limit reached", type: "requests", code: "rate_limit_exceeded" } },
				{ status: 429, headers: { "retry-after": "70" } },
			);
		}
		let chunk = (delta: object, finish: string | null) =>
			`data: ${
				JSON.stringify({
					id: "c",
					object: "chat.completion.chunk",
					created: 0,
					model: "m",
					choices: [{ index: 0, delta, finish_reason: finish }],
				})
			}\n\n`;
		return new Response(
			chunk({ role: "assistant", content: "Recovered." }, null) + chunk({}, "stop")
				+ "data: [DONE]\n\n",
			{ headers: { "content-type": "text/event-stream" } },
		);
	},
});
afterAll(() => provider.stop(true));

let cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
	for (let cleanup of cleanups.splice(0)) await cleanup();
});

/**
 * Atomic as a run's agent starts, `unattended` or not, given one prompt: its events until the first
 * of type `until`, which is given apart, as others may come with it or right after. Fails if none
 * comes within `withinMs`, naming the events that came.
 */
async function atomicTurn(unattended: boolean, until: string, withinMs = 25_000) {
	requests = 0;
	let home = await mkdtemp(join(tmpdir(), "chopin-rate-limit-wait-"));
	cleanups.push(() => rm(home, { recursive: true, force: true }));
	let env = agentAiEnvironment({
		command: ["atomic-acp"],
		home,
		providers: [],
		relayed: { baseUrls: {}, catalogUrl: "http://127.0.0.1:9/models.dev" },
		unattended,
	});
	let atomic = env.ATOMIC_CODING_AGENT_DIR!;
	// The provider the run's relay stands for, in place of a grant's.
	await writeFile(
		join(atomic, "models.json"),
		JSON.stringify({
			providers: {
				limited: {
					baseUrl: `http://127.0.0.1:${provider.port}/v1`,
					api: "openai-completions",
					apiKey: "limited",
					models: [{
						id: "m",
						name: "m",
						reasoning: false,
						input: ["text"],
						contextWindow: 128_000,
						maxTokens: 4096,
					}],
				},
			},
		}),
	);
	let settings = JSON.parse(await Bun.file(join(atomic, "settings.json")).text().catch(() => "{}"));
	await writeFile(
		join(atomic, "settings.json"),
		JSON.stringify({ ...settings, defaultProvider: "limited", defaultModel: "m" }),
	);
	let cwd = join(home, "work");
	await Bun.write(join(cwd, ".keep"), "");
	let child = spawn(process.execPath, [ATOMIC, "--mode", "rpc"], {
		cwd,
		env: { ...process.env, ...env, HOME: home },
		stdio: ["pipe", "pipe", "pipe"],
	});
	cleanups.push(async () => void child.kill("SIGKILL"));
	let events: Array<Record<string, unknown>> = [];
	let sent = () => events.map(event => event.type).join(", ") || "nothing";
	let picked = new Promise<Record<string, unknown>>((resolve, reject) => {
		let timer = setTimeout(
			() =>
				reject(new Error(`Atomic sent no ${until} within ${withinMs / 1000} s; it sent ${sent()}`)),
			withinMs,
		);
		cleanups.push(async () => clearTimeout(timer));
		child.once(
			"exit",
			code => reject(new Error(`Atomic exited (${code}) before ${until}; it sent ${sent()}`)),
		);
		createInterface({ input: child.stdout! }).on("line", line => {
			if (!line.trim()) return;
			let event = JSON.parse(line) as Record<string, unknown>;
			events.push(event);
			if (event.type === until) resolve(event);
		});
	});
	child.stdin!.write(
		`${JSON.stringify({ id: "1", type: "prompt", message: "Build the plan." })}\n`,
	);
	let event = await picked;
	return { events, event };
}

/** The assistant replies Atomic ended, with how each ended. */
function replies(events: Array<Record<string, unknown>>) {
	return events.flatMap(event => {
		let message = event.message as { role?: string; stopReason?: string } | undefined;
		return event.type === "message_end" && message?.role === "assistant" ? [message] : [];
	});
}

test(
	"an unattended run's agent waits out a 70-second rate limit that an attended one fails on at once",
	async () => {
		let attended = await atomicTurn(false, "agent_settled");
		expect(replies(attended.events).map(reply => reply.stopReason)).toEqual(["error"]);
		expect(requests).toBe(1);
		// The run's own settings let Atomic wait the provider's 70 seconds instead.
		let unattended = await atomicTurn(true, "auto_retry_start");
		expect(unattended.event).toMatchObject({ delayMs: 70_000 });
	},
	60_000,
);

test.skipIf(process.env.CHOPIN_TEST_SLOW !== "1")(
	"an unattended run's agent replies once the provider's 70 seconds have passed",
	async () => {
		let { events } = await atomicTurn(true, "agent_settled", 150_000);
		expect(replies(events).map(reply => reply.stopReason)).toEqual(["error", "stop"]);
		expect(requests).toBe(2);
	},
	180_000,
);
