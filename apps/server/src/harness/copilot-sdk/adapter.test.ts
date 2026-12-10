import { describe, expect, it, setSystemTime } from "bun:test";

import { createResearchAgent, createSummaryAgent } from "../agents";
import { webSearchTool } from "../web-search";
import { tool } from "ai";
import { z } from "zod";
import { harnessContract } from "../contract";
import { createCopilotSdk, MissingCredentialsError, ToolMetadataMismatchError } from "./adapter";

import type { CurrentToolMetadata, SessionConfig, Tool } from "@github/copilot-sdk";
import type { PlannerTurn } from "../turn-level";
import type { RuntimeClient, RuntimeSource } from "./runtime";

type Listener = (event: unknown) => void;

type FakeSession = {
	sessionId: string;
	config: SessionConfig;
	rpc: {
		tools: {
			initializeAndValidate: () => Promise<unknown>;
			getCurrentMetadata: () => Promise<{ tools: CurrentToolMetadata[] }>;
		};
		mcp: {
			list: () => Promise<{ servers: { name: string }[] }>;
			listTools: () => Promise<{ tools: unknown[] }>;
		};
	};
	on: (handler: Listener) => () => void;
	send: (input: { prompt: string }) => Promise<void>;
	abort: () => Promise<void>;
	disconnect: () => Promise<void>;
};

function metadataFor(tools: Tool[]): CurrentToolMetadata[] {
	return tools.map(tool => ({
		name: tool.name,
		namespacedName: `custom:${tool.name}`,
	} as CurrentToolMetadata));
}

function toolCall(name: string): Parameters<NonNullable<Tool["handler"]>>[1] {
	return {
		toolCallId: crypto.randomUUID(),
		toolName: name,
		arguments: {},
		sessionId: "call-session",
	};
}

function fakeSession(
	config: SessionConfig,
	sessionId: string,
	overrides: {
		metadata?: (tools: Tool[]) => CurrentToolMetadata[];
		servers?: { name: string }[];
		output?: Record<string, unknown>;
	} = {},
): FakeSession {
	let listeners = new Set<Listener>();
	let emit = (event: unknown) => {
		for (let listener of listeners) listener(event);
	};
	let tools = config.tools ?? [];
	return {
		sessionId,
		config,
		rpc: {
			tools: {
				async initializeAndValidate() {
					return {};
				},
				async getCurrentMetadata() {
					return { tools: (overrides.metadata ?? metadataFor)(tools) };
				},
			},
			mcp: {
				async list() {
					return { servers: overrides.servers ?? [] };
				},
				async listTools() {
					return { tools: [] };
				},
			},
		},
		on(handler) {
			listeners.add(handler);
			return () => listeners.delete(handler);
		},
		async send({ prompt }) {
			if (prompt === "search-output") {
				let search = tools.find(tool => tool.name === "web_search")!;
				await search.handler!({ query: "synthetic public research" }, toolCall(search.name));
				let output = tools.find(tool => tool.isTerminal)!;
				await output.handler!(overrides.output ?? {}, toolCall(output.name));
				emit({ type: "session.idle", data: {} });
			} else if (prompt === "tools") {
				let target = tools.find(tool => !tool.isTerminal)!;
				await target.handler!({}, toolCall(target.name));
				emit({ type: "assistant.message", data: { messageId: "m1", content: "done" } });
				emit({ type: "session.idle", data: {} });
			} else if (prompt === "output") {
				let target = tools.find(tool => tool.isTerminal)!;
				await target.handler!(overrides.output ?? { answer: "yes" }, toolCall(target.name));
				emit({ type: "session.idle", data: {} });
			} else if (prompt === "abort") {
				// Never resolves on its own; only the adapter's own abort handling ends the turn.
			} else if (prompt === "error") {
				emit({ type: "session.error", data: { message: "native turn failed" } });
			} else if (prompt === "pending-tool-then-abort") {
				let target = tools.find(tool => !tool.isTerminal)!;
				// Fire-and-forget: this host tool call is left in flight when the turn aborts. The
				// adapter's own abort path resolves it as an error, which the handler then throws;
				// that rejection is expected here and must not become an unhandled rejection.
				Promise.resolve(target.handler!({}, toolCall(target.name))).catch(() => {});
			} else {
				emit({ type: "assistant.message", data: { messageId: "m0", content: prompt } });
				emit({ type: "session.idle", data: {} });
			}
		},
		async abort() {},
		async disconnect() {},
	};
}

