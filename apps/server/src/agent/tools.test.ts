import { Machines } from "../auth/machines";
import { afterEach, expect, spyOn, test } from "bun:test";
import { ulid } from "@chopin/dialect";

import { type DocumentRoom, documentTools, GRAPH_TASK_SCHEMA } from "./tools";
import { ArgumentError, GRAPH_TASK_FIELDS, graphPlan } from "./arguments";
import { forgetWorkspaces, rememberCheckout } from "../harness/atomic/workspace";
import { Admission } from "../auth/admission";
import { Sessions } from "../auth/session";
import * as Chat from "../chat/service";
import * as edit from "../plan/edit";
import * as room from "../plan/room";
import * as Service from "../plan/service";
import * as Store from "../questions/store";
import { openPlan } from "../testing/plan";
import { readingOutput } from "./reading-output";
import { approveGraph, validate } from "../tasks/graphs";
import { queueBuild } from "../tasks/builds";
import { applyPlanState, implementationGraphs } from "../tasks/plan-graphs";

import type { HostedAuth } from "../auth/routes";
import type { SeedState } from "../testing/plan";
import type { Config } from "../config";
import type { Socket } from "../wire";

const WIDGET = "01K0N4TR8K7JGM4R1J7PW4R8YJ";
const QUESTION = "01K0N4V4E7Y6P4MJ5WD8XZF3B2";
const OPTION = "01K0N4W3B7P27CBAEC7A8C8WEA";
const SECOND_WIDGET = "01K0N4X2M5R8T3VQ7YB6ZC4DEF";
const SECOND_QUESTION = "01K0N4Y2M5R8T3VQ7YB6ZC4DEF";
const SECOND_OPTION = "01K0N4Z2M5R8T3VQ7YB6ZC4DEF";
const SOURCE = `# Title

The renderer caches tiles for 60 seconds.

The second paragraph.

<Questionnaire id="${WIDGET}" by="ana" at="2026-07-28T10:14:00.000Z">
<Question id="${QUESTION}" header="Cache" prompt="How long do we cache?" multiple="false">
<Option id="${OPTION}" label="60 seconds" />
<Answer value="60 seconds" />
</Question>
</Questionnaire>
`;
const SECOND_QUESTIONNAIRE =
	`<Questionnaire id="${SECOND_WIDGET}" by="ana" at="2026-07-28T10:14:00.000Z">
<Question id="${SECOND_QUESTION}" header="Scope" prompt="What ships first?" multiple="false">
<Option id="${SECOND_OPTION}" label="Anchors" />
<Answer value="Anchors" />
</Question>
</Questionnaire>
`;

let plans: Awaited<ReturnType<typeof Service.open>>[] = [];

afterEach(async () => {
	for (let plan of plans) await Service.close(plan);
	plans = [];
});

async function opened(source: string, state: SeedState = {}) {
	let context = await openPlan(source, state);
	plans.push(context.plan);
	return context;
}

function fixtureTools({ room, ...dependencies }: Omit<DocumentRoom, "id"> & { room: string }) {
	let context = { room: { id: room, ...dependencies }, repository: { id: "R_test" } };
	return Object.entries(documentTools).map(([name, item]) => ({
		name,
		parameters: item.inputSchema,
		handler: (input: unknown, call: { toolCallId: string; [key: string]: unknown }) =>
			item.execute!(input as never, {
				context,
				toolCallId: call.toolCallId,
				messages: [],
			} as never),
	}));
}

test("document tool names and schemas remain available to the Planner", async () => {
	expect(Object.keys(documentTools)).toEqual([
		"list_investigations",
		"read_investigation",
		"propose_investigation",
		"set_investigation_build_blocker",
		"read_plan",
		"read_reference",
		"list_background_jobs",
		"read_background_job",
		"create_research_workspace",
		"create_document",
		"orchestrate",
		"upload_plan_image",
		"edit_plan",
		"open_decision",
		"open_decisions",
		"ask",
		"read_implementation_graph",
		"edit_implementation_graph",
		"set_document_needs",
		"set_plan_state",
		"anchor_plan",
		"reply_comment",
		"list_children",
		"read_child",
		"edit_child",
		"anchor_child",
	]);
	expect(documentTools.edit_plan.inputSchema).toBeDefined();
});

test("document tools use the room and repository supplied with each call", async () => {
	let first = await opened("First document.\n");
	let second = await opened("Second document.\n");
	let events: string[] = [];
	let makeRoom = (fixture: typeof first, id: string): DocumentRoom => ({
		id,
		plan: fixture.plan,
		server: fixture.server,
		persist: () => Service.persist(fixture.plan),
		exclusive: action => Service.exclusive(fixture.plan, action),
		async publish() {
			events.push(`${id}:publish`);
		},
		anchors() {
			events.push(`${id}:anchors`);
		},
		changes() {
			events.push(`${id}:changes`);
		},
		jobs: {
			list: (room: string) => ({ room }),
			get: (room: string, jobId: string) => ({ room, jobId }),
		} as unknown as DocumentRoom["jobs"],
		readReference: async (referenceId, repositoryId) => ({ room: id, referenceId, repositoryId }),
		createResearch: async question => ({
			workspaceId: `${id}:${question}`,
			state: "pending",
			stage: "queued",
		}),
	});
	let a = makeRoom(first, "first");
	let b = makeRoom(second, "second");
	let call = async (
		name: "read_plan" | "read_implementation_graph" | "list_background_jobs",
		room: DocumentRoom,
	) => {
		let result = await documentTools[name].execute!({}, {
			context: { room },
			toolCallId: "call",
			messages: [],
		});
		if (typeof result !== "string") throw new Error("document tool did not return text");
		return JSON.parse(result);
	};
	expect((await call("read_plan", a)).source).toContain("First document.");
	expect((await call("read_plan", b)).source).toContain("Second document.");
	expect((await call("read_plan", a)).document.id).toBe(first.channel.id);
	expect((await call("read_plan", b)).document.id).toBe(second.channel.id);
	expect((await call("read_implementation_graph", a)).source).toContain("First document.");
	expect((await call("read_implementation_graph", b)).source).toContain("Second document.");
	expect(await call("list_background_jobs", a)).toEqual({ room: "first" });
	expect(await call("list_background_jobs", b)).toEqual({ room: "second" });
	let job = await documentTools.read_background_job.execute!({ id: "job-1" }, {
		context: { room: b },
		toolCallId: "job",
		messages: [],
	});
	if (typeof job !== "string") throw new Error("job tool did not return text");
	expect(JSON.parse(job)).toEqual({ room: "second", jobId: "job-1" });
	let referenceId = ulid();
	let reference = await documentTools.read_reference.execute!({ id: referenceId }, {
		context: { room: a, repository: { id: "R_first" } },
		toolCallId: "ref",
		messages: [],
	});
	if (typeof reference !== "string") throw new Error("reference tool did not return text");
	expect(JSON.parse(reference)).toEqual({ room: "first", referenceId, repositoryId: "R_first" });
	let research = await documentTools.create_research_workspace.execute!(
		{ question: "Exact brief" },
		{
			context: { room: b },
			toolCallId: "research",
			messages: [],
		},
	);
	if (typeof research !== "string") throw new Error("research tool did not return text");
	expect(JSON.parse(research).workspaceId).toBe("second:Exact brief");
	let result = await documentTools.edit_plan.execute!({
		revision: second.plan.revision,
		operations: [{ op: "replace", index: 0, source: "Changed second document.\n" }],
	}, { context: { room: b }, toolCallId: "edit", messages: [] });
	if (typeof result !== "string") throw new Error("edit_plan did not return text");
	expect(JSON.parse(result)).toMatchObject({ ok: true, document: { id: second.channel.id } });
	expect(room.project(first.plan.document)).toBe("First document.\n");
	expect(room.project(second.plan.document)).toBe("Changed second document.\n");
	expect(events).toEqual(["second:publish", "second:changes", "second:anchors"]);
});

