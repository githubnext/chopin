import { AgentApp, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { Readable, Writable } from "node:stream";

/**
 * An ACP agent that works for a long time as a build's agent does, using every credential its run
 * holds over and over: each round it asks git for github.com's credentials and pushes with them,
 * calls its model through the relay with its key, and calls Chopin's tools with the token in its
 * file, each against LONG_BUILD_CHECK, which says whether what it was given was good then. It
 * writes every answer to LONG_BUILD_REPORT once LONG_BUILD_ROUNDS rounds, LONG_BUILD_EVERY ms
 * apart, are done.
 */
let rounds = Number(process.env.LONG_BUILD_ROUNDS ?? "10");
let every = Number(process.env.LONG_BUILD_EVERY ?? "100");
let check = process.env.LONG_BUILD_CHECK!;

let app = new AgentApp()
	.onRequest("initialize", () => ({
		protocolVersion: PROTOCOL_VERSION,
		agentInfo: { name: "long-build-agent", version: "1" },
		agentCapabilities: {},
	}))
	.onRequest("session/new", () => ({ sessionId: "long-build-session" }))
	.onRequest("session/prompt", async () => {
		let report: Array<{ push: number; model: number; tools: number }> = [];
		for (let round = 0; round < rounds; round++) {
			let fill = spawnSync("git", ["credential", "fill"], {
				input: "protocol=https\nhost=github.com\n\n",
				encoding: "utf8",
			});
			let password = /^password=(.*)$/m.exec(fill.stdout ?? "")?.[1] ?? "";
			let push = await fetch(`${check}/push`, {
				method: "POST",
				headers: { authorization: `token ${password}` },
			});
			let model = await fetch(`${process.env.OPENAI_BASE_URL}/chat/completions`, {
				method: "POST",
				headers: {
					authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
					"content-type": "application/json",
				},
				body: "{}",
			});
			let mcp = "";
			try {
				mcp = readFileSync(process.env.CHOPIN_MCP_TOKEN_FILE!, "utf8").trim();
			} catch {}
			let tools = await fetch(`${check}/tools`, {
				method: "POST",
				headers: { authorization: `Bearer ${mcp}` },
			});
			report.push({ push: push.status, model: model.status, tools: tools.status });
			await new Promise(resolve => setTimeout(resolve, every));
		}
		writeFileSync(process.env.LONG_BUILD_REPORT!, JSON.stringify(report));
		return { stopReason: "end_turn" as const };
	});

app.connect(
	ndJsonStream(
		Writable.toWeb(process.stdout),
		Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
	),
);
