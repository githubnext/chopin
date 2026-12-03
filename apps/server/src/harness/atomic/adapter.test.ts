import { expect, test } from "bun:test";

import {
	ATOMIC_DEFAULT_SYSTEM_PROMPT,
	ATOMIC_RESULT_INSTRUCTION,
	ATOMIC_RESULT_TOOL_NAME,
	atomicTurnExtension,
	createAtomicAdapter,
	FULL_PLANNER_TOOLS,
	hostLeak,
	inputParts,
	ownToolParts,
	PLANNER_WITHHELD_TOOLS,
	replyFailure,
	resolveModel,
	resultText,
	turnSystemPrompt,
	WRITING_TOOLS,
} from "./adapter";

import { ProviderFailure } from "../turn-errors";

import type { AgentSessionEvent, ExtensionAPI } from "@bastani/atomic";
import type { AtomicAuthMode, TurnPolicy } from "./adapter";

type Handler = (event: Record<string, unknown>) => unknown;

function fakeExtensionApi(policy: TurnPolicy) {
	let tools: { name: string; execute: (...args: unknown[]) => Promise<unknown> }[] = [];
	let handlers = new Map<string, Handler>();
	let active: string[] = [];
	let api = {
		registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
			tools.push(tool);
		},
		on(event: string, handler: Handler) {
			handlers.set(event, handler);
		},
		setActiveTools(names: string[]) {
			active = [...names];
		},
	};
	atomicTurnExtension(policy)(api as unknown as ExtensionAPI);
	return {
		tools,
		get active() {
			return active;
		},
		start: (systemPrompt?: string) =>
			handlers.get("before_agent_start")!({ type: "before_agent_start", systemPrompt }),
		call: (toolName: string, parentToolCallId?: string) =>
			handlers.get("tool_call")!({ type: "tool_call", toolName, parentToolCallId }),
	};
}

test("registers one result tool that terminates the turn and records its arguments", async () => {
	let policy: TurnPolicy = { hostNames: [], structured: true, systemPrompt: "System." };
	let atomic = fakeExtensionApi(policy);
	expect(atomic.tools.map(tool => tool.name)).toEqual([ATOMIC_RESULT_TOOL_NAME]);
	let result = await atomic.tools[0]!.execute("call-1", { answer: "yes" });
	expect(result).toMatchObject({ details: { answer: "yes" }, terminate: true });
	expect(policy.result).toEqual({ value: { answer: "yes" } });
});

test("applies a worker turn's tools and exact system prompt when the agent starts", () => {
	let policy: TurnPolicy = { hostNames: ["first_host"], structured: true, systemPrompt: "Plan." };
	let atomic = fakeExtensionApi(policy);
	expect(atomic.start()).toEqual({ systemPrompt: "Plan." });
	expect(atomic.active).toEqual(["first_host", ATOMIC_RESULT_TOOL_NAME]);

	policy.structured = false;
	policy.systemPrompt = `Plan.\n\nuser: ${ATOMIC_RESULT_INSTRUCTION}`;
	expect(atomic.start()).toEqual({ systemPrompt: policy.systemPrompt });
	expect(atomic.active).toEqual(["first_host"]);
});

test("blocks, for a worker, the result tool off structured turns and anything outside the turn", () => {
	let policy: TurnPolicy = { hostNames: ["first_host"], structured: false, systemPrompt: "S." };
	let atomic = fakeExtensionApi(policy);
	expect(atomic.call(ATOMIC_RESULT_TOOL_NAME)).toMatchObject({ block: true });
	expect(atomic.call("bash")).toMatchObject({ block: true });
	expect(atomic.call("first_host")).toBeUndefined();
	policy.structured = true;
	expect(atomic.call(ATOMIC_RESULT_TOOL_NAME)).toBeUndefined();
});

test("a Planner turn keeps Atomic's read-only tools and prompt but refuses the result tool on plain turns", () => {
	let policy: TurnPolicy = {
		full: true,
		hostNames: ["first_host"],
		structured: false,
		systemPrompt: "Plan.",
	};
	let atomic = fakeExtensionApi(policy);
	expect(atomic.start("Atomic.")).toEqual({ systemPrompt: "Atomic.\n\nPlan." });
	expect(atomic.active).toEqual([]);
	expect(atomic.call("read")).toBeUndefined();
	expect(atomic.call("first_host")).toBeUndefined();
	expect(atomic.call(ATOMIC_RESULT_TOOL_NAME)).toMatchObject({ block: true });
	policy.structured = true;
	expect(atomic.call(ATOMIC_RESULT_TOOL_NAME)).toBeUndefined();
});

