import { AgentApp, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import { access, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { performance } from "@chopin/experiment/fixtures";
import type { McpServer } from "@agentclientprotocol/sdk";

let servers: McpServer[] = [];
let cwd = "";
let cancelled = false;
let release: (() => void) | undefined;

/**
 * With `--models`, the models it offers as Atomic's ACP agent does, as session configuration: each
 * with its thinking levels, the first its default, each at `medium` until a level is chosen. A
 * switch is refused with `--refuse-models` (a thrown error, as an agent whose model went away
 * meanwhile), `--refuse-models=words` (atomic-acp's `invalidParams`, its words its data) or
 * `--refuse-models=bare` (no data); with `--crash-models` the agent exits instead of answering, and
 * with `--slow-models` it answers half a second after writing CHOPIN_TEST_SWITCHING.
 */
let models: Record<string, string[]> = {
	"github-copilot/gpt-6.1-sol": ["low", "medium", "high"],
	"github-copilot/claude-opus-5.5": ["low", "medium", "high", "xhigh"],
};
let running = { model: Object.keys(models)[0]!, level: "medium" };
let configOptions = () => [
	{
		type: "select" as const,
		id: "model",
		category: "model",
		name: "Model",
		currentValue: running.model,
		options: Object.keys(models).map(value => ({ value, name: value })),
	},
	{
		type: "select" as const,
		id: "thought_level",
		category: "thought_level",
		name: "Thinking",
		currentValue: running.level,
		options: models[running.model]!.map(value => ({ value, name: `Thinking: ${value}` })),
	},
];

let app = new AgentApp()
	.onRequest(
		"initialize",
		() => ({
			protocolVersion: PROTOCOL_VERSION,
			agentInfo: { name: "fake-agent", title: "Fake Agent", version: "1.2.3" },
			agentCapabilities: process.argv.includes("--http") ? { mcpCapabilities: { http: true } } : {},
		}),
	)
	.onRequest("session/new", ({ params: input }) => {
		servers = input.mcpServers;
		cwd = input.cwd;
		if (!input.cwd.startsWith("/")) throw new Error("Expected absolute cwd");
		return {
			sessionId: "test-session",
			...(process.argv.includes("--models") ? { configOptions: configOptions() } : {}),
		};
	})
	.onRequest("session/set_config_option", async ({ params: input }) => {
		let value = String(input.value);
		if (process.argv.includes("--crash-models")) process.exit(3);
		if (process.argv.includes("--refuse-models")) throw new Error("That model isn't available.");
		if (process.argv.includes("--refuse-models=words")) {
			throw RequestError.invalidParams(`Unknown modelId: ${value}`);
		}
		if (process.argv.includes("--refuse-models=bare")) throw new RequestError(-32603, "Busy.");
		if (process.argv.includes("--slow-models")) {
			await writeFile(process.env.CHOPIN_TEST_SWITCHING!, "");
			await new Promise(resolve => setTimeout(resolve, 500));
		}
		if (input.configId === "model" && models[value]) {
			running = {
				model: value,
				level: models[value].includes(running.level) ? running.level : "medium",
			};
		} else if (input.configId === "thought_level" && models[running.model]!.includes(value)) {
			running = { ...running, level: value };
		} else throw new Error(`Unknown ${input.configId}: ${value}`);
		return { configOptions: configOptions() };
	})
	.onRequest("session/prompt", async ({ params: input, client }) => {
		// What its turn runs on, for a test to read.
		if (process.env.CHOPIN_TEST_RAN) {
			await writeFile(process.env.CHOPIN_TEST_RAN, JSON.stringify(running));
		}
		// A turn its model's provider rate-limited, failed as atomic-acp fails one, with error data
		// naming a provider and model as only an agent could: credentials in them.
		if (process.argv.includes("--rate-limited")) {
			throw new RequestError(-32603, "Provider rate limit reached (HTTP 429).", {
				retryAfterMs: 1_200_000,
				status: 429,
				provider: "https://alice:agentPass999@proxy.internal/v1",
				model: "agent-named-model-secret",
			});
		}
		let stopped = new Promise<void>(resolve => {
			release = resolve;
		});
		await client.notify("session/update", {
			sessionId: input.sessionId,
			update: {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Inspecting the checkout" },
			},
		});
		if (process.argv.includes("--hold")) {
			if (!cancelled) await stopped;
			return { stopReason: "cancelled" as const };
		}
		if (process.argv.includes("--no-result")) {
			await client.notify("session/update", {
				sessionId: input.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: "The Chopin MCP tools are unavailable in this session." },
				},
			});
			return { stopReason: "end_turn" as const };
		}
		let config = servers.find(server => server.name === "chopin-investigation");
		let connectBridge = async (client: Client) => {
			if (!config) throw new Error("Expected Chopin's bridge");
			await client.connect(
				"command" in config
					? new StdioClientTransport({
						command: config.command,
						args: config.args,
						env: Object.fromEntries(config.env.map(item => [item.name, item.value])),
					})
					: "url" in config
					? new StreamableHTTPClientTransport(new URL(config.url), {
						requestInit: {
							headers: Object.fromEntries(config.headers.map(item => [item.name, item.value])),
						},
					})
					: (() => {
						throw new Error("Expected a command or HTTP bridge");
					})(),
			);
		};
		if (process.argv.includes("--images")) {
			let png = Buffer.from("89504e470d0a1a0a", "hex");
			await writeFile(join(cwd, "shot.png"), png);
			await writeFile(join(cwd, "..", "outside.png"), png);
			let bridge = new Client({ name: "fake-investigator", version: "1" });
			await connectBridge(bridge);
			try {
				let shot = await bridge.callTool({
					name: "upload_image_file",
					arguments: { path: "shot.png" },
				});
				if (shot.isError) throw new Error(JSON.stringify(shot.content));
				let escape = await bridge.callTool({
					name: "upload_image_file",
					arguments: { path: "../outside.png" },
				});
				if (!escape.isError) throw new Error("Uploaded a file outside the repository");
				await bridge.callTool({
					name: "submit_investigation_result",
					arguments: { result: performance },
				});
			} finally {
				await bridge.close();
			}
			return { stopReason: "end_turn" as const };
		}
		if (config && ("command" in config || "url" in config)) {
			let bridge = new Client({ name: "fake-investigator", version: "1" });
			await connectBridge(bridge);
			try {
				let request = await bridge.callTool({ name: "read_investigation", arguments: {} });
				if (request.isError) throw new Error("Could not read investigation");
				if (process.env.CHOPIN_TEST_PAUSED && process.env.CHOPIN_TEST_RESUME) {
					await writeFile(process.env.CHOPIN_TEST_PAUSED, "");
					while (
						!cancelled && !await access(process.env.CHOPIN_TEST_RESUME).then(
							() => true,
							() => false,
						)
					) await new Promise(resolve => setTimeout(resolve, 50));
					if (cancelled) return { stopReason: "cancelled" as const };
				}
				if (process.argv.includes("--stdio-images")) {
					await writeFile(join(cwd, "shot.png"), Buffer.from("89504e470d0a1a0a", "hex"));
					let uploaded = await bridge.callTool({
						name: "upload_image_file",
						arguments: { path: "shot.png" },
					});
					if (uploaded.isError) throw new Error("Screenshot upload failed");
				}
				let result = await bridge.callTool({
					name: "submit_investigation_result",
					arguments: { result: performance },
				});
				if (result.isError) throw new Error("Result submission failed");
			} finally {
				await bridge.close();
			}
		}
		return { stopReason: "end_turn" as const };
	})
	.onNotification("session/cancel", () => {
		cancelled = true;
		release?.();
	});
app.connect(
	ndJsonStream(
		Writable.toWeb(process.stdout),
		Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
	),
);
