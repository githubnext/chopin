import { describe, expect, it } from "bun:test";

import { agentUrl, WIRE } from "./client";
import {
	AGENT_FEATURES,
	AGENT_FEATURES_HEADER,
	AGENT_PATH,
	AGENT_SUBPROTOCOL,
	AGENT_VERSION,
	AI_LAUNCH_HEADER,
	encodeMessage,
	LINK_CLOSE,
	MAX_LINK_ATTACHMENT_BYTES,
	MAX_LINK_MESSAGE_BYTES,
	MAX_LINK_NOTE_LENGTH,
	MAX_TURN_REATTACH_MS,
	parseClientMessage,
	parseServerMessage,
	RESTART_RESUME_RETRY_MS,
	toolErrorSchema,
	usableCatalog,
} from "./protocol";

import type { ClientMessage, ServerMessage, ServerMessageOf } from "./protocol";

describe("Agent connection messages", () => {
	it("accepts each client message the protocol declares", () => {
		let messages = [
			{ type: "attach", version: AGENT_VERSION, document: "https://chopin.test/o/r/d" },
			{ type: "started", session: "s" },
			{ type: "tools", session: "s", turn: "t", names: ["read"] },
			{ type: "part", session: "s", turn: "t", part: { type: "text-delta", id: "a", delta: "hi" } },
			{
				type: "part",
				session: "s",
				turn: "t",
				part: {
					type: "tool-call",
					toolCallId: "c",
					toolName: "read",
					input: "{}",
					providerExecuted: true,
				},
			},
			{
				type: "part",
				session: "s",
				turn: "t",
				part: {
					type: "finish",
					finishReason: { unified: "stop" },
					totalUsage: { inputTokens: {}, outputTokens: {} },
				},
			},
			{
				type: "host-tool-call",
				session: "s",
				turn: "t",
				toolCallId: "c",
				toolName: "read_plan",
				input: "{}",
			},
			{ type: "turn-end", session: "s", turn: "t", status: "aborted" },
			{
				type: "input-request",
				request: "r",
				session: "s",
				input: {
					method: "questionnaire",
					params: {
						questions: [{
							header: "H",
							question: "Q?",
							options: [{ label: "A", description: "" }],
						}],
					},
				},
			},
			{ type: "input-cancel", request: "r" },
			{ type: "control-result", request: "r", ok: false, message: "no" },
			{ type: "detach" },
		];
		for (let message of messages) {
			expect(parseClientMessage(JSON.stringify(message))).toEqual({ ok: true, message } as never);
		}
	});

	it("takes what a client says of saving its last turn, and of a session held elsewhere", () => {
		let messages = [
			{ type: "flushed", session: "s", turn: "t", flushed: true, snapshot: null },
			{ type: "flushed", session: "s", turn: "t", flushed: true, snapshot: "snap-1" },
			{
				type: "flushed",
				session: "s",
				turn: "t",
				flushed: true,
				generation: 7,
				attestation: { v: 1, keyId: "holder", payload: "signed", signature: "proof" },
			},
			{
				type: "flushed",
				session: "s",
				turn: "t",
				flushed: false,
				omitted: [
					{ reason: "over-file-cap", path: "assets/video.mp4", bytes: 9_000_000 },
					{ reason: "unpushed-submodule-commit", path: "vendor/lib", commits: 2 },
					{ reason: "uncaptured" },
				],
			},
			{
				type: "start-failed",
				session: "s",
				message: "The Planner's session is still open on another machine",
				code: "session-held",
			},
		];
		for (let message of messages) {
			expect(parseClientMessage(JSON.stringify(message))).toEqual({ ok: true, message } as never);
		}
		// At most 32 things left out, each with a short reason; nothing else is said of a turn.
		let many = Array.from({ length: 33 }, () => ({ reason: "snapshot-ignore" }));
		for (
			let wrong of [
				{ type: "flushed", session: "s", turn: "t", flushed: false, omitted: many },
				{
					type: "flushed",
					session: "s",
					turn: "t",
					flushed: false,
					omitted: [{ reason: "x".repeat(65) }],
				},
				{ type: "flushed", session: "s", turn: "t", flushed: true, sha: "abc" },
				{ type: "start-failed", session: "s", message: "no", code: "busy" },
			]
		) {
			expect(parseClientMessage(JSON.stringify(wrong)).ok).toBe(false);
		}
	});

	it("accepts the block a question concerns without changing the connection version", () => {
		let message = {
			type: "input-request" as const,
			request: "r",
			session: "s",
			block: { index: 3, digest: `sha256:${"a".repeat(64)}` },
			input: { method: "confirm" as const, title: "Ship?", message: "Now." },
		};
		expect(parseClientMessage(JSON.stringify(message))).toEqual({ ok: true, message });
		for (
			let block of [
				{ index: -1, digest: message.block.digest },
				{ index: 1.5, digest: message.block.digest },
				{ index: 3, digest: "sha256:short" },
				{ index: 3, digest: message.block.digest, extra: true },
			]
		) {
			expect(parseClientMessage(JSON.stringify({ ...message, block }))).toMatchObject({
				ok: false,
			});
		}
	});

	it("knows no run reports or run control: a client's runs and a server's stop or resume are malformed", () => {
		for (
			let message of [
				{ type: "runs", session: "s", active: [], paused: [], cards: [] },
				{
					type: "input-request",
					request: "r",
					session: "s",
					workflowRunId: "run",
					input: { method: "confirm", title: "Ship?", message: "Now." },
				},
			]
		) {
			expect(parseClientMessage(JSON.stringify(message))).toMatchObject({
				ok: false,
				code: "malformed-message",
			});
		}
		for (let type of ["stop", "resume"]) {
			expect(parseServerMessage(JSON.stringify({ type, request: "r", session: "s" })))
				.toMatchObject({ ok: false });
		}
		expect(Object.values(AGENT_FEATURES)).not.toContain("run-stage-deltas");
	});

	it("lets attached name the features a client asked for, without changing the version", () => {
		let attached = {
			type: "attached" as const,
			version: AGENT_VERSION,
			document: { id: "d", title: "T", repository: "o/r" },
			features: [AGENT_FEATURES.decisionOptionPreviews],
		};
		expect(AGENT_FEATURES.decisionOptionPreviews).toBe("decision-option-previews");
		expect(AGENT_FEATURES_HEADER).toBe("chopin-agent-features");
		expect(parseServerMessage(encodeMessage(attached))).toEqual({ ok: true, message: attached });
		expect(parseServerMessage(encodeMessage({ ...attached, features: ["has space"] })))
			.toMatchObject({ ok: false });
	});

	it("refuses text that is not JSON, binary frames, unknown types, and undeclared fields", () => {
		for (
			let raw of [
				"{",
				new Uint8Array([123, 125]),
				JSON.stringify({ type: "unknown" }),
				JSON.stringify({ type: "detach", extra: true }),
				JSON.stringify({ type: "started", session: "" }),
				JSON.stringify({ type: "started", session: "x".repeat(129) }),
				JSON.stringify({
					type: "part",
					session: "s",
					turn: "t",
					part: { type: "tool-call", toolCallId: "c", toolName: "read", input: "{}" },
				}),
				JSON.stringify({
					type: "part",
					session: "s",
					turn: "t",
					part: { type: "raw", rawValue: 1 },
				}),
			]
		) {
			expect(parseClientMessage(raw)).toMatchObject({ ok: false, code: "malformed-message" });
		}
	});

	it("refuses a message over the size limit before parsing it", () => {
		let raw = JSON.stringify({ type: "detach", padding: "x".repeat(MAX_LINK_MESSAGE_BYTES) });
		expect(parseClientMessage(raw)).toMatchObject({ ok: false, code: "message-too-large" });
		let wide = JSON.stringify({
			type: "part",
			session: "s",
			turn: "t",
			part: { type: "text-delta", id: "a", delta: "é".repeat(MAX_LINK_MESSAGE_BYTES / 2) },
		});
		expect(wide.length).toBeLessThan(MAX_LINK_MESSAGE_BYTES);
		expect(parseClientMessage(wide)).toMatchObject({ ok: false, code: "message-too-large" });
		expect(encodeMessage({ type: "destroy", session: "s".repeat(MAX_LINK_MESSAGE_BYTES) }))
			.toBeUndefined();
	});

	it("round-trips server messages and states its version", () => {
		let message = {
			type: "turn" as const,
			session: "s",
			turn: "t",
			prompt: "plan",
			tools: [{ name: "read_plan", inputSchema: { type: "object" } }],
			responseFormat: { type: "json" as const, schema: { type: "object" } },
		};
		expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
		expect(parseServerMessage(encodeMessage({
			type: "attached",
			version: AGENT_VERSION,
			document: { id: "d", title: "T", repository: "o/r" },
		}))).toMatchObject({ ok: true });
	});

	it("carries a structured tool error in a failed tool-result and recognises its envelope", () => {
		let error = {
			error: {
				code: "no-repository-credential",
				kind: "NoRepositoryCredential",
				message: "No credential can read this repository.",
			},
		};
		let message = {
			type: "part" as const,
			session: "s",
			turn: "t",
			part: {
				type: "tool-result" as const,
				toolCallId: "c",
				toolName: "read",
				result: error,
				isError: true,
			},
		};
		expect(parseClientMessage(encodeMessage(message))).toEqual({ ok: true, message });
		expect(toolErrorSchema.parse(error)).toEqual(error);
		let plain = { error: { code: "stale-revision", message: "The document moved on." } };
		expect(toolErrorSchema.parse(plain)).toEqual(plain);
		let dotted = {
			error: { code: `E.clone_1-${"x".repeat(118)}`, kind: "Git.Timeout", message: "m" },
		};
		expect(toolErrorSchema.parse(dotted)).toEqual(dotted);
	});

	it("refuses a malformed tool error envelope but keeps any JSON as a tool result", () => {
		for (
			let malformed of [
				{ error: "plain text" },
				{ error: { message: "No code." } },
				{ error: { code: "", message: "Empty code." } },
				{ error: { code: "x".repeat(129), message: "Long code." } },
				{ error: { code: "c", message: "" } },
				{ error: { code: "c", message: "x".repeat(MAX_LINK_NOTE_LENGTH + 1) } },
				{ error: { code: "c", kind: 3, message: "Numeric kind." } },
				{ error: { code: "c", message: "Extra field.", stack: "at x" } },
				{ error: { code: "c", message: "Extra sibling." }, details: {} },
				{ error: { code: '{"token=abc":0}', message: "JSON code." } },
				{ error: { code: "c", kind: '{"token=abc":0}', message: "JSON kind." } },
				{ error: { code: "password: x", message: "Assignment code." } },
				{ error: { code: "c", kind: "token=abc", message: "Assignment kind." } },
				{ error: { code: "no credential", message: "Spaced code." } },
				{ error: { code: "c", kind: "Bearer x", message: "Spaced kind." } },
				{ error: { code: "-leading", message: "Leading punctuation." } },
				{ error: { code: "__proto__", message: "Leading underscore." } },
				{ error: { code: "line\u2028break", message: "Line separator." } },
			]
		) {
			expect(toolErrorSchema.safeParse(malformed).success).toBe(false);
			expect(parseClientMessage(JSON.stringify({
				type: "part",
				session: "s",
				turn: "t",
				part: { type: "tool-result", toolCallId: "c", toolName: "read", result: malformed },
			}))).toMatchObject({ ok: true });
		}
	});

	it("gives the wire-only client the same constants the server enforces", async () => {
		expect([AGENT_PATH, AGENT_SUBPROTOCOL]).toEqual(["/api/v1/agent", "chopin.agent.v1"]);
		expect(AGENT_SUBPROTOCOL).toBe(`chopin.agent.v${AGENT_VERSION}`);
		expect(WIRE).toEqual({
			path: AGENT_PATH,
			subprotocol: AGENT_SUBPROTOCOL,
			version: AGENT_VERSION,
			maxMessageBytes: MAX_LINK_MESSAGE_BYTES,
			maxNoteLength: MAX_LINK_NOTE_LENGTH,
			malformedClose: 4400,
			featuresHeader: AGENT_FEATURES_HEADER,
			decisionOptionPreviews: AGENT_FEATURES.decisionOptionPreviews,
			resumableSessions: AGENT_FEATURES.resumableSessions,
			restartNotice: AGENT_FEATURES.restartNotice,
			capabilityCatalog: AGENT_FEATURES.capabilityCatalog,
			attachments: AGENT_FEATURES.attachments,
			sessionForks: AGENT_FEATURES.sessionForks,
			steerTurn: AGENT_FEATURES.steerTurn,
			steerUnsent: AGENT_FEATURES.steerUnsent,
			retryTurn: AGENT_FEATURES.retryTurn,
			sessionChoice: AGENT_FEATURES.sessionChoice,
			aiCredentials: AGENT_FEATURES.aiCredentials,
			aiCatalog: AGENT_FEATURES.aiCatalog,
			catalogLaunches: AGENT_FEATURES.catalogLaunches,
			accountIds: AGENT_FEATURES.accountIds,
			turnHandover: AGENT_FEATURES.turnHandover,
			turnReattach: AGENT_FEATURES.turnReattach,
			maxTurnReattachMs: MAX_TURN_REATTACH_MS,
			turnLaunches: AGENT_FEATURES.turnLaunches,
			portableIdle: AGENT_FEATURES.portableIdle,
			aiLaunchHeader: AI_LAUNCH_HEADER,
			restartResumeRetryMs: RESTART_RESUME_RETRY_MS,
		});
		expect(AGENT_FEATURES.restartNotice).toBe("restart-notice");
		expect(LINK_CLOSE.restarting).toBe(1012);
		let source = await Bun.file(new URL("./client.ts", import.meta.url)).text();
		let imports = [...source.matchAll(/^import\s+(type\s+)?/gm)];
		expect(imports.every(match => match[1])).toBe(true);
	});

	it("carries a person's message for the running turn as a steer, named by its request", () => {
		expect(AGENT_FEATURES.steerTurn).toBe("steer-turn");
		let steer = {
			type: "steer",
			request: "r",
			session: "s",
			turn: "t",
			prompt: "@bo: also X",
		} as const;
		expect(parseServerMessage(encodeMessage(steer))).toEqual({ ok: true, message: steer });
		for (let missing of ["request", "session", "turn", "prompt"]) {
			let { [missing]: _, ...rest } = steer as Record<string, unknown>;
			expect(parseServerMessage(JSON.stringify(rest))).toMatchObject({ ok: false });
		}
		expect(parseServerMessage(JSON.stringify({ ...steer, extra: 1 }))).toMatchObject({ ok: false });
		// Only the server steers: a client that sends one is malformed.
		expect(parseClientMessage(JSON.stringify(steer))).toMatchObject({ ok: false });
	});

	it("lets a refused steer say nothing of it reached the turn, with steer-unsent, and nothing else", () => {
		expect(AGENT_FEATURES.steerUnsent).toBe("steer-unsent");
		let refused = {
			type: "control-result",
			request: "r",
			ok: false,
			message: "The turn has ended.",
			unsent: true,
		} as const;
		expect(parseClientMessage(encodeMessage(refused))).toEqual({ ok: true, message: refused });
		expect(parseClientMessage(JSON.stringify({ ...refused, unsent: false }))).toMatchObject({
			ok: false,
		});
	});

	it("may name the document's chosen model and level on a session's start or fork, as strings", () => {
		expect(AGENT_FEATURES.sessionChoice).toBe("session-choice");
		for (
			let message of [
				{
					type: "start",
					session: "s",
					mode: "planner",
					model: "acme/large",
					thinkingLevel: "xhigh",
				},
				{
					type: "fork",
					session: "s",
					mode: "planner",
					from: { session: "p" },
					model: "acme/large",
				},
				{ type: "start", session: "s", mode: "isolated", thinkingLevel: "low" },
			] as const
		) {
			expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
			expect(parseServerMessage(JSON.stringify({ ...message, model: 1 }))).toMatchObject({
				ok: false,
			});
		}
	});

	it("hands a session its AI launch on start and fork, and replaces it with `ai`", () => {
		expect(AGENT_FEATURES.aiCredentials).toBe("ai-credentials");
		let ai = {
			launch: "chopin_launch_x",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "openai",
				baseUrl: "https://chopin.example/api/v1/ai/openai/v1",
				placeholder: "chopin_ai_x",
				keyVariable: "OPENAI_API_KEY",
			}],
			withheld: [{ provider: "github-copilot", reason: "no-copilot-access" }],
		};
		let ended = { providers: [], withheld: [] };
		for (
			let message of [
				{ type: "start", session: "s", mode: "planner", ai },
				{ type: "fork", session: "s", mode: "planner", from: { session: "p" }, ai },
				{ type: "ai", session: "s", ai },
				{ type: "ai", session: "s", ai: ended },
			] as const
		) {
			expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
		}
		let shellWord = {
			...ai,
			providers: [{ ...ai.providers[0]!, keyVariable: "OPENAI_API_KEY=1" }],
		};
		for (let wrong of [shellWord, { ...ai, extra: 1 }, { providers: [] }]) {
			expect(parseServerMessage(JSON.stringify({ type: "ai", session: "s", ai: wrong })))
				.toMatchObject({ ok: false });
		}
		// Only the server hands out grants.
		expect(parseClientMessage(JSON.stringify({ type: "ai", session: "s", ai }))).toMatchObject({
			ok: false,
		});
	});

	it("lets a client ask once for the link's catalog grants, which the server hands in `ai-catalog`", () => {
		expect(AGENT_FEATURES.aiCatalog).toBe("ai-catalog");
		let ai = {
			launch: "chopin_launch_c",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "github-copilot",
				baseUrl: "https://chopin.example/api/v1/ai/github-copilot",
				placeholder: "chopin_ai_c",
				keyVariable: "COPILOT_GITHUB_TOKEN",
			}],
			withheld: [],
		};
		let ask = { type: "ai-catalog" } as const;
		expect(parseClientMessage(encodeMessage(ask))).toEqual({ ok: true, message: ask });
		expect(parseClientMessage(JSON.stringify({ ...ask, session: "s" }))).toMatchObject({
			ok: false,
		});
		for (let grants of [ai, { providers: [], withheld: [] }]) {
			let message = { type: "ai-catalog", ai: grants } as const;
			expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
		}
		expect(parseServerMessage(JSON.stringify({ type: "ai-catalog" }))).toMatchObject({ ok: false });
		expect(parseServerMessage(JSON.stringify({ type: "ai-catalog", session: "s", ai })))
			.toMatchObject({ ok: false });
		// A client never hands out grants.
		expect(parseClientMessage(JSON.stringify({ type: "ai-catalog", ai }))).toMatchObject({
			ok: false,
		});
	});

	it("names a catalog launch in `ai-catalog`, and the one a `capabilities` report was listed through", () => {
		expect(AGENT_FEATURES.catalogLaunches).toBe("catalog-launches");
		let handed: ServerMessage = {
			type: "ai-catalog",
			ai: { providers: [], withheld: [] },
			catalogLaunch: "c-1",
		};
		expect(parseServerMessage(encodeMessage(handed))).toEqual({ ok: true, message: handed });
		let report: ClientMessage = {
			type: "capabilities",
			catalog: { models: { available: [{ id: "acme/large", name: "Large" }] } },
			catalogLaunch: "c-1",
		};
		expect(parseClientMessage(encodeMessage(report))).toEqual({ ok: true, message: report });
		for (let wrong of ["", "c".repeat(129), 1]) {
			expect(parseServerMessage(JSON.stringify({ ...handed, catalogLaunch: wrong })))
				.toMatchObject({ ok: false });
			expect(parseClientMessage(JSON.stringify({ ...report, catalogLaunch: wrong })))
				.toMatchObject({ ok: false });
		}
	});

	it("names each grant's account connection in `account`, an opaque id of 1 to 43 base64url characters, and reads a grant without one as before", () => {
		expect(AGENT_FEATURES.accountIds).toBe("account-ids");
		let named = {
			launch: "chopin_launch_x",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "openai",
				baseUrl: "https://chopin.example/api/v1/ai/openai/v1",
				placeholder: "chopin_ai_x",
				keyVariable: "OPENAI_API_KEY",
				account: "Qm9_-hY2Zz1wQ2xx3Ae0Lw",
			}],
			withheld: [],
		};
		for (
			let message of [
				{ type: "start", session: "s", mode: "planner", ai: named },
				{ type: "ai", session: "s", ai: named },
				{ type: "ai-catalog", ai: named, catalogLaunch: "c-1" },
			] as const
		) {
			expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
		}
		let grant = named.providers[0]!;
		for (let account of ["a", "A".repeat(43)]) {
			let ai = { ...named, providers: [{ ...grant, account }] };
			expect(parseServerMessage(JSON.stringify({ type: "ai", session: "s", ai })))
				.toMatchObject({ ok: true });
		}
		for (let account of ["", "A".repeat(44), "a+b/c=", "has space", 1, null]) {
			let ai = { ...named, providers: [{ ...grant, account }] };
			expect(parseServerMessage(JSON.stringify({ type: "ai", session: "s", ai })))
				.toMatchObject({ ok: false });
		}
		// A grant without the feature names no account and is read as before.
		let { account: _, ...unnamed } = grant;
		let plain: ServerMessage = { type: "ai", session: "s", ai: { ...named, providers: [unnamed] } };
		expect(parseServerMessage(encodeMessage(plain))).toEqual({ ok: true, message: plain });
	});

	it("names a session grant's person in `payer`, an opaque id of 1 to 64 base64url characters, and reads a grant without one as nobody's", () => {
		expect(AGENT_FEATURES.turnLaunches).toBe("turn-launches");
		let grant = {
			launch: "chopin_launch_x",
			expiresAt: 1_700_000_000_000,
			providers: [{
				provider: "openai",
				baseUrl: "https://chopin.example/api/v1/ai/openai/v1",
				placeholder: "chopin_ai_x",
				keyVariable: "OPENAI_API_KEY",
			}],
			withheld: [],
		};
		for (let payer of ["a", "Qm9_-hY2Zz1wQ2xx3Ae0Lw", "A".repeat(64)]) {
			for (
				let message of [
					{ type: "start", session: "s", mode: "planner", ai: { ...grant, payer } },
					{ type: "ai", session: "s", ai: { ...grant, payer } },
				] as const
			) {
				expect(parseServerMessage(encodeMessage(message))).toEqual({ ok: true, message });
			}
		}
		for (let payer of ["", "A".repeat(65), "a+b/c=", "has space", 1, null]) {
			expect(
				parseServerMessage(JSON.stringify({ type: "ai", session: "s", ai: { ...grant, payer } })),
			)
				.toMatchObject({ ok: false });
		}
		let nobody: ServerMessage = { type: "ai", session: "s", ai: { providers: [], withheld: [] } };
		expect(parseServerMessage(encodeMessage(nobody))).toEqual({ ok: true, message: nobody });
		// `attached` names the link's own person the same way.
		let attached: ServerMessage = {
			type: "attached",
			version: 1,
			document: { id: "d", title: "Plan", repository: "octo/app" },
			features: ["turn-launches"],
			payer: "Qm9_-hY2Zz1wQ2xx3Ae0Lw",
		};
		expect(parseServerMessage(encodeMessage(attached))).toEqual({ ok: true, message: attached });
		expect(parseServerMessage(JSON.stringify({ ...attached, payer: "a+b" }))).toMatchObject({
			ok: false,
		});
	});

	it("names the Chat message a turn answers, and a retry of it as `true` or nothing", () => {
		expect(AGENT_FEATURES.retryTurn).toBe("retry-turn");
		let turn: ServerMessage = {
			type: "turn",
			session: "s",
			turn: "t",
			prompt: "@ana: Hey there!",
			message: "m",
			retry: true,
			tools: [],
		};
		expect(parseServerMessage(encodeMessage(turn))).toEqual({ ok: true, message: turn });
		let { message: _, retry: __, ...plain } = turn as ServerMessageOf<"turn">;
		expect(parseServerMessage(encodeMessage(plain))).toEqual({ ok: true, message: plain });
		expect(parseServerMessage(JSON.stringify({ ...turn, retry: false }))).toMatchObject({
			ok: false,
		});
		expect(parseServerMessage(JSON.stringify({ ...turn, message: "" }))).toMatchObject({
			ok: false,
		});
	});

	it("marks a refusal as worth retrying only when the server says so", () => {
		let transient = { type: "refused", code: "unavailable", message: "x", retry: true } as const;
		expect(parseServerMessage(encodeMessage(transient))).toEqual({ ok: true, message: transient });
		expect(parseServerMessage(JSON.stringify({ ...transient, retry: false }))).toMatchObject({
			ok: false,
		});
		expect(
			parseServerMessage(
				JSON.stringify({ type: "refused", code: "planner-attached", message: "x" }),
			),
		)
			.toMatchObject({ ok: true });
	});

	it("tells a client when a new process is expected, with a whole number of milliseconds", () => {
		let restarting = { type: "restarting", reconnectWithinMs: 10_000 } as const;
		expect(parseServerMessage(encodeMessage(restarting))).toEqual({
			ok: true,
			message: restarting,
		});
		for (let reconnectWithinMs of [-1, 1.5, "10", undefined]) {
			expect(parseServerMessage(JSON.stringify({ type: "restarting", reconnectWithinMs })))
				.toMatchObject({ ok: false });
		}
	});

	it("carries a client's acknowledgement of an answer by its request, and no more", () => {
		expect(parseClientMessage(encodeMessage({ type: "input-received", request: "r1" })))
			.toEqual({ ok: true, message: { type: "input-received", request: "r1" } });
		for (let message of [{ type: "input-received" }, { type: "input-received", request: "" }]) {
			expect(parseClientMessage(JSON.stringify(message))).toMatchObject({ ok: false });
		}
		expect(parseClientMessage(JSON.stringify({ type: "input-received", request: "r", extra: 1 })))
			.toMatchObject({ ok: false });
	});

	it("carries the sessions a resuming client holds, each with the requests it still waits on", () => {
		let held = [{ session: "s1", requests: ["r1", "r2"] }, { session: "s2", requests: [] }];
		expect(AGENT_FEATURES.resumableSessions).toBe("resumable-sessions");
		expect(parseClientMessage(encodeMessage({ type: "resume", sessions: held })))
			.toEqual({ ok: true, message: { type: "resume", sessions: held } });
		expect(parseServerMessage(encodeMessage({ type: "resumed", sessions: held })))
			.toEqual({ ok: true, message: { type: "resumed", sessions: held } });
		for (
			let sessions of [
				[{ session: "", requests: [] }],
				[{ session: "s", requests: [""] }],
				[{ session: "s", requests: Array.from({ length: 17 }, (_, i) => `r${i}`) }],
				[{ session: "s" }],
				[{ session: "s", requests: [], extra: true }],
			]
		) {
			expect(parseClientMessage(JSON.stringify({ type: "resume", sessions }))).toMatchObject({
				ok: false,
				code: "malformed-message",
			});
		}
	});

	it("numbers a turn's frames, hands a turn over and lists what a resume took back, with turn-handover", () => {
		expect(AGENT_FEATURES.turnHandover).toBe("turn-handover");
		let frames: ClientMessage[] = [
			{ type: "tools", session: "s", turn: "t", names: ["read"], seq: 1 },
			{ type: "part", session: "s", turn: "t", part: { type: "text-start", id: "a" }, seq: 2 },
			{
				type: "host-tool-call",
				session: "s",
				turn: "t",
				toolCallId: "c",
				toolName: "read_plan",
				input: "{}",
				seq: 3,
			},
			{ type: "turn-end", session: "s", turn: "t", status: "aborted", seq: 4 },
		];
		for (let frame of frames) {
			expect(parseClientMessage(encodeMessage(frame))).toEqual({ ok: true, message: frame });
		}
		for (let seq of [0, -1, 1.5, "1", Number.MAX_SAFE_INTEGER + 2]) {
			expect(parseClientMessage(JSON.stringify({ ...frames[3], seq }))).toMatchObject({
				ok: false,
			});
		}
		let handover: ServerMessage = {
			type: "turn-handover",
			session: "s",
			turn: "t",
			after: 0,
			withinMs: 30_000,
		};
		expect(parseServerMessage(encodeMessage(handover))).toEqual({ ok: true, message: handover });
		for (let bad of [{ after: -1 }, { withinMs: 0 }, { withinMs: 1.5 }, { extra: true }]) {
			expect(parseServerMessage(JSON.stringify({ ...handover, ...bad }))).toMatchObject({
				ok: false,
			});
		}
		let resume: ClientMessage = {
			type: "resume",
			sessions: [{ session: "s", requests: [] }],
			turns: [{ session: "s", turn: "t" }],
		};
		expect(parseClientMessage(encodeMessage(resume))).toEqual({ ok: true, message: resume });
		expect(parseClientMessage(JSON.stringify({ ...resume, turns: [{ session: "s" }] })))
			.toMatchObject({ ok: false });
		let resumed: ServerMessage = {
			type: "resumed",
			sessions: [{ session: "s", requests: [] }],
			turns: [{ session: "s", turn: "t", after: 7 }],
		};
		expect(parseServerMessage(encodeMessage(resumed))).toEqual({ ok: true, message: resumed });
		expect(
			parseServerMessage(
				JSON.stringify({ ...resumed, turns: [{ session: "s", turn: "t", after: -1 }] }),
			),
		).toMatchObject({ ok: false });
	});

	it("arms a turn for a process that stops without warning, and says how far storage holds it, with turn-reattach", () => {
		expect(AGENT_FEATURES.turnReattach).toBe("turn-reattach");
		let armed: ServerMessage = {
			type: "turn",
			session: "s",
			turn: "t",
			prompt: "Go.",
			tools: [],
			reattachWithinMs: 120_000,
		};
		expect(parseServerMessage(encodeMessage(armed))).toEqual({ ok: true, message: armed });
		expect(MAX_TURN_REATTACH_MS).toBe(600_000);
		expect(parseServerMessage(encodeMessage({ ...armed, reattachWithinMs: 600_000 })))
			.toMatchObject({
				ok: true,
			});
		for (let reattachWithinMs of [0, -1, 1.5, "120000", 600_001]) {
			expect(parseServerMessage(JSON.stringify({ ...armed, reattachWithinMs }))).toMatchObject({
				ok: false,
			});
		}
		let applied: ServerMessage = { type: "turn-applied", session: "s", turn: "t", after: 3 };
		expect(parseServerMessage(encodeMessage(applied))).toEqual({ ok: true, message: applied });
		for (let bad of [{ after: 0 }, { after: 1.5 }, { after: "3" }, { extra: true }]) {
			expect(parseServerMessage(JSON.stringify({ ...applied, ...bad }))).toMatchObject({
				ok: false,
			});
		}
	});

	it("derives the link URL from a Chopin origin", () => {
		expect(agentUrl("https://chopin.test/some/doc?x=1").href)
			.toBe("wss://chopin.test/api/v1/agent");
		expect(agentUrl("http://127.0.0.1:8787").href).toBe("ws://127.0.0.1:8787/api/v1/agent");
		expect(agentUrl("ws://127.0.0.1:1/custom").href).toBe("ws://127.0.0.1:1/custom");
		expect(() => agentUrl("ftp://chopin.test")).toThrow("http(s) or ws(s)");
	});
});