function stubRuntimeSource(
	overrides: Parameters<typeof fakeSession>[2] = {},
): RuntimeSource & { sessions: FakeSession[] } {
	let sessions: FakeSession[] = [];
	let counter = 0;
	let client: RuntimeClient = {
		async start() {},
		async stop() {
			return [];
		},
		async forceStop() {},
		async createSession(config: SessionConfig) {
			let session = fakeSession(config, `session-${++counter}`, overrides);
			sessions.push(session);
			return session as unknown as Parameters<RuntimeClient["createSession"]>[0] extends never
				? never
				: Awaited<ReturnType<RuntimeClient["createSession"]>>;
		},
		async deleteSession() {},
	};
	return { client, cleanup: () => {}, sessions };
}

harnessContract("copilot-sdk", () =>
	createCopilotSdk({
		credentials: () => "ghu_test",
		connect: stubRuntimeSource,
	}));

describe("copilot-sdk adapter", () => {
	it("recovers from an unavailable configured model before sending the prompt", async () => {
		let source = stubRuntimeSource();
		let create = source.client.createSession.bind(source.client);
		let attempts: SessionConfig[] = [];
		source.client.createSession = async config => {
			attempts.push(config);
			if (config.model === "claude-opus-5") {
				throw new Error(
					'Request session.create failed with message: Model "claude-opus-5" is not available.',
				);
			}
			return create(config);
		};
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			model: "claude-opus-5",
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "unavailable-model",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let parts: Array<{ type: string; delta?: string }> = [];
		try {
			let control = await session.doPromptTurn({
				prompt: "hello",
				tools: [{ name: "read_plan" }],
				skills: [],
				emit: part => parts.push(part),
			});
			await control.done;
			expect(parts.filter(part => part.type === "text-delta").map(part => part.delta))
				.toEqual(["hello"]);
			expect(attempts.map(config => config.model)).toEqual(["claude-opus-5", "gpt-6.1-sol"]);
			expect(attempts[1]).toEqual({ ...attempts[0], model: "gpt-6.1-sol" });
			expect(source.sessions).toHaveLength(1);
		} finally {
			await session.doDestroy();
			await harness.shutdown();
		}
	});

	for (
		let [model, message, attempts] of [
			[
				"gpt-6.1-sol",
				'Request session.create failed with message: Model "gpt-6.1-sol" is not available.',
				1,
			],
			[
				"claude-opus-5",
				'Request session.create failed with message: Model "claude-opus-5" is not available.',
				2,
			],
			["claude-opus-5", "Authentication failed", 1],
		] as const
	) {
		it(`bounds session creation recovery for ${model}: ${message}`, async () => {
			let source = stubRuntimeSource();
			let created = 0;
			source.client.createSession = async config => {
				created++;
				throw new Error(
					message === "Authentication failed"
						? message
						: `Request session.create failed with message: Model "${config.model}" is not available.`,
				);
			};
			let harness = createCopilotSdk({
				credentials: () => "ghu_test",
				model,
				connect: () => source,
			});
			let session = await harness.doStart({
				sessionId: "failed-model",
				sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
				sessionWorkDir: "/tmp",
			});
			try {
				await expect(session.doPromptTurn({
					prompt: "hello",
					tools: [],
					skills: [],
					emit: () => {},
				})).rejects.toThrow(
					message === "Authentication failed"
						? message
						: 'chopin couldn’t start because its model "gpt-6.1-sol" is unavailable. Ask the server administrator to update the model.',
				);
				expect(created).toBe(attempts);
			} finally {
				await session.doDestroy();
				await harness.shutdown();
			}
		});
	}

	it("requires a token from the per-session credentials resolver", async () => {
		let harness = createCopilotSdk({ credentials: () => undefined, connect: stubRuntimeSource });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(
			session.doPromptTurn({
				prompt: "tools",
				tools: [],
				skills: [],
				emit: () => {},
			}),
		).rejects.toThrow(MissingCredentialsError);
	});

	it("fails closed when the live session reports an extra tool", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: tools => [
						...metadataFor(tools),
						{ name: "leaked", namespacedName: "builtin:leaked" } as CurrentToolMetadata,
					],
				}),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(
			session.doPromptTurn({
				prompt: "tools",
				tools: [{ name: "read_plan" }],
				skills: [],
				emit: () => {},
			}),
		).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("offers the child tools as host tools and fails closed when the live session drops one", async () => {
		let names = ["read_plan", "list_children", "read_child", "edit_child", "anchor_child"];
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let control = await session.doPromptTurn({
			prompt: "children",
			tools: names.map(name => ({ name })),
			skills: [],
			emit: () => {},
		});
		await control.done;
		expect(source.sessions[0]!.config.availableTools)
			.toEqual(names.map(name => `custom:${name}`));

		let dropped = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: tools => metadataFor(tools.filter(tool => tool.name !== "edit_child")),
				}),
		});
		let droppedSession = await dropped.doStart({
			sessionId: "s2",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(droppedSession.doPromptTurn({
			prompt: "children",
			tools: names.map(name => ({ name })),
			skills: [],
			emit: () => {},
		})).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("fails closed when the live session reports an MCP tool alias", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: tools =>
						tools.map(tool => ({
							name: tool.name,
							namespacedName: `custom:${tool.name}`,
							mcpServerName: "github",
							mcpToolName: tool.name,
						} as CurrentToolMetadata)),
				}),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(
			session.doPromptTurn({
				prompt: "tools",
				tools: [{ name: "read_plan" }],
				skills: [],
				emit: () => {},
			}),
		).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("accepts Copilot's live host metadata without a namespace alias", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: tools => tools.map(tool => ({ name: tool.name } as CurrentToolMetadata)),
				}),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let control = await session.doPromptTurn({
			prompt: "hello",
			tools: [{ name: "read_plan" }],
			skills: [],
			emit: () => {},
		});
		await control.done;
		await session.doDestroy();
	});

	it("rejects a same-named builtin alias instead of treating it as a host tool", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: tools =>
						tools.map(tool => ({
							name: tool.name,
							namespacedName: `builtin:${tool.name}`,
						} as CurrentToolMetadata)),
				}),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(session.doPromptTurn({
			prompt: "hello",
			tools: [{ name: "read_plan" }],
			skills: [],
			emit: () => {},
		})).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("rejects duplicate metadata in place of another host tool", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () =>
				stubRuntimeSource({
					metadata: () => [
						{ name: "read_plan" } as CurrentToolMetadata,
						{ name: "read_plan" } as CurrentToolMetadata,
					],
				}),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(session.doPromptTurn({
			prompt: "hello",
			tools: [{ name: "read_plan" }, { name: "read_reference" }],
			skills: [],
			emit: () => {},
		})).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("fails closed when the live session reports a connected MCP server", async () => {
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			connect: () => stubRuntimeSource({ servers: [{ name: "github" }] }),
		});
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		await expect(
			session.doPromptTurn({
				prompt: "tools",
				tools: [{ name: "read_plan" }],
				skills: [],
				emit: () => {},
			}),
		).rejects.toThrow(ToolMetadataMismatchError);
	});

	it("sets the session's tools and availableTools to exactly the host names, plus the result tool", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let control = await session.doPromptTurn({
			prompt: "output",
			tools: [{ name: "read_plan" }],
			skills: [],
			responseFormat: { type: "json", schema: { type: "object" } },
			emit: () => {},
		});
		await control.done;
		let config = source.sessions[0]!.config;
		expect(config.availableTools).toEqual(["custom:read_plan", "custom:chopin_submit_result"]);
		expect(config.tools?.map(tool => tool.name)).toEqual(["read_plan", "chopin_submit_result"]);
		expect(config.mcpServers).toEqual({});
	});

	it("opens a session with no tools at all with an empty allowlist, no MCP server and every permission refused", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let control = await session.doPromptTurn({
			prompt: "reaction",
			instructions: "You have no tools.",
			tools: [],
			skills: [],
			emit: () => {},
		});
		await control.done;
		let config = source.sessions[0]!.config;
		expect(config.availableTools).toEqual([]);
		expect(config.tools).toEqual([]);
		expect(config.mcpServers).toEqual({});
		expect(config.enableHostGitOperations).toBe(false);
		expect(config.enableSkills).toBe(false);
		let refused = await config.onPermissionRequest!(
			{ kind: "shell" } as never,
			{ sessionId: "s1" } as never,
		);
		expect(refused).toMatchObject({ kind: "reject" });
	});

	it("fails closed when a session meant to have no tools reports one, built in or its own", async () => {
		for (
			let reported of [
				[{ name: "bash", namespacedName: "builtin:bash" }],
				[{ name: "read_plan" }],
			]
		) {
			let harness = createCopilotSdk({
				credentials: () => "ghu_test",
				connect: () => stubRuntimeSource({ metadata: () => reported as CurrentToolMetadata[] }),
			});
			let session = await harness.doStart({
				sessionId: "s1",
				sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
				sessionWorkDir: "/tmp",
			});
			await expect(
				session.doPromptTurn({ prompt: "reaction", tools: [], skills: [], emit: () => {} }),
			).rejects.toThrow(ToolMetadataMismatchError);
		}
	});

	it("uses each turn's MODEL and releases previous unlimited turns", async () => {
		let source = stubRuntimeSource();
		let disconnected = 0;
		let original = source.client.createSession.bind(source.client);
		source.client.createSession = async config => {
			let session = await original(config);
			source.sessions.at(-1)!.disconnect = async () => {
				disconnected++;
			};
			return session;
		};
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		for (let model of ["first-model", "second-model"]) {
			let control = await session.doPromptTurn({
				prompt: "hello",
				model,
				tools: [],
				skills: [],
				emit: () => {},
			});
			await control.done;
		}
		expect(source.sessions.map(value => value.config.model)).toEqual([
			"first-model",
			"second-model",
		]);
		expect(disconnected).toBe(1);
		await session.doDestroy();
		expect(disconnected).toBe(2);
	});

	it("discards an unlimited turn before refusing a lost credential", async () => {
		let source = stubRuntimeSource();
		let token: string | undefined = "ghu_test";
		let disconnected = 0;
		let original = source.client.createSession.bind(source.client);
		source.client.createSession = async config => {
			let session = await original(config);
			source.sessions.at(-1)!.disconnect = async () => {
				disconnected++;
			};
			return session;
		};
		let harness = createCopilotSdk({ credentials: () => token, connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let first = await session.doPromptTurn({
			prompt: "hello",
			tools: [],
			skills: [],
			emit: () => {},
		});
		await first.done;
		token = undefined;
		await expect(session.doPromptTurn({
			prompt: "hello",
			tools: [],
			skills: [],
			emit: () => {},
		})).rejects.toThrow(MissingCredentialsError);
		expect(disconnected).toBe(1);
		expect(source.sessions).toHaveLength(1);
		await session.doDestroy();
	});

	it("opens a credit-limited session at Copilot's 30-credit minimum where its own limit is below it, and at its own where it isn't", async () => {
		// What each session's limit opens Copilot's session with; none with no limit.
		for (
			let [limit, opened] of [
				[4, 30],
				[29, 30],
				[30, 30],
				[64, 64],
				[undefined, undefined],
			] as const
		) {
			let source = stubRuntimeSource();
			let harness = createCopilotSdk({
				credentials: () => "ghu_test",
				limits: () => (limit === undefined ? undefined : { maxAiCredits: limit }),
				connect: () => source,
			});
			let session = await harness.doStart({
				sessionId: `limited-${limit}`,
				sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
				sessionWorkDir: "/tmp",
			});
			try {
				let control = await session.doPromptTurn({
					prompt: "output",
					model: "fixed-model",
					tools: [],
					skills: [],
					responseFormat: { type: "json" as const, schema: { type: "object" } },
					emit: () => {},
				});
				await control.done;
				expect(source.sessions[0]!.config.sessionLimits?.maxAiCredits, String(limit)).toBe(opened);
			} finally {
				await session.doDestroy();
			}
		}
	});

	it("keeps one 64-credit Copilot session across structured turns and rebinds output", async () => {
		let source = stubRuntimeSource();
		let sends = 0;
		let disconnects = 0;
		let original = source.client.createSession.bind(source.client);
		source.client.createSession = async config => {
			let session = await original(config);
			let fake = source.sessions.at(-1)!;
			let send = fake.send.bind(fake);
			fake.send = input => {
				sends++;
				return send(input);
			};
			fake.disconnect = async () => {
				disconnects++;
			};
			return session;
		};
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let first: unknown[] = [];
		let second: unknown[] = [];
		let options = {
			prompt: "output",
			model: "fixed-model",
			instructions: "same instructions",
			tools: [],
			skills: [],
			responseFormat: { type: "json" as const, schema: { type: "object" } },
		};
		try {
			for (let emitted of [first, second]) {
				let control = await session.doPromptTurn({ ...options, emit: part => emitted.push(part) });
				await control.done;
			}
			expect(source.sessions).toHaveLength(1);
			expect(source.sessions[0]!.config.sessionLimits?.maxAiCredits).toBe(64);
			expect(sends).toBe(2);
			expect(first.filter(part => (part as { type: string }).type === "text-delta")).toHaveLength(
				1,
			);
			expect(second.filter(part => (part as { type: string }).type === "text-delta")).toHaveLength(
				1,
			);
			expect(disconnects).toBe(0);
		} finally {
			await session.doDestroy();
		}
		expect(disconnects).toBe(1);
	});

	it("routes host tool calls to each turn when one limited session is reused", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let settings = { prompt: "tools", tools: [{ name: "read_plan" }], skills: [] };
		try {
			for (let index of [1, 2]) {
				let parts: Array<{ type: string; toolCallId?: string }> = [];
				let control = await session.doPromptTurn({ ...settings, emit: part => parts.push(part) });
				let call = parts.find(part => part.type === "tool-call");
				expect(call?.toolCallId).toBeTruthy();
				await control.submitToolResult({ toolCallId: call!.toolCallId!, output: `turn-${index}` });
				await control.done;
				expect(parts.find(part => part.type === "tool-result")).toMatchObject({
					toolCallId: call!.toolCallId,
					result: `turn-${index}`,
				});
			}
			expect(source.sessions).toHaveLength(1);
		} finally {
			await session.doDestroy();
		}
	});

	it("does not reuse a limited session after owner token rotation", async () => {
		let source = stubRuntimeSource();
		let token = "first";
		let harness = createCopilotSdk({
			credentials: () => token,
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let settings = {
			prompt: "output",
			tools: [],
			skills: [],
			responseFormat: { type: "json" as const, schema: { type: "object" } },
			emit: () => {},
		};
		try {
			let first = await session.doPromptTurn(settings);
			await first.done;
			token = "rotated";
			await expect(session.doPromptTurn(settings)).rejects.toThrow("cannot change settings");
			expect(source.sessions).toHaveLength(1);
		} finally {
			await session.doDestroy();
		}
	});

	it("refuses a concurrent limited turn without a second native session", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let settings = { prompt: "abort", tools: [], skills: [], emit: () => {} };
		let controller = new AbortController();
		try {
			let first = await session.doPromptTurn({ ...settings, abortSignal: controller.signal });
			await expect(session.doPromptTurn(settings)).rejects.toThrow("already has an active turn");
			expect(source.sessions).toHaveLength(1);
			controller.abort();
			await first.done;
		} finally {
			await session.doDestroy();
		}
	});

	it("refuses a later limited turn after a native session error", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let settings = { prompt: "error", tools: [], skills: [], emit: () => {} };
		try {
			let first = await session.doPromptTurn(settings);
			await expect(first.done).rejects.toThrow("native turn failed");
			await expect(session.doPromptTurn({ ...settings, prompt: "hello" })).rejects.toThrow(
				"cannot continue after a failed turn",
			);
			expect(source.sessions).toHaveLength(1);
		} finally {
			await session.doDestroy();
		}
	});

	it("refuses configuration drift without reopening a limited credit window", async () => {
		for (
			let change of [
				{ model: "other" },
				{ instructions: "other" },
				{ tools: [{ name: "extra" }] },
				{ responseFormat: { type: "json" as const, schema: { type: "array" } } },
			]
		) {
			let source = stubRuntimeSource();
			let harness = createCopilotSdk({
				credentials: () => "ghu_test",
				limits: () => ({ maxAiCredits: 64 }),
				connect: () => source,
			});
			let session = await harness.doStart({
				sessionId: "limited",
				sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
				sessionWorkDir: "/tmp",
			});
			let settings = {
				prompt: "output",
				model: "fixed",
				instructions: "fixed",
				tools: [],
				skills: [],
				responseFormat: { type: "json" as const, schema: { type: "object" } },
				emit: () => {},
			};
			try {
				let first = await session.doPromptTurn(settings);
				await first.done;
				await expect(session.doPromptTurn({ ...settings, ...change })).rejects.toThrow(
					"credit-limited Copilot session cannot change settings between turns",
				);
				expect(source.sessions).toHaveLength(1);
			} finally {
				await session.doDestroy();
			}
		}
	});

	it("refuses a later limited turn after abort instead of resetting the credit window", async () => {
		let source = stubRuntimeSource();
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let session = await harness.doStart({
			sessionId: "limited",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let controller = new AbortController();
		let settings = {
			prompt: "abort",
			tools: [],
			skills: [],
			abortSignal: controller.signal,
			emit: () => {},
		};
		try {
			let control = await session.doPromptTurn(settings);
			controller.abort();
			await control.done;
			await expect(session.doPromptTurn({ ...settings, prompt: "hello" })).rejects.toThrow(
				"credit-limited Copilot session cannot continue after a failed turn",
			);
			expect(source.sessions).toHaveLength(1);
		} finally {
			await session.doDestroy();
		}
	});

	it("parses two summaryAgent outputs on one limited native session", async () => {
		let source = stubRuntimeSource({ output: { description: "RFC about harnesses" } });
		let harness = createCopilotSdk({
			credentials: () => "ghu_test",
			limits: () => ({ maxAiCredits: 64 }),
			connect: () => source,
		});
		let agent = createSummaryAgent(harness);
		let session = await agent.createSession({
			sandboxSession: {
				defaultWorkingDirectory: "/tmp",
				run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
				destroy: async () => {},
			} as never,
		});
		try {
			for (let prompt of ["output", "output"]) {
				let result = await agent.generate({
					session,
					prompt,
					options: {
						model: "fixed",
						instructions: "Describe the document.",
					},
				});
				expect(result.output).toEqual({ description: "RFC about harnesses" });
			}
			expect(source.sessions).toHaveLength(1);
			expect(source.sessions[0]!.config.sessionLimits?.maxAiCredits).toBe(64);
		} finally {
			await session.destroy();
			await harness.shutdown();
		}
	});

	it("research generate completes the real host web-search/result round trip", async () => {
		let output = {
			findings: ["Synthetic finding"],
			sources: [{ title: "Source", url: "https://example.com/source" }],
		};
		let source = stubRuntimeSource({ output });
		let harness = createCopilotSdk({
			credentials: () => "fixture-token",
			limits: () => ({ maxAiCredits: 30 }),
			connect: () => source,
		});
		let agent = createResearchAgent(harness);
		let session = await agent.createSession({
			sandboxSession: {
				defaultWorkingDirectory: "/tmp",
				run: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
				destroy: async () => {},
			} as never,
		});
		let calls = 0;
		let owner = {
			kind: "active-planner" as const,
			token: "fixture-token",
			ownerSessionId: "owner",
			ownerGeneration: 1,
			credentialRevision: 1,
			expiresAt: new Date(Date.now() + 60000),
			authorize: async () => true,
		};
		let web = await webSearchTool(owner, {
			createClient: async () => ({
				tools: async () => ({
					web_search: tool({
						inputSchema: z.object({ query: z.string() }),
						execute: async input => {
							calls++;
							expect(input.query).toBe("synthetic public research");
							return { content: [{ type: "text", text: "Synthetic source" }] };
						},
					}),
				}),
				close: async () => {},
			}),
		});
		if (!web.ok) throw new Error("fixture web search unavailable");
		try {
			let result = await agent.generate({
				session,
				prompt: "search-output",
				abortSignal: AbortSignal.timeout(2000),
				options: {
					model: "fixture",
					instructions: "Search, then return evidence.",
					webSearch: web.value.tool,
					webContext: { credential: owner },
				},
			});
			expect(result.output).toEqual(output);
			expect(calls).toBe(1);
			expect(source.sessions[0]!.config.availableTools).toEqual([
				"custom:web_search",
				"custom:chopin_submit_result",
			]);
		} finally {
			await web.value.close();
			await session.destroy();
			await harness.shutdown();
		}
	});
	it("does not send a turn aborted while the Copilot session opens", async () => {
		let source = stubRuntimeSource();
		let createSession = source.client.createSession.bind(source.client);
		let opening = Promise.withResolvers<void>();
		let continueOpening = Promise.withResolvers<void>();
		let sends = 0;
		let aborts = 0;
		let disconnects = 0;
		source.client.createSession = async config => {
			let session = await createSession(config);
			let fake = source.sessions.at(-1)!;
			let send = fake.send.bind(fake);
			fake.send = input => {
				sends++;
				return send(input);
			};
			fake.abort = async () => {
				aborts++;
			};
			fake.disconnect = async () => {
				disconnects++;
			};
			opening.resolve();
			await continueOpening.promise;
			return session;
		};
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let controller = new AbortController();
		let turn = session.doPromptTurn({
			prompt: "hello",
			tools: [],
			skills: [],
			abortSignal: controller.signal,
			emit: () => {},
		});
		await opening.promise;
		controller.abort();
		continueOpening.resolve();
		let control = await turn;
		await control.done;
		await session.doDestroy();
		expect(sends).toBe(0);
		expect(aborts).toBe(1);
		expect(disconnects).toBe(1);
	});

	it("ends the turn on abort even with a host tool call still in flight", async () => {
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: stubRuntimeSource });
		let session = await harness.doStart({
			sessionId: "s1",
			sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
			sessionWorkDir: "/tmp",
		});
		let controller = new AbortController();
		let control = await session.doPromptTurn({
			prompt: "pending-tool-then-abort",
			tools: [{ name: "read_plan" }],
			skills: [],
			abortSignal: controller.signal,
			emit: () => {},
		});
		controller.abort();
		await expect(control.done).resolves.toBeUndefined();
	});
});

