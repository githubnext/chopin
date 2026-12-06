import { describe, expect, it } from "bun:test";

import { handler, TOOLS } from "./mcp";
import { MAX_IMAGE_REQUEST_BYTES } from "./mcp/image";

import type { DocumentReader, Implementations, LinkedDocument } from "./mcp";
import type { Run } from "./tasks/graphs";

const document: LinkedDocument = {
	id: "f401c8d6-3717-4f1d-8473-cfdd0af894e4",
	title: "Release readiness",
	source: "# Release readiness\n",
	revision: 4,
	url: "/documents/githubnext/chopin/release-readiness",
};

function request(
	body: unknown,
	init: RequestInit = {},
): Request {
	let headers = new Headers({
		authorization: "Bearer allowed",
		"content-type": "application/json",
		...init.headers,
	});
	return new Request("https://chopin.test/mcp", {
		method: "POST",
		...init,
		headers,
		body: JSON.stringify(body),
	});
}

function reader(): DocumentReader<string> {
	return {
		async list(caller, repository) {
			return caller === "octocat" && repository === "githubnext/chopin"
				? [{ id: document.id, title: document.title }]
				: [];
		},
		async read(caller, id) {
			return caller === "octocat" && id === document.id ? document : undefined;
		},
	};
}

function endpoint() {
	return handler({
		caller: request =>
			request.headers.get("authorization") === "Bearer allowed"
				? "octocat"
				: undefined,
		documents: reader(),
	});
}

async function json(response: Response): Promise<Record<string, unknown>> {
	return await response.json() as Record<string, unknown>;
}

