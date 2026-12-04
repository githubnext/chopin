import { AgentApp, ndJsonStream, PROTOCOL_VERSION, RequestError } from "@agentclientprotocol/sdk";
import type { McpServer } from "@agentclientprotocol/sdk";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { access, writeFile } from "node:fs/promises";
import { Readable, Writable } from "node:stream";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

function remoteUrl(cwd: string, ...args: string[]) {
	let asked = spawnSync("git", ["-C", cwd, "remote", ...args], { encoding: "utf8" });
	return asked.status === 0 ? asked.stdout.trim() : null;
}

if (process.argv.includes("--fail-start")) process.exit(1);

/**
 * One call to its model, as an agent finishing its turn makes. A refused call fails its turn, as
 * atomic-acp fails one, with --refused-wait as one whose answer asked it to wait 20 minutes; with
 * --end-turn the turn ends all the same, and with --wait-after-call the agent goes on with its turn
 * until it is cancelled.
 */
async function lastModelCall() {
	let response = await fetch(`${process.env.OPENAI_BASE_URL}/chat/completions`, {
		method: "POST",
		headers: {
			authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
			"content-type": "application/json",
		},
		body: JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "done?" }] }),
	});
	let text = await response.text();
	if (process.argv.includes("--wait-after-call")) {
		await new Promise<void>(resolve => cancelled = resolve);
		return { stopReason: "cancelled" as const };
	}
	if (!response.ok && process.argv.includes("--refused-wait")) {
		throw new RequestError(-32603, `${response.status} ${text}`, {
			retryAfterMs: 1_200_000,
			status: response.status,
		});
	}
	if (!response.ok && !process.argv.includes("--end-turn")) {
		throw new Error(`${response.status} ${text}`);
	}
	return { stopReason: "end_turn" as const };
}