test("read_plan and edit_plan name the room's document as read_document does", async () => {
	let { channel, now, plan, server, storage } = await opened("Identified document.\n");
	let tools = fixtureTools({
		plan,
		server,
		room: channel.id,
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	});
	let call = async (name: "read_plan" | "edit_plan", input: unknown) => {
		let result = await tools.find(tool => tool.name === name)!.handler(input, {
			toolCallId: name,
		});
		if (typeof result !== "string") throw new Error(`${name} did not return text`);
		return JSON.parse(result);
	};
	let identity = { id: channel.id, url: "/documents/owner/repository/test-plan" };
	expect((await call("read_plan", {})).document).toEqual(identity);

	rememberCheckout(channel.id, process.cwd());
	try {
		expect((await call("read_plan", {})).document).toEqual(identity);
	} finally {
		forgetWorkspaces();
	}

	await storage.channels.rename({ id: channel.id, title: "Renamed plan", now });
	// The current link is `url`; the link it had before the rename is named as earlier.
	let renamed = {
		id: channel.id,
		url: "/documents/owner/repository/renamed-plan",
		earlier_urls: ["/documents/owner/repository/test-plan"],
	};
	let read = await call("read_plan", {});
	expect(read.document).toEqual(renamed);
	let edited = await call("edit_plan", {
		revision: read.revision,
		operations: [{ op: "replace", index: 0, source: "Edited document.\n" }],
	});
	expect(edited).toMatchObject({ ok: true, document: renamed });
	let stale = await call("edit_plan", {
		revision: read.revision + 1,
		operations: [{ op: "replace", index: 0, source: "Stale edit.\n" }],
	});
	expect(stale).toMatchObject({ ok: false, reason: "stale", document: renamed });
});

test("read_plan and edit_plan give a child document its nested canonical URL", async () => {
	let { channel, plan, server } = await opened("Child document.\n", { parent: "Parent plan" });
	let tools = fixtureTools({
		plan,
		server,
		room: channel.id,
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	});
	let call = async (name: "read_plan" | "edit_plan", input: unknown) =>
		JSON.parse(
			(await tools.find(tool => tool.name === name)!.handler(input, {
				toolCallId: name,
			})) as string,
		);
	let identity = {
		id: channel.id,
		url: "/documents/owner/repository/parent-plan/children/test-plan",
	};
	let read = await call("read_plan", {});
	expect(read.document).toEqual(identity);
	let edited = await call("edit_plan", {
		revision: read.revision,
		operations: [{ op: "replace", index: 0, source: "Edited child.\n" }],
	});
	expect(edited).toMatchObject({ ok: true, document: identity });
});

async function callOrchestrate(tools: ReturnType<typeof fixtureTools>, raw: unknown) {
	let orchestrate = tools.find(tool => tool.name === "orchestrate");
	if (!orchestrate?.handler) throw new Error("orchestrate is missing");
	let text = String(await orchestrate.handler(raw as never, { toolCallId: "call" }));
	return text.startsWith("Error: ") ? text : JSON.parse(text);
}

test("orchestrate hands checked arguments and this room's index to the member turn, and refuses without one", async () => {
	let { plan, server } = await opened("# Whole app\n\nWhat the app does.\n");
	let room = {
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: <T>(action: () => Promise<T>) => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	};
	expect(await callOrchestrate(fixtureTools(room), { operation: "list" })).toEqual({
		ok: false,
		reason: "member-request-required",
		message: "Only a turn a person asked for in Chat or by answering a Decision can work with "
			+ "created documents.",
	});
	let received: unknown[] = [];
	let tools = fixtureTools({
		...room,
		orchestrate: async (args, index) => {
			received.push(args);
			let written = await index([{
				id: "doc",
				title: "Login",
				url: "https://chopin.test/d",
				os: "linux",
				planner: "idle",
				openDecisions: 0,
				build: "not built",
			}], true);
			return { ok: true, operation: "index", documents: [], index: written };
		},
	});
	expect(await callOrchestrate(tools, { operation: "index" })).toMatchObject({
		ok: true,
		index: { state: "written" },
	});
	expect(received).toEqual([{ operation: "index" }]);
	expect(edit.source(plan)).toContain("[Login](https://chopin.test/d)");
});

test("create_document hands checked arguments to the member turn and refuses without one", async () => {
	let { plan, server } = await opened("Split context.\n");
	let room = {
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: <T>(action: () => Promise<T>) => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	};
	let call = async (tools: ReturnType<typeof fixtureTools>, raw: unknown) => {
		let createDocument = tools.find(tool => tool.name === "create_document");
		if (!createDocument?.handler) throw new Error("create_document is missing");
		let text = String(await createDocument.handler(raw as never, { toolCallId: "call" }));
		return text.startsWith("Error: ") ? text : JSON.parse(text);
	};
	let draft = {
		idempotencyKey: "settings-page",
		title: "Settings page",
		brief: {
			goal: "Add the settings page.",
			constraints: [],
			settledDecisions: [],
			openQuestions: [],
			repositoryFindings: [],
		},
		document: "# Settings page\n",
		instruction: "Draft it.",
	};
	expect(await call(fixtureTools(room), draft)).toEqual({
		ok: false,
		reason: "member-request-required",
		message:
			"Only a turn a person asked for in Chat or by answering a Decision can create documents.",
	});
	let received: unknown[] = [];
	let tools = fixtureTools({
		...room,
		createDocument: async args => {
			received.push(args);
			return {
				ok: true,
				document: { id: "doc", title: "Settings page", url: "https://chopin.test/d" },
				next: "done",
			};
		},
	});
	expect(await call(tools, draft)).toMatchObject({ ok: true, document: { id: "doc" } });
	expect(received).toEqual([draft]);
	let error = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call(tools, { ...draft, repository: "octo/other" }))
			.toBe("Error: create_document does not take `repository`");
	} finally {
		error.mockRestore();
	}
	expect(received).toHaveLength(1);
});