describe("The capability catalog", () => {
	let catalog = {
		models: {
			available: [
				{
					id: "acme/large:preview",
					name: "Large",
					provider: { id: "acme", name: "Acme" },
					description: "Slower and more careful.",
					thinkingLevels: ["off", "low", "high", "xhigh"],
				},
				{ id: "acme/small", name: "Small" },
			],
			default: { id: "acme/small" },
		},
		commands: [{ name: "release-notes", kind: "skill", description: "Draft release notes." }],
	};

	it("is a feature a client asks for, named as the documentation names it", () => {
		expect(AGENT_FEATURES.capabilityCatalog).toBe("capability-catalog");
		expect(WIRE.capabilityCatalog).toBe(AGENT_FEATURES.capabilityCatalog);
	});

	it("round-trips models, thinking levels and commands exactly as reported", () => {
		let message = { type: "capabilities" as const, catalog };
		let parsed = parseClientMessage(JSON.stringify(message));
		expect(parsed).toEqual({ ok: true, message });
		expect(encodeMessage(message)).toBe(JSON.stringify(message));
	});

	it("accepts an empty report and keeps the order, duplicates and spelling of what it names", () => {
		expect(parseClientMessage(JSON.stringify({ type: "capabilities", catalog: {} }))).toEqual({
			ok: true,
			message: { type: "capabilities", catalog: {} },
		});
		let odd = {
			models: {
				available: [
					{ id: "Z/b", name: "B", thinkingLevels: ["high", "off", "high"] },
					{ id: "Z/b", name: "B again" },
					{ id: "a/c", name: "C" },
				],
			},
		};
		let parsed = parseClientMessage(JSON.stringify({ type: "capabilities", catalog: odd }));
		expect(parsed).toEqual({ ok: true, message: { type: "capabilities", catalog: odd } });
	});

	it("accepts every string a client reports as it was written, however it is spelled or how long", () => {
		// The protocol does not say how a model, a level or a command is spelled, so none is refused.
		let odd = {
			models: {
				available: [
					{
						id: `acme/${"x".repeat(300)}`,
						name: "n".repeat(129),
						provider: { id: "p".repeat(200), name: "P".repeat(200) },
						description: "d".repeat(4_001),
						thinkingLevels: ["extra high", "deep thought", "\u4f4e", "x".repeat(300), "a:b=c", ""],
					},
					{ id: "", name: "" },
					{ id: 'with space \n and "quotes"', name: "Line\nbreak", thinkingLevels: [] },
				],
				default: { id: "y".repeat(300), thinkingLevel: "extra high" },
			},
			commands: [
				{ name: "n".repeat(200), description: "d".repeat(5_000), kind: "slash command" },
				{ name: "", kind: "" },
			],
		};
		let message = { type: "capabilities" as const, catalog: odd };
		expect(parseClientMessage(JSON.stringify(message))).toEqual({ ok: true, message });
	});

	it("refuses only a value of the wrong type, which no client of this feature sends", () => {
		let refused = (value: unknown) =>
			parseClientMessage(JSON.stringify({ type: "capabilities", catalog: value })).ok;
		expect(refused({ models: { available: [{ id: 3, name: "x" }] } })).toBe(false);
		expect(refused({ models: { available: [{ id: "a" }] } })).toBe(false);
		expect(refused({ models: { available: "none" } })).toBe(false);
		expect(refused({ models: { available: [{ id: "a", name: "x", thinkingLevels: "high" }] } }))
			.toBe(false);
		expect(refused({ models: { available: [{ id: "a", name: "x", thinkingLevels: [3] }] } }))
			.toBe(false);
		expect(refused({ models: { available: [{ id: "a", name: "x", description: 3 }] } }))
			.toBe(false);
		expect(refused({ models: { available: [], default: { thinkingLevel: "low" } } })).toBe(false);
		expect(refused({ commands: [{ name: "x", kind: 3 }] })).toBe(false);
		expect(refused({ commands: [{ kind: "skill" }] })).toBe(false);
	});

	it("bounds a report only by the frame it travels in", () => {
		let big = { models: { available: [{ id: "a".repeat(MAX_LINK_MESSAGE_BYTES), name: "x" }] } };
		expect(parseClientMessage(JSON.stringify({ type: "capabilities", catalog: big })))
			.toMatchObject({
				ok: false,
				code: "message-too-large",
			});
	});

	it("takes as many models and commands as the frame holds, and a description as long as a skill's", () => {
		// Atomic's own models number 1,774 and its skills describe themselves in up to 925 characters.
		let large = {
			models: {
				available: Array.from({ length: 1_774 }, (_, index) => ({
					id: `provider/model-${index}`,
					name: `Model ${index}`,
					provider: { id: `provider-${index % 40}` },
					thinkingLevels: ["off", "minimal", "low", "medium", "high", "xhigh", "max"],
				})),
			},
			commands: Array.from({ length: 600 }, (_, index) => ({
				name: `skill-${index}`,
				kind: "skill",
				description: "d".repeat(925),
			})),
		};
		let parsed = parseClientMessage(JSON.stringify({ type: "capabilities", catalog: large }));
		expect(parsed).toEqual({ ok: true, message: { type: "capabilities", catalog: large } });
		let described = {
			models: { available: [{ id: "a", name: "x", description: "d".repeat(4_000) }] },
		};
		expect(parseClientMessage(JSON.stringify({ type: "capabilities", catalog: described })).ok)
			.toBe(true);
	});

	it("ignores a field it has no use for and keeps it as written, so a report can grow", () => {
		let grown = {
			models: {
				available: [{
					id: "a",
					name: "A",
					provider: { id: "p", homepage: "https://example.test" },
					price: { input: 1, output: 3 },
					thinkingLevels: ["low"],
				}],
				default: { id: "a", why: "cheapest" },
				recommended: ["a"],
			},
			commands: [{ name: "x", kind: "skill", aliases: ["y"] }],
			attachments: { images: true },
			mentions: [{ kind: "file" }],
		};
		let parsed = parseClientMessage(JSON.stringify({ type: "capabilities", catalog: grown }));
		expect(parsed).toEqual({ ok: true, message: { type: "capabilities", catalog: grown } });
		// Only the catalog is read this way: a message is still strict.
		expect(
			parseClientMessage(JSON.stringify({ type: "capabilities", catalog: {}, extra: 1 })).ok,
		)
			.toBe(false);
	});

	it("rides a turn as an optional thinking level beside the model, and old turns still parse", () => {
		let turn = {
			type: "turn" as const,
			session: "s",
			turn: "t",
			prompt: "p",
			tools: [],
		};
		expect(parseServerMessage(JSON.stringify(turn))).toEqual({ ok: true, message: turn });
		let chosen = { ...turn, model: "acme/large:preview", thinkingLevel: "high" };
		expect(parseServerMessage(JSON.stringify(chosen))).toEqual({ ok: true, message: chosen });
		// What the client reported is what comes back, however it is spelled or how long.
		let odd = { ...turn, model: `acme/${"m".repeat(5_000)}`, thinkingLevel: "very high" };
		expect(parseServerMessage(JSON.stringify(odd))).toEqual({ ok: true, message: odd });
		let long = {
			type: "part" as const,
			session: "s",
			turn: "t",
			part: {
				type: "stream-start" as const,
				modelId: odd.model,
			},
		};
		expect(parseClientMessage(JSON.stringify(long))).toEqual({ ok: true, message: long });
	});
});