describe("the MCP read protocol", () => {
	it("reads and claims an implementation through its initialized client session", async () => {
		let active: Run | undefined;
		let implementations: Implementations<string> = {
			async readImplementation(_caller, id) {
				if (id !== document.id) return undefined;
				return {
					document,
					repository: {
						name: "githubnext/chopin",
						baseBranch: "main",
						baseCommit: "abc123",
					},
					graph: {
						number: 1,
						revision: 4,
						planRevision: 4,
						state: "approved",
						definition: { tasks: [] },
					},
					execution: active ? { state: "active", run: active } : { state: "idle" },
					history: [],
				};
			},
			async startImplementation(_caller, input) {
				if (active) return { kind: "active", run: active };
				active = {
					id: "run-1",
					user: "octocat",
					client: { name: input.client.name, version: input.client.version },
					session: input.client.session,
					planRevision: input.planRevision,
					graphVersion: input.graphVersion,
					graphRevision: input.graphRevision,
					repository: input.repository,
					branch: input.branch,
					commit: input.commit,
					startedAt: "2026-08-17T12:00:00.000Z",
				};
				return { kind: "started", run: active };
			},
		};
		let mcp = handler({
			caller: () => "octocat",
			documents: reader(),
			implementations,
		});
		let initialized = await mcp(request({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { clientInfo: { name: "Codex", version: "1.2.3" } },
		}));
		let session = initialized.headers.get("mcp-session-id");
		expect(session).toBeTruthy();

		let read = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/call",
				params: { name: "read_implementation", arguments: { id: document.id } },
			})),
		);
		expect((read.result as { structuredContent: unknown }).structuredContent).toMatchObject({
			graph: { state: "approved", revision: 4 },
			execution: { state: "idle" },
		});

		let arguments_ = {
			id: document.id,
			planRevision: 4,
			graphVersion: 1,
			graphRevision: 4,
			repository: "githubnext/chopin",
			branch: "tq/017",
			commit: "deadbeef",
		};
		let withoutSession = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: { name: "start_implementation", arguments: arguments_ },
			})),
		);
		expect((withoutSession.result as { structuredContent: unknown }).structuredContent).toEqual({
			code: "session-required",
		});

		let claimed = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "start_implementation", arguments: arguments_ },
			}, { headers: { "mcp-session-id": session! } })),
		);
		expect((claimed.result as { structuredContent: unknown }).structuredContent).toMatchObject({
			state: "started",
			run: {
				id: "run-1",
				graphVersion: 1,
				client: { name: "Codex", version: "1.2.3" },
				session,
			},
		});
	});

	it("maps unavailable implementation documents without reporting repository denial", async () => {
		let mcp = handler({
			caller: () => "octocat",
			documents: reader(),
			implementations: {
				async readImplementation() {
					return undefined;
				},
				async startImplementation() {
					return { kind: "unavailable" };
				},
				async reportLifecycle() {
					return { kind: "unavailable" };
				},
			},
		});
		let initialized = await mcp(request({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: {},
		}));
		let session = initialized.headers.get("mcp-session-id")!;
		let calls = [
			{
				name: "start_implementation",
				arguments: {
					id: document.id,
					planRevision: 4,
					graphVersion: 1,
					graphRevision: 4,
					repository: "githubnext/chopin",
					branch: "tq/017",
					commit: "deadbeef",
				},
			},
			{
				name: "start_task",
				arguments: {
					id: document.id,
					runId: "run-1",
					taskId: "model",
					idempotencyKey: "start-model",
				},
			},
		];
		for (let [index, tool] of calls.entries()) {
			let response = await json(
				await mcp(request({
					jsonrpc: "2.0",
					id: index + 2,
					method: "tools/call",
					params: tool,
				}, { headers: { "mcp-session-id": session } })),
			);
			expect((response.result as { structuredContent: unknown }).structuredContent).toEqual({
				code: "document-unavailable",
			});
		}
	});

	it("advertises and dispatches lifecycle tools from one implementation capability", async () => {
		let received: unknown;
		type LifecycleReport = Awaited<
			ReturnType<NonNullable<Implementations<string>["reportLifecycle"]>>
		>;
		let malformed: LifecycleReport = {
			kind: "accepted",
			// @ts-expect-error lifecycle reports require the complete implementation projection
			lifecycle: { activity: "recorded" },
		};
		expect(malformed).toMatchObject({ lifecycle: { activity: "recorded" } });

		let lifecycle = {
			execution: { state: "active" as const },
			activity: { tasks: [], events: [] },
			history: [],
		};
		let implementations: Implementations<string> = {
			async readImplementation() {
				return undefined;
			},
			async startImplementation() {
				return { kind: "refused" as const, reason: "unused" };
			},
			async reportLifecycle(_caller: string, input: unknown) {
				received = input;
				return { kind: "accepted" as const, lifecycle };
			},
		};
		let mcp = handler({
			caller: () => "octocat",
			documents: reader(),
			implementations,
		});
		let initialized = await mcp(request({
			jsonrpc: "2.0",
			id: 1,
			method: "initialize",
			params: { clientInfo: { name: "Codex", version: "1.2.3" } },
		}));
		let session = initialized.headers.get("mcp-session-id")!;
		let listed = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 2,
				method: "tools/list",
			}, { headers: { "mcp-session-id": session } })),
		);
		let listedTools = (listed.result as {
			tools: Array<{ name: string; inputSchema: Record<string, unknown> }>;
		}).tools;
		let toolNames = listedTools.map(tool => tool.name);
		expect(toolNames.filter(name => name === "report_verification")).toHaveLength(1);
		expect(toolNames)
			.toEqual(expect.arrayContaining([
				"start_task",
				"block_task",
				"report_pr",
				"complete_task",
				"report_verification",
				"request_revision",
			]));
		expect(listedTools.find(tool => tool.name === "report_verification")?.inputSchema)
			.toMatchObject({
				required: [
					"id",
					"runId",
					"passed",
					"summary",
					"reviewerMethod",
					"evidence",
					"tasksNeedingWork",
					"idempotencyKey",
				],
				additionalProperties: false,
				properties: {
					evidence: {
						minItems: 1,
						items: { required: ["taskId", "evidence"], additionalProperties: false },
					},
				},
			});

		let result = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 3,
				method: "tools/call",
				params: {
					name: "block_task",
					arguments: {
						id: document.id,
						runId: "run-1",
						taskId: "model",
						reason: "Waiting for CI.",
						idempotencyKey: "block-model",
					},
				},
			}, { headers: { "mcp-session-id": session } })),
		);
		expect(received).toEqual({
			id: document.id,
			kind: "block",
			runId: "run-1",
			taskId: "model",
			reason: "Waiting for CI.",
			idempotencyKey: "block-model",
		});
		expect((result.result as { structuredContent: unknown }).structuredContent).toEqual({
			...lifecycle,
		});

		let verification = {
			id: document.id,
			runId: "run-1",
			passed: true,
			summary: "Every acceptance criterion passed.",
			reviewerMethod: "Ran the focused suite and inspected the diff.",
			evidence: [{ taskId: "model", evidence: ["The focused suite passed."] }],
			tasksNeedingWork: [],
			idempotencyKey: "verify-model",
		};
		let withoutRunId: Record<string, unknown> = { ...verification };
		delete withoutRunId.runId;
		let withoutSession = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 4,
				method: "tools/call",
				params: { name: "report_verification", arguments: verification },
			})),
		);
		expect((withoutSession.result as { structuredContent: unknown }).structuredContent).toEqual({
			code: "session-required",
		});

		for (
			let invalid of [
				withoutRunId,
				{
					...verification,
					evidence: [{ taskId: "model", evidence: ["passed"], extra: true }],
				},
				{
					...verification,
					evidence: [{ taskId: "model", evidence: ["x".repeat(5001)] }],
				},
				{ ...verification, summary: "x".repeat(5001) },
				{ ...verification, reviewerMethod: "x".repeat(5001) },
				{
					...verification,
					evidence: [{ taskId: "x".repeat(129), evidence: ["passed"] }],
				},
				{ ...verification, tasksNeedingWork: ["x".repeat(129)] },
			]
		) {
			let invalidResult = await json(
				await mcp(request({
					jsonrpc: "2.0",
					id: 5,
					method: "tools/call",
					params: { name: "report_verification", arguments: invalid },
				}, { headers: { "mcp-session-id": session } })),
			);
			expect(invalidResult).toMatchObject({ error: { code: -32602 } });
		}

		let verified = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 6,
				method: "tools/call",
				params: { name: "report_verification", arguments: verification },
			}, { headers: { "mcp-session-id": session } })),
		);
		expect(received).toEqual({ ...verification, kind: "report_verification" });
		expect((verified.result as { structuredContent: unknown }).structuredContent).toEqual({
			...lifecycle,
		});
	});

	it("keeps the repository-scoped tool schemas static", async () => {
		expect(TOOLS).toEqual(expect.arrayContaining([
			expect.objectContaining({
				name: "list_documents",
				inputSchema: expect.objectContaining({
					required: ["repository"],
					additionalProperties: false,
				}),
			}),
			expect.objectContaining({
				name: "read_document",
				inputSchema: expect.objectContaining({ required: ["id"], additionalProperties: false }),
			}),
		]));
	});

	it("advertises the canonical repository and non-blank document locator constraints", () => {
		let list = TOOLS.find(tool => tool.name === "list_documents")!;
		let read = TOOLS.find(tool => tool.name === "read_document")!;
		let repository = (list.inputSchema.properties as Record<string, { pattern: string }>)
			.repository;
		for (let value of ["githubnext/chopin", "octo/.github"]) {
			expect(value).toMatch(new RegExp(repository.pattern));
		}
		for (let value of ["-octo/chopin", "octo/..", "octo", "octo/chopin/x"]) {
			expect(value).not.toMatch(new RegExp(repository.pattern));
		}
		expect((read.inputSchema.properties as Record<string, { pattern: string }>).id.pattern).toBe(
			"\\S",
		);
		expect((read.inputSchema.properties as Record<string, { maxLength: number }>).id.maxLength)
			.toBe(2_048);
	});

	it("does not reveal documents to an unauthenticated caller", async () => {
		let response = await endpoint()(request({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "list_documents", arguments: { repository: "githubnext/chopin" } },
		}, { headers: { authorization: "Bearer denied" } }));

		expect(response.status).toBe(401);
		expect(await response.text()).not.toContain(document.title);
	});

	it("reports parse errors and invalid requests with JSON-RPC errors", async () => {
		let mcp = endpoint();
		let malformed = new Request("https://chopin.test/mcp", {
			method: "POST",
			headers: { authorization: "Bearer allowed", "content-type": "application/json" },
			body: "{",
		});
		expect(await json(await mcp(malformed))).toEqual({
			jsonrpc: "2.0",
			id: null,
			error: { code: -32700, message: "parse error" },
		});
		expect(await json(await mcp(request({ jsonrpc: "1.0", id: 4, method: "tools/list" })))).toEqual(
			{
				jsonrpc: "2.0",
				id: 4,
				error: { code: -32600, message: "invalid request" },
			},
		);
	});

	it("rejects declared and streamed request bodies beyond the bounded transport budget", async () => {
		let mcp = endpoint();
		let declared = await mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: "Bearer allowed",
					"content-length": String(MAX_IMAGE_REQUEST_BYTES + 1),
					"content-type": "application/json",
				},
				body: "{}",
			}),
		);
		let streamed = await mcp(
			new Request("https://chopin.test/mcp", {
				method: "POST",
				headers: {
					authorization: "Bearer allowed",
					"content-type": "application/json",
				},
				body: new ReadableStream({
					start(controller) {
						let chunks = Math.ceil((MAX_IMAGE_REQUEST_BYTES + 1) / 131_072);
						for (let index = 0; index < chunks; index++) {
							controller.enqueue(new Uint8Array(131_072));
						}
						controller.close();
					},
				}),
			}),
		);

		for (let response of [declared, streamed]) {
			expect(response.status).toBe(413);
			expect(await response.text()).toBe("request too large");
		}
	});

	it("rejects non-scalar JSON-RPC ids and scalar initialize or tools-list parameters", async () => {
		let mcp = endpoint();
		for (
			let [request_, id] of [
				[{ jsonrpc: "2.0", id: { invalid: true }, method: "tools/list" }, null],
				[{ jsonrpc: "2.0", id: 5, method: "initialize", params: "invalid" }, 5],
				[{ jsonrpc: "2.0", id: 6, method: "tools/list", params: 1 }, 6],
			]
		) {
			expect(await json(await mcp(request(request_)))).toEqual({
				jsonrpc: "2.0",
				id,
				error: { code: -32600, message: "invalid request" },
			});
		}
	});

	it("rejects malformed tool arguments and unknown tools without consulting the reader", async () => {
		let mcp = endpoint();
		for (
			let [id, name, arguments_, error] of [
				[5, "list_documents", { repository: "./chopin" }, "list_documents requires a repository"],
				[6, "list_documents", { repository: "owner/.." }, "list_documents requires a repository"],
				[
					11,
					"list_documents",
					{ repository: "githubnext/chopin", extra: true },
					"list_documents requires a repository",
				],
				[7, "read_document", { id: " \t" }, "read_document requires an id or URL"],
				[
					9,
					"read_document",
					{ id: "x".repeat(2_049) },
					"read_document requires an id or URL",
				],
			]
		) {
			let invalid = await json(
				await mcp(request({
					jsonrpc: "2.0",
					id,
					method: "tools/call",
					params: { name, arguments: arguments_ },
				})),
			);
			expect(invalid.error).toEqual({ code: -32602, message: error });
		}

		let unknown = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 8,
				method: "tools/call",
				params: { name: "write_document", arguments: {} },
			})),
		);
		expect(unknown.error).toEqual({ code: -32601, message: "tool not found" });
	});

	it("counts read-document locators by JSON Schema characters", async () => {
		let boundary = await json(
			await endpoint()(request({
				jsonrpc: "2.0",
				id: 10,
				method: "tools/call",
				params: { name: "read_document", arguments: { id: "😀".repeat(2_048) } },
			})),
		);

		expect(boundary.error).toBeUndefined();
		expect(boundary.result).toEqual({ content: [], isError: true });
	});

	it("returns tool-level absence for a missing or inaccessible channel", async () => {
		let missing = await json(
			await endpoint()(request({
				jsonrpc: "2.0",
				id: 7,
				method: "tools/call",
				params: { name: "read_document", arguments: { id: "missing" } },
			})),
		);
		let inaccessible = await json(
			await handler({
				caller: () => "octocat",
				documents: {
					async list() {
						return [];
					},
					async read() {
						return undefined;
					},
				},
			})(request({
				jsonrpc: "2.0",
				id: 8,
				method: "tools/call",
				params: { name: "read_document", arguments: { id: document.id } },
			})),
		);
		expect(missing.result).toEqual({ content: [], isError: true });
		expect(inaccessible.result).toEqual(missing.result);
	});

	it("does not reply to notifications and rejects unknown methods", async () => {
		let mcp = endpoint();
		let notification = await mcp(request({
			jsonrpc: "2.0",
			method: "tools/call",
			params: { name: "list_documents", arguments: { repository: "githubnext/chopin" } },
		}));
		expect(notification.status).toBe(202);
		expect(await notification.text()).toBe("");

		let unknown = await json(
			await mcp(request({
				jsonrpc: "2.0",
				id: 8,
				method: "resources/list",
			})),
		);
		expect(unknown.error).toEqual({ code: -32601, message: "method not found" });
	});

	it("negotiates authenticated GET event streams and refuses unsupported methods", async () => {
		let mcp = endpoint();
		let stream = await mcp(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed", accept: "text/event-stream" },
			}),
		);
		expect(stream.status).toBe(200);
		expect(stream.headers.get("content-type")).toBe("text/event-stream");

		let unacceptable = await mcp(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed", accept: "application/json" },
			}),
		);
		expect(unacceptable.status).toBe(406);

		let unsupported = await mcp(
			new Request("https://chopin.test/mcp", {
				method: "PUT",
				headers: { authorization: "Bearer allowed" },
			}),
		);
		expect(unsupported.status).toBe(405);
		expect(unsupported.headers.get("allow")).toBe("GET, POST");
	});

	it("honors event-stream Accept quality values", async () => {
		let mcp = endpoint();
		for (
			let accept of [
				"text/event-stream;q=0",
				"application/json, text/event-stream; q=0",
				"text/event-stream;q=0, */*;q=1",
				"*/*;q=0",
			]
		) {
			let response = await mcp(
				new Request("https://chopin.test/mcp", {
					headers: { authorization: "Bearer allowed", accept },
				}),
			);
			expect(response.status).toBe(406);
		}

		let accepted = await mcp(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed", accept: "text/event-stream;q=0.25" },
			}),
		);
		expect(accepted.status).toBe(200);
	});
});