test("create_research_workspace validates one question and waits for immediate research start", async () => {
	let { plan, server } = await opened("Research context.\n");
	let committed = Promise.withResolvers<{
		workspaceId: string;
		state: "pending";
		stage: "queued";
	}>();
	let questions: string[] = [];
	let createResearch = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
		createResearch: question => {
			questions.push(question);
			return committed.promise;
		},
	}).find(tool => tool.name === "create_research_workspace");
	if (!createResearch?.handler) throw new Error("create_research_workspace is missing");
	expect((createResearch.parameters as { jsonSchema: unknown }).jsonSchema).toEqual({
		type: "object",
		properties: { question: { type: "string", minLength: 1, maxLength: 4_096 } },
		required: ["question"],
		additionalProperties: false,
	});
	let call = async (raw: unknown): Promise<string> => {
		let response = await createResearch.handler!(raw as never, {
			sessionId: "session",
			toolCallId: "call",
			toolName: "create_research_workspace",
			arguments: raw as never,
		});
		if (typeof response !== "string") throw new Error("research tool returned no text");
		return response;
	};

	let question = "Which public release evidence supports adopting version 3?";
	let response = call({ question });
	let settled = false;
	void response.then(() => settled = true);
	await Promise.resolve();
	expect(questions).toEqual([question]);
	expect(settled).toBe(false);
	let result = {
		workspaceId: "workspace-1",
		state: "pending" as const,
		stage: "queued" as const,
	};
	committed.resolve(result);
	expect(JSON.parse(await response)).toEqual(result);

	let error = spyOn(console, "error").mockImplementation(() => {});
	try {
		for (
			let invalid of [
				{},
				{ question: "" },
				{ question: 1 },
				{ question: "valid", extra: true },
				{ question: "x".repeat(4_097) },
			]
		) {
			expect(await call(invalid)).toStartWith("Error:");
		}
	} finally {
		error.mockRestore();
	}
	expect(questions).toEqual([question]);
});

test("read_reference accepts only ids made available by the active chat session", async () => {
	let { plan, server } = await opened("Reference context.\n");
	let available = ulid();
	let reads: string[] = [];
	let readReference = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
		readReference: async id => {
			if (id !== available) throw new Error("reference is not available in this Planner session");
			reads.push(id);
			return { id, source: "untrusted" };
		},
	}).find(tool => tool.name === "read_reference");
	if (!readReference?.handler) throw new Error("read_reference is missing");
	let call = (raw: unknown) =>
		readReference.handler!(raw as never, {
			sessionId: "session",
			toolCallId: "call",
			toolName: "read_reference",
			arguments: raw as never,
		});
	let error = spyOn(console, "error").mockImplementation(() => {});
	try {
		expect(await call({ id: available })).toContain("untrusted");
		expect(await call({ id: ulid() })).toContain("Error: reference is not available");
		expect(await call({ id: "arbitrary" })).toContain("Error: reference id is invalid");
		expect(await call({ id: available, channelId: "another-room" })).toContain(
			"Error: read_reference accepts only",
		);
	} finally {
		error.mockRestore();
	}
	expect(reads).toEqual([available]);
});

test("anchor_plan waits for decision placement before persisting and broadcasting anchors", async () => {
	let { plan, server, storage } = await opened(SOURCE, {
		revision: 1,
		questions: [{
			id: WIDGET,
			status: "answered",
			resolver: "ana",
			definition: {
				questions: [{
					id: QUESTION,
					header: "Cache",
					question: "How long do we cache?",
					multiple: false,
					options: [{ id: OPTION, label: "60 seconds", description: "" }],
				}],
			},
			answers: { [QUESTION]: "60 seconds" },
		}],
	});
	let published: unknown[] = [];
	let anchors = 0;
	let started = Promise.withResolvers<void>();
	let release = Promise.withResolvers<void>();
	let persisted = false;
	let sourceBefore = room.project(plan.document);
	let commit = storage.collaboration.commit.bind(storage.collaboration);
	storage.collaboration.commit = async input => {
		started.resolve();
		await release.promise;
		let result = await commit(input);
		published.push(input);
		persisted = true;
		return result;
	};
	let anchorPlan = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		publish: mutation => Service.publish(plan, server, "test", mutation),
		anchors: () => anchors++,
		changes() {},
	}).find(tool => tool.name === "anchor_plan");
	if (!anchorPlan) throw new Error("anchor_plan is missing");
	if (!anchorPlan.handler) throw new Error("anchor_plan has no handler");
	let digest = room.digests(plan.document)[1]!;

	let args = {
		revision: plan.revision,
		anchors: [{ widget: WIDGET, question: QUESTION, blocks: [{ index: 1, digest }] }],
	};
	let pending = anchorPlan.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "anchor_plan",
		arguments: args,
	});
	await started.promise;
	let beforeCommit = { persisted, anchors };
	expect(room.project(plan.document)).toBe(sourceBefore);
	release.resolve();
	let response = await pending;
	expect(beforeCommit).toEqual({ persisted: false, anchors: 0 });
	if (typeof response !== "string") throw new Error("anchor_plan returned no text");
	let result = JSON.parse(response);

	expect(result.ok).toBe(true);
	expect(published).toHaveLength(1);
	expect(anchors).toBe(1);
	let source = room.project(plan.document);
	expect(source.indexOf("The renderer caches tiles for 60 seconds."))
		.toBeLessThan(source.indexOf(`<Questionnaire id="${WIDGET}"`));
	expect(source.indexOf(`<Questionnaire id="${WIDGET}"`))
		.toBeLessThan(source.indexOf("The second paragraph."));
});