test("a full Planner turn refuses Atomic's intercom however it is called", () => {
	let policy: TurnPolicy = {
		full: true,
		withheld: PLANNER_WITHHELD_TOOLS,
		hostNames: ["tell_chat_planner"],
		structured: false,
		systemPrompt: "Plan.",
	};
	let atomic = fakeExtensionApi(policy);
	expect(atomic.call("intercom")).toMatchObject({
		block: true,
		reason: "intercom is not available to a Chopin Planner.",
	});
	expect(atomic.call("tell_chat_planner")).toBeUndefined();
	expect(atomic.call("read")).toBeUndefined();
});

test("a full Planner turn refuses every tool that writes, runs commands or starts agents, a script's call included", () => {
	let policy: TurnPolicy = {
		full: true,
		withheld: PLANNER_WITHHELD_TOOLS,
		hostNames: ["first_host"],
		structured: false,
		systemPrompt: "Plan.",
	};
	let atomic = fakeExtensionApi(policy);
	// Atomic hooks a codemode script's call as a model's, with its script's call as the parent.
	for (let name of WRITING_TOOLS) {
		expect(atomic.call(name), name).toMatchObject({
			block: true,
			reason: `${name} is not available to a Chopin Planner.`,
		});
		expect(atomic.call(name, "codemode-call"), name).toMatchObject({ block: true });
	}
	for (let name of [...FULL_PLANNER_TOOLS, "first_host", "operator_code_search"]) {
		expect(atomic.call(name, "codemode-call"), name).toBeUndefined();
	}
});

test("builds the system prompt from instructions and the structured response format", () => {
	expect(turnSystemPrompt(undefined, undefined)).toBe(ATOMIC_DEFAULT_SYSTEM_PROMPT);
	expect(turnSystemPrompt("", { type: "text" })).toBe(ATOMIC_DEFAULT_SYSTEM_PROMPT);
	expect(turnSystemPrompt("Summarize.", undefined)).toBe("Summarize.");
	let schema = { type: "object", properties: { answer: { type: "string" } } };
	let prompt = turnSystemPrompt("Summarize.", {
		type: "json",
		schema,
		description: "One answer.",
	});
	expect(prompt).toStartWith("Summarize.\n\n");
	expect(prompt).toContain(ATOMIC_RESULT_INSTRUCTION);
	expect(prompt).toContain("One answer.");
	expect(prompt).toContain(JSON.stringify(schema));
	expect(turnSystemPrompt(undefined, { type: "json" })).toStartWith(ATOMIC_RESULT_INSTRUCTION);
});

test("resolves provider/model exactly and never substitutes a default", () => {
	let known = new Map([
		["stub/stub-model", { provider: "stub", id: "stub-model" }],
		["anthropic/claude", { provider: "anthropic", id: "claude" }],
		["vercel-ai-gateway/anthropic/claude", {
			provider: "vercel-ai-gateway",
			id: "anthropic/claude",
		}],
	]);
	let runtime = {
		getModel: (provider: string, id: string) => known.get(`${provider}/${id}`) as never,
	};
	let auto = { auth: "auto" as AtomicAuthMode };
	let gateway = { auth: "ai-gateway" as AtomicAuthMode, providers: { stub: {} as never } };

	expect(resolveModel(runtime, auto, "anthropic/claude")).toMatchObject({ id: "claude" });
	expect(resolveModel(runtime, gateway, "vercel-ai-gateway/anthropic/claude"))
		.toMatchObject({ id: "anthropic/claude" });
	expect(resolveModel(runtime, gateway, "stub/stub-model")).toMatchObject({ id: "stub-model" });
	expect(() => resolveModel(runtime, auto, undefined)).toThrow("needs a model");
	for (let name of ["gpt-6-luna", "/claude", "stub/other", "anthropic/"]) {
		expect(() => resolveModel(runtime, auto, name))
			.toThrow(`Atomic does not recognize model ${name}`);
	}
	expect(() => resolveModel(runtime, gateway, "anthropic/claude"))
		.toThrow("HARNESS_AUTH ai-gateway allows only vercel-ai-gateway models, not anthropic/claude");
});