describe("What Chopin can offer of a capability catalog", () => {
	it("skips a model whose id is empty and keeps every other entry, in the order given", () => {
		let reported = {
			models: {
				available: [
					{ id: "a", name: "A" },
					{ id: "", name: "Blank", thinkingLevels: ["low"] },
					{ id: "b", name: "B", description: "Second." },
					{ id: "a", name: "A again" },
				],
				default: { id: "b" },
			},
			commands: [{ name: "notes", kind: "skill" }],
		};
		let { catalog, skipped } = usableCatalog(reported);
		expect(catalog).toEqual({
			models: {
				available: [
					{ id: "a", name: "A" },
					{ id: "b", name: "B", description: "Second." },
					{ id: "a", name: "A again" },
				],
				default: { id: "b" },
			},
			commands: [{ name: "notes", kind: "skill" }],
		});
		expect(skipped).toEqual(['the model named "Blank" has no id']);
	});

	it("drops an empty level from a model's levels and keeps the others as written", () => {
		let { catalog, skipped } = usableCatalog({
			models: {
				available: [
					{ id: "a", name: "A", thinkingLevels: ["", "high", "extra high", "", "high"] },
					{ id: "b", name: "B", thinkingLevels: [""] },
					{ id: "c", name: "C", thinkingLevels: ["low"] },
				],
			},
		});
		// A model left with no level has no reasoning control, as one that listed none.
		expect(catalog.models?.available).toEqual([
			{ id: "a", name: "A", thinkingLevels: ["high", "extra high", "high"] },
			{ id: "b", name: "B", thinkingLevels: [] },
			{ id: "c", name: "C", thinkingLevels: ["low"] },
		]);
		expect(skipped).toEqual(["a lists an empty thinking level", "b lists an empty thinking level"]);
	});

	it("takes no default that names no model, and no empty level for a default", () => {
		let models = [{ id: "a", name: "A", thinkingLevels: ["low"] }];
		expect(usableCatalog({ models: { available: models, default: { id: "" } } })).toEqual({
			catalog: { models: { available: models } },
			skipped: ["the default model has no id"],
		});
		expect(
			usableCatalog({
				models: { available: models, default: { id: "a", thinkingLevel: "", why: "cheapest" } },
			}),
		).toEqual({
			catalog: { models: { available: models, default: { id: "a", why: "cheapest" } } },
			skipped: ["the default thinking level is empty"],
		});
	});

	it("leaves a catalog with nothing to skip exactly as the client wrote it, fields it does not use included", () => {
		let reported = {
			models: {
				available: [
					{
						id: "x".repeat(300),
						name: "",
						description: "",
						thinkingLevels: ["extra high", "\u4f4e"],
						price: { input: 1 },
					},
				],
				default: { id: "x".repeat(300), thinkingLevel: "extra high" },
				recommended: ["a"],
			},
			attachments: { images: true },
		};
		let { catalog, skipped } = usableCatalog(reported);
		expect(catalog).toEqual(reported);
		expect(skipped).toEqual([]);
		expect(usableCatalog({})).toEqual({ catalog: {}, skipped: [] });
		expect(usableCatalog({ commands: [{ name: "", kind: "" }] }).catalog).toEqual({
			commands: [{ name: "", kind: "" }],
		});
	});
});