test("edit_plan refuses while an implementation claim drains", async () => {
	let { channel, plan, server } = await opened("The plan is ready.\n");
	(plan as typeof plan & { claiming: boolean }).claiming = true;
	let editPlan = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	}).find(tool => tool.name === "edit_plan");
	if (!editPlan?.handler) throw new Error("edit_plan has no handler");
	let args = {
		revision: plan.revision,
		operations: [{ op: "replace", index: 0, source: "The plan was changed.\n" }],
	};

	let response = await editPlan.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "edit_plan",
		arguments: args,
	});

	expect(JSON.parse(response as string)).toEqual({
		ok: false,
		reason: "locked",
		document: { id: channel.id, url: "/documents/owner/repository/test-plan" },
	});
	expect(room.project(plan.document)).toBe("The plan is ready.\n");
});

test("anchor_plan keeps same-block decisions in original ask order", async () => {
	let { plan, server } = await opened(
		SOURCE.replace(
			`<Questionnaire id="${WIDGET}"`,
			`${SECOND_QUESTIONNAIRE}\n<Questionnaire id="${WIDGET}"`,
		),
		{
			revision: 1,
			questions: [
				{
					id: WIDGET,
					status: "answered",
					resolver: "ana",
					definition: {
						questions: [{
							id: QUESTION,
							header: "Cache",
							question: "How long do we cache?",
							multiple: false,
							options: [{ id: OPTION, label: "60 seconds", description: "" }],
						}],
					},
					answers: { [QUESTION]: "60 seconds" },
				},
				{
					id: SECOND_WIDGET,
					status: "answered",
					resolver: "ana",
					definition: {
						questions: [{
							id: SECOND_QUESTION,
							header: "Scope",
							question: "What ships first?",
							multiple: false,
							options: [{ id: SECOND_OPTION, label: "Anchors", description: "" }],
						}],
					},
					answers: { [SECOND_QUESTION]: "Anchors" },
				},
			],
		},
	);
	let anchorPlan = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	}).find(tool => tool.name === "anchor_plan");
	if (!anchorPlan?.handler) throw new Error("anchor_plan has no handler");
	let digest = room.digests(plan.document)[1]!;
	let args = {
		revision: plan.revision,
		anchors: [
			{ widget: SECOND_WIDGET, question: SECOND_QUESTION, blocks: [{ index: 1, digest }] },
			{ widget: WIDGET, question: QUESTION, blocks: [{ index: 1, digest }] },
		],
	};

	await anchorPlan.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "anchor_plan",
		arguments: args,
	});

	let source = room.project(plan.document);
	let prose = source.indexOf("The renderer caches tiles for 60 seconds.");
	let first = source.indexOf(`<Questionnaire id="${WIDGET}"`);
	let second = source.indexOf(`<Questionnaire id="${SECOND_WIDGET}"`);
	expect(prose).toBeLessThan(first);
	expect(first).toBeLessThan(second);
	expect(second).toBeLessThan(source.indexOf("The second paragraph."));
});

test("ask publishes a pending questionnaire beside its validated prose, and tells the room it asked it", async () => {
	let published: unknown[] = [];
	let asked: string[] = [];
	let { broadcasts, plan, server } = await opened("Related prose.\n");
	let anchors = 0;
	let created = Promise.withResolvers<void>();
	let ask = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		publish: async mutation => {
			published.push(mutation);
		},
		anchors: () => {
			anchors++;
			created.resolve();
		},
		changes() {},
		decisionsAsked: ids => asked.push(...ids),
	}).find(tool => tool.name === "ask");
	if (!ask?.handler) throw new Error("ask has no handler");
	let digest = room.digests(plan.document)[0]!;
	let args = {
		revision: plan.revision,
		questions: [{
			header: "Rollout",
			question: "How should we deploy?",
			multiple: false,
			options: [{ label: "Canary", description: "Limit exposure." }],
			blocks: [{ index: 0, digest }],
		}],
	};
	let response = ask.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "ask",
		arguments: args,
	});
	await created.promise;

	let source = room.project(plan.document);
	expect(source.indexOf("Related prose.")).toBeLessThan(source.indexOf("<Questionnaire"));
	expect(broadcasts.some(frame => frame.kind === "plan:update")).toBe(true);
	expect(anchors).toBe(1);

	let record = [...plan.records.values()][0]!;
	let claimed = Store.claimCancel(plan.questions, record.id, "test");
	if (!claimed.ok) throw new Error("could not resolve question");
	Store.commit(plan.questions, claimed.claim);
	let result = await response;
	expect(typeof result).toBe("string");
	expect(JSON.parse(result as string).outcomes).toEqual([
		{ status: "cancelled", cancelled_by: "test" },
	]);
	expect(asked).toEqual([record.id]);
});

test("a stale ask does not announce an anchor snapshot", async () => {
	let { plan, server } = await opened("Related prose.\n");
	let anchors = 0;
	let ask = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors: () => anchors++,
		changes() {},
	}).find(tool => tool.name === "ask");
	if (!ask?.handler) throw new Error("ask has no handler");
	let digest = room.digests(plan.document)[0]!;
	let args = {
		revision: plan.revision + 1,
		questions: [{
			header: "Rollout",
			question: "How should we deploy?",
			multiple: false,
			options: [{ label: "Canary", description: "Limit exposure." }],
			blocks: [{ index: 0, digest }],
		}],
	};

	await ask.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "ask",
		arguments: args,
	});

	expect(plan.records.size).toBe(0);
	expect(anchors).toBe(0);
});

test("ask refuses to create a questionnaire while implementation is active", async () => {
	let { plan, server } = await opened("Related prose.\n");
	let anchors = 0;
	let ask = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors: () => anchors++,
		changes() {},
	}).find(tool => tool.name === "ask");
	if (!ask?.handler) throw new Error("ask is missing");
	let digest = room.digests(plan.document)[0]!;
	let args = {
		revision: plan.revision,
		questions: [{
			header: "Rollout",
			question: "How should we deploy?",
			multiple: false,
			options: [{ label: "Canary", description: "Limit exposure." }],
			blocks: [{ index: 0, digest }],
		}],
	};
	plan.execution = { id: "run-1" } as never;

	let response = await ask.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "ask",
		arguments: args,
	});

	expect(JSON.parse(response as string)).toEqual({ ok: false, reason: "locked" });
	expect(plan.records.size).toBe(0);
	expect(anchors).toBe(0);
});