test("reports every way a built worker session exceeds the turn", () => {
	function session(options: {
		tools?: string[];
		agentsFiles?: number;
		skills?: number;
		prompts?: number;
		append?: string[];
		systemPrompt?: string;
	}) {
		return {
			getAllTools: () =>
				(options.tools ?? ["first_host", ATOMIC_RESULT_TOOL_NAME]).map(name => ({ name })),
			resourceLoader: {
				getAgentsFiles: () => ({ agentsFiles: Array(options.agentsFiles ?? 0) }),
				getSkills: () => ({ skills: Array(options.skills ?? 0) }),
				getPrompts: () => ({ prompts: Array(options.prompts ?? 0) }),
				getAppendSystemPrompt: () => options.append ?? [],
				getSystemPrompt: () => options.systemPrompt ?? ATOMIC_DEFAULT_SYSTEM_PROMPT,
			},
		} as never;
	}
	expect(hostLeak(session({}), 1, ["first_host"])).toBeUndefined();
	expect(hostLeak(session({}), 6, ["first_host"])).toBe("6 extensions");
	expect(hostLeak(session({ tools: ["first_host", ATOMIC_RESULT_TOOL_NAME, "bash"] }), 1, [
		"first_host",
	])).toBe(`tools first_host, ${ATOMIC_RESULT_TOOL_NAME}, bash`);
	expect(hostLeak(
		session({ agentsFiles: 1, skills: 2, prompts: 1, append: ["x"], systemPrompt: "Host" }),
		1,
		["first_host"],
	)).toBe(
		"context files; skills; prompt templates; appended system prompts; a host system prompt",
	);
});

test("declares no built-ins and refuses an undefined auth mode", () => {
	let harness = createAtomicAdapter({ auth: "ai-gateway" });
	expect(harness.harnessId).toBe("atomic");
	expect(harness.builtinTools).toEqual({});
	expect(harness.supportsBuiltinToolFiltering).toBe(true);
	expect(() => createAtomicAdapter({ auth: "direct" as AtomicAuthMode }))
		.toThrow("HARNESS_AUTH direct is not a supported atomic authentication mode");
	expect(() => createAtomicAdapter({ auth: undefined as unknown as AtomicAuthMode }))
		.toThrow("is not a supported atomic authentication mode");
});

function event(value: Record<string, unknown>): AgentSessionEvent {
	return value as unknown as AgentSessionEvent;
}

test("translates a builtin tool's start, partial output and end into provider-executed parts", () => {
	let own = { toolCallId: "c1", toolName: "bash" };
	expect(ownToolParts(event({ type: "tool_execution_start", ...own, args: { command: "ls" } }), []))
		.toEqual([{
			type: "tool-call",
			...own,
			input: '{"command":"ls"}',
			providerExecuted: true,
			dynamic: true,
		}]);
	let partial = { content: [{ type: "text", text: "a.ts" }], details: {} };
	expect(
		ownToolParts(
			event({ type: "tool_execution_update", ...own, args: {}, partialResult: partial }),
			[],
		),
	)
		.toEqual([{ type: "tool-result", ...own, result: "a.ts", preliminary: true, dynamic: true }]);
	expect(
		ownToolParts(
			event({ type: "tool_execution_end", ...own, result: "boom", isError: true }),
			[],
		),
	).toEqual([{ type: "tool-result", ...own, result: "boom", isError: true, dynamic: true }]);
});

test("keeps the images a builtin tool made for Chat, but not a file the Planner read", () => {
	let image = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
	let made = { content: [{ type: "text", text: "Image saved to /tmp/a.png" }, image], details: {} };
	let end = (toolName: string) =>
		event({ type: "tool_execution_end", toolCallId: "c1", toolName, result: made, isError: false });
	expect(ownToolParts(end("codemode"), [])).toEqual([{
		type: "tool-result",
		toolCallId: "c1",
		toolName: "codemode",
		result: { content: made.content },
		isError: false,
		dynamic: true,
	}]);
	expect(ownToolParts(end("read"), [])).toEqual([{
		type: "tool-result",
		toolCallId: "c1",
		toolName: "read",
		result: "Image saved to /tmp/a.png",
		isError: false,
		dynamic: true,
	}]);
	let update = event({
		type: "tool_execution_update",
		toolCallId: "c1",
		toolName: "codemode",
		args: {},
		partialResult: made,
	});
	expect(ownToolParts(update, [])).toEqual([{
		type: "tool-result",
		toolCallId: "c1",
		toolName: "codemode",
		result: "Image saved to /tmp/a.png",
		preliminary: true,
		dynamic: true,
	}]);
});