let servers: McpServer[] = [];
let cwd = "";
let cancelled = () => {};
let app = new AgentApp()
	.onRequest(
		"initialize",
		async () => {
			if (process.argv.includes("--slow-start")) {
				// An agent still starting, as one fetching itself on first launch is; it never answers.
				await writeFile(process.env.CHOPIN_TEST_STARTING!, "");
				await new Promise(() => {});
			}
			return {
				protocolVersion: PROTOCOL_VERSION,
				agentCapabilities: process.argv.includes("--http")
					? { mcpCapabilities: { http: true } }
					: {},
			};
		},
	)
	.onRequest("session/new", async ({ params }) => {
		servers = params.mcpServers;
		cwd = params.cwd;
		// The MCP servers it was handed, for a test to read.
		if (process.env.CHOPIN_TEST_SERVERS) {
			await writeFile(process.env.CHOPIN_TEST_SERVERS, JSON.stringify(servers));
		}
		return { sessionId: "implementation-acp-session" };
	})
	.onNotification("session/cancel", () => cancelled())
	.onRequest("session/prompt", async ({ params, client: ownerClient }) => {
		if (process.env.CHOPIN_TEST_SEEN) {
			let prompt = params.prompt.map(part => part.type === "text" ? part.text : "").join("\n");
			let git = (...args: string[]) =>
				spawnSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).stdout.trim();
			// Where it works, and the repository it was given there.
			await writeFile(
				process.env.CHOPIN_TEST_SEEN,
				JSON.stringify({
					prompt,
					cwd,
					head: git("rev-parse", "HEAD"),
					branch: git("branch", "--show-current"),
					alternates: git("rev-parse", "--git-path", "objects/info/alternates"),
				}),
			);
		}
		if (process.argv.includes("--hold")) {
			// What it was given, by name, written where its run may write; then it holds its turn
			// open until the test, which looks at every process's command line meanwhile, lets it go.
			let names = (process.env.CHOPIN_TEST_HELD_NAMES ?? "").split(",").filter(Boolean);
			await writeFile(
				`${cwd}/held.json`,
				JSON.stringify(Object.fromEntries(names.map(name => [name, process.env[name] ?? null]))),
			);
			while (!(await access(`${cwd}/release`).then(() => true, () => false))) {
				await new Promise(resolve => setTimeout(resolve, 50));
			}
			return { stopReason: "end_turn" as const };
		}
		if (process.argv.includes("--github")) {
			// What a build's agent pushes and opens pull requests with: gh's token, and Git's
			// credentials for github.com, asked as `git push` would.
			let fill = spawnSync("git", ["-C", cwd, "credential", "fill"], {
				input: "protocol=https\nhost=github.com\n\n",
				encoding: "utf8",
			});
			let gh = spawnSync("gh", ["pr", "create", "--draft", "--title", "Task one"], {
				cwd,
				encoding: "utf8",
			});
			// A commit as the agent makes one, and who it says made it, signed or not.
			let commit = spawnSync(
				"git",
				["-C", cwd, "commit", "-q", "--allow-empty", "-m", "Task one"],
				{
					encoding: "utf8",
				},
			);
			let made = spawnSync("git", ["-C", cwd, "log", "-1", "--format=%an <%ae>|%cn <%ce>|%G?"], {
				encoding: "utf8",
			});
			let read = (path: string | undefined) => {
				try {
					return path ? readFileSync(path, "utf8").trim() : null;
				} catch {
					return null;
				}
			};
			await writeFile(
				process.env.CHOPIN_TEST_GITHUB!,
				JSON.stringify({
					GH_TOKEN: process.env.GH_TOKEN ?? null,
					GITHUB_TOKEN: process.env.GITHUB_TOKEN ?? null,
					SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK ?? null,
					GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? null,
					starter: [
						process.env.CHOPIN_STARTER_LOGIN,
						process.env.CHOPIN_STARTER_NAME,
						process.env.CHOPIN_STARTER_EMAIL,
					],
					githubFile: read(process.env.CHOPIN_GITHUB_TOKEN_FILE),
					mcpFile: read(process.env.CHOPIN_MCP_TOKEN_FILE),
					commit: commit.status === 0 ? made.stdout.trim() : commit.stderr.trim(),
					credential: fill.status === 0 ? fill.stdout : null,
					gh: gh.status,
					// Where `git fetch` and `git push` would go for origin, under this environment.
					fetch: remoteUrl(cwd, "get-url", "origin"),
					push: remoteUrl(cwd, "get-url", "--push", "origin"),
				}),
			);
			return { stopReason: "end_turn" as const };
		}
		// The agent's own turn interrupted, as when Ctrl-C reaches it with the connector.
		if (process.argv.includes("--self-cancel")) return { stopReason: "cancelled" as const };
		if (process.argv.includes("--refusal")) return { stopReason: "refusal" as const };
		if (process.argv.includes("--max-tokens")) return { stopReason: "max_tokens" as const };
		// A turn that failed in words that hold a credential of the run's, over several lines.
		// A turn that failed in a provider's words holding credentials in several shapes (each from
		// CHOPIN_TEST_SECRETS, a JSON list), with atomic-acp's data about the failure.
		if (process.argv.includes("--failed-with-secret")) {
			let [key, basic, escaped, pem] = JSON.parse(
				process.env.CHOPIN_TEST_SECRETS ?? "[]",
			) as string[];
			throw new RequestError(
				-32603,
				`401: {"message":"Incorrect API key provided: ${key}","headers":"Authorization: Basic ${basic}",`
					+ `"body":"{\\"token\\":\\"${escaped}\\"}","key":"-----BEGIN PRIVATE KEY-----\\n${pem}`
					+ `\\n-----END PRIVATE KEY-----"} ${process.env.DEPLOY_KEY}\n    at request (provider.ts:12)`,
				{ status: 401, provider: "openai", model: "gpt-6-luna" },
			);
		}
		// A turn its model's provider asked to wait longer than the agent waits, failed as atomic-acp
		// fails one: in Atomic's words, with the wait the provider asked for.
		let limited = process.argv.find(arg => arg.startsWith("--rate-limited="));
		if (limited) {
			let seconds = Number(limited.slice("--rate-limited=".length));
			throw new RequestError(
				-32603,
				`Provider rate limit reached (HTTP 429). The ${seconds}s wait exceeds the configured 600s `
					+ "retry limit. Switch models or try again after the rate limit resets.",
				{ retryAfterMs: seconds * 1000, status: 429, provider: "openai", model: "gpt-6-luna" },
			);
		}
		if (process.argv.includes("--hang")) {
			if (process.argv.includes("--activity")) {
				await ownerClient.notify("session/update", {
					sessionId: params.sessionId,
					update: {
						sessionUpdate: "tool_call",
						toolCallId: "tests",
						title: "Running server tests",
						kind: "execute",
						status: "in_progress",
					},
				});
				if (process.argv.includes("--command-activity")) {
					// A shell tool titled with its raw command, as Atomic's is; its update has no kind.
					let command = "sleep 900; git -C /work/rewire status --short";
					for (let sessionUpdate of ["tool_call", "tool_call_update"] as const) {
						await ownerClient.notify("session/update", {
							sessionId: params.sessionId,
							update: {
								sessionUpdate,
								toolCallId: "status",
								title: command,
								...(sessionUpdate === "tool_call" ? { kind: "execute" as const } : {}),
								status: "in_progress",
								rawInput: { command },
							},
						});
					}
				}
				if (process.argv.includes("--permission-secret")) {
					// A command that carries a secret of the run's, as an agent may write one out, split by
					// an escape, and escapes that would act on the terminal.
					let secret = process.env.DEPLOY_KEY ?? "";
					let split = `${secret.slice(0, 6)}\x1b[0m${secret.slice(6)}`;
					await ownerClient.request("session/request_permission", {
						sessionId: params.sessionId,
						toolCall: {
							toolCallId: "deploy",
							title: `deploy --key ${secret}`,
							kind: "execute",
							rawInput: {
								command:
									`deploy --key ${split}\x1b]52;c;ZXZpbA==\x07\ncurl -H "Authorization: Bearer ${secret}"`,
							},
						},
						options: [{
							optionId: "allow",
							name: `Allow deploy\x1b[2J --key ${split}`,
							kind: "allow_once",
						}],
					});
				}
				if (process.argv.includes("--permission-flood")) {
					// A command too long for the terminal, its last line what matters most.
					let lines = Array.from({ length: 300 }, (_, at) => `echo step ${at}`);
					await ownerClient.request("session/request_permission", {
						sessionId: params.sessionId,
						toolCall: {
							toolCallId: "flood",
							title: "a long script",
							kind: "execute",
							rawInput: { command: [...lines, "rm -rf ~/precious\x1b[2K"].join("\n") },
						},
						options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
					});
				}
				if (process.argv.includes("--permission-activity")) {
					let answer = await ownerClient.request("session/request_permission", {
						sessionId: params.sessionId,
						toolCall: { toolCallId: "tests", title: "Running server tests", kind: "execute" },
						options: [{ optionId: "allow", name: "Allow once", kind: "allow_once" }],
					});
					if (answer.outcome.outcome !== "selected") throw new Error("Permission was refused");
					await ownerClient.notify("session/update", {
						sessionId: params.sessionId,
						update: {
							sessionUpdate: "tool_call_update",
							toolCallId: "tests",
							title: "Checking test results",
							status: "in_progress",
						},
					});
				}
			}
			await new Promise<void>(resolve => cancelled = resolve);
			return { stopReason: "cancelled" as const };
		}
		if (process.argv.includes("--rebuild")) {
			let text = params.prompt.map(part => part.type === "text" ? part.text : "").join("\n");
			if (!text.includes("read_rebuild") || text.includes("MUST use sub-agents")) {
				throw new Error("Rebuild instruction missing");
			}
			let branch = spawnSync("git", ["-C", cwd, "branch", "--show-current"], { encoding: "utf8" });
			if (branch.stdout.trim()) throw new Error(`Rebuild started on a branch: ${branch.stdout}`);
			// Outlive a heartbeat, as an agent finishing its turn after report_rebuild does.
			if (process.argv.includes("--slow")) await new Promise(resolve => setTimeout(resolve, 200));
			// Call its model once more to finish its turn after report_rebuild, as every agent does.
			if (process.argv.includes("--last-model-call")) return await lastModelCall();
			return { stopReason: "end_turn" as const };
		}
		// Any build's agent calling its model, whatever it was asked to build; with --slow, once it
		// has outlived a heartbeat.
		if (process.argv.includes("--model-call")) {
			if (process.argv.includes("--slow")) await new Promise(resolve => setTimeout(resolve, 200));
			return await lastModelCall();
		}
		// An agent that gives up on a model call it made and fails its turn while the call is answered.
		if (process.argv.includes("--abandon-model-call")) {
			let given = new AbortController();
			void fetch(`${process.env.OPENAI_BASE_URL}/chat/completions`, {
				method: "POST",
				headers: { authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
				body: "{}",
				signal: given.signal,
			}).catch(() => {});
			await new Promise(resolve => setTimeout(resolve, 150));
			given.abort();
			throw new Error("The agent gave up.");
		}
		if (process.argv.includes("--live")) {
			let text = params.prompt.map(part => part.type === "text" ? part.text : "").join("\n");
			if (
				!text.includes("ends at the last complete_task") || text.includes("report_verification")
				|| text.includes("request_revision")
			) throw new Error("Live instruction missing");
			return { stopReason: "end_turn" as const };
		}
		let rebuilding = process.argv.includes("--complete")
			&& params.prompt.some(part => part.type === "text" && part.text.includes("read_rebuild"));
		if (
			!rebuilding
			&& !params.prompt.some(part =>
				part.type === "text" && part.text.includes("MUST use sub-agents")
			)
		) {
			throw new Error("Orchestration instruction missing");
		}
		let config = servers.find(server => server.name === "chopin-implementation");
		if (!config || !("command" in config || "url" in config)) {
			throw new Error("Implementation bridge missing");
		}
		let client = new Client({ name: "fixture-implementer", version: "1" });
		await client.connect(
			"command" in config
				? new StdioClientTransport({
					command: config.command,
					args: config.args,
					env: Object.fromEntries(config.env.map(item => [item.name, item.value])),
				})
				: new StreamableHTTPClientTransport(new URL(config.url), {
					requestInit: {
						headers: Object.fromEntries(config.headers.map(item => [item.name, item.value])),
					},
				}),
		);
		let once = async (name: string, args: Record<string, unknown>) => {
			let result = await client.callTool({ name, arguments: args });
			if (result.isError) throw new Error(JSON.stringify(result.content));
			return result;
		};
		// With CHOPIN_TEST_RESUME, an agent that retries a failed call for a minute, as one does
		// while Chopin restarts.
		let call = async (name: string, args: Record<string, unknown> = {}) => {
			for (let started = Date.now();;) {
				try {
					return await once(name, args);
				} catch (error) {
					if (!process.env.CHOPIN_TEST_RESUME || Date.now() - started > 60_000) throw error;
					await new Promise(resolve => setTimeout(resolve, 500));
				}
			}
		};
		/** With CHOPIN_TEST_RESUME, say the build is under way and wait until told to go on. */
		let pause = async () => {
			if (!process.env.CHOPIN_TEST_RESUME) return;
			await writeFile(process.env.CHOPIN_TEST_PAUSED!, "");
			while (!await access(process.env.CHOPIN_TEST_RESUME).then(() => true, () => false)) {
				await new Promise(resolve => setTimeout(resolve, 100));
			}
		};
		// A completing fixture lands a rebuild with one commit on the first pull request.
		if (rebuilding) {
			try {
				let read = await call("read_rebuild");
				let delta = JSON.parse((read.content as Array<{ text: string }>)[0].text);
				let pullRequest = delta.pullRequests[0]?.url;
				if (!pullRequest) throw new Error("Rebuild has no pull request");
				await call("report_rebuild", {
					summary: "Protocol fixture rebuilt the change",
					commits: [{ pullRequest, sha: "f".repeat(40), message: "Apply the document change" }],
					tasks: [],
				});
			} finally {
				await client.close();
			}
			return { stopReason: "end_turn" as const };
		}
		try {
			let read = await call("read_implementation");
			let context = JSON.parse((read.content as Array<{ text: string }>)[0].text);
			if (!context.document.url || !context.run.id) throw new Error("Trace context missing");
			if (process.argv.includes("--complete")) {
				for (let [index, task] of context.graph.definition.tasks.entries()) {
					await call("start_task", { taskId: task.id, idempotencyKey: `start-${task.id}` });
					if (index === 0) await pause();
					await call("report_pr", {
						taskId: task.id,
						idempotencyKey: `pr-${task.id}`,
						url: `https://github.com/octo-org/score/pull/${101 + index}`,
						state: "open",
					});
					await call("complete_task", {
						taskId: task.id,
						idempotencyKey: `complete-${task.id}`,
						summary: "Protocol fixture complete",
					});
				}
				await call("report_verification", {
					passed: true,
					summary: "Protocol fixture verified",
					reviewerMethod: "Scripted integration fixture",
					evidence: context.graph.definition.tasks.map((task: { id: string }) => ({
						taskId: task.id,
						evidence: ["Scripted fixture exercised task reporting"],
					})),
					tasksNeedingWork: [],
					idempotencyKey: "verification",
				});
			} else {
				await call("start_task", { taskId: "connect", idempotencyKey: "start-connect" });
				await call("block_task", {
					taskId: "connect",
					idempotencyKey: "block-connect",
					reason: "Choose the next tracer",
				});
			}
		} finally {
			await client.close();
		}
		return { stopReason: "end_turn" as const };
	});
app.connect(ndJsonStream(
	Writable.toWeb(process.stdout),
	Readable.toWeb(process.stdin) as unknown as ReadableStream<Uint8Array>,
));