test("planner graph edits draft a revision without changing plan prose", async () => {
	let { plan, server } = await opened("Prepare the implementation.\n");
	// The graph tool is called from inside the planner turn that `chat:send`
	// started. That turn is busy by definition; readiness must not mistake it
	// for a competing request.
	plan.chat.busy = true;
	plan.chat.turn = { id: "turn", handle: "ana", started: 1, entryOffset: 0, responded: false };
	let before = room.project(plan.document);
	let graph = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	}).find(tool => tool.name === "edit_implementation_graph");
	if (!graph?.handler) throw new Error("edit_implementation_graph is missing");
	let args = {
		plan_revision: plan.revision,
		graph_revision: 0,
		operations: [{
			op: "add",
			task: {
				id: "graph-tools",
				title: "Give the planner constrained graph tools",
				context: "The shared plan is ready for implementation preparation.",
				goal: "Create a draft implementation graph beside the plan.",
				acceptance: [
					"A draft graph is stored against the plan revision.",
					"The planner does not change plan.mdx.",
				],
				dependsOn: [],
			},
		}],
	};
	let response = await graph.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "edit_implementation_graph",
		arguments: args,
	});
	if (typeof response !== "string") throw new Error("graph tool returned no text");

	expect(JSON.parse(response)).toMatchObject({
		ok: true,
		graph: { versions: [{ state: "draft", planRevision: plan.revision }] },
	});
	expect(plan.graph?.versions[0]?.definition.tasks.map(task => task.id)).toEqual(["graph-tools"]);
	expect(room.project(plan.document)).toBe(before);

	let stale = await graph.handler({ ...args, graph_revision: 0 }, {
		sessionId: "session",
		toolCallId: "later",
		toolName: "edit_implementation_graph",
		arguments: args,
	});
	expect(JSON.parse(stale as string)).toMatchObject({ ok: false, reason: "stale-graph" });
	expect(room.project(plan.document)).toBe(before);
});

test("graph reads identify stale approval and an unchanged task can refresh its document binding", async () => {
	let { plan, server } = await opened("Original review.\n");
	let tools = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		publish: mutation => Service.publish(plan, server, plan.id, mutation),
		anchors() {},
		changes() {},
	});
	let call = async (name: string, input: unknown) => {
		let result = await tools.find(tool => tool.name === name)!.handler(input, { toolCallId: name });
		return JSON.parse(result as string);
	};
	let task = {
		id: "review",
		title: "Review implementation",
		context: "A settled plan",
		goal: "Validate the implementation",
		acceptance: ["Changes are checked", "Evidence is reported"],
		dependsOn: [],
	};
	await call("edit_implementation_graph", {
		plan_revision: 0,
		graph_revision: 0,
		operations: [{ op: "add", task }],
	});
	let approved = approveGraph({ graph: plan.graph, revision: plan.revision });
	if (!approved.ok) throw new Error(approved.reason);
	plan.graph = approved.value;
	expect(await call("read_implementation_graph", {})).toMatchObject({
		plan_revision: 0,
		graph_plan_revision: 0,
		needs_revision: false,
	});
	await call("edit_plan", {
		revision: 0,
		operations: [{ op: "replace", index: 0, source: "Updated review.\n" }],
	});
	expect(await call("read_implementation_graph", {})).toMatchObject({
		plan_revision: 1,
		graph_plan_revision: 0,
		needs_revision: true,
	});
	await call("edit_implementation_graph", {
		plan_revision: 1,
		graph_revision: 1,
		operations: [{ op: "replace", id: task.id, task }],
	});
	expect(await call("read_implementation_graph", {})).toMatchObject({
		graph_plan_revision: 1,
		needs_revision: false,
	});
	expect(plan.graph?.versions.at(-1)).toMatchObject({ number: 2, state: "draft", planRevision: 1 });
});

test("the Planner marks its plan draft or ready, naming its call and the mark it read", async () => {
	let { plan, server } = await opened("Review the cache.\n");
	let tools = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		publish: mutation => Service.publish(plan, server, plan.id, mutation),
		anchors() {},
		changes() {},
	});
	let raw = async (name: string, input: unknown) =>
		await tools.find(tool => tool.name === name)!.handler(input, { toolCallId: name }) as string;
	let call = async (name: string, input: unknown) => JSON.parse(await raw(name, input));
	expect((await call("read_plan", {})).plan_state).toBeUndefined();

	let draft = { state: "draft", reason: "Writing the formal files" };
	expect(await call("set_plan_state", draft)).toEqual({
		ok: false,
		reason: "idempotency-key-required",
	});
	expect(await call("set_plan_state", { ...draft, idempotencyKey: "start" })).toMatchObject({
		ok: true,
		changed: true,
		plan_state: { state: "draft", revision: 0, seq: 1, by: { kind: "planner" }, ready: false },
	});

	let ready = { state: "ready", reason: "Spec and tests are in", idempotencyKey: "ready-1" };
	expect(await call("set_plan_state", { ...ready, basedOn: 1 }))
		.toEqual({ ok: false, reason: "revision-required" });
	expect(await call("set_plan_state", { ...ready, revision: 0 }))
		.toEqual({ ok: false, reason: "based-on-required" });
	expect(await call("set_plan_state", { ...ready, revision: 0, basedOn: 0 })).toMatchObject({
		ok: false,
		reason: "conflict",
		plan_state: { state: "draft", seq: 1 },
	});
	expect(await call("set_plan_state", { ...ready, revision: 0, basedOn: 1 })).toMatchObject({
		ok: true,
		plan_state: { state: "ready", seq: 2, ready: true },
	});
	let read = await raw("read_plan", {});
	expect(JSON.parse(read).plan_state).toMatchObject({ state: "ready", seq: 2, ready: true });
	expect(readingOutput({ toolName: "read_plan", input: {}, output: read })).toContain(
		"plan: ready, marked by the Planner at revision 0: Spec and tests are in (seq 2)",
	);

	await call("edit_plan", {
		revision: 0,
		operations: [{ op: "replace", index: 0, source: "Review the cache again.\n" }],
	});
	expect((await call("read_implementation_graph", {})).plan_state).toMatchObject({
		state: "ready",
		revision: 0,
		seq: 2,
		ready: false,
		changed_since_ready: true,
	});
	expect(
		await call("set_plan_state", { ...ready, idempotencyKey: "ready-2", revision: 0, basedOn: 2 }),
	)
		.toEqual({ ok: false, reason: "stale-revision", revision: 1 });
});