describe("what a request came to, for the host's log", () => {
	it("names the method, a tool this server has, and the refusal's or error's code, never the arguments", async () => {
		let reported: unknown[] = [];
		let mcp = handler({
			caller: () => "octocat",
			unpaid: () => true,
			called: (_caller, call) => reported.push(call),
			documents: {
				...reader(),
				list: async (_caller, repository) => {
					if (repository === "githubnext/broken") throw new Error("storage is down");
					return [];
				},
			},
		});
		let call = (body: unknown) => mcp(request(body));
		let tool = (name: string, arguments_: unknown) =>
			call({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name, arguments: arguments_ },
			});
		await call({ jsonrpc: "2.0", id: 1, method: "tools/list" });
		await tool("read_document", { id: document.id });
		await tool("build_plan", { id: document.id });
		await tool("list_documents", {});
		await tool("rm -rf\nchopin: forged line", {});
		await call({ jsonrpc: "2.0", id: 1, method: "resources/list\nforged" });
		await expect(tool("list_documents", { repository: "githubnext/broken" })).rejects.toThrow(
			"storage is down",
		);
		expect(reported).toEqual([
			{ method: "tools/list", outcome: "done" },
			{ method: "tools/call", tool: "read_document", outcome: "started" },
			{ method: "tools/call", tool: "read_document", outcome: "done" },
			{ method: "tools/call", tool: "build_plan", outcome: "started" },
			{ method: "tools/call", tool: "build_plan", outcome: "refused", code: "turn-required" },
			{ method: "tools/call", tool: "list_documents", outcome: "started" },
			{ method: "tools/call", tool: "list_documents", outcome: "error", code: "-32602" },
			{ method: "tools/call", tool: "other", outcome: "started" },
			{ method: "tools/call", tool: "other", outcome: "error", code: "-32601" },
			{ method: "other", outcome: "error", code: "-32601" },
			{ method: "tools/call", tool: "list_documents", outcome: "started" },
			{ method: "tools/call", tool: "list_documents", outcome: "error", code: "thrown" },
		]);
	});

	it("tells a tool call as it is dispatched, so one that never ends still shows what was called", async () => {
		let reported: unknown[] = [];
		let mcp = handler({
			caller: () => "octocat",
			called: (_caller, call) => reported.push(call),
			documents: {
				...reader(),
				list: (_caller, repository) =>
					repository === "githubnext/hang" ? new Promise<never>(() => {}) : Promise.resolve([]),
			},
		});
		let list = (repository: string) =>
			mcp(request({
				jsonrpc: "2.0",
				id: 1,
				method: "tools/call",
				params: { name: "list_documents", arguments: { repository } },
			}));
		void list("githubnext/hang");
		for (let waited = 0; reported.length === 0 && waited < 2_000; waited += 5) await Bun.sleep(5);
		expect(reported).toEqual([{
			method: "tools/call",
			tool: "list_documents",
			outcome: "started",
		}]);
		reported.length = 0;
		await list("githubnext/chopin");
		expect(reported).toEqual([
			{ method: "tools/call", tool: "list_documents", outcome: "started" },
			{ method: "tools/call", tool: "list_documents", outcome: "done" },
		]);
	});

	it("tells a notification what it came to, though it gets no reply", async () => {
		let reported: unknown[] = [];
		let mcp = handler({
			caller: () => "octocat",
			unpaid: () => true,
			called: (_caller, call) => reported.push(call),
			documents: reader(),
		});
		let notify = (name: string, arguments_: unknown) =>
			mcp(
				request({ jsonrpc: "2.0", method: "tools/call", params: { name, arguments: arguments_ } }),
			);
		expect((await notify("build_plan", { id: document.id })).status).toBe(202);
		expect((await notify("list_documents", {})).status).toBe(202);
		expect((await notify("read_document", { id: document.id })).status).toBe(202);
		expect(reported).toEqual([
			{ method: "tools/call", tool: "build_plan", outcome: "started" },
			{ method: "tools/call", tool: "build_plan", outcome: "refused", code: "turn-required" },
			{ method: "tools/call", tool: "list_documents", outcome: "started" },
			{ method: "tools/call", tool: "list_documents", outcome: "error", code: "-32602" },
			{ method: "tools/call", tool: "read_document", outcome: "started" },
			{ method: "tools/call", tool: "read_document", outcome: "done" },
		]);
	});

	it("tells each request a resolved caller made that is refused before dispatch, with a fixed code", async () => {
		let reported: unknown[] = [];
		let mcp = handler({
			caller: request =>
				request.headers.get("authorization") === "Bearer allowed" ? "octocat" : undefined,
			called: (_caller, call) => reported.push(call),
			scopes: () => ["documents:read"],
			sessions: {
				create: async () => {},
				find: async (session: string) => {
					if (session === "broken") throw new Error("sessions are down");
					return undefined;
				},
			} as never,
			documents: reader(),
		});
		let post = (body: string, headers: Record<string, string> = {}) =>
			mcp(
				new Request("https://chopin.test/mcp", {
					method: "POST",
					headers: {
						authorization: "Bearer allowed",
						"content-type": "application/json",
						...headers,
					},
					body,
				}),
			);
		await mcp(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed", accept: "text/event-stream" },
			}),
		);
		await mcp(
			new Request("https://chopin.test/mcp", {
				headers: { authorization: "Bearer allowed", accept: "application/json" },
			}),
		);
		await mcp(
			new Request("https://chopin.test/mcp", {
				method: "DELETE",
				headers: { authorization: "Bearer allowed" },
			}),
		);
		await post("{ not json");
		await post("x".repeat(64), { "content-length": String(1024 ** 3) });
		await post(JSON.stringify({
			jsonrpc: "2.0",
			id: 1,
			method: "tools/call",
			params: { name: "build_plan", arguments: { id: document.id } },
		}));
		await expect(
			post(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }), {
				"mcp-session-id": "broken",
			}),
		).rejects.toThrow("sessions are down");
		// A caller that isn't resolved is the host's to answer, and isn't told here.
		await mcp(new Request("https://chopin.test/mcp", { method: "POST", body: "{}" }));
		expect(reported).toEqual([
			{ method: "events", outcome: "done" },
			{ method: "events", outcome: "refused", code: "not-acceptable" },
			{ method: "other", outcome: "refused", code: "method-not-allowed" },
			{ method: "other", outcome: "error", code: "-32700" },
			{ method: "other", outcome: "refused", code: "too-large" },
			{ method: "tools/call", tool: "build_plan", outcome: "refused", code: "insufficient-scope" },
			{ method: "other", outcome: "error", code: "thrown" },
		]);
	});
});