test("leaves host tools, the result tool and nested calls to their own rows", () => {
	let start = (extra: Record<string, unknown>) =>
		event({ type: "tool_execution_start", toolCallId: "c1", args: {}, ...extra });
	expect(ownToolParts(start({ toolName: "read_plan" }), ["read_plan"])).toEqual([]);
	expect(ownToolParts(start({ toolName: ATOMIC_RESULT_TOOL_NAME }), [])).toEqual([]);
	expect(ownToolParts(start({ toolName: "bash", parentToolCallId: "p" }), [])).toEqual([]);
	expect(ownToolParts(event({ type: "turn_start" }), [])).toEqual([]);
});

test("streams a tool call's input from its first token, marking only Atomic's own tools", () => {
	let inputs = new Map<number, string>();
	let partial = (name: string) => ({ content: [{ type: "toolCall", id: "c1", name }] });
	let update = (value: Record<string, unknown>) => value as Parameters<typeof inputParts>[0];
	let start = update({ type: "toolcall_start", contentIndex: 0, partial: partial("bash") });
	expect(inputParts(start, inputs, ["read_plan"], true)).toEqual([
		{ type: "tool-input-start", id: "c1", toolName: "bash", providerExecuted: true, dynamic: true },
	]);
	expect(
		inputParts(update({ type: "toolcall_delta", contentIndex: 0, delta: "{" }), inputs, [], true),
	)
		.toEqual([{ type: "tool-input-delta", id: "c1", delta: "{" }]);
	expect(inputParts(update({ type: "toolcall_end", contentIndex: 0 }), inputs, [], true))
		.toEqual([{ type: "tool-input-end", id: "c1" }]);
	let host = update({
		type: "toolcall_start",
		contentIndex: 1,
		partial: {
			content: [undefined, { type: "toolCall", id: "c2", name: "read_plan" }],
		},
	});
	expect(inputParts(host, inputs, ["read_plan"], false)).toEqual([
		{ type: "tool-input-start", id: "c2", toolName: "read_plan" },
	]);
});

test("an isolated session never streams the input of a tool it does not offer", () => {
	let start = {
		type: "toolcall_start",
		contentIndex: 0,
		partial: { content: [{ type: "toolCall", id: "c1", name: "bash" }] },
	} as unknown as Parameters<typeof inputParts>[0];
	expect(inputParts(start, new Map(), ["read_plan"], false)).toEqual([]);
});

test("reads a tool result's text content, else its JSON", () => {
	expect(resultText({ content: [{ type: "text", text: "one" }, { type: "text", text: "two" }] }))
		.toBe("one\ntwo");
	expect(resultText({ details: { a: 1 } })).toBe('{"details":{"a":1}}');
	expect(resultText("plain")).toBe("plain");
});

test("a reply its provider failed is told by Atomic's status, the Planner's own model and the wait's end; one Atomic aborted keeps no wait", () => {
	let now = Date.UTC(2026, 11, 3, 15, 0);
	let model = { provider: "limited", id: "model" };
	let failed = replyFailure(
		{
			stopReason: "error",
			errorMessage: "Provider rate limit reached (HTTP 429).",
			retryAfterMs: 70_000,
			diagnostics: [
				{ type: "tool_failure", details: { status: 500 } },
				// A status no HTTP answer has never hides the one that follows.
				{ type: "provider_response_failure", details: { status: 0 } },
				{ type: "provider_response_failure", details: { status: 429 } },
			],
		},
		model,
		now,
	);
	expect(failed).toBeInstanceOf(ProviderFailure);
	expect(failed.message).toBe("Provider rate limit reached (HTTP 429).");
	expect((failed as ProviderFailure).facts).toEqual({
		status: 429,
		provider: "limited",
		model: "model",
		retryAt: now + 70_000,
	});
	// Its words, which logs keep, have the credentials a provider echoes masked.
	let key = ["sk", "proj", "abcdefghijklmnop0123"].join("-");
	let refused = replyFailure(
		{ stopReason: "error", errorMessage: `401: Incorrect API key provided: ${key}` },
		model,
		now,
	);
	expect(refused.message).toStartWith("401: Incorrect API key provided:");
	expect(refused.message).not.toContain(key);
	// Atomic's own abort is no provider's failure, whatever wait its reply still carries.
	let aborted = replyFailure(
		{ stopReason: "aborted", errorMessage: "Request was aborted.", retryAfterMs: 70_000 },
		model,
		now,
	);
	expect(aborted).not.toBeInstanceOf(ProviderFailure);
	expect(aborted.message).toBe("Request was aborted.");
	expect(aborted).not.toHaveProperty("retryAt");
});