describe("the models a Copilot SDK Planner offers", () => {
	let models = [
		{
			id: "claude-sonnet-4.5",
			name: "Claude Sonnet 4.5",
			capabilities: { supports: { vision: true }, limits: { max_context_window_tokens: 200_000 } },
			policy: { state: "enabled", terms: "" },
			supportedReasoningEfforts: ["low", "high"],
		},
		{ id: "gpt-6.1-sol", name: "GPT Default", supportedReasoningEfforts: ["medium"] },
	];

	/** A runtime whose per-account list answers with `list`, and the tokens it was asked for. */
	function listing(list: (token: string) => Promise<{ models: typeof models }>) {
		let source = stubRuntimeSource();
		let asked: string[] = [];
		source.client.rpc = {
			models: {
				list: params => {
					asked.push(params.gitHubToken!);
					return list(params.gitHubToken!);
				},
			},
		};
		return { source, asked };
	}

	it("lists the models of the account whose token is given, its default the operator's model", async () => {
		let { source, asked } = listing(async () => ({ models }));
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		try {
			expect(await harness.catalog("ghu_owner", "claude-sonnet-4.5")).toEqual({
				models: [
					{
						id: "claude-sonnet-4.5",
						name: "Claude Sonnet 4.5",
						description: "200K token context",
						thinkingLevels: ["low", "high"],
						inputTypes: ["text", "image"],
					},
					{
						id: "gpt-6.1-sol",
						name: "GPT Default",
						thinkingLevels: ["medium"],
						inputTypes: ["text"],
					},
				],
				default: { model: "claude-sonnet-4.5" },
			});
			expect(asked).toEqual(["ghu_owner"]);
		} finally {
			await harness.shutdown();
		}
	});

	it("reads an account's list once for callers that ask together, and holds it for a minute", async () => {
		let answer = Promise.withResolvers<{ models: typeof models }>();
		let { source, asked } = listing(() => answer.promise);
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		try {
			let together = [harness.catalog("ghu_a", undefined), harness.catalog("ghu_a", undefined)];
			answer.resolve({ models });
			let [first, second] = await Promise.all(together);
			expect(first).toEqual(second);
			expect(asked).toEqual(["ghu_a"]);
			await harness.catalog("ghu_a", undefined);
			expect(asked).toEqual(["ghu_a"]);
			// Another account's models are its own.
			await harness.catalog("ghu_b", undefined);
			expect(asked).toEqual(["ghu_a", "ghu_b"]);
			setSystemTime(new Date(Date.now() + 61_000));
			await harness.catalog("ghu_a", undefined);
			expect(asked).toEqual(["ghu_a", "ghu_b", "ghu_a"]);
		} finally {
			setSystemTime();
			await harness.shutdown();
		}
	});

	it("offers no catalog where the list can't be read, says so without the token, and asks again", async () => {
		let fails = true;
		let { source, asked } = listing(async token => {
			if (fails) throw new Error(`models.list failed for ${token}: Not authenticated`);
			return { models };
		});
		let logged: unknown[][] = [];
		let error = console.error;
		console.error = (...args: unknown[]) => logged.push(args);
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		try {
			expect(await harness.catalog("ghu_secret", undefined)).toBeUndefined();
			expect(logged).toHaveLength(1);
			expect(JSON.stringify(logged)).not.toContain("ghu_secret");
			expect(JSON.stringify(logged)).toContain("Not authenticated");
			fails = false;
			expect((await harness.catalog("ghu_secret", undefined))?.models).toHaveLength(2);
			expect(asked).toEqual(["ghu_secret", "ghu_secret"]);
		} finally {
			console.error = error;
			await harness.shutdown();
		}
		// A runtime with no per-account list offers none either.
		let older = createCopilotSdk({ credentials: () => "ghu_test", connect: stubRuntimeSource });
		console.error = () => {};
		try {
			expect(await older.catalog("ghu_owner", undefined)).toBeUndefined();
		} finally {
			console.error = error;
			await older.shutdown();
		}
	});

	it("opens a turn's session on its thinking level only where the model it runs lists that effort", async () => {
		let { source } = listing(async () => ({ models }));
		let create = source.client.createSession.bind(source.client);
		source.client.createSession = async config => {
			if (config.model === "gone") {
				throw new Error(
					'Request session.create failed with message: Model "gone" is not available.',
				);
			}
			return create(config);
		};
		let harness = createCopilotSdk({ credentials: () => "ghu_test", connect: () => source });
		let opened = async (model: string, thinkingLevel?: string) => {
			let session = await harness.doStart({
				sessionId: crypto.randomUUID(),
				sandboxSession: { defaultWorkingDirectory: "/tmp" } as never,
				sessionWorkDir: "/tmp",
			});
			let control = await session.doPromptTurn({
				prompt: "hello",
				model,
				tools: [],
				skills: [],
				emit: () => {},
				...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
			} as PlannerTurn);
			await control.done;
			await session.doDestroy();
			return source.sessions.at(-1)!.config;
		};
		try {
			expect((await opened("claude-sonnet-4.5", "high")).reasoningEffort).toBe("high");
			expect(await opened("claude-sonnet-4.5", "medium")).not.toHaveProperty("reasoningEffort");
			expect(await opened("claude-sonnet-4.5")).not.toHaveProperty("reasoningEffort");
			// The default the session falls back on is asked again: it lists `medium`, not `high`.
			expect(await opened("gone", "high")).not.toHaveProperty("reasoningEffort");
			let fellBack = await opened("gone", "medium");
			expect(fellBack.model).toBe("gpt-6.1-sol");
			expect(fellBack.reasoningEffort).toBe("medium");
		} finally {
			await harness.shutdown();
		}
	});
});