describe("a call made as nobody", () => {
	/**
	 * A handler offering every tool, whose host records each method a call reached: a Planner's call
	 * made in no live turn is `nobody`'s, any other is `octocat`'s.
	 */
	function everyTool() {
		let ran: string[] = [];
		let host = (name: string) =>
			new Proxy({}, {
				get: (_target, method) =>
					method === "then" ? undefined : async () => {
						ran.push(`${name}.${String(method)}`);
						return { kind: "unavailable" };
					},
			}) as never;
		let mcp = handler<string>({
			caller: request => request.headers.get("authorization")!.slice("Bearer ".length),
			unpaid: caller => caller === "nobody",
			documents: {
				list:
					async () => (ran.push("documents.list"), [{ id: document.id, title: document.title }]),
				read: async (
					_caller,
					id,
				) => (ran.push("documents.read"), id === document.id ? document : undefined),
			},
			create: host("create"),
			update: host("update"),
			rename: host("rename"),
			archive: host("archive"),
			restore: host("restore"),
			invoke: host("invoke"),
			answerDecision: host("answerDecision"),
			buildPlan: host("buildPlan"),
			orchestrate: host("orchestrate"),
			upload: host("upload"),
			planSources: host("planSources"),
			planStates: host("planStates"),
			documentNeeds: host("documentNeeds"),
			implementations: host("implementations"),
			pullRequests: host("pullRequests"),
		});
		let call = async (as: string, name: string, arguments_: Record<string, unknown>) =>
			((await json(
				await mcp(request({
					jsonrpc: "2.0",
					id: 1,
					method: "tools/call",
					params: { name, arguments: arguments_ },
				}, { headers: { authorization: `Bearer ${as}` } })),
			)).result as { structuredContent?: { code?: string; [key: string]: unknown } } | undefined)
				?.structuredContent;
		let listed = async () =>
			((await json(
				await mcp(request({ jsonrpc: "2.0", id: 1, method: "tools/list" }, {
					headers: { authorization: "Bearer nobody" },
				})),
			)).result as { tools: Array<{ name: string }> }).tools.map(tool => tool.name);
		return { ran, call, listed };
	}

	const WRITES = [
		"answer_decision",
		"archive_document",
		"block_task",
		"build_plan",
		"complete_task",
		"create_document",
		"invoke_planner",
		"open_pull_request",
		"rename_document",
		"report_pr",
		"report_verification",
		"request_revision",
		"restore_document",
		"set_document_needs",
		"set_plan_state",
		"start_implementation",
		"start_task",
		"update_document",
		"update_pull_request",
	];
	/** A client's own writes in a turn, which a client may not yet send the turn's launch with. */
	const CLIENT_WRITES = ["record_plan_source", "upload_image"];
	const READS = [
		"list_documents",
		"read_branch_rules",
		"read_document",
		"read_implementation",
		"read_pull_request",
	];

	it("only reads, and makes a client's own writes: every other tool that writes or starts work is refused before its host runs", async () => {
		let { ran, call, listed } = everyTool();
		// Every tool offered is one or the other, so a new one is a choice this test makes.
		expect((await listed()).filter(name => name !== "orchestrate").toSorted()).toEqual(
			[...WRITES, ...CLIENT_WRITES, ...READS].toSorted(),
		);
		for (let name of WRITES) {
			expect({ name, code: (await call("nobody", name, { id: document.id }))?.code }).toEqual({
				name,
				code: "turn-required",
			});
		}
		for (let operation of ["open", "answer", "instruct", "build", "index"]) {
			expect({
				operation,
				code: (await call("nobody", "orchestrate", { id: document.id, operation }))?.code,
			}).toEqual({ operation, code: "turn-required" });
		}
		expect(ran).toEqual([]);

		// What reads still answers.
		expect(await call("nobody", "list_documents", { repository: "githubnext/chopin" })).toEqual({
			documents: [{ id: document.id, title: document.title }],
		});
		expect(await call("nobody", "read_document", { id: document.id })).toMatchObject({
			id: document.id,
		});
		await call("nobody", "orchestrate", { id: document.id, operation: "list" });
		await call("nobody", "orchestrate", { id: document.id, operation: "read", target: "t" });
		await call("nobody", "orchestrate", { id: document.id, operation: "decisions" });
		await call("nobody", "read_pull_request", { pullNumber: 1 });
		await call("nobody", "read_branch_rules", { branch: "main" });
		expect(ran.filter(method => method.startsWith("orchestrate."))).toHaveLength(3);
		expect(ran).toContain("documents.list");
		expect(ran).toContain("documents.read");
		expect(ran.filter(method => method.startsWith("pullRequests."))).toHaveLength(2);

		// A client's own writes still reach the host.
		await call("nobody", "upload_image", {
			id: document.id,
			data: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString(
				"base64",
			),
			mimeType: "image/png",
		});
		await call("nobody", "record_plan_source", {
			id: document.id,
			revision: 4,
			branch: "plans/release",
			commit: "c".repeat(40),
		});
		expect(ran.filter(method => method.startsWith("upload."))).toHaveLength(1);
		expect(ran.filter(method => method.startsWith("planSources."))).toHaveLength(1);
	});

	it("is the turn's person's: the same writes go through for a caller in a turn", async () => {
		let { ran, call } = everyTool();
		for (let name of ["update_document", "upload_image", "record_plan_source", "set_plan_state"]) {
			expect((await call("octocat", name, { id: document.id }))?.code).not.toBe("turn-required");
		}
		expect(
			await call("octocat", "update_document", {
				id: document.id,
				revision: 4,
				plan: "# Revised\n\nUpdated prose.\n",
				idempotencyKey: "update-plan-1",
			}),
		).not.toMatchObject({ code: "turn-required" });
		expect(ran).toContain("update.update");
	});
});