test("a member's draft holds against the Planner unless a member asked for the turn after it", async () => {
	let { plan, server } = await opened("Review the cache.\n");
	let requestedAt: number | undefined;
	let tools = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
		memberRequestedAt: () => requestedAt,
	});
	let call = async (input: unknown) =>
		JSON.parse(
			await tools.find(tool => tool.name === "set_plan_state")!.handler(input, {
				toolCallId: "set_plan_state",
			}) as string,
		);
	await Service.exclusive(plan, () =>
		applyPlanState(plan, {
			state: "draft",
			reason: "Needs the refund rule",
			by: { kind: "member", id: "U_ana", login: "ana" },
			key: "member",
		}));
	let ready = { state: "ready", revision: 0, basedOn: 1, reason: "Looks done" };
	expect(await call({ ...ready, idempotencyKey: "auto" })).toMatchObject({
		ok: false,
		reason: "member-draft",
		plan_state: { state: "draft", by: { kind: "member", login: "ana" }, held_by: { login: "ana" } },
	});
	// A member's request that came before the draft, as in a turn already running, can't lift it.
	let draftedAt = Date.parse(plan.planState!.heldBy!.at);
	requestedAt = draftedAt - 1_000;
	expect(await call({ ...ready, idempotencyKey: "earlier" })).toMatchObject({
		ok: false,
		reason: "member-draft",
	});
	requestedAt = draftedAt + 1_000;
	expect(await call({ ...ready, idempotencyKey: "asked", reason: "@ana asked to build it" }))
		.toMatchObject({ ok: true, plan_state: { state: "ready", ready: true } });
	expect(plan.planState?.heldBy).toBeUndefined();
});

test("the Planner's draft waits for a running build to end, and says why", async () => {
	let { plan, server } = await opened("Review the cache.\n");
	let tools = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	});
	let call = async (input: unknown) =>
		JSON.parse(
			await tools.find(tool => tool.name === "set_plan_state")!.handler(input, {
				toolCallId: "set_plan_state",
			}) as string,
		);
	await implementationGraphs().revise(plan, {
		planRevision: 0,
		graphRevision: 0,
		operations: [{
			op: "add",
			task: {
				id: "cache",
				title: "Cache tiles",
				context: "The renderer.",
				goal: "Cache tiles for 60 seconds.",
				acceptance: ["Tiles are cached.", "They expire."],
				dependsOn: [],
			},
		}],
	});
	await queueBuild(plan, {
		planRevision: 0,
		graphVersion: 1,
		graphRevision: 1,
		user: "U_test",
		connectionId: "laptop",
		machineId: "M_laptop",
		repositoryId: "R_test",
		checkout: { repository: "owner/repository", branch: "main", commit: "a".repeat(40) },
	});
	expect(await call({ state: "draft", reason: "Writing the formal files", idempotencyKey: "d" }))
		.toEqual({
			ok: false,
			reason: "building",
			message: "A build of this plan is running, so the plan can't be converted to a draft until "
				+ "it ends. Only the person who started the build can stop it, in Build; otherwise wait "
				+ "for it to finish.",
		});
	expect(plan.planState).toBeUndefined();
	expect(
		await call({
			state: "ready",
			revision: 0,
			basedOn: 0,
			reason: "Spec and tests are in",
			idempotencyKey: "r",
		}),
	).toMatchObject({ ok: true, plan_state: { state: "ready", seq: 1 } });
});