describe("Images and files in a turn", () => {
	let turn = {
		type: "turn" as const,
		session: "s",
		turn: "t",
		prompt: "@ana: What is this?",
		tools: [],
	};
	let image = {
		id: "a1",
		name: "shot.png",
		kind: "image" as const,
		mediaType: "image/png",
		size: 7,
		data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]).toString("base64"),
	};
	let file = {
		id: "a2",
		name: "notes.md",
		kind: "file" as const,
		mediaType: "text/plain",
		size: 8,
		data: Buffer.from("# Notes\n").toString("base64"),
	};

	it("is a feature a client asks for, named as the documentation names it", () => {
		expect(AGENT_FEATURES.attachments).toBe("attachments");
		expect(WIRE.attachments).toBe(AGENT_FEATURES.attachments);
		// A turn's files fit inside one message with room for its prompt and tools.
		expect(MAX_LINK_ATTACHMENT_BYTES * 4 / 3).toBeLessThan(MAX_LINK_MESSAGE_BYTES);
	});

	it("round-trips a turn's files, in order, with their bytes as base64", () => {
		let message = { ...turn, attachments: [image, file] };
		let parsed = parseServerMessage(JSON.stringify(message));
		expect(parsed).toEqual({ ok: true, message });
		expect(encodeMessage(message)).toBe(JSON.stringify(message));
	});

	it("keeps the turn an older client sees exactly as it was: the field is optional and never sent empty", () => {
		expect(parseServerMessage(JSON.stringify(turn))).toEqual({ ok: true, message: turn });
		expect(encodeMessage(turn)).toBe(JSON.stringify(turn));
		expect(JSON.stringify(turn)).not.toContain("attachments");
	});

	it("refuses a file the protocol does not describe", () => {
		for (
			let bad of [
				{ ...file, kind: "document" },
				{ ...file, size: -1 },
				{ ...file, name: "" },
				{ ...file, extra: true },
				{ id: "a3", name: "x", kind: "file", mediaType: "text/plain", size: 0 },
			]
		) {
			expect(
				parseServerMessage(JSON.stringify({ ...turn, attachments: [bad] })),
				JSON.stringify(bad),
			)
				.toMatchObject({ ok: false });
		}
		expect(parseServerMessage(JSON.stringify({ ...turn, attachments: "shot.png" }))).toMatchObject({
			ok: false,
		});
	});

	it("takes what a model reads as a catalog reports it, and leaves the rest of the catalog alone", () => {
		let reported = {
			models: {
				available: [
					{ id: "acme/vision", name: "Vision", inputTypes: ["text", "image"] },
					{ id: "acme/text", name: "Text", inputTypes: ["text"] },
					{ id: "acme/unsaid", name: "Unsaid" },
				],
			},
		};
		let message = { type: "capabilities" as const, catalog: reported };
		expect(parseClientMessage(JSON.stringify(message))).toEqual({ ok: true, message });
		expect(usableCatalog(reported)).toEqual({ catalog: reported, skipped: [] });
		expect(
			parseClientMessage(JSON.stringify({
				type: "capabilities",
				catalog: { models: { available: [{ id: "a", name: "A", inputTypes: "image" }] } },
			})),
		).toMatchObject({ ok: false });
	});
});