test("chat-started tools retain only the current member request provenance", async () => {
	let { plan, server, storage, channel } = await opened("Prepare the implementation.\n");
	let now = new Date();
	let tools = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	});
	let graph = tools.find(tool => tool.name === "edit_implementation_graph");
	if (!graph?.handler) throw new Error("edit_implementation_graph is missing");
	let args = {
		plan_revision: plan.revision,
		graph_revision: 0,
		operations: [{
			op: "add",
			task: {
				id: "chat-graph",
				title: "Draft from the chat turn",
				context: "The planner turn began from the room conversation.",
				goal: "Create a graph while the planner is busy.",
				acceptance: ["The graph is drafted.", "The chat turn can complete."],
				dependsOn: [],
			},
		}],
	};
	let response: string | undefined;
	let firstStarted = Promise.withResolvers<void>();
	let continueFirst = Promise.withResolvers<void>();
	let sent = Promise.withResolvers<void>();
	let activeRequests: Array<Chat.ActiveMemberRequest | undefined> = [];
	let researchRequests: Array<Parameters<NonNullable<Chat.Room["createResearch"]>>[0]> = [];
	let researchResponses: string[] = [];
	let destroyed = 0;
	let researchTool: ReturnType<typeof fixtureTools>[number] | undefined;
	let key = new Uint8Array(32).fill(7);
	let sessions = new Sessions(storage, true, () => now);
	let claimant = await sessions.issue("U_test", {
		accessToken: "gho_test",
		accessExpiresIn: 28_800,
		refreshToken: "ghr_test",
		refreshExpiresIn: 15_897_600,
	});
	let queuedClaimant = await sessions.issue("U_test", {
		accessToken: "gho_queued",
		accessExpiresIn: 28_800,
		refreshToken: "ghr_queued",
		refreshExpiresIn: 15_897_600,
	});
	let repository = { id: "R_test", owner: "owner", name: "repository", defaultBranch: "main" };
	let config = {
		origin: "https://test",
		appSlug: "chopin-test",
		clientId: "id",
		clientSecret: "secret",
		encryptionKey: key,
	};
	let github = {
		async repositoryAccess() {
			return {
				...repository,
				fullName: "owner/repository",
				private: true,
				url: "",
				permissions: { pull: true, push: true, admin: false },
			};
		},
	} as never;
	let auth: HostedAuth = {
		config,
		storage,
		github,
		admission: new Admission(config, github, () => now.getTime()),
		sessions,
		clock: () => now,
		machines: new Machines(storage, () => new Date(), {}),
	};
	let ownership = await Chat.resolveOwner(auth, repository, channel.id, claimant.id);
	let activeOwner = () =>
		Promise.resolve({
			channelId: channel.id,
			token: "gho_test",
			repository,
			ownerSessionId: claimant.id,
			ownerGeneration: ownership.ownership.generation,
			credentialRevision: ownership.owner.access.revision,
			expiresAt: ownership.owner.access.expiresAt,
			signal: new AbortController().signal,
			currentToken: () => "gho_test",
			revalidate: async () => true,
			release() {},
		});
	let context: Chat.Room = {
		chat: plan.chat,
		plan,
		server,
		room: channel.id,
		config: { agent: true } as Config,
		auth,
		claimantSessionId: claimant.id,
		repository,
		persist: () => Service.persist(plan),
		activeOwner,
		openPlannerSession: async () => ({
			ok: true,
			value: {
				stream: async (_prompt, _signal) =>
					({
						fullStream: (async function*() {
							let active = plan.chat.activeRequest;
							activeRequests.push(active ? { ...active } : undefined);
							let turn = activeRequests.length;
							if (turn === 1) {
								firstStarted.resolve();
								await continueFirst.promise;
								let result = await graph.handler!(args, { toolCallId: "call" });
								if (typeof result !== "string") throw new Error("graph tool returned no text");
								response = result;
							} else {
								if (!researchTool?.handler) throw new Error("research tool is missing");
								let question = "Which public release evidence supports adopting version 3?";
								let attempts = turn === 3 ? 2 : 1;
								for (let attempt = 0; attempt < attempts; attempt++) {
									let result = await researchTool.handler({ question }, {
										toolCallId: `research-${turn}-${attempt}`,
									});
									if (typeof result !== "string") throw new Error("research tool returned no text");
									researchResponses.push(result);
								}
							}
							yield { type: "finish" };
							if (turn === 3) sent.resolve();
						})(),
					}) as never,
				async destroy() {
					destroyed++;
				},
			},
		}),
		createResearch: async request => {
			researchRequests.push(request);
			return {
				workspaceId: "workspace-1",
				state: "pending",
				stage: "queued",
			};
		},
	};
	let { id: _id, ...documentContext } = Chat.documentRoom(context);
	researchTool = fixtureTools({ ...documentContext, room: context.room })
		.find(tool => tool.name === "create_research_workspace");

	await Chat.send(
		context,
		{ data: { handle: "ana", principalId: "U_test" }, send() {} } as unknown as Socket,
		{
			kind: "chat:send",
			rid: "request",
			requestId: crypto.randomUUID(),
			text: "prepare implementation",
			to: "planner",
			ts: 0,
		},
	);
	let running = plan.chat.running;
	await firstStarted.promise;
	await Chat.instruct(
		context,
		"ana",
		"Act on the accepted comment.",
		"@ana accepted a comment.",
	);
	let error = spyOn(console, "error").mockImplementation(() => {});
	continueFirst.resolve();
	await running;
	// Nothing a person sends waits for a turn: bob's message starts the turn after these two.
	let queuedContext = { ...context, claimantSessionId: queuedClaimant.id };
	await Chat.send(
		queuedContext,
		{ data: { handle: "bob", principalId: "U_bob" }, send() {} } as unknown as Socket,
		{
			kind: "chat:send",
			rid: "queued",
			requestId: crypto.randomUUID(),
			text: "@chopin start research on version 3 adoption",
			to: "planner",
			ts: 0,
		},
	);
	let queuedEntryId =
		plan.chat.entries.find(entry =>
			entry.author.kind === "member" && entry.author.handle === "bob"
		)!.id;
	await sent.promise;
	await plan.chat.running;
	if (!researchTool?.handler) throw new Error("research tool is missing");
	let stale = await researchTool.handler({ question: "Search again" }, {
		sessionId: "session",
		toolCallId: "research-stale",
		toolName: "create_research_workspace",
		arguments: { question: "Search again" },
	});
	if (typeof stale !== "string") throw new Error("research tool returned no text");
	researchResponses.push(stale);
	error.mockRestore();

	expect(JSON.parse(response ?? "")).toMatchObject({
		ok: true,
		graph: { versions: [{ state: "draft", planRevision: 0 }] },
	});
	expect(plan.graph?.versions[0]?.definition.tasks.map(task => task.id)).toEqual(["chat-graph"]);
	expect(activeRequests).toHaveLength(3);
	expect(activeRequests[0]).toMatchObject({
		entryId: plan.chat.entries.find(entry => entry.text === "prepare implementation")?.id,
		userId: "U_test",
		handle: "ana",
		text: "prepare implementation",
		claimantSessionId: claimant.id,
		lifecycle: 0,
	});
	expect(activeRequests[2]).toMatchObject({
		entryId: queuedEntryId,
		userId: "U_bob",
		handle: "bob",
		text: "start research on version 3 adoption",
		claimantSessionId: queuedClaimant.id,
		lifecycle: 0,
	});
	expect(activeRequests[0]?.turnId).not.toBe(activeRequests[2]?.turnId);
	expect(activeRequests[1]).toBeUndefined();
	expect(researchRequests).toEqual([
		{
			entryId: queuedEntryId,
			userId: "U_bob",
			handle: "bob",
			text: "start research on version 3 adoption",
			question: "start research on version 3 adoption",
		},
		{
			entryId: queuedEntryId,
			userId: "U_bob",
			handle: "bob",
			text: "start research on version 3 adoption",
			question: "start research on version 3 adoption",
		},
	]);
	expect(researchResponses.slice(1, 3).map(value => JSON.parse(value))).toEqual([
		expect.objectContaining({ workspaceId: "workspace-1", state: "pending", stage: "queued" }),
		expect.objectContaining({ workspaceId: "workspace-1", state: "pending", stage: "queued" }),
	]);
	expect(researchResponses[0]).toContain(
		"Error: research workspaces require the explicit member message",
	);
	expect(researchResponses[3]).toContain(
		"Error: research workspaces require the explicit member message",
	);
	expect(plan.chat.activeRequest).toBeUndefined();
	let referenceId = ulid();
	let referenceReads: unknown[] = [];
	plan.chat.referenceCache.set(referenceId, { id: referenceId } as never);
	context.references = {
		read: async (input: unknown) => {
			referenceReads.push(input);
			return { source: "reference" };
		},
	} as never;
	let reference = await documentTools.read_reference.execute!({ id: referenceId }, {
		context: { room: Chat.documentRoom(context), repository: { id: "R_call" } },
		toolCallId: "reference",
		messages: [],
	});
	expect(reference).toContain("reference");
	expect(referenceReads).toMatchObject([{
		channelId: channel.id,
		repositoryId: "R_call",
		reference: { id: referenceId },
	}]);
});

async function graphEdit({ plan, server }: Awaited<ReturnType<typeof opened>>) {
	let graph = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	}).find(tool => tool.name === "edit_implementation_graph");
	if (!graph?.handler) throw new Error("edit_implementation_graph is missing");
	let args = {
		plan_revision: plan.revision,
		graph_revision: 0,
		operations: [{
			op: "add",
			task: {
				id: "first",
				title: "First task",
				context: "The plan is ready enough to build.",
				goal: "Demonstrate the graph edit.",
				acceptance: ["The tool answers.", "The graph reflects the answer."],
				dependsOn: [],
			},
		}],
	};
	return JSON.parse(
		await graph.handler(args, {
			sessionId: "session",
			toolCallId: "call",
			toolName: "edit_implementation_graph",
			arguments: args,
		}) as string,
	);
}