describe("Session forks and compaction parts", () => {
	it("validates fork server messages and session-forks feature", () => {
		expect(AGENT_FEATURES.sessionForks).toBe("session-forks");
		expect(WIRE.sessionForks).toBe(AGENT_FEATURES.sessionForks);
		let fork = {
			type: "fork" as const,
			session: "thread-session-1",
			mode: "planner" as const,
			from: { session: "root-session-1", turn: "turn-2" },
		};
		expect(parseServerMessage(encodeMessage(fork))).toEqual({ ok: true, message: fork });
		let forkWithoutTurn = {
			type: "fork" as const,
			session: "thread-session-2",
			mode: "planner" as const,
			from: { session: "root-session-1" },
		};
		expect(parseServerMessage(encodeMessage(forkWithoutTurn))).toEqual({
			ok: true,
			message: forkWithoutTurn,
		});
		expect(
			parseServerMessage(JSON.stringify({ ...fork, extra: true })),
		).toMatchObject({ ok: false, code: "malformed-message" });
	});

	it("validates compacting, compaction and contextWindow stream parts", () => {
		let compacting = {
			type: "part" as const,
			session: "s",
			turn: "t",
			part: { type: "compacting" as const },
		};
		expect(parseClientMessage(encodeMessage(compacting))).toEqual({
			ok: true,
			message: compacting,
		});
		let compacted = {
			type: "part" as const,
			session: "s",
			turn: "t",
			part: {
				type: "compaction" as const,
				trigger: "auto" as const,
				summary: "Summarized earlier messages.",
				tokensBefore: 44541,
				tokensAfter: 12100,
			},
		};
		expect(parseClientMessage(encodeMessage(compacted))).toEqual({
			ok: true,
			message: compacted,
		});
		let finishWithWindow = {
			type: "part" as const,
			session: "s",
			turn: "t",
			part: {
				type: "finish" as const,
				finishReason: { unified: "stop" as const },
				totalUsage: {
					inputTokens: { total: 12000 },
					outputTokens: { total: 800 },
					contextWindow: 128000,
				},
			},
		};
		expect(parseClientMessage(encodeMessage(finishWithWindow))).toEqual({
			ok: true,
			message: finishWithWindow,
		});
	});
});