test("planner graph edits name readiness blockers before changing a graph", async () => {
	let context = await opened("Prepare the implementation.\n");
	let { plan } = context;
	plan.threads.set("accepted", { id: "accepted", status: "accepted", notes: [] } as never);

	expect(await graphEdit(context)).toEqual({
		ok: false,
		reason: "not-ready",
		blockers: ["accepted comments awaiting plan changes"],
	});
	expect(plan.graph).toBeUndefined();
});

test("planner graph edits go ahead while decisions are open, and leave them open", async () => {
	let context = await opened("Prepare the implementation.\n");
	let { plan } = context;
	for (let status of ["open", "reopened"] as const) {
		plan.records.set(status, {
			id: status,
			status,
			definition: {
				questions: [{
					id: "question",
					header: "Readiness",
					question: "May implementation begin?",
					multiple: false,
					options: [{ id: "yes", label: "Yes", description: "" }],
				}],
			},
		} as never);
	}

	expect(await graphEdit(context)).toMatchObject({ ok: true });
	expect(plan.graph?.versions).toHaveLength(1);
	expect(plan.records.get("open")?.status).toBe("open");
	expect(plan.records.get("reopened")?.status).toBe("reopened");
});

test("the graph tool advertises exactly the task fields its validators accept", async () => {
	let task = {
		id: "routes",
		title: "Add the routes",
		context: "The plan settles the route shape.",
		goal: "Serve the new routes.",
		acceptance: ["The routes respond.", "Unknown routes are refused."],
		dependsOn: [],
	};
	let schema = (documentTools.edit_implementation_graph.inputSchema as {
		jsonSchema: { properties: { operations: { items: { properties: { task: unknown } } } } };
	}).jsonSchema.properties.operations.items.properties.task as typeof GRAPH_TASK_SCHEMA;
	expect(schema.properties).toEqual(GRAPH_TASK_SCHEMA.properties);
	expect(Object.keys(schema.properties).sort()).toEqual([...GRAPH_TASK_FIELDS].sort());
	expect([...schema.required as readonly string[]].sort()).toEqual([...GRAPH_TASK_FIELDS].sort());
	expect(schema.additionalProperties).toBe(false);
	expect(Object.keys(task).sort()).toEqual([...GRAPH_TASK_FIELDS].sort());
	expect(schema.properties.acceptance).toMatchObject({ minItems: 2, maxItems: 8 });

	let parsed = graphPlan({
		plan_revision: 1,
		graph_revision: 0,
		operations: [{ op: "add", task }],
	});
	expect(parsed.operations).toEqual([{ op: "add", task }]);
	expect(validate({ tasks: [task] })).toEqual({ ok: true, value: { tasks: [task] } });
	// One criterion fewer than the advertised minimum fails both validators.
	expect(validate({ tasks: [{ ...task, acceptance: ["Only one."] }] })).toEqual({
		ok: false,
		reason: "acceptance",
	});
	expect(() =>
		graphPlan({
			plan_revision: 1,
			graph_revision: 0,
			operations: [{ op: "add", task: { ...task, acceptance: ["Only one."] } }],
		})
	).toThrow(ArgumentError);

	let { goal: _goal, ...guessed } = task;
	let attempt = () =>
		graphPlan({
			plan_revision: 1,
			graph_revision: 0,
			operations: [{ op: "add", task: { ...guessed, description: "Serve the new routes." } }],
		});
	expect(attempt).toThrow(ArgumentError);
	expect(attempt).toThrow(/unexpected field: description/);
	expect(attempt).toThrow(
		/exactly id, title, context, goal, acceptance \(2-8 criteria\) and dependsOn/,
	);
});

test("graph refusals explain how to correct the batch", async () => {
	let { plan, server } = await opened("Prepare the implementation.\n");
	plan.chat.busy = true;
	plan.chat.turn = { id: "turn", handle: "ana", started: 1, entryOffset: 0, responded: false };
	let graph = fixtureTools({
		plan,
		server,
		room: "test",
		persist: () => Service.persist(plan),
		exclusive: action => Service.exclusive(plan, action),
		async publish() {},
		anchors() {},
		changes() {},
	}).find(tool => tool.name === "edit_implementation_graph");
	if (!graph?.handler) throw new Error("edit_implementation_graph is missing");
	let task = {
		id: "loop",
		title: "Depend on a missing task",
		context: "Demonstrates a refusal.",
		goal: "Refuse the batch.",
		acceptance: ["The refusal names the problem.", "No graph is created."],
		dependsOn: ["absent"],
	};
	let args = { plan_revision: plan.revision, graph_revision: 0, operations: [{ op: "add", task }] };
	let response = await graph.handler(args, {
		sessionId: "session",
		toolCallId: "call",
		toolName: "edit_implementation_graph",
		arguments: args,
	});
	expect(JSON.parse(response as string)).toEqual({
		ok: false,
		reason: "missing",
		message: "An operation or dependsOn names a task id that is not in the graph.",
	});
	expect(plan.graph).toBeUndefined();
});

test("the Planner says what a machine must have to run its document's work for someone else", async () => {
	let saved: string[][] = [];
	let room = {
		id: "doc",
		plan: {},
		setNeeds: async (needs: string[]) => {
			if (needs.includes("os:linux")) {
				return {
					refused: "os-fixed" as const,
					message: "This Planner runs on Windows. To use Linux, start a new Planner.",
				};
			}
			saved.push(needs);
			return { needs };
		},
	};
	let call = async (needs: unknown) =>
		JSON.parse(
			await documentTools.set_document_needs.execute!(
				{ needs } as never,
				{ context: { room }, toolCallId: "needs", messages: [] } as never,
			) as string,
		);
	expect(await call(["os:windows", "tool:verus"])).toEqual({
		ok: true,
		needs: ["os:windows", "tool:verus"],
	});
	expect(saved).toEqual([["os:windows", "tool:verus"]]);
	// Its OS is fixed once its Planner has started: another is refused, saying where to go instead.
	expect(await call(["os:linux"])).toEqual({
		ok: false,
		reason: "os-fixed",
		message: "This Planner runs on Windows. To use Linux, start a new Planner.",
	});
	expect(await call([1])).toEqual({ ok: false, reason: "invalid-needs" });
	// Where nothing can save it, such as outside a turn of the document's own.
	expect(
		JSON.parse(
			await documentTools.set_document_needs.execute!(
				{ needs: [] } as never,
				{ context: { room: { id: "doc", plan: {} } }, toolCallId: "needs", messages: [] } as never,
			) as string,
		),
	).toEqual({ ok: false, reason: "unavailable" });
});
